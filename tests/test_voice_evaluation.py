"""Synthetic fixtures only. No model downloads, GPU, voice recordings or listeners."""
import copy
import importlib.util
import math
import os
from pathlib import Path
import struct
import sys
import tempfile
from types import SimpleNamespace
import unittest
from unittest.mock import Mock, patch
import wave

from voice_lab import evaluation as ev


def tone(path, period, rate=48000):
    with wave.open(str(path), "wb") as stream:
        stream.setparams((1, 2, rate, 0, "NONE", ""))
        stream.writeframes(b"".join(struct.pack("<h", int(math.sin(i / period) * 7000))
                                    for i in range(rate // 10)))


class Evaluation(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        self.pack = {f"T{i:02}": {"id": f"T{i:02}", "text": f"Пример {i}", "spoken": f"Выберите з+амок {i}",
                                 "source": "fixture", "homograph": str(int(i == 1))}
                     for i in range(1, 16)}
        ev.write_table(self.root / "test.tsv", list(self.pack.values()))
        self.items, self.metrics, self.ratings = {}, {}, {}
        self.votes = {tag: (1, 1) for tag in self.pack}
        for seed in (2, 4):
            for tag in self.pack:
                key = f"samples/f5-010/seed-{seed}/{tag}.wav"
                self.items[key] = {"id": tag, "checkpoint": "f5-010", "seed": f"seed-{seed}", "verified": True,
                                   "meta": {"engine": "f5", "run_id": "test", "chunk_index": len(self.items)+1,
                                            "elapsed_sec": .05, "duration_sec": .1, "gpu_name": "fixture",
                                            "dtype": "torch.bfloat16", "device": "cuda:0", "total_vram_mib": 8188,
                                            "peak_vram_mib": 4096}}
                self.metrics[key] = {"edits": 0, "words": 3, "sim": .7, "duration_sec": .1}
                self.ratings[key] = {**dict.fromkeys(ev.FLAGS, 0), "timbre": 4, "verdict": "keep", "heard_by": "fixture"}

    def assess(self, laptop=True):
        return ev.evaluate(self.pack, self.items, self.ratings, self.metrics, self.votes, laptop)

    def test_metrics_and_micro_average(self):
        self.assertEqual(ev.word_errors("Ёжик, з+амок!", "ежик замок"), (0, 2))
        self.assertEqual(ev.word_errors("один два три", "один четыре два"), (2, 3))
        self.assertEqual(ev.word_errors("один два", ""), (2, 2))
        self.assertEqual(ev.pooled([{"words": 19, "edits": 0}, {"words": 1, "edits": 1}]), .05)
        self.assertAlmostEqual(ev.cosine([1., 1.], [2., 2.]), 1)
        self.assertAlmostEqual(ev.cosine([1., 0.], [0., 1.]), 0)
        with self.assertRaises(ValueError):
            ev.cosine([0., 0.], [1., 1.])

    def test_numeric_spelling_latin_insertion_and_probes(self):
        spoken = "Из двухсот сорока пяти осталось десять."
        written = "Из 245 осталось 10."
        self.assertEqual(ev.word_errors(spoken, written, written), (0, 6))
        self.assertGreater(ev.word_errors(spoken, "Из 245 осталось 11", written)[0], 0)
        self.assertEqual(ev.word_errors("Уж+е supervised learning", "уже supervised learning"), (0, 3))
        for tag in ("T13", "T14", "T15"):
            self.pack[tag]["source"] = "Новая контрольная реплика"
        result = self.assess()
        self.assertEqual(result["status"], "PASS")
        self.assertEqual(result["by_origin"]["scripts"]["lines"], 12)
        self.assertEqual(result["by_origin"]["probes"]["lines"], 3)
        self.pack["T12"]["source"] = "probe"
        self.assertEqual(self.assess()["status"], "PENDING")

    def test_no_evidence_cannot_be_accepted(self):
        summary = ev.report(self.root, *ev.inputs(self.root))
        self.assertFalse(summary["checkpoints"])
        self.assertEqual(summary["best"], [])
        self.assertIn("PENDING", (self.root / "report.md").read_text(encoding="utf-8"))
        self.assertEqual(self.assess(laptop=False)["status"], "PENDING")
        for missing in (self.metrics, self.votes, self.ratings):
            backup = copy.deepcopy(missing)
            missing.clear()
            self.assertEqual(self.assess()["status"], "PENDING")
            missing.update(backup)
        self.pack["T15"]["source"] = "PENDING"
        self.assertEqual(self.assess()["status"], "PENDING")

    def test_diagnostic_take_blocks_selection(self):
        item = next(iter(self.items.values()))
        for flag in ({"mastering_failed": True}, {"lufs": -16.65}, {"true_peak_dbtp": -.9}):
            with self.subTest(**flag), patch.dict(item["meta"], flag):
                result = self.assess()
                self.assertFalse(result["checks"]["mastering"])
                self.assertEqual(result["status"], "FAIL")

    def test_wer_and_blind_boundaries(self):
        for tag in ("T01", "T02", "T03"):
            self.votes[tag] = (0, 1)
        for row in self.metrics.values():
            row["edits"], row["words"] = 1, 20
        self.assertEqual(self.assess()["status"], "PASS")
        self.votes["T04"] = (0, 1)
        self.assertIs(self.assess()["checks"]["blind"], False)
        next(iter(self.metrics.values()))["edits"] = 2
        self.assertIs(self.assess()["checks"]["wer"], False)

    def test_all_takes_reviewed_and_ranked_ear_first(self):
        key = next(iter(self.ratings))
        for flag in ("stress_errors", "artifacts", "melody_copy", "unstable"):
            self.ratings[key][flag] = 1
            self.assertEqual(self.assess()["status"], "FAIL", flag)
            self.ratings[key][flag] = 0
        self.ratings[key]["verdict"] = "reject"
        self.metrics[key]["sim"] = 1.0
        self.assertEqual(ev.rank(self.items, self.ratings, self.metrics)[-1], key)
        del self.ratings[key]
        self.assertEqual(self.assess()["status"], "PENDING")
        self.assertEqual(ev.rank(self.items, self.ratings, self.metrics), [])

    def test_separate_runs_not_consecutive_and_laptop_constraints(self):
        first = next(iter(self.items.values()))["meta"]
        for field, invalid in {"elapsed_sec": 3, "dtype": "float32", "device": "cpu",
                               "peak_vram_mib": 8200}.items():
            old = first[field]
            first[field] = invalid
            self.assertNotEqual(self.assess()["status"], "PASS", field)
            first[field] = old
        for item in self.items.values():
            item["meta"]["run_id"] = item["seed"]
        self.assertEqual(self.assess()["consecutive"], 15)
        self.assertEqual(self.assess()["status"], "PENDING")

    def test_incomplete_or_duplicate_seed_refused(self):
        cp = self.root / "samples/f5-010"
        (cp / "seed-1").mkdir(parents=True)
        for extra in (None, "seed-01", "seed-2"):
            if extra:
                (cp / extra).mkdir()
            with self.assertRaises(ValueError):
                ev.inputs(self.root)

    @unittest.skipUnless(importlib.util.find_spec("soundfile") and importlib.util.find_spec("scipy"),
                         "Install evaluation-requirements.txt for control segmentation")
    def test_control_split_requires_exact_count_review_and_intact_source(self):
        import numpy as np
        import soundfile as sf

        control = self.root / "control.wav"
        silence = np.zeros(48000)
        x = np.arange(12000) / 24000
        segments = [silence]
        for i in range(15):
            segments.extend([.2 * np.sin(2 * np.pi * (220 + i * 10) * x), silence])
        sf.write(control, np.concatenate(segments[:-2]), 24000)
        with self.assertRaisesRegex(ValueError, "found 14"):
            ev.split_control(self.root)
        real = self.root / "real"
        self.assertFalse(real.exists())
        sf.write(control, np.concatenate(segments), 24000)
        original = ev.digest(control)
        ev.split_control(self.root)
        self.assertEqual(ev.digest(control), original)
        self.assertEqual(sorted(p.stem for p in real.glob("*.wav")), list(self.pack))
        with self.assertRaisesRegex(ValueError, "completed review"):
            ev.real_hashes(self.root, self.pack)
        path = real / "review.tsv"
        rows = ev.read_table(path, "id")
        for row in rows.values():
            row.update(heard_by="fixture", decision="accept", note="fixture")
        path.unlink()
        ev.write_table(path, list(rows.values()))
        self.assertEqual(len(ev.real_hashes(self.root, self.pack)), 15)
        with self.assertRaisesRegex(ValueError, "already exists"):
            ev.split_control(self.root)
        tone(control, 5)
        with self.assertRaisesRegex(ValueError, "Original control"):
            ev.real_hashes(self.root, self.pack)

    @unittest.skipUnless(importlib.util.find_spec("scipy"), "Install evaluation-requirements.txt for WAV integration")
    def test_blind_packets_scoring_and_stale_reviews(self):
        for i, (key, item) in enumerate(self.items.items()):
            path = self.root / key
            path.parent.mkdir(parents=True, exist_ok=True)
            tone(path, 5 + i)
            ev.write_json(path.with_suffix(".json"), dict(item["meta"], id=item["id"],
                          seed=int(item["seed"][5:]), checkpoint=item["checkpoint"], wav_sha256=ev.digest(path)))
        args = ev.inputs(self.root)
        ev.prepare(self.root, *args)
        self.assertFalse((self.root / "blind").exists())
        (self.root / "real").mkdir()
        for i, tag in enumerate(self.pack):
            tone(self.root / "real" / f"{tag}.wav", 6 + i, rate=24000)
        ev.prepare(self.root, *args)
        packet = self.root / "blind"
        self.assertEqual(len(list(packet.glob("*.wav"))), 30)
        with self.assertRaises(ValueError):
            ev.prepare(self.root, *args)
        ear, ballot = self.root / "ear.tsv", packet / "listen.tsv"
        for path, key in [(ear, "sample"), (ballot, "pair")]:
            rows = ev.read_table(path, key)
            for name, row in rows.items():
                if path == ballot:
                    self.assertNotIn("sample", row)
                    row.update(A=1, B=1, heard_by="fixture")
                else:
                    row.update(self.ratings[name])
            path.unlink()
            ev.write_table(path, list(rows.values()))
        with self.assertRaises(ValueError):
            ev.report(self.root, *args, laptop=True, select="f5-010")
        asr = self.root / "models"
        asr.mkdir()
        for name in ("model.bin", "config.json", "tokenizer.json", "preprocessor_config.json", "vocabulary.json", "speaker.onnx"):
            (asr / name).touch()
        ref = self.root / "fixed.wav"
        tone(ref, 30, rate=24000)
        first_meta = next(iter(args[1].values()))["meta"]
        first_meta["reference_sha256"] = "different"
        with self.assertRaisesRegex(ValueError, "training reference"):
            ev.score(self.root, *args, asr, asr / "speaker.onnx", ref)
        first_meta.update(reference_id="055", base_reference_sha256="wrong")
        with self.assertRaisesRegex(ValueError, "fixed training reference"):
            ev.score(self.root, *args, asr, asr / "speaker.onnx", ref)
        first_meta["base_reference_sha256"] = ev.digest(ref)
        with patch("voice_lab.inference.f5_reference", return_value=(None, None, {"reference_sha256": "other"})):
            with self.assertRaisesRegex(ValueError, "unverified alternate"):
                ev.score(self.root, *args, asr, asr / "speaker.onnx", ref)
        first_meta.pop("reference_id")
        first_meta.pop("base_reference_sha256")
        first_meta["reference_sha256"] = ev.digest(ref)
        whisper, sherpa = Mock(), Mock()
        transcript = lambda path, **_: ([SimpleNamespace(text=self.pack[Path(path).stem]["spoken"])], None)
        whisper.WhisperModel.return_value.transcribe.side_effect = transcript
        sherpa.SpeakerEmbeddingExtractor.return_value.compute.return_value = [1., 0.]
        with patch.dict(sys.modules, {"faster_whisper": whisper, "sherpa_onnx": sherpa}), patch.dict(os.environ):
            ev.score(self.root, *args, asr, asr / "speaker.onnx", ref)
        whisper.WhisperModel.assert_called_once_with(str(asr), device="cpu", compute_type="int8", local_files_only=True)
        result = ev.report(self.root, *args, laptop=True, select="f5-010")
        self.assertEqual(result["checkpoints"]["f5-010"]["status"], "PASS")
        self.assertEqual(len(result["best"]), 5)
        self.assertEqual(len(result["worst"]), 5)
        self.assertTrue(set(result["best"]).isdisjoint(result["worst"]))
        tone(packet / "P0001-A.wav", 9)
        with self.assertRaisesRegex(ValueError, "Blind clip"):
            ev.report(self.root, *args)
        tone(self.root / next(iter(self.items)), 8)
        with self.assertRaisesRegex(ValueError, "hash mismatch"):
            ev.report(self.root, *ev.inputs(self.root))


if __name__ == "__main__":
    unittest.main()
