import contextlib
import csv
import hashlib
import json
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch, Mock
import wave

from voice_lab import evaluation, inference, spoken, worker


class Accent:
    def process_all(self, text, skip_regex):
        return text.replace("еще", "ещё").replace("студия", "ст+удия")

    def process_yo(self, text):
        return text.replace("еще", "ещё")


class MockSpeaker:
    engine = "f5"

    def render(self, row, seed, path, **meta):
        path.write_bytes(f"{row['id']}:{seed}".encode())
        inference.dump(path.with_suffix(".json"), {**meta, "id":row["id"], "seed":seed,
                                                    "wav_sha256":inference.sha(path)})


class SpeechTests(unittest.TestCase):
    def test_short_and_mixed_russian_f5_timing(self):
        greeting = "Здр+авствуйте!"
        self.assertLess(inference.f5_speed(greeting), .5)
        self.assertEqual(inference.f5_speed("Да."), 1.0)
        mixed = "Сравним два режима обучения — supervised learning и reinforcement learning."
        self.assertLess(inference.f5_speed(mixed, "extended"), .7)
        self.assertEqual(inference.f5_speed(mixed), .9)

    def test_slide_export_requires_the_auditioned_model(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            cp = root / "epoch-005.safetensors"
            cp.write_bytes(b"auditioned")
            state = {"track": "f5", "reference": {"reference.wav": "ref", "reference.f5.txt": "script"}}
            meta = {"weights_sha256": inference.sha(cp), "reference_sha256": "ref", "ref_text_sha256": "script"}
            sample = {"meta": meta, "checkpoint": "best"}
            verdict = {"status": "PASS", "engine": "f5", "samples": 1}
            inference.dump(root / "report.json", dict(selected="best", laptop_attested=True,
                           batch="ok", checkpoints={"best": verdict}))
            with patch.object(evaluation, "inputs", return_value=({}, {"take": sample}, "ok")):
                # Legacy sidecars omit f5_steps and reference_id.
                inference.verify_selection(root, "best", cp, state)
                with self.assertRaisesRegex(ValueError, "audition"):
                    inference.verify_selection(root, "best", cp, state, timing="extended")
                with self.assertRaisesRegex(ValueError, "passing checkpoint"):
                    inference.verify_selection(root, "other", cp, state)
                with self.assertRaisesRegex(ValueError, "audition"):
                    inference.verify_selection(root, "best", cp, state, steps=48)
                with patch.dict(meta, ref_text_sha256="changed"), self.assertRaisesRegex(ValueError, "audition"):
                    inference.verify_selection(root, "best", cp, state)
                alternate = dict(reference_id="051", reference_sha256="other", ref_text_sha256="transcript",
                                 base_reference_sha256="ref", base_ref_text_sha256="script")
                with patch.dict(meta, **alternate, f5_steps=64, f5_timing="extended"):
                    params = dict(timing="extended", steps=64, alternate=alternate)
                    inference.verify_selection(root, "best", cp, state, **params)
                    with self.assertRaisesRegex(ValueError, "audition"):
                        inference.verify_selection(root, "best", cp, state, timing="extended", steps=64)
                    for field in [*alternate, "f5_steps", "f5_timing"]:
                        with self.subTest(field=field), patch.dict(meta, {field: "changed"}), \
                                self.assertRaisesRegex(ValueError, "audition"):
                            inference.verify_selection(root, "best", cp, state, **params)
                cp.write_bytes(b"changed")
                with self.assertRaisesRegex(ValueError, "audition"):
                    inference.verify_selection(root, "best", cp, state)

    def test_solver_step_count_reaches_f5(self):
        speaker = inference.Narrator.__new__(inference.Narrator)
        speaker.engine, speaker.timing, speaker.settings = "f5", "extended", {}
        speaker.torch, speaker.net = Mock(), Mock()
        speaker.torch.inference_mode.side_effect = contextlib.nullcontext
        speaker.net.infer.return_value = ([.2], 24000, None)
        speaker.ref, speaker.ref_text = "reference.wav", "Прим+ер."
        for n in (32, 48, 64):
            speaker.set_steps(n)
            speaker.utterance("Прив+ет!", 17)
            self.assertEqual(speaker.settings["f5_steps"], n)
            self.assertEqual(speaker.net.infer.call_args.kwargs["nfe_step"], n)
        for invalid in [0, -1, 24, 32.0, "48"]:
            with self.assertRaises(ValueError):
                speaker.set_steps(invalid)

    def test_trial_and_export_keep_the_same_f5_settings(self):
        state = dict(track="f5", status="trained", checkpoints=["epoch-005.safetensors"],
                     reference={"reference.wav": "fixed", "reference.f5.txt": "fixed-text"})
        alternate = dict(reference_id="007", reference_sha256="trial", ref_text_sha256="trial-text",
                         base_reference_sha256="fixed", base_ref_text_sha256="fixed-text")
        flags = ["--engine", "f5", "--run", "trial", "--f5-steps", "48", "--f5-timing", "extended",
                 "--reference-id", "007"]
        stop = RuntimeError("reached generation")
        with tempfile.TemporaryDirectory() as tmp, patch.object(inference, "LAB", Path(tmp)), \
                patch.object(inference, "pack", return_value=[]), patch.object(inference, "accent_model"), \
                patch.object(inference, "plan", return_value=[]), patch.object(inference, "Narrator") as speaker, \
                patch.object(inference, "verify_reference", return_value=alternate) as verify, \
                patch.object(inference, "verify_selection") as selection, \
                patch.object(inference, "generate", side_effect=stop):
            root = Path(tmp)
            run = root / "runs/trial"
            run.mkdir(parents=True)
            inference.dump(run / "manifest.json", state)
            inference.dump(root / "slides.json", {"slides": []})
            speaker.return_value.settings = alternate.copy()
            for args in [["pack"], ["slides", "--job", "export", "--script", "slides.json"]]:
                with self.assertRaisesRegex(RuntimeError, "reached generation"):
                    inference.main(args + flags)
                verify.assert_called_with(root / "datasets/v001", state, reference_id="007")
                self.assertEqual(speaker.call_args.kwargs, dict(steps=48, reference_id="007", timing="extended"))
            self.assertEqual(selection.call_count, 1)
            self.assertEqual(selection.call_args.kwargs, dict(steps=48, alternate=alternate, timing="extended"))
            with self.assertRaisesRegex(ValueError, "F5 settings"):
                inference.main(["pack", "--engine", "qwen", "--run", "trial", "--f5-steps", "48"])
            speaker.return_value.settings["ref_text_sha256"] = "changed"
            with self.assertRaisesRegex(ValueError, "Reference changed"):
                inference.main(["pack"] + flags)

    def test_alternate_reference_verifies_take_split_and_stress(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            fixed = root / "reference.wav"
            script = root / "reference.f5.txt"
            script.write_text("Прим+ер.\n", encoding="utf-8")
            wav = root / "f5/wavs/007.wav"
            wav.parent.mkdir(parents=True)
            def pcm(path, frames):
                with wave.open(str(path), "wb") as w:
                    w.setparams((1, 3, 24000, 0, "NONE", ""))
                    w.writeframes(b"\x01\x02\x03" * frames)
            pcm(fixed, 240000)
            pcm(wav, 156000)
            metadata = root / "f5/metadata.csv"
            metadata.write_text("audio_file|text\nC:/data/f5/wavs/007.wav|З+амок.\n", encoding="utf-8")
            records = root / "transcripts.tsv"
            records.write_text("id\ttake\tsplit\taudio\ttext\tf5_text\n"
                               "007\tT004\ttrain\tf5/wavs/007.wav\tЗамок.\tЗ+амок.\n", encoding="utf-8")
            manifest = root / "manifest.json"
            def refresh():
                files = {f.relative_to(root).as_posix(): inference.sha(f) for f in (metadata, records, wav)}
                manifest.write_text(json.dumps(dict(train_ids=["007"], validation_ids=["002"], files=files,
                                         takes=[dict(take="T004", sha256=inference.sha(wav))])), encoding="utf-8")
            refresh()
            speaker = inference.Narrator.__new__(inference.Narrator)
            speaker.engine, speaker.settings = "f5", {}
            speaker.set_reference(root, "007")
            self.assertEqual((speaker.ref, speaker.ref_text), (wav, "З+амок."))
            self.assertEqual(speaker.settings["base_reference_sha256"], inference.sha(fixed))
            self.assertEqual(speaker.settings["ref_text_sha256"], hashlib.sha256("З+амок.".encode()).hexdigest())
            state = dict(track="f5", split={"fingerprint": "approved"},
                         reference={f.name: inference.sha(f) for f in (fixed, script)})
            with patch.object(inference, "dataset_rows", return_value=([], [], state["split"])):
                self.assertEqual(inference.verify_reference(root, state, reference_id="007"), speaker.settings)
            with patch.object(inference, "dataset_rows", return_value=([], [], {"fingerprint": "other"})), \
                    self.assertRaisesRegex(ValueError, "original training"):
                inference.verify_reference(root, state, reference_id="007")
            speaker.set_reference(root)
            self.assertNotIn("base_reference_sha256", speaker.settings)
            self.assertEqual((speaker.ref, speaker.ref_text), (fixed, "Прим+ер."))
            for unusable in ["002", "013", "7", "../007", "007.wav"]:
                with self.assertRaises(ValueError):
                    speaker.set_reference(root, unusable)
            bad_take = inference.read(manifest)
            bad_take["takes"][0]["sha256"] = "wrong"
            manifest.write_text(json.dumps(bad_take), encoding="utf-8")
            with self.assertRaisesRegex(ValueError, "approved take"):
                speaker.set_reference(root, "007")
            refresh()
            pcm(wav, 155999)
            with self.assertRaisesRegex(ValueError, "file hash"):
                speaker.set_reference(root, "007")
            refresh()
            with self.assertRaisesRegex(ValueError, "aligned"):
                speaker.set_reference(root, "007")
            records.write_text(records.read_text(encoding="utf-8").replace("З+амок", "Зам+ок"), encoding="utf-8")
            refresh()
            with self.assertRaisesRegex(ValueError, "training transcript"):
                speaker.set_reference(root, "007")

    def test_reference_must_match_training(self):
        with tempfile.TemporaryDirectory() as tmp:
            ref = Path(tmp)
            for name in ("reference.wav", "reference.f5.txt"):
                (ref / name).write_bytes(b"same reference")
            state = {"reference": {p.name: inference.sha(p) for p in ref.iterdir()}}
            inference.verify_reference(ref, state)
            (ref / "reference.f5.txt").write_bytes(b"different transcript")
            with self.assertRaisesRegex(ValueError, "hash"):
                inference.verify_reference(ref, state)
            with self.assertRaisesRegex(ValueError, "reference"):
                inference.verify_reference(ref, {})

    def test_reference_temp_files_cleaned_on_failure(self):
        prior = tempfile.tempdir
        with tempfile.TemporaryDirectory() as tmp, patch.object(inference, "LAB", Path(tmp)):
            def failing_run(argv):
                with tempfile.NamedTemporaryFile(delete=False) as copy:
                    self.assertTrue(Path(copy.name).is_relative_to(Path(tmp).resolve()))
                raise RuntimeError("interrupted")
            with patch.object(inference, "run_cli", failing_run), self.assertRaises(RuntimeError):
                inference.main(["pack"])
            self.assertEqual(list((Path(tmp) / "temp").iterdir()), [])
        self.assertEqual(tempfile.tempdir, prior)

    def test_worker_requires_unload_and_lease(self):
        with tempfile.TemporaryDirectory() as tmp, patch.dict(worker.os.environ, TMPDIR=tmp), \
                patch.object(worker, "build_opener") as opener, patch.object(worker.subprocess, "run") as run:
            response = opener.return_value.open.return_value.__enter__.return_value
            response.read.return_value = b'{"model_loaded":true}'
            with self.assertRaisesRegex(RuntimeError, "released"):
                worker.main(["pack"])
            run.assert_not_called()
            response.read.return_value = b'{"status":"unloaded","model_loaded":false}'
            run.return_value = Mock(returncode=0)
            self.assertEqual(worker.main(["slides"]), 0)
            self.assertEqual(run.call_args.args[0][:4], ["flock", "-w", "300", "/gpu-lock/heavy.lock"])

    def test_numeric_cases(self):
        self.assertEqual(spoken.plain("Из 245 публикаций"), "Из двухсот сорока пяти публикаций")
        self.assertEqual(spoken.plain("181 работа"), "сто восемьдесят одна работа")
        self.assertEqual(spoken.plain("65%"), "шестьдесят пять процентов")
        self.assertEqual(spoken.plain("21%"), "двадцать один процент")
        self.assertEqual(spoken.plain("07.12.2026"), "седьмого декабря две тысячи двадцать шестого года")
        self.assertEqual(spoken.plain("12,5%"), "двенадцать целых пять десятых процента")
        self.assertEqual(spoken.plain("API и DLP"), "эй пи ай и ди эл пи")
        self.assertEqual(spoken.plain("В 2026 г.", {"В 2026 г.":"В две тысячи двадцать шестом году"}),
                         "В две тысячи двадцать шестом году")
        with self.assertRaises(ValueError):
            spoken.plain("В 13:15")
        with self.assertRaises(ValueError):
            spoken.plain("В МГУ")

    def test_manual_stress(self):
        line = "З+амок и зам+ок, еще одно слово."
        self.assertEqual(spoken.spoken_text(line, "f5", Accent()), line.replace("еще","ещё"))
        with self.assertRaises(ValueError):
            spoken.plain("за+мок")
        with self.assertRaises(ValueError):
            spoken.plain("з+ам+ок")
        with self.assertRaises(ValueError):
            spoken.spoken_text("Замок открыт.", "qwen", Accent())
        self.assertEqual(spoken.spoken_text("Замок открыт.", "qwen", Accent(),
                         rephrased="Дверь открыта."), "Дверь открыта.")
        self.assertEqual(spoken.spoken_text("Уж+е готово.", "qwen", Accent(), evaluation=True), "Уже готово.")
        class Broken(Accent):
            def process_all(self, text, skip_regex):
                return text.replace("зам+ок","з+амок")
        with self.assertRaises(ValueError):
            spoken.spoken_text(line, "f5", Broken())

    def test_splits_naturally(self):
        words = "Начало. " + "слово " * 92 + "конец!"
        parts = spoken.chunks(words)
        self.assertEqual(" ".join(parts), words)
        self.assertEqual(parts[0], "Начало.")
        self.assertTrue(all(0 < len(s) <= 220 for s in parts))
        with self.assertRaises(ValueError):
            spoken.chunks("х"*221)

    def test_pack_and_sidecars(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            with (root/"test.tsv").open("w", encoding="utf-8", newline="") as src:
                writer = csv.writer(src, delimiter="\t")
                writer.writerow(["id","text","spoken","homograph"])
                for i in range(1,16):
                    writer.writerow([f"T{i:02}", "Уже готово.", "Уж+е готово.", int(i==1)])
            plan = inference.plan(inference.pack(root),"f5",Accent(),evaluation=True)
            out = root/"samples/f5.epoch-005"
            inference.generate(MockSpeaker(),plan,out,out.name,[17,43],True)
            _, samples, _ = evaluation.inputs(root)
            self.assertEqual(len(samples),30)
            self.assertEqual(sorted(m["meta"]["chunk_index"] for m in samples.values()),list(range(1,31)))
            self.assertTrue(all(m["verified"] for m in samples.values()))
            with self.assertRaises(FileExistsError):
                inference.generate(MockSpeaker(),plan,out,out.name,[17,43],True)

    def test_manual_take_selection(self):
        with tempfile.TemporaryDirectory() as tmp:
            out = Path(tmp)/"job"
            rows = inference.plan([{"id":"s1", "text":"Первый слайд."},
                                   {"id":"s2","text":"Сложный слайд.","hard":True}],"f5",Accent())
            inference.generate(MockSpeaker(),rows,out,"one",[11,99],False)
            self.assertFalse((out/"seed-99/s1.wav").exists())
            with self.assertRaises(ValueError):
                inference.select(out)
            (out/"choices.json").write_text('{"s1":11,"s2":99}',encoding="utf-8")
            inference.select(out)
            self.assertEqual((out/"slides/s2.wav").read_bytes(),b"s2:99")
            with self.assertRaises(ValueError):
                inference.safe_id("../private")
