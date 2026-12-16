"""Local BF16 narration and checkpoint audition. See INFERENCE.md."""
from __future__ import annotations

import argparse
from contextlib import redirect_stdout
import csv
import hashlib
import io
import json
import os
from pathlib import Path
import random
import re
import shutil
import subprocess
import sys
import tempfile
import time
import uuid
import wave

from . import spoken
from .training import LAB, check_f5, dataset_rows, sha, verify_files, F5_HASHES, F5_VOCAB

F5_STEPS = (32, 48, 64)


def safe_id(value):
    if not isinstance(value, str) or not re.fullmatch(r"[a-zA-Z0-9][a-zA-Z0-9_.-]{0,100}", value):
        raise ValueError(f"Unexpected identifier: {value!r}")
    return value


def inside(root, *names):
    result = root.joinpath(*names)
    if not result.resolve().is_relative_to(root.resolve()) or result.is_symlink():
        raise ValueError("Keep voice assets inside the local voice workspace")
    return result


def dump(path, obj):
    with path.open("x", encoding="utf-8") as file:
        json.dump(obj, file, indent=2, ensure_ascii=False, allow_nan=False)
        file.write("\n")


def read(path):
    return json.loads(path.read_text(encoding="utf-8-sig"))


def f5_reference(folder, reference_id=None):
    """Resolve an optional training line without replacing the dataset's fixed reference."""
    fixed = inside(folder, "reference.wav")
    script = inside(folder, "reference.f5.txt")
    if reference_id is None:
        wav = fixed
        text = script.read_text(encoding="utf-8-sig").strip()
        identity = dict(reference_id=None, reference_sha256=sha(wav), ref_text_sha256=sha(script))
    else:
        if not isinstance(reference_id, str) or not re.fullmatch(r"[0-9]{3}", reference_id):
            raise ValueError("Use a three-digit training reference ID")
        manifest = read(inside(folder, "manifest.json"))
        if (reference_id not in manifest["train_ids"] or reference_id in manifest["validation_ids"]
                or reference_id in manifest.get("deferred_ids", [])):
            raise ValueError("Reference must be an approved training line")
        relative = f"f5/wavs/{reference_id}.wav"
        wav = inside(folder, relative)
        table = inside(folder, "transcripts.tsv")
        metadata = inside(folder, "f5/metadata.csv")
        verify_files(folder, {key: manifest["files"][key] for key in
                              (relative, "transcripts.tsv", "f5/metadata.csv")})
        with table.open(encoding="utf-8-sig", newline="") as src:
            rows = [r for r in csv.DictReader(src, delimiter="\t") if r["id"] == reference_id]
        if len(rows) != 1 or rows[0]["split"] != "train" or rows[0]["audio"] != relative:
            raise ValueError("Missing or ambiguous training reference transcript")
        row = rows[0]
        takes = [t["sha256"] for t in manifest["takes"] if t["take"] == row["take"]]
        if takes != [manifest["files"][relative]]:
            raise ValueError("Reference audio differs from the approved take")
        text = row["f5_text"].strip()
        with metadata.open(encoding="utf-8-sig", newline="") as src:
            trained = [r["text"].strip() for r in csv.DictReader(src, delimiter="|")
                       if r["audio_file"].replace("\\", "/").split("/")[-3:] == relative.split("/")]
        if trained != [text] or text.replace("+", "") != row["text"]:
            raise ValueError("Reference text differs from the training transcript")
        identity = dict(reference_id=reference_id, reference_sha256=takes[0],
                        ref_text_sha256=hashlib.sha256(text.encode("utf-8")).hexdigest(),
                        base_reference_sha256=sha(fixed), base_ref_text_sha256=sha(script))
    minimum = 10 if reference_id is None else 6.5
    with wave.open(str(wav), "rb") as audio:
        if not (audio.getframerate() == 24000 and audio.getnchannels() == 1
                and minimum <= audio.getnframes()/24000 <= 11.9 and text):
            raise ValueError(f"Use an aligned {minimum}–11.9 s mono reference at 24 kHz")
    return wav, text, identity


def verify_reference(folder, state, *, reference_id=None):
    expected = state.get("reference", {})
    if set(expected) != {"reference.wav", "reference.f5.txt"}:
        raise ValueError("Missing voice reference hashes in the training manifest")
    verify_files(folder, expected)
    if reference_id is not None:
        if state["track"] != "f5" or dataset_rows(folder)[2] != state["split"]:
            raise ValueError("Alternate reference requires the original training dataset")
        return f5_reference(folder, reference_id)[2]


def reference_identity(state, alternate=None):
    fixed = state["reference"]
    if state["track"] != "f5":
        return {"reference_sha256": fixed["reference.wav"]}
    if alternate is None:
        return dict(reference_id=None, reference_sha256=fixed["reference.wav"],
                    ref_text_sha256=fixed["reference.f5.txt"])
    if (alternate["base_reference_sha256"] != fixed["reference.wav"]
            or alternate["base_ref_text_sha256"] != fixed["reference.f5.txt"]):
        raise ValueError("Reference differs from the original training run")
    return alternate


def verify_selection(folder, label, model, state, *, timing="standard", steps=32, alternate=None):
    """Keep the exported model tied to the actual audition, even after copying a run."""
    from .evaluation import inputs
    result = read(folder / "report.json")
    candidate = result["checkpoints"].get(label, {})
    if (result.get("selected") != label or candidate.get("status") != "PASS"
            or candidate.get("engine") != state["track"] or not result.get("laptop_attested")):
        raise ValueError("Choose a passing checkpoint in the laptop evaluation report first")
    _, samples, stamp = inputs(folder)
    if result["batch"] != stamp:
        raise ValueError("The test pack or samples have changed since evaluation")
    weights = sha(model if state["track"] == "f5" else model / "model.safetensors")
    identity = reference_identity(state, alternate)
    chosen = [s["meta"] for s in samples.values() if s["checkpoint"] == label]
    if len(chosen) != candidate["samples"] or not chosen or any(
        m.get("weights_sha256") != weights or
        any(m.get(k) != v for k, v in identity.items()) or
        m.get("f5_steps", 32) != steps or
        m.get("f5_timing", "standard") != timing for m in chosen
    ):
        raise ValueError("The selected model or voice reference differs from the audition")


def pack(root):
    with (root/"test.tsv").open(encoding="utf-8-sig", newline="") as src:
        items = list(csv.DictReader(src, delimiter="\t"))
    if not 12 <= len(items) <= 15 or [r["id"] for r in items] != [f"T{i+1:02d}" for i in range(len(items))]:
        raise ValueError("Expected 12 to 15 consecutive, unique evaluation lines")
    return items


def plan(items, engine, accent, *, evaluation=False, overrides=None):
    rows = []
    known = set()
    for item in items:
        tag = safe_id(item["id"])
        if tag in known:
            raise ValueError(f"{tag}: duplicate ID")
        known.add(tag)
        line = item.get("spoken") or item["text"]
        rendered = spoken.spoken_text(line, engine, accent, rephrased=item.get("qwen"),
                                      overrides=overrides, evaluation=evaluation)
        parts = spoken.chunks(rendered)
        if evaluation and len(parts) != 1:
            raise ValueError(f"{tag}: a test line must be one chunk for the stability measurement")
        rows.append({"id": tag, "text": item["text"], "chunks": parts, "hard": bool(item.get("hard"))})
    if not rows:
        raise ValueError("No lines to render")
    return rows


def accent_model():
    from ruaccent import RUAccent
    result = RUAccent()
    result.load(omograph_model_size="turbo3.1", use_dictionary=True, device="CPU")
    return result


def gpu():
    subprocess.run(["nvidia-smi", "--query-gpu=index,name,memory.total,memory.free",
                    "--format=csv"], check=True, timeout=20)
    import torch
    if not torch.cuda.is_available() or torch.cuda.get_device_capability(0)[0] < 8 or not torch.cuda.is_bf16_supported():
        raise RuntimeError("CUDA with native BF16 is required. Stop and confirm the GPU with the owner.")
    return torch


def f5_speed(line, timing="standard"):
    """Compensate for F5's UTF-8 byte budget and allow time for the onset."""
    length = len(line.encode("utf-8"))
    if not length or timing not in ("standard", "extended"):
        raise ValueError("Check F5 input and timing mode")
    if length < 10:
        return 1.0  # F5 1.2.0 applies a further 0.3 factor for very short inputs.
    regular = min(0.9, max(0.43, length * 0.015))
    if timing == "standard":
        return regular
    # A Latin letter contributes one byte and a Cyrillic letter two. A
    # pause and an English insertion need more time than the byte ratio gives.
    latin = len(re.findall("[A-Za-z]", line))
    return min(regular, 0.84 * length / (length + 10 + latin))


class Narrator:
    def __init__(self, engine, model, reference, vocab=None, *, timing="standard", steps=32,
                 reference_id=None):
        self.engine = engine
        self.timing = timing
        if engine != "f5" and (reference_id is not None or steps != 32 or timing != "standard"):
            raise ValueError("F5 settings are only available for F5")
        self.settings = {}
        if engine == "f5":
            self.set_steps(steps)
            self.set_reference(reference, reference_id)
        torch = self.torch = gpu()
        self.device = "cuda:0"
        self.settings.update(engine=engine, device=self.device, dtype="bf16",
                             gpu_name=torch.cuda.get_device_name(0),
                             total_vram_mib=torch.cuda.get_device_properties(0).total_memory/2**20)
        if engine == "f5":
            self.settings["f5_timing"] = timing
            from f5_tts.api import F5TTS
            if model.suffix != ".safetensors" or sha(vocab) != F5_HASHES[F5_VOCAB]:
                raise ValueError("Use the compact F5 export and its pinned Russian vocabulary")
            check_f5(model, vocab)
            self.settings.update(weights_sha256=sha(model), vocab_sha256=sha(vocab))
            # Loading directly on CUDA defaults to FP16 upstream. Load full precision on CPU,
            # then transfer only the synthesis network in BF16. Keep DSP and Vocos in FP32.
            self.net = F5TTS(model="F5TTS_v1_Base", ckpt_file=str(model), vocab_file=str(vocab),
                             use_ema=True, device="cpu")
            self.net.ema_model.to(device=self.device, dtype=torch.bfloat16).eval()
            self.net.ema_model.mel_spec.float()
            self.net.vocoder.to(device=self.device, dtype=torch.float32).eval()
            self.net.device = self.device
            if next(self.net.ema_model.transformer.parameters()).dtype != torch.bfloat16:
                raise RuntimeError("Unexpected F5 backbone precision")
        else:
            from qwen_tts import Qwen3TTSModel
            config = read(model / "config.json")
            if config.get("tts_model_type") != "custom_voice" or "igor" not in config["talker_config"]["spk_id"]:
                raise ValueError("Supply the trained Qwen custom_voice folder for speaker igor")
            self.settings["weights_sha256"] = sha(model / "model.safetensors")
            self.net = Qwen3TTSModel.from_pretrained(str(model), device_map=self.device,
                                                    dtype=torch.bfloat16, attn_implementation="sdpa")
            if next(self.net.model.talker.parameters()).dtype != torch.bfloat16:
                raise RuntimeError("Unexpected Qwen talker precision")
        torch.cuda.synchronize()

    def set_steps(self, steps):
        if self.engine != "f5" or type(steps) is not int or steps not in F5_STEPS:
            raise ValueError("F5 requires 32, 48 or 64 steps")
        self.settings["f5_steps"] = steps

    def set_reference(self, reference, reference_id=None):
        if self.engine != "f5":
            raise ValueError("Only F5 supports reference changes")
        self.ref, self.ref_text, identity = f5_reference(reference, reference_id)
        self.settings.pop("base_reference_sha256", None)
        self.settings.pop("base_ref_text_sha256", None)
        self.settings.update(identity)

    def utterance(self, line, seed):
        import numpy as np
        torch = self.torch
        random.seed(seed)
        np.random.seed(seed)
        torch.manual_seed(seed)
        with torch.inference_mode():
            if self.engine == "f5":
                speed = f5_speed(line, self.timing)
                # The API resets the global seed for every call.
                # The pinned F5 helper prints both transcripts even with show_info disabled.
                with redirect_stdout(io.StringIO()):
                    wav, rate, _ = self.net.infer(ref_file=str(self.ref), ref_text=self.ref_text,
                                                  gen_text=line, seed=seed, progress=None,
                                                  show_info=lambda *_: None,
                                                  nfe_step=self.settings["f5_steps"], speed=speed)
            else:
                wavs, rate = self.net.generate_custom_voice(text=line, speaker="igor", language="Russian")
                wav = wavs[0]
        return np.asarray(wav, dtype=np.float32).reshape(-1), int(rate)

    def render(self, row, seed, path, *, run_id, chunk_index, checkpoint):
        from .mastering import master
        torch = self.torch
        torch.cuda.synchronize()
        torch.cuda.reset_peak_memory_stats()
        start = time.perf_counter()
        clips = [self.utterance(line, (seed + i) % 2**32) for i, line in enumerate(row["chunks"])]
        torch.cuda.synchronize()
        elapsed = time.perf_counter() - start
        peak = torch.cuda.max_memory_reserved() / 2**20
        mastered = master(clips, path)
        stats = {**self.settings, **row, **mastered, "seed": seed, "checkpoint": checkpoint,
                 "run_id": run_id, "chunk_index": chunk_index, "peak_vram_mib": peak,
                 "elapsed_sec": elapsed, "total_elapsed_sec": time.perf_counter()-start,
                 "wav_sha256": sha(path)}
        dump(path.with_suffix(".json"), stats)


def generate(narrator, rows, out, checkpoint, seeds, evaluation):
    if len(set(seeds)) != len(seeds) or not 2 <= len(seeds) <= 3 or not all(0 <= s < 2**32 for s in seeds):
        raise ValueError("Use two or three distinct, nonnegative 32-bit seeds")
    if out.exists():
        raise FileExistsError(f"Use a fresh destination. Existing files are preserved at {out}")
    out.parent.mkdir(parents=True, exist_ok=True)
    job = uuid.uuid4().hex
    index = 0
    with tempfile.TemporaryDirectory(dir=out.parent) as tmp:
        stage = Path(tmp) / "takes"
        for seed in seeds:
            for row in rows:
                if not evaluation and seed != seeds[0] and not row["hard"]:
                    continue
                folder = stage / f"seed-{seed}"
                folder.mkdir(parents=True, exist_ok=True)
                narrator.render(row, seed, folder / (row["id"]+".wav"),
                                run_id=job, chunk_index=index+1, checkpoint=checkpoint)
                index += len(row["chunks"])
        if not evaluation:
            dump(stage / "choices.json", {r["id"]: None if r["hard"] else seeds[0] for r in rows})
        dump(stage / "session.json", {"run_id": job, "checkpoint": checkpoint, "seeds": seeds,
                                      "slides": rows, "engine": narrator.engine})
        stage.rename(out)


def select(folder):
    choices = read(folder / "choices.json")
    session = read(folder / "session.json")
    if set(choices) != {r["id"] for r in session["slides"]}:
        raise ValueError("The selection must cover every slide exactly once")
    selected = {}
    for tag, seed in choices.items():
        if type(seed) is not int or seed not in session["seeds"]:
            raise ValueError(f"Listen to {tag} and enter its chosen seed in choices.json")
        wav = inside(folder, f"seed-{seed}", safe_id(tag)+".wav")
        meta = read(wav.with_suffix(".json"))
        if (meta["wav_sha256"] != sha(wav) or meta["id"] != tag or meta["seed"] != seed
                or meta["run_id"] != session["run_id"]):
            raise ValueError("Audio does not match the reviewed run")
        selected[tag] = wav
    with tempfile.TemporaryDirectory(dir=folder) as temp:
        dest = Path(temp)/"slides"
        dest.mkdir()
        for wav in selected.values():
            shutil.copyfile(wav, dest/wav.name)
        dump(dest/"chosen.json", choices)
        dest.rename(folder/"slides")


def main(argv=None):
    # F5 1.2.0 caches a temporary WAV without deleting it on Python 3.11.
    # Confine temporary references to this job and clean up even on exceptions.
    os.umask(0o077)
    temp = LAB / "temp"
    temp.mkdir(parents=True, exist_ok=True)
    previous = tempfile.tempdir
    with tempfile.TemporaryDirectory(dir=temp) as private:
        tempfile.tempdir = private
        try:
            return run_cli(argv)
        finally:
            tempfile.tempdir = previous


def run_cli(argv=None):
    p = argparse.ArgumentParser(description=__doc__)
    sub = p.add_subparsers(dest="action", required=True)
    use = sub.add_parser("select")
    use.add_argument("--job", required=True)
    for mode in ("pack", "slides", "preview"):
        q = sub.add_parser(mode)
        q.add_argument("--engine", choices=["f5", "qwen"], required=True)
        if mode != "pack":
            q.add_argument("--script", required=True, help="Local slides JSON relative to workspace/voice-lab")
        if mode != "preview":
            q.add_argument("--run", required=True, help="Training run ID")
            q.add_argument("--evaluation", default="evaluation", help="Evaluation directory under workspace/voice-lab")
            q.add_argument("--dataset", default="v001")
            q.add_argument("--seeds", nargs="+", type=int, default=[17, 43, 79])
            q.add_argument("--checkpoint", help="Exported name from the training manifest")
            q.add_argument("--f5-timing", choices=["standard", "extended"], default="standard")
            q.add_argument("--f5-steps", type=int, choices=F5_STEPS, help="F5 solver steps (default 32)")
            q.add_argument("--reference-id", help="Three-digit approved training line for F5")
        if mode == "slides":
            q.add_argument("--job", required=True)
    args = p.parse_args(argv)
    os.environ.update(HF_HOME=str(LAB/"cache/huggingface"), HF_HUB_DISABLE_TELEMETRY="1", DO_NOT_TRACK="1")
    if args.action == "select":
        return select(inside(LAB, "exports", safe_id(args.job)))
    if args.action != "preview" and args.engine != "f5" and (
        args.f5_timing != "standard" or args.f5_steps is not None or args.reference_id is not None
    ):
        raise ValueError("F5 settings are only available for F5")
    evaluation = args.action == "pack"
    root = inside(LAB, safe_id(getattr(args, "evaluation", "evaluation")))
    doc = {} if evaluation else read(inside(LAB, args.script))
    rows = plan(pack(root) if evaluation else doc["slides"], args.engine, accent_model(),
                evaluation=evaluation, overrides=doc.get("pronunciations"))
    if args.action == "preview":
        print(json.dumps(rows, indent=2, ensure_ascii=False))
        return
    steps = args.f5_steps or 32
    run = inside(LAB, "runs", safe_id(args.run))
    state = read(run / "manifest.json")
    if state["track"] != args.engine or state["status"] != "trained":
        raise ValueError("Only completed training runs of this engine can be rendered")
    models = state["checkpoints"]
    if args.checkpoint:
        if args.checkpoint not in models:
            raise ValueError("Checkpoint is absent from the training manifest")
        models = [args.checkpoint]
    if not models or (not evaluation and len(models) != 1):
        raise ValueError("Specify a single --checkpoint for production")
    reference = inside(LAB, "datasets", safe_id(args.dataset))
    alternate = verify_reference(reference, state, reference_id=args.reference_id)
    identity = reference_identity(state, alternate)
    for filename in models:
        cp = inside(run, "models", safe_id(filename))
        label = safe_id(args.run+"."+cp.stem)
        if not evaluation:
            verify_selection(root, label, cp, state, timing=args.f5_timing, steps=steps, alternate=alternate)
        out = inside(root, "samples", label) if evaluation else inside(LAB, "exports", safe_id(args.job))
        speaker = Narrator(args.engine, cp, reference, run/"vocab.txt", timing=args.f5_timing,
                           steps=steps, reference_id=args.reference_id)
        if args.engine != "f5":
            speaker.settings.update(identity)
        elif any(speaker.settings.get(k) != v for k, v in identity.items()):
            raise ValueError("Reference changed during setup")
        generate(speaker, rows, out, label, args.seeds, evaluation)
        print(out)
        del speaker
        import gc
        import torch
        gc.collect()
        torch.cuda.empty_cache()


if __name__ == "__main__":
    try:
        main()
    except (ValueError, KeyError, OSError, ImportError, RuntimeError, subprocess.SubprocessError) as error:
        sys.exit(f"Voice rendering stopped: {error}")
