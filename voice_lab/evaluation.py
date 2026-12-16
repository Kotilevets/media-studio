"""Local held-out evaluation. See EVALUATION.md for the listening protocol."""
import argparse
import csv
import hashlib
import json
import math
import os
import random
import re
import tempfile
from collections import defaultdict
from difflib import SequenceMatcher
from pathlib import Path
from statistics import mean

DEFAULT_ROOT = Path("workspace/voice-lab/evaluation")
FLAGS = ("stress_errors", "artifacts", "swallowed", "melody_copy", "unstable")
RATING = ("timbre", *FLAGS, "verdict", "heard_by")
PENDING = "PENDING"


def digest(path):
    h = hashlib.sha256()
    with path.open("rb") as stream:
        for block in iter(lambda: stream.read(1024 * 1024), b""):
            h.update(block)
    return h.hexdigest()


def read_table(path, key):
    rows = {}
    with path.open(encoding="utf-8-sig", newline="") as stream:
        for row in csv.DictReader(stream, delimiter="\t"):
            if None in row or not row.get(key) or row[key] in rows:
                raise ValueError(f"{path}: malformed or repeated {key}")
            rows[row[key]] = {k: (v or "").strip() for k, v in row.items()}
    return rows


def write_table(path, rows):
    with path.open("x", encoding="utf-8", newline="") as stream:
        writer = csv.DictWriter(stream, fieldnames=list(rows[0]), delimiter="\t", lineterminator="\n")
        writer.writeheader()
        writer.writerows(rows)


def write_json(path, data):
    tmp = path.with_suffix(".json.tmp")
    tmp.write_text(json.dumps(data, ensure_ascii=False, indent=2, allow_nan=False) + "\n", encoding="utf-8")
    tmp.replace(path)


def load_json(path):
    return json.loads(path.read_text(encoding="utf-8-sig"))


def words(text):
    return re.findall(r"[^\W_]+", text.casefold().replace("+", "").replace("\u0301", "").replace("ё", "е"))


def word_errors(reference, hypothesis, written=None):
    """Levenshtein edits and reference word count for pooled, micro-averaged WER."""
    target, heard = words(reference), words(hypothesis)
    if not target:
        raise ValueError("Empty WER target")
    if written:
        # Expand only exact numeral and Latin spellings known before scoring.
        # For example, "из 10" in the script corresponds to "из десяти".
        display, expansions = words(written), {}
        for op, i, j, a, b in SequenceMatcher(None, display, target, autojunk=False).get_opcodes():
            if (op == "replace" and j == i + 1 and display.count(display[i]) == 1
                    and re.fullmatch(r"[a-z]+|[0-9]+", display[i])):
                expansions[display[i]] = target[a:b]
        heard = [word for token in heard for word in expansions.get(token, [token])]
    prior = list(range(len(heard) + 1))
    for i, word in enumerate(target, start=1):
        row = [i]
        for j, candidate in enumerate(heard, start=1):
            row.append(min(row[-1] + 1, prior[j] + 1, prior[j - 1] + (word != candidate)))
        prior = row
    return prior[-1], len(target)


def cosine(a, b):
    if not a or len(a) != len(b):
        raise ValueError("Incompatible speaker embeddings")
    norm = math.hypot(*a) * math.hypot(*b)
    if not norm or not math.isfinite(norm):
        raise ValueError("Invalid speaker embedding")
    return max(-1, min(1, math.fsum(x * y for x, y in zip(a, b)) / norm))


def read_pack(root):
    pack = read_table(root / "test.tsv", "id")
    if not 12 <= len(pack) <= 15 or set(pack) != {f"T{i+1:02}" for i in range(len(pack))}:
        raise ValueError("Expected 12–15 unique consecutive prompts starting at T01")
    for line in pack.values():
        if not (line.get("text") and words(line.get("spoken", "")) and line.get("homograph") in ("0", "1")):
            raise ValueError(f"Invalid test prompt {line['id']}")
    if not any(row["homograph"] == "1" for row in pack.values()):
        raise ValueError("Include at least one homograph in the test pack")
    return pack


def inputs(root):
    pack = read_pack(root)
    samples, hashes = {}, {"pack": digest(root / "test.tsv")}
    for cp in sorted((root / "samples").glob("*/")):
        if not re.fullmatch(r"[\w.-]+", cp.name):
            raise ValueError(f"Use a checkpoint ID without whitespace or punctuation: {cp.name}")
        seeds = sorted(cp.glob("seed-*/"))
        if len(seeds) not in (2, 3) or any(not re.fullmatch(r"seed-(0|[1-9]\d*)", d.name) for d in seeds):
            raise ValueError(f"{cp.name}: generate 2 or 3 distinct seeds")
        for seed in seeds:
            if {w.stem for w in seed.glob("*.wav")} != set(pack):
                raise ValueError(f"{seed}: every seed must cover the exact test pack")
            for tag in pack:
                wav = seed / f"{tag}.wav"
                key = wav.relative_to(root).as_posix()
                sidecar = wav.with_suffix(".json")
                meta = load_json(sidecar) if sidecar.exists() else {}
                hashes[key] = [digest(wav), digest(sidecar) if sidecar.exists() else None]
                expected = {"id": tag, "checkpoint": cp.name, "seed": int(seed.name[5:]), "wav_sha256": hashes[key][0]}
                if any(meta[name] != v for name, v in expected.items() if name in meta):
                    raise ValueError(f"{key}: sidecar identity or audio hash mismatch")
                samples[key] = {"id": tag, "checkpoint": cp.name, "seed": seed.name, "meta": meta,
                                "verified": all(name in meta for name in expected)}
    stamp = hashlib.sha256(json.dumps(hashes, sort_keys=True).encode()).hexdigest()
    return pack, samples, stamp


def audio(path, generated=False):
    import numpy as np
    from scipy.io import wavfile

    rate, signal = wavfile.read(path)
    if generated and (rate != 48000 or signal.ndim != 1):
        raise ValueError(f"{path}: generated samples must be mono 48 kHz WAV")
    if signal.dtype.kind not in "if":
        raise ValueError(f"{path}: expected signed PCM or floating-point WAV")
    gain = 1 if signal.dtype.kind == "f" else 2 ** (signal.dtype.itemsize * 8 - 1)
    data = signal.astype(np.float32) / float(gain)
    if data.ndim == 2:
        data = data.mean(axis=1)
    if not data.size or not np.isfinite(data).all() or not np.any(data):
        raise ValueError(f"{path}: invalid or silent recording")
    return rate, data


def write_blind(source, output, generated):
    """Remove identifying metadata. Apply the same resampling and scalar gain to both arms."""
    import numpy as np
    from scipy.io import wavfile
    from scipy.signal import resample_poly

    rate, signal = audio(source, generated)
    if rate != 48000:
        signal = resample_poly(signal, 48000, rate)
    rms = math.sqrt(float(np.mean(signal.astype(float) ** 2)))
    gain = min(10 ** (-22 / 20) / rms, 10 ** (-1 / 20) / float(np.abs(signal).max()))
    wavfile.write(output, 48000, np.rint(signal * gain * 32767).astype("<i2"))


def split_control(root, gap=1.2):
    """Keep control speech separate from training and retain the original untouched."""
    import soundfile as sf
    from .dataset import raw_info, intervals, make_clip

    pack = read_pack(root)
    if list(pack) != [f"T{i:02}" for i in range(1, 16)]:
        raise ValueError("The continuous recording must follow T01 through T15 in order")
    if not .5 <= gap <= 2:
        raise ValueError("Choose a silence threshold between 0.5 and 2 seconds")
    source, target = root / "control.wav", root / "real"
    if source.is_symlink() or not source.is_file():
        raise ValueError("Place the unprocessed recording in the evaluation folder as control.wav")
    if target.exists() or target.is_symlink():
        raise ValueError("real/ already exists. Keep this review and use a new evaluation directory.")
    manifest = {"source": raw_info(source), "raw_sha256": digest(source), "pack": digest(root / "test.tsv"),
                "gap_sec": gap, "clips": {}}
    rows = []
    with tempfile.TemporaryDirectory(dir=root) as tmp:
        stage = Path(tmp) / "real"
        stage.mkdir()
        with sf.SoundFile(source) as stream:
            spans = list(intervals(stream, gap))
            if len(spans) != len(pack):
                raise ValueError(f"Expected 15 control lines, found {len(spans)}. Check pauses or adjust --gap.")
            for tag, (start, stop) in zip(pack, spans):
                qc = make_clip(stream, start, stop, stage / f"{tag}.wav")
                manifest["clips"][tag] = dict(qc, start=start, stop=stop)
                rows.append(dict(id=tag, spoken=pack[tag]["spoken"], flags=",".join(qc["flags"]),
                                 heard_by="", decision="", note=""))
        if digest(source) != manifest["raw_sha256"]:
            raise ValueError("The original control recording changed during segmentation")
        write_json(stage / "manifest.json", manifest)
        write_table(stage / "review.tsv", rows)
        stage.rename(target)
    print("Listen to every control clip and complete real/review.tsv before preparing A/B trials.")


def real_hashes(root, pack):
    folder = root / "real"
    hashes = {tag: digest(folder / f"{tag}.wav") for tag in pack if (folder / f"{tag}.wav").is_file()}
    if (folder / "manifest.json").exists() or (root / "control.wav").exists():
        if not (folder / "manifest.json").is_file():
            raise ValueError("Run control to split and review the original control.wav")
        manifest = load_json(folder / "manifest.json")
        review = read_table(folder / "review.tsv", "id")
        if (set(review) != set(pack) or set(hashes) != set(pack) or set(manifest["clips"]) != set(pack)
                or manifest["pack"] != digest(root / "test.tsv")
                or manifest["raw_sha256"] != digest(root / "control.wav")):
            raise ValueError("Original control recording, control IDs or test pack changed")
        for tag, row in review.items():
            qc = manifest["clips"][tag]
            if hashes[tag] != qc["sha256"] or row["spoken"] != pack[tag]["spoken"]:
                raise ValueError(f"Changed control clip or script for {tag}")
            if (qc["clipped_samples"] or not row["heard_by"] or row["decision"] != "accept"
                    or (qc["flags"] and not row["note"])):
                raise ValueError(f"{tag}: control requires a clean recording and completed review")
    return hashes


def prepare(root, pack, samples, stamp):
    if not samples:
        raise ValueError("Generate the checkpoint samples first")
    ear = root / "ear.tsv"
    if not ear.exists():
        write_table(ear, [{"sample": key, "spoken": pack[item["id"]]["spoken"],
                           **dict.fromkeys(RATING, ""), "notes": "", "batch": stamp} for key, item in samples.items()])
    elif any(row["batch"] != stamp for row in read_table(ear, "sample").values()):
        raise ValueError("ear.tsv belongs to a different batch. Use a fresh evaluation directory.")
    real = real_hashes(root, pack)
    if len(real) < len(pack):
        print(f"ear.tsv ready. Blind test pending {len(pack) - len(real)} real recordings.")
        return
    folder = root / "blind"
    if folder.exists() or (root / "blind-key.json").exists():
        raise ValueError("Blind packet already exists. Keep its original assignment or use a new directory.")
    if len(set(real.values())) != len(pack) or set(real.values()) & {digest(root / k) for k in samples}:
        raise ValueError("Real controls must be distinct from each other and from generated samples")
    with tempfile.TemporaryDirectory(dir=root) as tmp:
        packet = Path(tmp) / "blind"
        assignments = make_pairs(root, pack, samples, packet)
        packet.rename(folder)
    write_json(root / "blind-key.json", {"batch": stamp, "real": real, "pairs": assignments})
    print(f"{len(assignments)} A/B pairs ready. Show only blind/ to the listener.")


def make_pairs(root, pack, samples, folder):
    groups = defaultdict(list)
    for key, item in samples.items():
        groups[item["checkpoint"], item["id"]].append(key)
    rng = random.SystemRandom()
    # Exactly one random take per checkpoint and text, chosen before any results.
    pairs = [rng.choice(takes) for takes in groups.values()]
    rng.shuffle(pairs)
    folder.mkdir()
    assignments, ballots = {}, []
    for i, key in enumerate(pairs, start=1):
        pair = f"P{i:04}"
        generated = rng.choice("AB")
        tag = samples[key]["id"]
        hashes = {}
        for arm in "AB":
            source = root / key if arm == generated else root / "real" / f"{tag}.wav"
            output = folder / f"{pair}-{arm}.wav"
            write_blind(source, output, arm == generated)
            hashes[arm] = digest(output)
        assignments[pair] = {"sample": key, "generated": generated, "hashes": hashes}
        ballots.append({"pair": pair, "text": pack[tag]["text"], "A": "", "B": "", "heard_by": "", "notes": ""})
    write_table(folder / "listen.tsv", ballots)
    return assignments


def score(root, pack, samples, stamp, asr_dir, encoder, reference, asr_device="cpu"):
    if not samples:
        raise ValueError("Generate the checkpoint samples first")
    required = ("model.bin", "config.json", "tokenizer.json", "preprocessor_config.json", "vocabulary.json")
    for file in [asr_dir / n for n in required] + [encoder, reference]:
        if not file.is_file():
            raise ValueError(f"Local model or reference file missing: {file}")
    expected = digest(reference)
    alternatives = {}
    for key, sample in samples.items():
        meta = sample["meta"]
        ref_id = meta.get("reference_id")
        if ref_id is not None:
            # Keep the same speaker-similarity target across conditioning clips.
            from .inference import f5_reference
            if (meta.get("engine") != "f5" or not isinstance(ref_id, str)
                    or meta.get("base_reference_sha256") != expected):
                raise ValueError(f"{key}: expected the fixed training reference for scoring")
            if ref_id not in alternatives:
                alternatives[ref_id] = f5_reference(reference.parent, ref_id)[2]
            if any(meta.get(k) != v for k, v in alternatives[ref_id].items()):
                raise ValueError(f"{key}: unverified alternate reference")
        elif meta.get("reference_sha256", expected) != expected:
            raise ValueError(f"{key}: the evaluation WAV differs from the training reference")
    os.environ["HF_HUB_OFFLINE"] = "1"
    os.environ["HF_HUB_DISABLE_TELEMETRY"] = "1"
    from faster_whisper import WhisperModel
    import sherpa_onnx

    if asr_device not in ("cpu", "cuda"):
        raise ValueError("Choose CPU or CUDA for Whisper")
    compute = "int8_float16" if asr_device == "cuda" else "int8"
    recognizer = WhisperModel(str(asr_dir), device=asr_device, compute_type=compute, local_files_only=True)
    config = sherpa_onnx.SpeakerEmbeddingExtractorConfig(model=str(encoder), num_threads=2, provider="cpu")
    if not config.validate():
        raise ValueError("Unsupported local speaker encoder")
    extractor = sherpa_onnx.SpeakerEmbeddingExtractor(config)

    def embed(rate, signal):
        stream = extractor.create_stream()
        stream.accept_waveform(sample_rate=rate, waveform=signal)
        stream.input_finished()
        if not extractor.is_ready(stream):
            raise ValueError("Clip too short for the speaker encoder")
        return list(map(float, extractor.compute(stream)))

    ref = embed(*audio(reference))
    rows = {}
    for key, item in samples.items():
        rate, signal = audio(root / key, generated=True)
        segments, _ = recognizer.transcribe(str(root / key), language="ru", temperature=0.0, beam_size=5,
                                           condition_on_previous_text=False, vad_filter=False)
        hypothesis = " ".join(segment.text.strip() for segment in segments)
        line = pack[item["id"]]
        edits, count = word_errors(line["spoken"], hypothesis, line["text"])
        rows[key] = {"transcript": hypothesis, "edits": edits, "words": count,
                     "strict_edits": word_errors(line["spoken"], hypothesis)[0],
                     "sim": cosine(ref, embed(rate, signal)), "duration_sec": len(signal) / rate}
        print(f"{len(rows)}/{len(samples)} {key}", flush=True)
    write_json(root / "scores.json", {
        "batch": stamp, "asr": asr_dir.name, "asr_sha256": digest(asr_dir / "model.bin"),
        "asr_device": asr_device, "asr_compute": compute,
        "encoder": encoder.name, "encoder_sha256": digest(encoder), "reference_sha256": digest(reference),
        "rows": rows,
    })


def evidence(root, pack, samples, stamp):
    ratings = {}
    if (root / "ear.tsv").exists():
        table = read_table(root / "ear.tsv", "sample")
        if set(table) != set(samples) or any(row["batch"] != stamp for row in table.values()):
            raise ValueError("Mismatched or stale ear.tsv")
        for key, row in table.items():
            if row["spoken"] != pack[samples[key]["id"]]["spoken"]:
                raise ValueError(f"{key}: review text changed")
            if not all(row[name] for name in RATING):
                continue
            if (row["timbre"] not in list("12345") or row["verdict"] not in ("keep", "reject")
                    or any(row[name] not in ("0", "1") for name in FLAGS)):
                raise ValueError(f"{key}: invalid rating, check EVALUATION.md")
            ratings[key] = {**row, **{n: int(row[n]) for n in ("timbre", *FLAGS)}}
    metrics = {}
    if (root / "scores.json").exists():
        scores = load_json(root / "scores.json")
        metrics = scores["rows"]
        if scores["batch"] != stamp or set(metrics) != set(samples):
            raise ValueError("Mismatched or stale scores.json. Run score again.")
        for key, score_row in metrics.items():
            line = pack[samples[key]["id"]]
            edits, count = word_errors(line["spoken"], score_row["transcript"], line["text"])
            if ((edits, count) != (score_row["edits"], score_row["words"]) or not -1 <= score_row["sim"] <= 1
                    or not 0 < score_row["duration_sec"] < math.inf):
                raise ValueError(f"{key}: inconsistent scores")
    votes = defaultdict(dict)
    if (root / "blind-key.json").exists():
        keyfile = load_json(root / "blind-key.json")
        packet = root / "blind"
        table = read_table(packet / "listen.tsv", "pair")
        if (keyfile["batch"] != stamp or keyfile["real"] != real_hashes(root, pack)
                or set(table) != set(keyfile["pairs"])):
            raise ValueError("Mismatched or stale blind test")
        for pair, assignment in keyfile["pairs"].items():
            if not re.fullmatch("P[0-9]{4,}", pair):
                raise ValueError("Invalid pair ID")
            for arm in "AB":
                if digest(packet / f"{pair}-{arm}.wav") != assignment["hashes"][arm]:
                    raise ValueError(f"Blind clip {pair}-{arm} changed")
            row, item = table[pair], samples[assignment["sample"]]
            if row["text"] != pack[item["id"]]["text"]:
                raise ValueError(f"{pair}: blind prompt changed")
            if not row["A"] or not row["B"] or not row["heard_by"]:
                continue
            if row["A"] not in ("0", "1") or row["B"] not in ("0", "1"):
                raise ValueError(f"{pair}: both A and B require 0 or 1")
            arm = assignment["generated"]
            votes[item["checkpoint"]][item["id"]] = (int(row[arm]), int(row["B" if arm == "A" else "A"]))
    return ratings, metrics, votes


def performance(items, metrics, laptop):
    runs = defaultdict(set)
    devices, times, peaks, dtypes = set(), [], [], set()
    for key, item in items.items():
        m = item["meta"]
        if m.get("run_id") and type(m.get("chunk_index")) is int and m["chunk_index"] >= 0:
            run = runs[m["run_id"]]
            if m["chunk_index"] in run:
                raise ValueError(f"{key}: duplicate chunk index within run")
            run.add(m["chunk_index"])
        fields = ("elapsed_sec", "duration_sec", "peak_vram_mib", "total_vram_mib")
        if not (all(m.get(name) for name in ("gpu_name", "dtype", "device")) and
                all(isinstance(m.get(n), (int, float)) and 0 < m[n] < math.inf for n in fields)):
            continue
        if key in metrics and abs(m["duration_sec"] - metrics[key]["duration_sec"]) > 0.05:
            raise ValueError(f"{key}: sidecar duration differs from WAV")
        devices.add((m["gpu_name"], m["total_vram_mib"], m["device"]))
        dtypes.add(m["dtype"].lower().removeprefix("torch."))
        times.append((m["elapsed_sec"], m["duration_sec"]))
        peaks.append(m["peak_vram_mib"])
    longest = 0
    for indices in runs.values():
        streak = 0
        for i in sorted(indices):
            streak = streak + 1 if i - 1 in indices else 1
            longest = max(longest, streak)
    result = {"consecutive": longest, "laptop": None, "rtf": None, "peak_mib": None}
    if len(times) == len(items) and len(devices) == 1:
        name, total, device = next(iter(devices))
        rtf = sum(t[0] for t in times) / sum(t[1] for t in times)
        result.update(gpu=name, dtype=sorted(dtypes), total_mib=total, peak_mib=max(peaks), rtf=rtf)
        if laptop:
            result["laptop"] = (device.startswith("cuda") and dtypes <= {"bfloat16", "bf16"}
                                and max(peaks) <= total <= 8192 and rtf < 1)
    return result


def pooled(rows):
    return sum(row["edits"] for row in rows) / sum(row["words"] for row in rows)


def is_source(row):
    source = row.get("source", "")
    if not source or re.search(r"pending|provisional|unverified|draft|tbd", source, re.I):
        return None
    return not re.search(r"новая контрольная|probe|supplement", source, re.I)


def evaluate(pack, items, ratings, metrics, votes, laptop):
    perf = performance(items, metrics, laptop)
    engines = {item["meta"].get("engine") for item in items.values()}
    engine = next(iter(engines)) if len(engines) == 1 else None
    reviewed = {k: ratings[k] for k in items if k in ratings}
    full = len(reviewed) == len(items)
    blind = len(votes) == len(pack)
    recognized = sum(v[0] for v in votes.values())
    controls = sum(v[1] for v in votes.values())
    wer = pooled([metrics[k] for k in items]) if metrics else None
    by_origin = {}
    origins = {tag: is_source(row) for tag, row in pack.items()}
    for label, sourced in (("scripts", True), ("probes", False)):
        tags = {tag for tag, origin in origins.items() if origin == sourced}
        if not tags:
            continue
        batch = [metrics[k] for k in items if items[k]["id"] in tags] if metrics else []
        by_origin[label] = {"lines": len(tags), "wer": pooled(batch) if batch else None,
                            "sim": mean(r["sim"] for r in batch) if batch else None,
                            "recognizable": sum(votes[t][0] for t in tags) if tags <= votes.keys() else None}
    by_seed = {}
    for seed in sorted({s["seed"] for s in items.values()}):
        batch = [metrics[k] for k in items if items[k]["seed"] == seed] if metrics else []
        by_seed[seed] = {"wer": pooled(batch) if batch else None, "sim": mean(r["sim"] for r in batch) if batch else None}
    flags = {n: sum(r[n] for r in reviewed.values()) for n in FLAGS}
    homographs = sum(row["stress_errors"] for k, row in reviewed.items() if pack[items[k]["id"]]["homograph"] == "1")
    failed_ears = sum(r["verdict"] == "reject" for r in reviewed.values())

    def listened(ok):
        return ok if full or not ok else None

    checks = {
        "mastering": all(not item["meta"].get("mastering_failed", False)
                         and abs(item["meta"].get("lufs", -16) + 16) <= .200001
                         and item["meta"].get("true_peak_dbtp", -1) <= -1
                         for item in items.values()),
        "script_sources": True if None not in origins.values() and sum(origins.values()) >= 12 else None,
        "sample_identity": True if all(item.get("verified") for item in items.values()) else None,
        "engine": True if engine in ("f5", "qwen") else None,
        "ear": listened(not failed_ears),
        "no_artifacts": listened(not flags["artifacts"]),
        "no_memorized_melody": listened(not flags["melody_copy"]),
        "stability": False if flags["unstable"] else (True if full and perf["consecutive"] >= 20 else None),
        "blind": recognized / len(pack) >= .8 if blind else None,
        "wer": wer <= .05 if wer is not None else None,
        "speaker_similarity": True if metrics else None,
        "laptop_bf16_speed_vram": perf["laptop"],
    }
    if engine == "f5":
        checks["homograph_stress"] = listened(homographs == 0)
    status = "FAIL" if False in checks.values() else (PENDING if None in checks.values() else "PASS")
    return {"status": status, "engine": engine, "checks": checks, "samples": len(items), "heard": len(reviewed),
            "rejected": failed_ears, "flags": flags, "homograph_errors": homographs,
            "timbre": mean(r["timbre"] for r in reviewed.values()) if reviewed else None,
            "blind_pairs": len(votes), "recognizable": recognized if blind else None,
            "real_recognizable": controls if blind else None, "wer": wer, "by_seed": by_seed,
            "by_origin": by_origin, "sim": mean(metrics[k]["sim"] for k in items) if metrics else None, **perf}


def rank(keys, ratings, metrics):
    if not metrics or any(key not in ratings for key in keys):
        return []

    def preference(key):
        ear, m = ratings[key], metrics[key]
        return (ear["verdict"] == "reject", sum(ear[f] for f in FLAGS), -ear["timbre"],
                m["edits"] / m["words"], -m["sim"], key)

    return sorted(keys, key=preference)


def report(root, pack, samples, stamp, laptop=False, select=None):
    ratings, metrics, votes = evidence(root, pack, samples, stamp)
    grouped = defaultdict(dict)
    for key, item in samples.items():
        grouped[item["checkpoint"]][key] = item
    results = {cp: evaluate(pack, items, ratings, metrics, votes[cp], laptop) for cp, items in grouped.items()}
    if select and (select not in results or results[select]["status"] != "PASS"):
        raise ValueError("Selection requires a checkpoint that passed every check")
    order = rank(grouped[select] if select else samples, ratings, metrics)
    summary = {"batch": stamp, "checkpoints": results, "selected": select, "laptop_attested": laptop,
               "best": order[:5], "worst": order[::-1][:5]}
    if metrics:
        summary["scoring"] = {k: v for k, v in load_json(root / "scores.json").items() if k != "rows"}

    def val(value, fmt=".3f"):
        return format(value, fmt) if value is not None else "—"

    lines = ["# Проверка русского диктора", "", f"Выбранная модель — {select or 'не выбрана'}.",
             f"Тестовых фраз — {len(pack)}. Прочерк означает отсутствие данных.", "",
             "| Чекпойнт | WER | SIM | Прослушано | Тембр / 5 | Узнаваемость | RTF | Пик МиБ | Итог |",
             "|---|---:|---:|---:|---:|---:|---:|---:|---|"]
    if not results:
        lines += ["", "PENDING. Нет образцов синтеза. Оценка и выбор модели ещё не проводились."]
    for cp, r in results.items():
        recognized = f"{r['recognizable']}/{len(pack)}" if r["recognizable"] is not None else "—"
        lines.append(f"| {cp} | {val(r['wer'], '.2%')} | {val(r['sim'])} | {r['heard']}/{r['samples']} | "
                     f"{val(r['timbre'], '.1f')} | {recognized} | {val(r['rtf'])} | {val(r['peak_mib'], '.0f')} | {r['status']} |")
    for cp, r in results.items():
        lines.extend(["", f"## {cp}", "",
                      f"Отклонено на слух — {r['rejected']} из {r['heard']}. Последовательных фрагментов — {r['consecutive']}.",
                      f"Слепые пары — {r['blind_pairs']}/{len(pack)}. Узнаваемость оригинала — {val(r['real_recognizable'], 'd')}/{len(pack)}.",
                      f"Устройство — {r.get('gpu', '—')}. Точность — {', '.join(r.get('dtype', [])) or '—'}.", ""])
        for seed, row in r["by_seed"].items():
            lines.append(f"- {seed} · WER {val(row['wer'], '.2%')} · SIM {val(row['sim'])}")
        for origin, row in r["by_origin"].items():
            label = "Сценарии" if origin == "scripts" else "Дополнительные пробы"
            lines.append(f"- {label} · WER {val(row['wer'], '.2%')} · SIM {val(row['sim'])} · "
                         f"узнаваемость {val(row['recognizable'], 'd')}/{row['lines']}")
        for check, ok in r["checks"].items():
            if not ok:
                lines.append(f"- {check} — {'FAIL' if ok is False else PENDING}")
        if r["heard"]:
            lines.append("- Отмечено на слух — " + ", ".join(f"{n} {count}" for n, count in r["flags"].items()))
        if r["flags"]["melody_copy"] or r["flags"]["unstable"] or r["flags"]["artifacts"]:
            lines.append("- Проверьте более раннюю эпоху на тех же фразах.")
    for key, title in (("best", "Пять лучших примеров"), ("worst", "Пять худших примеров")):
        lines.extend(["", f"## {title}", ""])
        if not order:
            lines.append("PENDING. Нужны оценки на слух и метрики всех дублей.")
        for k in summary[key]:
            m, ear = metrics[k], ratings[k]
            lines.append(f"- [{k}]({k}) · {ear['verdict']} · тембр {ear['timbre']}/5 · WER "
                         f"{m['edits']/m['words']:.2%} · SIM {m['sim']:.3f} · {ear['notes']}")
    write_json(root / "report.json", summary)
    (root / "report.md").write_text("\n".join(lines) + "\n", encoding="utf-8")
    print(root / "report.md")
    return summary


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--root", type=Path, default=DEFAULT_ROOT)
    commands = parser.add_subparsers(dest="action", required=True)
    control = commands.add_parser("control", help="Split the continuous control.wav into 15 held-out takes")
    control.add_argument("--gap", type=float, default=1.2, help="Minimum pause in seconds between control lines")
    commands.add_parser("prepare", help="Create ear and blind review sheets")
    scoring = commands.add_parser("score", help="Run local Russian ASR and speaker embeddings")
    scoring.add_argument("--asr-device", choices=("cpu", "cuda"), default="cpu",
                         help="Use cuda only under the studio GPU lease")
    for option in ("--asr-dir", "--encoder", "--reference"):
        scoring.add_argument(option, type=Path, required=True)
    reporting = commands.add_parser("report", help="Summarize measured results, pending checks and failures")
    reporting.add_argument("--laptop", action="store_true", help="Attest these runs were measured on the target laptop")
    reporting.add_argument("--select", help="Record a listening-first choice after all checks pass")
    args = parser.parse_args()
    try:
        if args.action == "control":
            return split_control(args.root, args.gap)
        data = inputs(args.root)
        if args.action == "prepare":
            prepare(args.root, *data)
        elif args.action == "score":
            score(args.root, *data, args.asr_dir, args.encoder, args.reference, args.asr_device)
        else:
            report(args.root, *data, args.laptop, args.select)
    except (ValueError, KeyError, OSError, RuntimeError, ImportError) as error:
        parser.error(str(error))


if __name__ == "__main__":
    main()
