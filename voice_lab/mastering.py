"""Assemble mono narration and verify loudness on the actual PCM24 deliverable."""
from __future__ import annotations

import json
import math
import os
from pathlib import Path
import re
import subprocess
import tempfile

import numpy as np
from scipy.ndimage import maximum_filter1d, uniform_filter1d
from scipy.signal import resample_poly
import soundfile as sf


RATE = 48000
TARGET = -16.0
TOLERANCE = 0.2
CEILING = -1.0
FADE = 15 * RATE // 1000


def _chunk(samples, sr):
    samples = np.asarray(samples, dtype=np.float32)
    if samples.ndim != 1 or samples.size < 2 or not np.isfinite(samples).all():
        raise ValueError("Expected finite, one-dimensional mono audio")
    if not isinstance(sr, (int, np.integer)) or not 8000 <= sr <= 192000:
        raise ValueError("Invalid sample rate")
    peak = float(np.max(np.abs(samples)))
    if peak < 1e-8:
        raise ValueError("A narration chunk is silent")
    # Remove only quiet edges. Leave low consonants, breaths and pauses in place.
    active = np.flatnonzero(np.abs(samples) >= peak * 0.001)
    pad = round(sr * 0.045)
    start = max(0, int(active[0]) - pad)
    end = min(len(samples), int(active[-1]) + 1 + pad)
    audio = samples[start:end].copy()
    if sr != RATE:
        divisor = math.gcd(RATE, sr)
        audio = resample_poly(audio, RATE // divisor, sr // divisor)
    n = min(FADE, len(audio) // 2)
    if n < 2:
        raise ValueError("Audio too short for fades")
    ramp = 0.5 - 0.5 * np.cos(np.linspace(0, math.pi, n))
    audio[:n] *= ramp
    audio[-n:] *= ramp[::-1]
    return audio, round((active[0] - start) * RATE / sr), round((end - active[-1] - 1) * RATE / sr)


def _assemble(chunks, gap_ms):
    if not chunks or not math.isfinite(gap_ms) or gap_ms < 0:
        raise ValueError("Expected narration chunks and a nonnegative gap")
    pieces = []
    gap = round(RATE * gap_ms / 1000)
    prior_tail = 0
    for samples, sr in chunks:
        clip, lead, tail = _chunk(samples, sr)
        if pieces:
            # Count the preserved margins as part of the requested pause.
            pieces.append(np.zeros(max(0, gap - prior_tail - lead), dtype=np.float32))
        pieces.append(clip)
        prior_tail = tail
    audio = np.concatenate(pieces)
    # R128 integrated loudness needs at least one 400 ms block. Keep two
    # overlapping windows on sub-second utterances, including in the export.
    pad = max(0, RATE // 2 - len(audio))
    if pad:
        audio = np.pad(audio, (pad // 2, pad - pad // 2))
    return audio, pad


def _measure(path):
    # Read only loudnorm's INPUT fields. Discard its processed stream.
    result = subprocess.run(
        ["ffmpeg", "-hide_banner", "-nostdin", "-nostats", "-i", str(path),
         "-af", "loudnorm=I=-16:TP=-1:LRA=11:dual_mono=false:print_format=json", "-f", "null", "-"],
        capture_output=True, timeout=max(60, path.stat().st_size // 200000), check=False,
    )
    stderr = result.stderr.decode("utf-8", errors="replace")
    match = re.search(r'\{\s*"input_i".*?\}', stderr, re.S)
    if result.returncode or not match:
        raise RuntimeError(f"FFmpeg loudness measurement failed: {stderr[-500:]}")
    fields = json.loads(match.group())
    values = float(fields["input_i"]), float(fields["input_tp"])
    if not all(map(math.isfinite, values)):
        raise ValueError("FFmpeg measured no usable audio above the R128 gate")
    return values


def _limit(audio, ceiling):
    # Find intersample peaks at 4x. The smoothing window stays inside the
    # peak detector's window, so gain ramps start before each transient.
    up = resample_poly(audio, 4, 1)
    radius = RATE * 4 * 5 // 1000
    peaks = maximum_filter1d(np.abs(up), 2 * radius + 1)
    gain = ceiling / np.maximum(peaks, ceiling)
    for _ in range(2):
        gain = uniform_filter1d(gain, radius + 1)
    return resample_poly(up * gain, 1, 4)[:len(audio)]


def master(chunks: list[tuple[np.ndarray, int]], output: Path, *, gap_ms=180) -> dict:
    """Write a verified 48 kHz mono slide WAV, leaving existing output intact on failure."""
    audio, pad = _assemble(chunks, gap_ms)
    output = Path(output)
    if output.suffix.lower() != ".wav":
        raise ValueError("Master output must be a WAV")
    output.parent.mkdir(exist_ok=True, parents=True)
    with tempfile.TemporaryDirectory(dir=output.parent) as temp:
        candidate = Path(temp) / "slide.wav"
        # Set the starting peak above the meter gate, preserving relative
        # narration levels between chunks. Never normalize individual words.
        audio *= 0.5 / np.max(np.abs(audio))
        sf.write(candidate, audio, RATE, subtype="FLOAT")
        initial, peak = _measure(candidate)
        gain_db = TARGET - initial
        limit_db = CEILING - 0.15
        lower = upper = None
        for _ in range(15):
            trial = audio * (10 ** (gain_db / 20))
            # The second comparison returns a NumPy scalar. Sidecars need a JSON boolean.
            limited = bool(peak + gain_db > limit_db or np.max(np.abs(trial)) > 10 ** (limit_db / 20))
            if limited:
                trial = _limit(trial, 10 ** (limit_db / 20))
            if not np.isfinite(trial).all() or np.max(np.abs(trial)) >= 1:
                raise ValueError("Invalid or clipped master. Inspect the synthesized audio.")
            sf.write(candidate, trial, RATE, subtype="PCM_24")
            lufs, true_peak = _measure(candidate)
            if abs(lufs - TARGET) <= TOLERANCE and true_peak <= CEILING:
                stats = dict(duration_sec=len(trial) / RATE, lufs=lufs, true_peak_dbtp=true_peak,
                             sample_rate=RATE, padding_ms=1000 * pad / RATE, limited=limited)
                os.replace(candidate, output)
                return stats
            if true_peak > CEILING:
                limit_db -= true_peak - CEILING + 0.1
                lower = upper = None
            elif lufs < TARGET:
                lower = gain_db
            else:
                upper = gain_db
            # The R128 absolute gate can move a quiet block into or out of
            # the integral as gain changes. Bracket oscillating corrections.
            if lower is not None and upper is not None:
                gain_db = (lower + upper) / 2
            else:
                gain_db += TARGET - lufs
        raise ValueError(f"Mastering failed at {lufs:.2f} LUFS, {true_peak:.2f} dBTP. Inspect the take.")
