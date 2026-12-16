"""Local, review-gated voice dataset. See DATASET.md for the recording contract."""
from __future__ import annotations

import argparse
import csv
import hashlib
import json
import math
import re
import shutil
import tempfile
from collections import Counter
from difflib import SequenceMatcher
from pathlib import Path

import numpy as np
import soundfile as sf
from scipy.signal import resample_poly

ROOT = Path(__file__).resolve().parents[1] / "workspace" / "voice-lab"
RATE = 24000
FRAME = 0.01
MARGIN = 0.25
PEAK = 10 ** (-3 / 20)
FIELDS = ("take", "hint", "score", "flags", "asr", "line", "text", "decision",
          "heard_by", "proofread", "qc", "note")
VOWELS = "аеёиоуыэюя"


def digest(path):
    with path.open("rb") as stream:
        return hashlib.file_digest(stream, "sha256").hexdigest()


def write_json(path, data):
    path.write_text(json.dumps(data, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")


def read_table(path, fields):
    with path.open(encoding="utf-8-sig", newline="") as stream:
        rows = csv.DictReader(stream, delimiter="\t")
        if rows.fieldnames != list(fields):
            raise ValueError(f"{path.name}: expected columns {fields}")
        values = list(rows)
    if any(None in row or None in row.values() for row in values):
        raise ValueError(f"Empty or malformed {path.name}")
    return values


def table(path, fields, rows):
    with path.open("w", encoding="utf-8", newline="") as stream:
        writer = csv.DictWriter(stream, fieldnames=fields, delimiter="\t", lineterminator="\n")
        writer.writeheader()
        writer.writerows(rows)


def script(path):
    lines = read_table(path, ("id", "category", "text"))
    result = {row["id"]: row for row in lines}
    if not lines or len(result) != len(lines) or any(not re.fullmatch(r"\d{3}", key) or not item["text"].strip()
                                        for key, item in result.items()):
        raise ValueError("Recording script needs distinct three-digit IDs and non-empty text")
    return result


def version_dir(root, area, name):
    if not re.fullmatch(r"v[0-9]{3,8}", name):
        raise ValueError("Use a version such as v001")
    target = root / area / name
    if target.is_symlink() or not target.resolve().is_relative_to(root.resolve()):
        raise ValueError("Dataset path leaves the local workspace")
    return target


def raw_info(path):
    info = sf.info(path)
    if info.format not in {"WAV", "WAVEX", "RF64"} or info.subtype not in {
        "PCM_16", "PCM_24", "PCM_32", "FLOAT", "DOUBLE"
    } or info.channels not in (1, 2) or info.samplerate < RATE or not info.frames:
        raise ValueError(f"{path.name}: need original mono or stereo WAV, >=24 kHz, >=16-bit PCM or float")
    return {"rate": info.samplerate, "channels": info.channels, "frames": info.frames, "subtype": info.subtype}


def check_provenance(root, key):
    """Block known ineligible originals, even when the file has been renamed."""
    for path in (root / "sessions").glob("*/sources.json"):
        session = json.loads(path.read_text(encoding="utf-8-sig"))
        if any(item["sha256"] == key and
               (session.get("training_eligible") is False or item.get("training_eligible") is False)
               for item in session.get("originals", [])):
            raise ValueError(f"{path.parent.name}: recording excluded from training by source history")


def archive(root, source):
    incoming = root / "incoming"
    if incoming.is_symlink() or not source.resolve().is_relative_to(incoming.resolve()) or source.is_symlink():
        raise ValueError("Put only the recording-script takes in workspace/voice-lab/incoming/")
    info = raw_info(source)
    key = digest(source)
    check_provenance(root, key)
    target = root / "raw" / (key + ".wav")
    if target.is_symlink() or not target.resolve().is_relative_to(root.resolve()):
        raise ValueError("Raw storage must stay in the local workspace")
    target.parent.mkdir(parents=True, exist_ok=True)
    if not target.exists():
        with tempfile.TemporaryDirectory(dir=target.parent) as temp:
            copy = Path(temp) / target.name
            shutil.copyfile(source, copy)
            if digest(copy) != key:
                raise ValueError("Recording changed during ingest")
            copy.rename(target)
    elif digest(target) != key:
        raise ValueError("Raw recording failed its checksum")
    return dict(info, sha256=key, original=source.name)


def db(value):
    return 20 * np.log10(np.maximum(value, 1e-8))


def intervals(stream, gap):
    """Scan 10 ms RMS blocks with bounded memory. Never cut through continuous speech."""
    hop = round(stream.samplerate * FRAME)
    levels = []
    for data in stream.blocks(blocksize=hop * 500, always_2d=True, dtype="float32"):
        if not np.isfinite(data).all():
            raise ValueError("Non-finite audio samples")
        mono = data.mean(axis=1)
        frames = np.pad(mono, (0, -len(mono) % hop)).reshape(-1, hop)
        levels.extend(db(np.sqrt(np.mean(frames**2, axis=1))))
    levels = np.array(levels)
    # Do not let an unusually loud room hide speech, or a digital zero floor
    # make a quiet fan the only signal. Keep the gate well below speech RMS.
    floor, typical, high = np.percentile(levels, [10, 95, 99.8])
    voice = max(typical, high - 4)
    gate = max(-65, min(voice - 14, max(floor + 10, voice - 32, -56)))
    active = np.flatnonzero(levels > gate)
    if not len(active):
        return
    cuts = np.flatnonzero(np.diff(active) - 1 >= round(gap / FRAME)) + 1
    for group in np.split(active, cuts):
        start, stop = int(group[0]) * hop, min(stream.frames, int(group[-1] + 1) * hop)
        yield start, stop


def make_clip(stream, start, stop, target):
    rate = stream.samplerate
    pad = round(rate * MARGIN)
    begin = max(start - pad, 0)
    stream.seek(begin)
    channels = stream.read(stop + pad - begin, dtype="float32", always_2d=True)
    mono = channels.mean(axis=1)
    left, right = start - begin, stop - begin
    edges = np.concatenate((mono[:left], mono[right:]))
    speech = mono[left:right]
    def rms(samples):
        return float(db(np.sqrt(np.mean(samples**2))))

    snr = rms(speech) - rms(edges) if len(edges) >= rate * 0.1 else None
    clipped = int((np.abs(channels) >= 0.9999).sum())
    flags = []
    if clipped:
        flags.append("clipping")
    if left < rate * 0.2 or len(mono) - right < rate * 0.2:
        flags.append("check_edges")
    if snr is not None and snr < 25:
        flags.append("check_noise")
    if np.max(np.abs(np.diff(mono))) > 0.45:
        flags.append("check_click")
    if rms(speech) < -38:
        flags.append("low_level")
    mono = np.pad(mono, (pad - left, pad - (len(mono) - right)))
    factor = math.gcd(rate, RATE)
    output = resample_poly(mono, RATE // factor, rate // factor)
    output *= PEAK / np.max(np.abs(output))
    sf.write(target, output, RATE, subtype="PCM_24")
    return {"seconds": len(output) / RATE, "flags": flags, "clipped_samples": clipped,
            "edge_snr_db": None if snr is None else round(snr, 1), "sha256": digest(target)}


class Models:
    """Load locally once, only after the input files have passed validation."""

    def __init__(self):
        from ctranslate2 import get_cuda_device_count
        from faster_whisper import WhisperModel
        from ruaccent import RUAccent

        if not get_cuda_device_count():
            raise RuntimeError("No CUDA device available. Confirm the training machine before continuing.")
        self.whisper = WhisperModel("large-v3", device="cuda", compute_type="float16")
        self.accent = RUAccent()
        self.accent.load(omograph_model_size="turbo3.1", use_dictionary=True, device="CPU")

    def transcribe(self, clip):
        segments, _ = self.whisper.transcribe(str(clip), language="ru", beam_size=5,
                                               condition_on_previous_text=False)
        return " ".join("".join(part.text for part in segments).split())

    def stress(self, text):
        from .spoken import STRESSED
        return self.accent.process_all(text, skip_regex=STRESSED)


def comparable(text):
    return " ".join(re.findall(r"\w+", text.lower().replace("ё", "е").replace("+", "")))


def correction_error(text, prompt):
    if not text.strip() or not re.search("[а-яё]", text, re.I):
        return "missing Russian transcript"
    if re.search(r"[\d|\t\r\n\u0301]", text) or re.search(r"\+(?![" + VOWELS + "])", text, re.I):
        return "expand numbers, remove delimiters and place + directly before a Russian vowel"
    words = re.findall(r"[а-яё+]+", text.lower())
    if any(w.count("+") > 1 for w in words):
        return "multiple stress marks in one word"
    if not any("+" in w or "ё" in w for w in words) and any(sum(c in VOWELS for c in w) > 1 for w in words):
        return "missing F5 stress marks"
    original_words = re.findall(r"[а-яё+]+", prompt.lower())
    # Match each reading in order even when both homographs occur in one line.
    cursor = iter(words)
    for marked in original_words:
        if "+" in marked and marked not in cursor:
            return "preserve manual homograph stress"
    expected_yo = Counter(w for w in re.findall(r"[а-яё]+", prompt.lower().replace("+", "")) if "ё" in w)
    if expected_yo - Counter(w.replace("+", "") for w in words):
        return "check ё against the script"
    return None


def suggestion(model, clip, script_lines):
    asr = model.transcribe(clip)
    proof = comparable(asr)
    score, hint = max((SequenceMatcher(None, proof, comparable(row["text"])).ratio(), key)
                      for key, row in script_lines.items())
    if not proof:
        return "", "", 0, ""
    original = script_lines[hint]["text"] if score >= 0.7 else asr
    marked = model.stress(original)
    if comparable(marked) != comparable(original) or correction_error(marked, original):
        marked = original
    return asr, hint, round(score, 3), marked


def draft(root, version, source=None, *, previous=None, gap=0.8, model_factory=Models):
    dest = version_dir(root, "drafts", version)
    if dest.exists() or version_dir(root, "datasets", version).exists():
        raise ValueError("Version already exists. Use a new version.")
    if not 0.5 <= gap <= 3:
        raise ValueError("Use a silence gap of 0.5–3 seconds")
    path = root / "recording" / "recording.tsv"
    lines = script(path)
    paths = []
    if source is not None:
        paths = sorted(source.iterdir()) if source.is_dir() else [source]
        if not paths or any(p.suffix.lower() != ".wav" or not p.is_file() for p in paths):
            raise ValueError("Use a WAV file or folder containing only original WAVs")
    elif not previous:
        raise ValueError("Supply original WAVs with --original or revise a draft with --previous")
    sources = [archive(root, p) for p in paths]
    dest.parent.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(dir=dest.parent) as temp:
        stage = Path(temp) / version
        (stage / "clips").mkdir(parents=True)
        shutil.copyfile(path, stage / "recording.tsv")
        manifest = {"version": version, "previous": previous, "script": digest(path), "sources": [],
                    "asr": "faster-whisper large-v3 ru", "stress": "RUAccent turbo3.1",
                    "takes": [], "excluded": []}
        rows = []
        if previous:
            old = version_dir(root, "drafts", previous)
            prior, rows = checked(old, root)
            if prior["script"] != manifest["script"]:
                raise ValueError("Retakes require the same recording script")
            for key in ("sources", "takes", "excluded"):
                manifest[key] = prior[key]
            for row in rows:
                name = row["take"] + ".wav"
                shutil.copyfile(old / "clips" / name, stage / "clips" / name)
        model = None
        for info in sources:
            key = info["sha256"]
            if key in {entry["sha256"] for entry in manifest["sources"]}:
                raise ValueError(f"Duplicate raw recording {info['original']}")
            manifest["sources"].append(dict(info, silence_gap=gap))
            with sf.SoundFile(root / "raw" / (key + ".wav")) as stream:
                spans = list(intervals(stream, gap))
                if not spans:
                    manifest["excluded"].append({"source": key, "reason": "no activity"})
                for start, stop in spans:
                    span = {"source": key, "first_frame": start, "stop_frame": stop}
                    length = (stop - start) / stream.samplerate
                    if not 2 <= length + 2 * MARGIN <= 15:
                        reason = "fragment" if length < 1 else "duration outside 2–15s after trimming"
                        manifest["excluded"].append(dict(span, reason=reason))
                        continue
                    take = f"T{len(rows) + 1:05d}"
                    clip = stage / "clips" / f"{take}.wav"
                    qc = make_clip(stream, start, stop, clip)
                    model = model or model_factory()
                    asr, hint, score, text = suggestion(model, clip, lines)
                    if score < 0.8:
                        qc["flags"].append("check_asr")
                    manifest["takes"].append(dict(span, **qc, take=take, asr=asr, hint=hint, score=score))
                    rows.append(dict(take=take, asr=asr, hint=hint, score=score,
                                     flags=",".join(qc["flags"]), text=text))
        write_json(stage / "manifest.json", manifest)
        table(stage / "review.tsv", FIELDS, rows)
        stage.rename(dest)
    return dest


def checked(folder, root):
    manifest = json.loads((folder / "manifest.json").read_text(encoding="utf-8"))
    if manifest["version"] != folder.name or digest(folder / "recording.tsv") != manifest["script"]:
        raise ValueError("Recording script or draft version changed")
    for source in manifest["sources"]:
        key = source["sha256"]
        check_provenance(root, key)
        if not re.fullmatch("[0-9a-f]{64}", key) or digest(root / "raw" / (key + ".wav")) != key:
            raise ValueError("Raw recording failed its checksum")
    rows = read_table(folder / "review.tsv", FIELDS)
    if [r["take"] for r in rows] != [take["take"] for take in manifest["takes"]]:
        raise ValueError("Review every take in its original order, including rejected takes")
    for row, take in zip(rows, manifest["takes"]):
        clip = folder / "clips" / (row["take"] + ".wav")
        if not re.fullmatch(r"T\d{5}", row["take"]) or clip.is_symlink() or digest(clip) != take["sha256"]:
            raise ValueError(f"{row['take']}: clip failed its checksum")
        if any(row[key] != str(take[key]) for key in ("hint", "score", "asr")) or row["flags"] != ",".join(take["flags"]):
            raise ValueError(f"{row['take']}: do not edit the ASR or QC evidence")
    return manifest, rows


def issue(row, take, lines):
    line = row["line"]
    if not row["heard_by"].strip() or row["decision"] not in ("accept", "reference", "reject"):
        return "listen to the whole WAV and record reviewer and decision"
    if row["decision"] == "reject":
        if not row["note"].strip() or row["qc"] in ("", "clean"):
            return "document the rejected take's defect and reason"
        return None
    if row["proofread"] != "yes" or row["qc"] != "clean":
        return "verify transcript, stress, ё and clean audio"
    if line not in lines:
        return "assign the exact recording-script ID"
    if take["clipped_samples"]:
        return "clipped samples detected, reject and re-record"
    if row["decision"] == "reference" and not 10 <= take["seconds"] <= 11.9:
        return "choose a clean 10–11.9 s reference"
    prompt = lines[line]["text"]
    if (take["flags"] or line != take["hint"] or comparable(row["text"]) != comparable(prompt)) and not row["note"].strip():
        return "explain the manual correction or cleared warning"
    return correction_error(row["text"], prompt)


def audit(root, version, *, defer=()):
    folder = version_dir(root, "drafts", version)
    manifest, rows = checked(folder, root)
    lines = script(folder / "recording.tsv")
    errors, accepted, hashes = [], {}, set()
    for row, take in zip(rows, manifest["takes"]):
        line = row["line"]
        problem = issue(row, take, lines)
        if problem:
            errors.append(f"{row['take']}: {problem}")
        elif row["decision"] != "reject":
            if line in accepted or take["sha256"] in hashes:
                errors.append(f"{row['take']}: duplicate line or audio. Select one clean take.")
            else:
                accepted[line] = row
                hashes.add(take["sha256"])
    refs = [key for key, row in accepted.items() if row["decision"] == "reference"]
    if len(refs) != 1:
        errors.append("Mark exactly one best 10–11.9 s training take as reference")
    missing = sorted(lines.keys() - accepted.keys())
    if defer:
        rejected = {row["line"] for row in rows if row["decision"] == "reject"}
        if sorted(defer) != missing or set(defer) - rejected:
            errors.append("Deferred IDs must match all missing, explicitly rejected lines")
        else:
            manifest["deferred_ids"] = missing
    elif missing:
        errors.append("No approved take for " + ", ".join(missing))
    table(folder / "needed.tsv", ("id", "category", "text"), (lines[key] for key in missing))
    return manifest, accepted, errors


def split(accepted, ref, seed):
    if len(accepted) < 2:
        raise ValueError("Cannot create independent validation and training sets")
    # Rank by ID, never by file order, so re-recording a take won't move the split.
    ranked = sorted(accepted.keys() - {ref}, key=lambda k: hashlib.sha256(f"{seed}/{k}".encode()).digest())
    return set(ranked[:max(1, round(len(accepted) * 0.05))])


def finalize(root, version, seed=42, *, defer=()):
    folder = version_dir(root, "drafts", version)
    dest = version_dir(root, "datasets", version)
    if dest.exists():
        raise ValueError("A finalized dataset must never be overwritten")
    manifest, accepted, errors = audit(root, version, defer=defer)
    if errors:
        raise ValueError("\n".join(errors))
    ref = next(key for key, row in accepted.items() if row["decision"] == "reference")
    holdout = split(accepted, ref, seed)
    dest.parent.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(dir=dest.parent) as temp:
        stage = Path(temp) / version
        for path in ("f5/wavs", "val/wavs", "qwen"):
            (stage / path).mkdir(parents=True)
        for name in ("recording.tsv", "review.tsv"):
            shutil.copyfile(folder / name, stage / name)
        transcripts = []
        with (stage / "f5/metadata.csv").open("w", encoding="utf-8", newline="") as meta, \
                (stage / "qwen/train_raw.jsonl").open("w", encoding="utf-8") as train, \
                (stage / "val.jsonl").open("w", encoding="utf-8") as val:
            csv_out = csv.writer(meta, delimiter="|", lineterminator="\n")
            csv_out.writerow(("audio_file", "text"))
            for key, row in sorted(accepted.items()):
                subset = "val" if key in holdout else "train"
                rel = ("val" if key in holdout else "f5") + "/wavs/" + key + ".wav"
                shutil.copyfile(folder / "clips" / (row["take"] + ".wav"), stage / rel)
                audio = str((dest / rel).resolve())
                stressed = row["text"].strip()
                plain = stressed.replace("+", "")
                item = dict(id=key, take=row["take"], split=subset, audio=rel, text=plain, f5_text=stressed)
                transcripts.append(item)
                if key == ref:
                    shutil.copyfile(stage / rel, stage / "reference.wav")
                    (stage / "reference.txt").write_text(plain + "\n", encoding="utf-8")
                    (stage / "reference.f5.txt").write_text(stressed + "\n", encoding="utf-8")
                if key in holdout:
                    val.write(json.dumps(dict(item, audio=audio), ensure_ascii=False) + "\n")
                else:
                    csv_out.writerow((audio, stressed))
                    entry = dict(audio=audio, text=plain, ref_audio=str((dest / "reference.wav").resolve()))
                    train.write(json.dumps(entry, ensure_ascii=False) + "\n")
        table(stage / "transcripts.tsv", tuple(transcripts[0]), transcripts)
        files = {path.relative_to(stage).as_posix(): digest(path) for path in stage.rglob("*") if path.is_file()}
        write_json(stage / "manifest.json", dict(manifest, files=files, seed=seed, reference_id=ref,
                   validation_ids=sorted(holdout), train_ids=sorted(accepted.keys() - holdout)))
        stage.rename(dest)
    return dest


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    subs = parser.add_subparsers(dest="step", required=True)
    create = subs.add_parser("draft", help="Archive original takes, segment and transcribe")
    create.add_argument("version")
    create.add_argument("--original", type=Path, help="Original unprocessed WAV or folder under incoming/")
    create.add_argument("--previous", help="Carry previous draft and its reviews forward when adding retakes")
    create.add_argument("--gap", type=float, default=0.8, help="Minimum sentence break in seconds (0.5–3)")
    subs.add_parser("status", help="Show what still needs review or a retake").add_argument("version")
    export = subs.add_parser("finalize", help="Export all approved lines once")
    export.add_argument("version")
    export.add_argument("--seed", type=int, default=42)
    export.add_argument("--defer", nargs="+", default=(), metavar="ID",
                        help="Owner-approved list of all rejected lines to reserve for a later version")
    args = parser.parse_args(argv)
    try:
        if args.step == "draft":
            folder = draft(ROOT, args.version, args.original, previous=args.previous, gap=args.gap)
            print("Listen to every clip and complete", folder / "review.tsv")
        elif args.step == "status":
            manifest, accepted, errors = audit(ROOT, args.version)
            print(f"{len(accepted)} approved, {len(manifest['excluded'])} exclusions in manifest, "
                  f"{len(errors)} unresolved checks")
            for problem in errors:
                print(problem)
            return int(bool(errors))
        else:
            print("Finalized", finalize(ROOT, args.version, args.seed, defer=args.defer))
    except (ValueError, RuntimeError, OSError, ImportError) as error:
        parser.error(str(error))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
