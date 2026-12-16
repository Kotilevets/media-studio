"""Synthetic PCM only. No model loads, microphones, GPU, personal data or network."""
import csv
import json
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

import numpy as np
import soundfile as sf

from voice_lab import dataset as ds


class Models:
    def __init__(self):
        self.utterances = iter(("У нас замок.", "Мы идем домой.", "Мы идём домой."))

    def transcribe(self, clip):
        return next(self.utterances)

    def stress(self, text):
        return text.replace("домой", "дом+ой")


def original(path, durations=(10.2, 2.4), *, rate=48000, clipped=False, subtype="PCM_24"):
    zero = np.zeros(rate)
    parts = [zero]
    for index, seconds in enumerate(durations):
        sine = 0.1 * np.sin(2 * np.pi * (220 + index * 13) * np.arange(round(seconds * rate)) / rate)
        if clipped:
            sine[256:260] = 1
        parts.extend((sine, zero))
    mono = np.concatenate(parts)
    sf.write(path, np.stack((mono, mono * 0.8), axis=1), rate, subtype=subtype)


class DatasetTests(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name)
        (self.root / "incoming").mkdir()
        (self.root / "recording").mkdir()
        self.file = self.root / "incoming" / "session.wav"
        self.script = self.root / "recording" / "recording.tsv"
        self.script.write_text("id\tcategory\ttext\n001\tneutral\tУ нас з+амок.\n"
                               "002\tneutral\tМы идём домой.\n", encoding="utf-8")

    def draft(self, **kw):
        original(self.file, **kw)
        return ds.draft(self.root, "v001", self.file, model_factory=Models)

    def approve(self, folder):
        rows = ds.read_table(folder / "review.tsv", ds.FIELDS)
        for row in rows:
            row.update(line=row["hint"], decision="reference" if row["hint"] == "001" else "accept",
                       heard_by="fixture", proofread="yes", qc="clean")
        ds.table(folder / "review.tsv", ds.FIELDS, rows)
        return rows

    def test_session_can_keep_control_and_pilot_out_of_training(self):
        original(self.file)
        path = self.root / "sessions" / "02" / "sources.json"
        path.parent.mkdir(parents=True)
        key = ds.digest(self.file)
        ds.write_json(path, {"originals": [
            {"sha256": key, "training_eligible": True},
            {"sha256": "b" * 64, "training_eligible": False},
            {"sha256": "c" * 64, "training_eligible": False},
        ]})
        self.assertEqual(ds.archive(self.root, self.file)["sha256"], key)
        for excluded in ("b" * 64, "c" * 64):
            with self.assertRaisesRegex(ValueError, "excluded from training"):
                ds.check_provenance(self.root, excluded)

    def test_known_lossy_source_blocked_at_intake_and_before_export(self):
        draft = self.draft()
        self.approve(draft)
        path = self.root / "sessions" / "01" / "sources.json"
        path.parent.mkdir(parents=True)
        ds.write_json(path, {"training_eligible": False, "originals": [{"sha256": ds.digest(self.file)}]})
        renamed = self.file.rename(self.file.with_name("new.wav"))
        with self.assertRaisesRegex(ValueError, "excluded from training"):
            ds.archive(self.root, renamed)
        with self.assertRaisesRegex(ValueError, "excluded from training"):
            ds.finalize(self.root, "v001")
        original(renamed, durations=(3.1,))
        self.assertEqual(ds.archive(self.root, renamed)["sha256"], ds.digest(renamed))

    def test_partial_release_only_for_explicitly_rejected_ids(self):
        self.script.write_text(self.script.read_text(encoding="utf-8") +
                               "003\tneutral\tСегодня идёт дождь.\n", encoding="utf-8")
        folder = self.draft(durations=(10.2, 2.4, 3.2))
        rows = self.approve(folder)
        rows[-1].update(decision="reject", line="003", qc="stumble", note="false start")
        ds.table(folder / "review.tsv", ds.FIELDS, rows)
        with self.assertRaisesRegex(ValueError, "No approved take"):
            ds.finalize(self.root, "v001")
        for invalid in (["002"], ["003", "003"], ["002", "003"]):
            with self.assertRaisesRegex(ValueError, "Deferred IDs"):
                ds.finalize(self.root, "v001", defer=invalid)
        dst = ds.finalize(self.root, "v001", defer=["003"])
        data = json.loads((dst / "manifest.json").read_text(encoding="utf-8"))
        self.assertEqual(data["deferred_ids"], ["003"])
        self.assertEqual(data["train_ids"] + data["validation_ids"], ["001", "002"])

    def test_audio_review_and_exports(self):
        folder = self.draft()
        with self.assertRaisesRegex(ValueError, "listen"):
            ds.finalize(self.root, "v001")
        self.assertFalse((self.root / "datasets" / "v001").exists())
        self.assertEqual(next((self.root / "raw").iterdir()).read_bytes(), self.file.read_bytes())
        self.approve(folder)
        dest = ds.finalize(self.root, "v001")
        audio, rate = sf.read(dest / "reference.wav")
        self.assertEqual(rate, 24000)
        self.assertEqual(audio.ndim, 1)
        self.assertAlmostEqual(len(audio) / rate, 10.7, places=2)
        self.assertAlmostEqual(20 * np.log10(abs(audio).max()), -3, places=3)
        self.assertTrue(np.all(audio[:5500] == 0))
        self.assertTrue(np.all(audio[-5500:] == 0))
        train = json.loads((dest / "qwen/train_raw.jsonl").read_text(encoding="utf-8"))
        val = json.loads((dest / "val.jsonl").read_text(encoding="utf-8"))
        self.assertEqual(train, dict(text="У нас замок.", audio=str(dest / "f5/wavs/001.wav"),
                                     ref_audio=str(dest / "reference.wav")))
        self.assertEqual(ds.digest(Path(train["ref_audio"])), ds.digest(Path(train["audio"])))
        self.assertEqual(val["text"], "Мы идём домой.")
        self.assertEqual(val["f5_text"], "Мы идём дом+ой.")
        self.assertTrue(Path(val["audio"]).exists())
        self.assertFalse((dest / "f5/wavs/002.wav").exists())
        with (dest / "f5/metadata.csv").open(encoding="utf-8", newline="") as stream:
            self.assertEqual(list(csv.reader(stream, delimiter="|")),
                             [["audio_file", "text"], [train["audio"], "У нас з+амок."]])
        manifest = json.loads((dest / "manifest.json").read_text(encoding="utf-8"))
        for name, expected in manifest["files"].items():
            self.assertEqual(ds.digest(dest / name), expected)
        with self.assertRaisesRegex(ValueError, "overwritten"):
            ds.finalize(self.root, "v001")
        # A new transcript revision must not mutate already approved files.
        revision = ds.draft(self.root, "v002", previous="v001")
        self.assertEqual((revision / "review.tsv").read_bytes(), (dest / "review.tsv").read_bytes())

    def test_malformed_or_lossy_sources_and_holdouts_rejected(self):
        for kwargs in ({"subtype": "ULAW"}, {"rate": 16000}, {"subtype": "PCM_U8"}):
            with self.subTest(kwargs=kwargs), self.assertRaisesRegex(ValueError, "original mono"):
                self.draft(**kwargs)
        original(self.root / "blind.wav")
        with self.assertRaisesRegex(ValueError, "incoming"):
            ds.draft(self.root, "v002", self.root / "blind.wav", model_factory=Models)
        with self.assertRaisesRegex(ValueError, "version"):
            ds.draft(self.root, "../datasets", self.file)

    def test_clipping_and_fragments_and_incomplete_review(self):
        folder = self.draft(durations=(10.2, 2.4, 0.45, 15.1), clipped=True)
        rows = self.approve(folder)
        self.assertIn("clipping", rows[0]["flags"])
        self.assertEqual(len(ds.audit(self.root, "v001")[0]["excluded"]), 2)
        with self.assertRaisesRegex(ValueError, "clipped"):
            ds.finalize(self.root, "v001")
        ds.table(folder / "review.tsv", ds.FIELDS, rows[:1])
        with self.assertRaisesRegex(ValueError, "every take"):
            ds.finalize(self.root, "v001")

    def test_review_checks_and_clip_integrity(self):
        folder = self.draft()
        rows = self.approve(folder)
        for edit in (dict(text="У нас зам+ок."), dict(heard_by=""), dict(proofread=""),
                     dict(text="У нас 1 з+амок."), dict(text="+У нас з+амок.|"), dict(qc="echo"),
                     dict(decision="reject", note="false start", qc="flub"), dict(decision="accept")):
            with self.subTest(edit=edit), self.assertRaises(ValueError):
                ds.table(folder / "review.tsv", ds.FIELDS, [dict(rows[0], **edit), rows[1]])
                ds.finalize(self.root, "v001")
        self.assertTrue(ds.correction_error("Мы идем дом+ой.", "Мы идём домой."))
        self.assertTrue(ds.correction_error("Зам+ок и з+амок.", "З+амок и зам+ок."))
        (folder / "clips/T00001.wav").write_bytes(b"edited")
        with self.assertRaisesRegex(ValueError, "checksum"):
            ds.finalize(self.root, "v001")

    def test_retake_version_inherits_reviews(self):
        folder = self.draft()
        rows = self.approve(folder)
        rows[1].update(decision="reject", qc="echo", note="audible reflection")
        ds.table(folder / "review.tsv", ds.FIELDS, rows)
        with self.assertRaisesRegex(ValueError, "002"):
            ds.finalize(self.root, "v001")
        original(self.file, durations=(4,))
        model = Models()
        model.transcribe = lambda clip: "Мы идём домой."
        second = ds.draft(self.root, "v002", self.file, previous="v001", model_factory=lambda: model)
        revised = ds.read_table(second / "review.tsv", ds.FIELDS)
        self.assertEqual(revised[:2], rows)
        revised[-1].update(decision="accept", line="002", heard_by="fixture", qc="clean", proofread="yes")
        ds.table(second / "review.tsv", ds.FIELDS, revised)
        with patch.object(ds, "ROOT", self.root):
            self.assertEqual(ds.main(["status", "v002"]), 0)
        self.assertTrue(ds.finalize(self.root, "v002").is_dir())
        self.assertEqual(len(list((self.root / "raw").iterdir())), 2)

    def test_split_strict_and_reproducible(self):
        ids = dict.fromkeys(f"{x:03d}" for x in range(1, 301))
        holdout = ds.split(ids, "023", 42)
        self.assertEqual(len(holdout), 15)
        self.assertNotIn("023", holdout)
        self.assertEqual(holdout, ds.split(dict.fromkeys(reversed(ids)), "023", 42))

    def test_silence_rejection_and_raw_integrity(self):
        folder = self.draft(durations=())
        manifest, accepted, errors = ds.audit(self.root, "v001")
        self.assertEqual(manifest["excluded"][0]["reason"], "no activity")
        self.assertFalse(accepted)
        self.assertTrue(errors)
        self.assertFalse(list((folder / "clips").iterdir()))
        next((self.root / "raw").iterdir()).write_bytes(b"edited")
        with self.assertRaisesRegex(ValueError, "checksum"):
            ds.finalize(self.root, "v001")


if __name__ == "__main__":
    unittest.main()
