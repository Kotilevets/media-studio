"""Synthetic test signals only. The integration checks run the local FFmpeg meter."""
import json
import math
from pathlib import Path
import re
import shutil
import subprocess
import tempfile
import unittest
from unittest.mock import patch

import numpy as np
import soundfile as sf

from voice_lab import mastering as m


def tone(seconds=1, sr=24000):
    time = np.arange(round(seconds * sr)) / sr
    return (0.03 * np.cos(2 * math.pi * 440 * time)).astype(np.float32)


class MasteringTests(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.output = Path(temp.name) / "slide.wav"

    def test_padding_trim_internal_pause_mixed_rates_and_gap(self):
        half = tone(.5)
        clip = np.pad(np.concatenate([half, np.zeros(6000), half]), (24000, 24000))
        combined, pad = m._assemble([(clip, 24000), (np.pad(tone(1, 44100), 44100), 44100)], 180)
        self.assertEqual(pad, 0)
        self.assertAlmostEqual(len(combined) / 48000, 0.045 + 1.25 + .180 + 1 + .045, places=4)
        self.assertFalse(combined[round(.56 * 48000):round(.78 * 48000)].any())
        self.assertFalse(combined[round(1.31 * 48000):round(1.46 * 48000)].any())

    def test_fades_and_invalid_input(self):
        source = np.full(48000, .1, dtype=np.float32)
        clip, _, _ = m._chunk(source, 48000)
        self.assertAlmostEqual(clip[0], 0)
        self.assertAlmostEqual(clip[-1], 0)
        self.assertAlmostEqual(clip[360], .05, places=3)
        self.assertAlmostEqual(clip[720], .1)
        self.assertTrue(np.all(source == .1))
        for invalid in [np.zeros(500), np.ones((100, 2)), np.array([1., np.nan]), np.array([])]:
            with self.assertRaises(ValueError):
                m.master([(invalid, 24000)], self.output)
        self.assertFalse(self.output.exists())

    def test_bracket_oscillating_meter_corrections(self):
        readings = [(-18.0, -6.0), (-17.15, -4.0), (-14.85, -2.85), (-16.02, -3.42)]
        peaks = []
        def fake_meter(path):
            peaks.append(max(abs(sf.read(path)[0])))
            return readings[len(peaks) - 1]
        with patch.object(m, "_measure", side_effect=fake_meter):
            stats = m.master([(tone(), 24000)], self.output)
        self.assertAlmostEqual(stats["lufs"], -16.02)
        self.assertLess(peaks[1], peaks[3])
        self.assertLess(peaks[3], peaks[2])

    def test_failed_level_check_does_not_replace_an_existing_file(self):
        self.output.write_bytes(b"existing")
        with patch.object(m, "_measure", return_value=(-17, -10)):
            with self.assertRaisesRegex(ValueError, "Mastering failed"):
                m.master([(tone(), 24000)], self.output)
        self.assertEqual(self.output.read_bytes(), b"existing")
        self.assertEqual(list(self.output.parent.iterdir()), [self.output])

    @unittest.skipUnless(shutil.which("ffmpeg"), "Requires FFmpeg")
    def test_very_short_and_long_mono_verified_by_independent_ebu_meter(self):
        long = tone(3.2)
        long[24000] = .92  # A high-crest transient requires peak control.
        for signal in [tone(.08), long]:
            with self.subTest(length=len(signal)):
                stats = m.master([(signal, 24000)], self.output)
                info = sf.info(self.output)
                self.assertEqual((info.channels, info.samplerate, info.subtype), (1, 48000, "PCM_24"))
                self.assertAlmostEqual(stats["duration_sec"], info.duration)
                self.assertAlmostEqual(info.duration, max(.5, len(signal) / 24000), places=4)
                self.assertIs(json.loads(json.dumps(stats))["limited"], signal is long)
                self.assertLessEqual(stats["true_peak_dbtp"], -1)
                self.assertLessEqual(abs(stats["lufs"] + 16), .2)
                check = subprocess.run(
                    ["ffmpeg", "-hide_banner", "-nostdin", "-i", str(self.output),
                     "-af", "ebur128=peak=true", "-f", "null", "-"],
                    check=True, timeout=30, capture_output=True,
                )
                summary = check.stderr.decode(errors="replace").split("Summary:")[-1]
                loudness = float(re.search(r"I:\s+(-?[0-9.]+) LUFS", summary)[1])
                peak = float(re.search(r"Peak:\s+(-?[0-9.]+) dBFS", summary)[1])
                self.assertAlmostEqual(loudness, -16, delta=.25)
                self.assertLessEqual(peak, -1.0)
