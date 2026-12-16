import json
from pathlib import Path
import tempfile
import time
import unittest
from unittest import mock

from voice_lab import bridge, start_bridge


class BridgeTests(unittest.TestCase):
    def setUp(self):
        self.deadline = int(time.time() * 1000) + 60_000
        self.scene = {"id": "intro", "text": "Первая фраза.", "seed": 17}
        self.request = {"operation": "speak", "deadline": self.deadline,
                        "engine": "f5-v003", "scenes": [self.scene]}

    def test_strict_queue_schema(self):
        bridge.validate(self.request)
        bridge.validate({"operation": "align", "deadline": self.deadline})
        for invalid in [{"deadline": 0}, {"operation": "exec"}, {"engine": "custom"},
                        {"scenes": []}, {"scenes": [self.scene, self.scene]}, {"path": "job.wav"},
                        {"scenes": [{**self.scene, "id": "../intro"}]},
                        {"scenes": [{**self.scene, "seed": True}]},
                        {"scenes": [{**self.scene, "seed": 2**32}]}]:
            with self.subTest(invalid=invalid), self.assertRaises(ValueError):
                bridge.validate({**self.request, **invalid})

    def test_only_verified_checkpoint_can_run(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            run = root / "runs" / "igor-v003-low"
            run.mkdir(parents=True)
            manifest = {"status": "trained", "track": "f5", "run_id": run.name,
                        "checkpoints": ["epoch-020.safetensors"]}
            (run / "manifest.json").write_text(json.dumps(manifest), encoding="utf-8")
            with mock.patch.object(bridge.v, "LAB", root), \
                    mock.patch.object(bridge.v, "verify_reference") as check_ref, \
                    mock.patch.object(bridge.v, "verify_selection", side_effect=ValueError("not selected")) as check, \
                    mock.patch.object(bridge.v, "Narrator") as speaker:
                with self.assertRaisesRegex(ValueError, "not selected"):
                    bridge.speak(root, self.request)
                check_ref.assert_called_once_with(root / "datasets" / "v002", manifest)
                check.assert_called_once_with(root / "evaluation-v003", "igor-v003-low.epoch-020",
                                              run / "models" / "epoch-020.safetensors", manifest,
                                              timing="extended", steps=32)
                speaker.assert_not_called()

    def test_align_uses_only_local_job_wav(self):
        with tempfile.TemporaryDirectory() as tmp, mock.patch("voice_lab.align_words.align") as align:
            root = Path(tmp)
            (root / "active.json").write_text(json.dumps({"operation": "align", "deadline": self.deadline}),
                                              encoding="utf-8")
            audio = root / "input.wav"
            audio.write_bytes(b"RIFF....WAVE")
            align.return_value = [{"text": "тест", "start_sec": 0, "end_sec": 1}]
            bridge.execute(root)
            align.assert_called_once_with(audio)
            self.assertEqual(json.loads((root / "result.tmp").read_text(encoding="utf-8"))["words"], align.return_value)

    @mock.patch("voice_lab.start_bridge.subprocess.check_output")
    def test_launcher_uses_studio_image_shared_lock_and_no_network(self, inspect):
        inspect.return_value = "sha256:image project_gpu-lock"
        cmd = start_bridge.command(Path("/src"), Path("/private/lab"), False)
        self.assertIn("project_gpu-lock:/gpu-lock", cmd)
        self.assertIn("sha256:image", cmd)
        self.assertEqual(cmd[cmd.index("--network") + 1], "none")
        self.assertEqual(cmd[cmd.index("--pull") + 1], "never")
        self.assertIn("V2_NO_CLOUD=1", cmd)
        self.assertIn("HF_HUB_OFFLINE=1", cmd)
        self.assertNotIn("--gpus", start_bridge.command(Path("/src"), Path("/private/lab"), True))
        inspect.return_value = "sha256:image"
        with self.assertRaises(RuntimeError):
            start_bridge.command(Path("/src"), Path("/private/lab"), False)


if __name__ == "__main__":
    unittest.main()
