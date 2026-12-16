"""Training adapter tests with generated PCM, no network, weights or GPU."""
import contextlib
import csv
import io
import json
import os
from pathlib import Path
import shutil
import tempfile
import unittest
from unittest.mock import patch
import wave

from voice_lab import training as t


class TrainingTests(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name).resolve()
        (self.root / "qwen").mkdir()
        self.raw = self.root / "qwen/train_raw.jsonl"
        self.meta = self.root / "f5/metadata.csv"
        self.clip = self.root / "f5/wavs/001.wav"
        self.holdout = self.root / "val/wavs/003.wav"
        for i, file in enumerate([self.clip, self.clip.with_name("002.wav"), self.holdout], 1):
            file.parent.mkdir(parents=True, exist_ok=True)
            with wave.open(str(file), "wb") as w:
                w.setparams((1, 3, 24000, 0, "NONE", ""))
                w.writeframes(bytes([i, 1, 1]) * 24000 * (11 if i == 1 else 2))
        shutil.copyfile(self.clip, self.root / "reference.wav")
        (self.root / "reference.txt").write_text("Замок.", encoding="utf-8")
        (self.root / "reference.f5.txt").write_text("З+амок.", encoding="utf-8")
        with self.meta.open("w", encoding="utf-8", newline="") as out, self.raw.open("w", encoding="utf-8") as q:
            writer = csv.writer(out, delimiter="|")
            writer.writerow(["audio_file", "text"])
            for idx, text in [("001", "З+амок."), ("002", "Проверка.")]:
                audio = f"C:/original/f5/wavs/{idx}.wav"
                writer.writerow([audio, text])
                print(json.dumps(dict(audio=audio, text=text.replace("+", ""),
                                      ref_audio="C:/original/reference.wav")), file=q)
        (self.root / "val.jsonl").write_text(json.dumps(dict(id="003", audio="/old/val/wavs/003.wav")),
                                             encoding="utf-8")
        self.refresh()

    def refresh(self):
        hashes = {p.relative_to(self.root).as_posix(): t.sha(p) for p in self.root.rglob("*")
                  if p.is_file() and p.name != "manifest.json"}
        (self.root / "manifest.json").write_text(json.dumps(dict(files=hashes, train_ids=["001", "002"],
                                                                 validation_ids=["003"])), encoding="utf-8")

    def test_move_dataset_to_training_machine_and_plan(self):
        rows, qwen, split = t.dataset_rows(self.root)
        self.assertEqual(rows[0], (self.clip, "З+амок."))
        self.assertEqual(qwen[0]["text"], "Замок.")
        self.assertEqual({r["ref_audio"] for r in qwen}, {str(self.root / "reference.wav")})
        self.assertEqual((split["train"], split["validation"]), (2, 1))
        with patch.object(t, "LAB", self.root), patch.object(t, "gpu_check", return_value={"free_mib": 23500}), \
                patch.object(t, "train_f5") as fit, contextlib.redirect_stdout(io.StringIO()):
            t.main(["f5", "--dataset", str(self.root), "--run-id", "trial"])
            fit.assert_not_called()
            self.assertFalse((self.root / "runs").exists())

    def test_misaligned_reference_text_is_rejected(self):
        (self.root / "reference.f5.txt").write_text("Зам+ок.", encoding="utf-8")
        self.refresh()
        with self.assertRaisesRegex(ValueError, "Reference transcript"):
            t.dataset_rows(self.root)

    def test_validation_copy_and_reference_leakage(self):
        shutil.copyfile(self.clip.with_name("002.wav"), self.holdout)
        self.refresh()
        with self.assertRaisesRegex(ValueError, "leakage"):
            t.dataset_rows(self.root)
        shutil.copyfile(self.clip, self.holdout)
        self.refresh()
        with self.assertRaisesRegex(ValueError, "Reference leaks"):
            t.dataset_rows(self.root)

    def test_changed_files_and_unpaired_transcripts_fail_closed(self):
        items = t.jsonl(self.raw)
        items[1]["text"] = "Wrong."
        self.raw.write_text("\n".join(map(json.dumps, items)), encoding="utf-8")
        with self.assertRaisesRegex(ValueError, "hash"):
            t.dataset_rows(self.root)
        self.refresh()
        with self.assertRaisesRegex(ValueError, "transcripts differ"):
            t.dataset_rows(self.root)

    def test_reject_accidental_new_reference(self):
        self.raw.write_text(self.raw.read_text().replace("reference.wav", "002.wav"))
        self.refresh()
        with self.assertRaises(ValueError):
            t.dataset_rows(self.root)

    def test_gpu_selection_no_gpu_and_precision_checks(self):
        smi = "0, Laptop, GPU-A, 8192, 7200\n1, Desktop, GPU-B, 24576, 23000"
        self.assertEqual(t.select_gpu(smi, None)["index"], 1)
        self.assertEqual(t.select_gpu(smi, "0")["index"], 0)
        self.assertEqual(t.select_gpu(smi, "GPU-A")["index"], 0)
        with self.assertRaisesRegex(ValueError, "ask the owner"):
            t.select_gpu(smi, "")
        with patch.object(t.subprocess, "check_output", side_effect=FileNotFoundError):
            with self.assertRaisesRegex(ValueError, "ask the owner"):
                t.gpu_check("qwen")
        with patch.dict(os.environ, {"CUDA_VISIBLE_DEVICES": "0"}), \
                patch.object(t.subprocess, "check_output", side_effect=[smi, '{"precision":"fp16"}']):
            with self.assertRaisesRegex(ValueError, "bf16"):
                t.gpu_check("qwen")

    def test_f5_schedule_uses_real_update_count_and_custom_vocabulary(self):
        plan = t.schedule("f5", 23000, 285)
        self.assertEqual(plan["lr"], 1e-5)
        self.assertEqual((plan["batch"], plan["epochs"], plan["updates"]), (4, 30, 72))
        args = t.f5_command(self.root, self.clip, plan)
        self.assertEqual(args[args.index("--save_per_updates") + 1], "360")
        self.assertEqual(args[args.index("--tokenizer") + 1], "custom")
        self.assertIn("--finetune", args)
        self.assertIn(str(self.clip), args)
        self.assertLess(plan["warmup"], plan["updates"] * plan["epochs"])
        with self.assertRaises(ValueError):
            t.schedule("f5", 8000, 100, save_every=20)

    def test_f5_lr_reaches_manifest_and_trainer(self):
        for lr in ("7e-6", "1.25e-5"):
            output = io.StringIO()
            with self.subTest(lr=lr), patch.object(t, "LAB", self.root), \
                    patch.object(t, "gpu_check", return_value={"free_mib": 32000}), \
                    patch.object(t, "dataset_rows", return_value=([None] * 277, [], {"train": 277})), \
                    contextlib.redirect_stdout(output):
                t.main(["f5", "--dataset", str(self.root), "--run-id", "trial", "--epochs", "20",
                        "--batch", "8", "--save-every", "10", "--f5-lr", lr])
                manifest, _ = json.JSONDecoder().raw_decode(output.getvalue())
                plan = manifest["plan"]
                self.assertEqual(plan, dict(batch=8, epochs=20, lr=float(lr), save_every=10,
                                            updates=35, warmup=35))
                args = t.f5_command(self.root, self.clip, plan)
                self.assertEqual(float(args[args.index("--learning_rate") + 1]), float(lr))
                self.assertEqual(args[args.index("--save_per_updates") + 1], "350")

    def test_invalid_f5_lr_rejected_before_hardware_probe(self):
        with patch.object(t, "gpu_check") as probe:
            for track, lr in [("f5", "0"), ("f5", "-1"), ("f5", "inf"), ("f5", "nan"),
                              ("qwen", "7e-6")]:
                with self.subTest(track=track, lr=lr), self.assertRaisesRegex(ValueError, "--f5-lr"):
                    t.main([track, "--dataset", str(self.root), "--run-id", "trial", "--f5-lr", lr])
            probe.assert_not_called()

    def test_qwen_uses_pinned_local_snapshots_and_speaker(self):
        plan = t.schedule("qwen", 15500, 300)
        self.assertEqual(plan["lr"], 2e-5)
        self.assertEqual(plan["batch"], 1)
        self.assertEqual(t.schedule("qwen", 23900, 300)["batch"], 2)
        snapshots = {t.QWEN_TOKENIZER: "/cache/tokenizer", t.QWEN_BASE: "/cache/base"}
        prep, fit = t.qwen_commands(self.root, snapshots, plan)
        self.assertIn("/cache/tokenizer", prep)
        self.assertIn("/cache/base", fit)
        self.assertIn("--speaker_name", fit)
        self.assertIn("igor", fit)
        self.assertEqual(prep[prep.index("--output_jsonl") + 1], fit[fit.index("--train_jsonl") + 1])
        self.assertEqual(fit[fit.index("--num_epochs") + 1], "5")
