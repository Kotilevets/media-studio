"""Local, single-GPU F5 and Qwen training. Planning never downloads anything."""
from __future__ import annotations

import argparse
import csv
import hashlib
import json
import math
import os
import re
import shutil
import subprocess
import sys
import urllib.request
import wave
from importlib.metadata import distribution
from pathlib import Path

LAB = Path(__file__).resolve().parents[1] / "workspace" / "voice-lab"
F5_REPO = "Misha24-10/F5-TTS_RUSSIAN"
F5_REV = "ea166adeae4c80ec5ee423a671e2bdb83906cf84"
F5_WEIGHTS = "F5TTS_v1_Base_v4_winter/model_212000.safetensors"
F5_VOCAB = "F5TTS_v1_Base/vocab.txt"
F5_HASHES = {
    F5_WEIGHTS: "a8b94156ad14cee4ad7e0451673b8a7ac633c0bc099964e49bdaa54223b09566",
    F5_VOCAB: "2a05f992e00af9b0bd3800a8d23e78d520dbd705284ed2eedb5f4bd29398fa3c",
}
F5_SOURCE = {
    "train/README.md": "923790a294ea6cf01755864f2da205dc548f876ff2000709252740e7d2f52bc3",
    "train/datasets/prepare_csv_wavs.py": "8e1f716b9bc71ed28bb45fdc72e17286f77a9f29aef74fd81e95011bb3784321",
    "train/finetune_cli.py": "c04786bf9631406fbea26b1b51f469fa6e7ddb9a3607090baa217ef45c23c4ae",
    "model/trainer.py": "3fbbfd616eebb662a7c2e200e47008628e297cd6d87d4bcc2a48bb389a50f517",
    "model/dataset.py": "7dee4d3169f1e177895ab59d10cc5afe7add86c4036f8703696267ea0e3d16c3",
}
QWEN_REV = "022e286b98fbec7e1e916cb940cdf532cd9f488e"
QWEN_SOURCE = {
    "README.md": "7a0bb1d3396ff4a41ff5958ba5db0b87547ac05df91874208d530e73e8be476f",
    "sft_12hz.py": "74d4359bff1ac5eddaca99f0cb5a8b76a55ffbd94af0ab50bffd49aee0e5c473",
    "prepare_data.py": "d5ed3611e85aadae0ade2b2ab4fa921bb0fdcd8dad8f62c518b75497fcb02b9c",
    "dataset.py": "fd15ee9e71822d9fc1cdf8eb6d6f042836d186e95de5920087d80828cf98a1cb",
}
QWEN_BASE = "Qwen/Qwen3-TTS-12Hz-1.7B-Base"
QWEN_TOKENIZER = "Qwen/Qwen3-TTS-Tokenizer-12Hz"
QWEN_MODELS = {
    QWEN_BASE: "fd4b254389122332181a7c3db7f27e918eec64e3",
    QWEN_TOKENIZER: "7dd38ad4e9bad454aae9cd937d0cd577604fe229",
}


def require(condition, message):
    if not condition:
        raise ValueError(message)


def sha(path):
    with path.open("rb") as stream:
        return hashlib.file_digest(stream, "sha256").hexdigest()


def jsonl(path):
    return [json.loads(line) for line in path.read_text(encoding="utf-8-sig").splitlines() if line.strip()]


def pcm_hash(path, reference=False):
    with wave.open(str(path), "rb") as wav:
        require((wav.getnchannels(), wav.getframerate(), wav.getsampwidth(), wav.getcomptype())
                == (1, 24000, 3, "NONE"), f"{path.name} must be finalized mono 24 kHz PCM24")
        n = wav.getnframes()
        require((10 if reference else 2) * 24000 <= n <= 15 * 24000, f"Bad duration: {path.name}")
        data = wav.readframes(n)
        require(len(data) == n * 3, f"Truncated audio: {path.name}")
        return hashlib.sha256(data).hexdigest()


def dataset_rows(root):
    """Rebase absolute manifest paths on the training host, never follow foreign paths."""
    root = root.resolve()
    manifest = json.loads((root / "manifest.json").read_text(encoding="utf-8"))
    hashes = manifest["files"]
    for name in hashes:
        require((root / name).resolve().is_relative_to(root), "File outside the dataset manifest root")
    verify_files(root, hashes)

    def audio(value, folder="f5/wavs"):
        require(isinstance(value, str) and value, "Missing audio path")
        portable = Path(value.replace("\\", "/"))
        relative = Path(folder) / portable.name
        require(portable.parts[-len(relative.parts):] == relative.parts and relative.as_posix() in hashes,
                f"Invalid {folder} manifest path: {portable.name}")
        return root / relative

    ref = root / "reference.wav"
    ref_hash = pcm_hash(ref, reference=True)
    require((root / "reference.txt").read_text(encoding="utf-8").strip(), "Missing reference text")
    val = jsonl(root / "val.jsonl")
    held_out = {pcm_hash(audio(row["audio"], "val/wavs")) for row in val}
    require(held_out and len(held_out) == len(val), "Missing or duplicate validation clips")
    require(ref_hash not in held_out, "Reference leaks validation audio")
    with (root / "f5/metadata.csv").open(newline="", encoding="utf-8-sig") as f:
        reader = csv.DictReader(f, delimiter="|")
        require(reader.fieldnames == ["audio_file", "text"], "Expected audio_file|text")
        f5 = [(audio(r["audio_file"]), r["text"].strip()) for r in reader]
    qwen = []
    for row in jsonl(root / "qwen/train_raw.jsonl"):
        require(audio(row["ref_audio"], "") == ref, "Every Qwen row must use reference.wav")
        qwen.append({"audio": str(audio(row["audio"])), "ref_audio": str(ref), "text": row["text"].strip()})
    train = {pcm_hash(p): text for p, text in f5}
    other = {pcm_hash(Path(r["audio"])): r["text"] for r in qwen}
    require(train and len(train) == len(f5) == len(qwen) and train.keys() == other.keys(),
            "F5 and Qwen must contain the same unique training audio")
    require(not held_out.intersection(train), "Train/validation audio leakage")
    require(ref_hash in train, "Reference must come from training audio")
    require(all(train.values()) and all(other.values()), "Empty training transcript")
    require({h: text.replace("+", "") for h, text in train.items()} == other,
            "F5 and Qwen transcripts differ beyond stress marks")
    require((root / "reference.f5.txt").read_text(encoding="utf-8").strip() == train[ref_hash]
            and (root / "reference.txt").read_text(encoding="utf-8").strip() == other[ref_hash],
            "Reference transcripts do not match the approved training clip")
    require(sorted(p.stem for p, _ in f5) == manifest["train_ids"]
            and sorted(row["id"] for row in val) == manifest["validation_ids"]
            and len(val) == max(1, round(0.05 * (len(val) + len(f5)))), "Unexpected 95/5 split")
    fingerprint = hashlib.sha256(json.dumps([train, other, sorted(held_out), ref_hash],
                                             sort_keys=True).encode()).hexdigest()
    return f5, qwen, {"train": len(f5), "validation": len(val), "fingerprint": fingerprint}


def select_gpu(output, visible):
    options = []
    allowed = None if visible is None else visible.split(",")
    for index, name, uuid, total, free in csv.reader(output.splitlines(), skipinitialspace=True):
        if allowed is not None and index not in allowed and uuid not in allowed:
            continue
        options.append(dict(index=int(index), name=name, uuid=uuid, total_mib=int(total), free_mib=int(free)))
    require(options, "No visible NVIDIA GPU. Stop and ask the owner for a CUDA training host.")
    return max(options, key=lambda g: g["free_mib"])


def gpu_check(track):
    try:
        out = subprocess.check_output(
            ["nvidia-smi", "--query-gpu=index,name,uuid,memory.total,memory.free",
             "--format=csv,noheader,nounits"], text=True, timeout=20)
    except (OSError, subprocess.SubprocessError) as err:
        raise ValueError("nvidia-smi failed. Stop and ask the owner for the CUDA training host.") from err
    gpu = select_gpu(out, os.getenv("CUDA_VISIBLE_DEVICES"))
    os.environ.update(CUDA_VISIBLE_DEVICES=gpu["uuid"], CUDA_DEVICE_ORDER="PCI_BUS_ID")
    # Release the probe's CUDA context before launching either trainer.
    probe = """import json, torch
if not torch.cuda.is_available():
    raise SystemExit('CUDA unavailable. Stop and ask for the CUDA training machine.')
dtype = torch.bfloat16 if torch.cuda.get_device_capability()[0] >= 8 else torch.float16
x = torch.ones((8, 8), device='cuda:0', dtype=dtype)
(x @ x).sum().item()
print(json.dumps(dict(torch=torch.__version__, precision='bf16' if dtype == torch.bfloat16 else 'fp16')))
"""
    gpu.update(json.loads(subprocess.check_output([sys.executable, "-c", probe], text=True, timeout=60)))
    require(track != "qwen" or gpu["precision"] == "bf16", "Official Qwen SFT needs a bf16 GPU.")
    return gpu


def check_f5_lr(track, f5_lr):
    if f5_lr is not None:
        require(track == "f5", "--f5-lr is only valid for F5")
        require(math.isfinite(f5_lr) and f5_lr > 0, "--f5-lr must be finite and positive")


def schedule(track, free_mib, count, epochs=None, save_every=5, batch=None, f5_lr=None):
    check_f5_lr(track, f5_lr)
    if track == "qwen":
        epochs = 5 if epochs is None else epochs
        require(3 <= epochs <= 10, "Qwen needs 3–10 epochs")
        automatic = 4 if free_mib >= 32000 else 2 if free_mib >= 22528 else 1
        return dict(batch=batch or automatic, epochs=epochs, lr=2e-5, save_every=1)
    epochs = 30 if epochs is None else epochs
    require(20 <= epochs <= 50 and 5 <= save_every <= 10, "Expected 20–50 F5 epochs, save every 5–10")
    batch = batch or (8 if free_mib >= 32000 else 4 if free_mib >= 22528 else 2 if free_mib >= 14336 else 1)
    updates = math.ceil(count / batch)
    lr = 1e-5 if f5_lr is None else f5_lr
    return dict(batch=batch, epochs=epochs, lr=lr, save_every=save_every, updates=updates,
                warmup=max(1, min(500, round(updates * epochs * 0.05))))


def verify_files(root, hashes):
    for name, digest in hashes.items():
        require(sha(root / name) == digest, f"Unexpected file hash: {name}. Verify the pinned release.")


def f5_command(run, checkpoint, plan):
    interval = plan["updates"] * plan["save_every"]
    return [sys.executable, "-m", "f5_tts.train.finetune_cli", "--exp_name", "F5TTS_v1_Base",
            "--dataset_name", "igor", "--tokenizer", "custom", "--tokenizer_path", str(run / "vocab.txt"),
            "--finetune", "--pretrain", str(checkpoint), "--learning_rate", str(plan["lr"]),
            "--epochs", str(plan["epochs"]), "--batch_size_type", "sample",
            "--batch_size_per_gpu", str(plan["batch"]), "--grad_accumulation_steps", "1",
            "--num_warmup_updates", str(plan["warmup"]), "--save_per_updates", str(interval),
            "--last_per_updates", str(interval), "--keep_last_n_checkpoints", "-1"]


def check_f5(checkpoint, vocab):
    from safetensors import safe_open
    tokens = vocab.read_text(encoding="utf-8").splitlines()
    require(len(set(tokens)) == len(tokens) == 2545 and {"+", "ё", "Ё"} <= set(tokens), "Unexpected vocabulary")
    with safe_open(str(checkpoint), framework="pt", device="cpu") as state:
        keys = set(state.keys())
        text = "ema_model.transformer.text_embed.text_embed.weight"
        require(text in keys and state.get_slice(text).get_shape() == [len(tokens) + 1, 512],
                "Checkpoint and Russian vocabulary do not match")
        blocks = {k.split(".")[3] for k in keys if k.startswith("ema_model.transformer.transformer_blocks.")}
        require(blocks == set(map(str, range(22))), "Expected F5TTS_v1_Base with 22 DiT blocks")


def train_f5(run, rows, plan):
    from huggingface_hub import hf_hub_download
    pkg = distribution("f5-tts")
    require(pkg.version == "1.2.0", "Install f5-tts==1.2.0")
    source = Path(pkg.locate_file("f5_tts"))
    verify_files(source, F5_SOURCE)
    # Both F5 paths are fixed relative to files('f5_tts'). Mirror the wheel
    # inside this run, with its own data/ and ckpts/, never edit site-packages.
    local = run / "src/f5_tts"
    shutil.copytree(source, local, ignore=shutil.ignore_patterns("__pycache__"))
    (local / "__init__.py").touch()
    os.environ["PYTHONPATH"] = str(local.parent)
    for name, digest in F5_HASHES.items():
        file = Path(hf_hub_download(F5_REPO, name, revision=F5_REV))
        require(sha(file) == digest, f"Invalid {name} checksum")
        if name == F5_WEIGHTS:
            checkpoint = file
        else:
            shutil.copyfile(file, run / "vocab.txt")
    check_f5(checkpoint, run / "vocab.txt")
    vocab_dir = run / "data/Emilia_ZH_EN_pinyin"
    vocab_dir.mkdir(parents=True)
    shutil.copyfile(run / "vocab.txt", vocab_dir / "vocab.txt")
    with (run / "metadata.csv").open("w", encoding="utf-8", newline="") as out:
        writer = csv.writer(out, delimiter="|")
        writer.writerow(["audio_file", "text"])
        writer.writerows(rows)
    data = run / "data/igor_custom"
    subprocess.run([sys.executable, "-m", "f5_tts.train.datasets.prepare_csv_wavs",
                    str(run / "metadata.csv"), str(data), "--workers", "4"], cwd=run, check=True)
    from datasets import Dataset
    prepared = Dataset.from_file(str(data / "raw.arrow"))
    require(list(prepared["audio_path"]) == [str(p) for p, _ in rows], "F5 skipped or reordered input clips")
    vocab = set((run / "vocab.txt").read_text(encoding="utf-8").splitlines())
    for index, tokens in enumerate(prepared["text"]):
        require(not set(tokens).difference(vocab), f"Out-of-vocabulary F5 token on training line {index + 1}")
        require(tokens.count("+") == rows[index][1].count("+"), "F5 preparation removed stress marks")
    subprocess.run(f5_command(run, checkpoint, plan), cwd=run, check=True)
    export_f5(run, plan)


def export_f5(run, plan):
    import torch
    from safetensors.torch import save_file
    # Avoid loading the optimizer onto the inference laptop.
    (run / "models").mkdir()
    for epoch in range(1, plan["epochs"] + 1):
        if epoch % plan["save_every"] and epoch != plan["epochs"]:
            continue
        update = epoch * plan["updates"]
        name = "model_last.pt" if epoch == plan["epochs"] else f"model_{update}.pt"
        state = torch.load(run / "ckpts/igor" / name, weights_only=True, map_location="cpu", mmap=True)
        require(state["update"] == update, "F5 checkpoint schedule differs from the training plan")
        target = run / "models" / f"epoch-{epoch:03d}.safetensors"
        save_file(state["ema_model_state_dict"], str(target))
        check_f5(target, run / "vocab.txt")
        del state


def qwen_commands(run, snapshots, plan):
    # Upstream fixes tokenization batches at 32 and exposes no CLI switch.
    # Override only that constant in the process running the official main.
    size = min(8, 2 * plan["batch"])
    prepare = [sys.executable, "-c", f"import prepare_data as p; p.BATCH_INFER_NUM = {size}; p.main()",
               "--device", "cuda:0", "--tokenizer_model_path", snapshots[QWEN_TOKENIZER],
               "--input_jsonl", str(run / "train_raw.jsonl"),
               "--output_jsonl", str(run / "train_with_codes.jsonl")]
    train = [sys.executable, "sft_12hz.py", "--init_model_path", snapshots[QWEN_BASE],
             "--output_model_path", str(run / "models"), "--train_jsonl", str(run / "train_with_codes.jsonl"),
             "--batch_size", str(plan["batch"]), "--lr", str(plan["lr"]),
             "--num_epochs", str(plan["epochs"]), "--speaker_name", "igor"]
    return prepare, train


def train_qwen(run, rows, plan):
    from huggingface_hub import snapshot_download
    require(distribution("qwen-tts").version == "0.1.1", "Install qwen-tts==0.1.1")
    subprocess.run([sys.executable, "-c", "import flash_attn, torch; from qwen_tts import Qwen3TTSTokenizer"],
                   check=True)
    scripts = run / "finetuning"
    scripts.mkdir()
    for name in QWEN_SOURCE:
        url = f"https://raw.githubusercontent.com/QwenLM/Qwen3-TTS/{QWEN_REV}/finetuning/{name}"
        with urllib.request.urlopen(url, timeout=60) as stream:
            (scripts / name).write_bytes(stream.read(1024 * 1024))
    verify_files(scripts, QWEN_SOURCE)
    # The official SFT script copies the base directory on each save and
    # opens config.json on disk. A repo ID alone fails at the first epoch.
    snapshots = {repo: snapshot_download(repo, revision=revision, allow_patterns=[
        "*.json", "*.txt", "*.safetensors", "speech_tokenizer/*",
    ]) for repo, revision in QWEN_MODELS.items()}
    prepare, train = qwen_commands(run, snapshots, plan)
    with (run / "train_raw.jsonl").open("w", encoding="utf-8") as file:
        for row in rows:
            print(json.dumps(row, ensure_ascii=False), file=file)
    subprocess.run(prepare, cwd=scripts, check=True)
    coded = jsonl(run / "train_with_codes.jsonl")
    require(len(coded) == len(rows), "Qwen preparation changed the number of examples")
    for row, item in zip(rows, coded):
        codes = item.pop("audio_codes")
        require(item == row and codes and all(len(frame) == 16 for frame in codes), "Bad Qwen audio codes")
    subprocess.run(train, cwd=scripts, check=True)
    for epoch in range(plan["epochs"]):
        model = run / "models" / f"checkpoint-epoch-{epoch}"
        config = json.loads((model / "config.json").read_text(encoding="utf-8"))
        require(config["tts_model_type"] == "custom_voice" and config["talker_config"]["spk_id"] == {"igor": 3000}
                and (model / "model.safetensors").stat().st_size, f"Bad Qwen checkpoint at epoch {epoch}")


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("track", choices=("f5", "qwen"))
    parser.add_argument("--dataset", required=True, type=Path)
    parser.add_argument("--run-id", required=True)
    parser.add_argument("--epochs", type=int)
    parser.add_argument("--f5-lr", type=float, help="F5 learning rate (default 1e-5)")
    parser.add_argument("--save-every", type=int, help="F5 epochs between checkpoints, 5 to 10")
    parser.add_argument("--batch", type=int, help="Override the detected per-GPU batch in samples")
    parser.add_argument("--execute", action="store_true", help="Download pinned dependencies and start training")
    args = parser.parse_args(argv)
    require(re.fullmatch(r"[a-z0-9][a-z0-9_-]{0,80}", args.run_id), "Invalid run ID")
    require(args.batch is None or args.batch > 0, "Batch must be positive")
    check_f5_lr(args.track, args.f5_lr)
    require(args.track == "f5" or args.save_every is None, "Qwen always saves every epoch")
    run = LAB / "runs" / args.run_id
    require(run.resolve().is_relative_to(LAB.resolve()) and not run.exists(), "Use a fresh local run ID")
    gpu = gpu_check(args.track)
    f5, qwen, split = dataset_rows(args.dataset)
    plan = schedule(args.track, gpu["free_mib"], len(f5), args.epochs,
                    5 if args.save_every is None else args.save_every, args.batch, f5_lr=args.f5_lr)
    source = (dict(repository=F5_REPO, revision=F5_REV, sha256=F5_HASHES, package="f5-tts==1.2.0")
              if args.track == "f5" else dict(scripts=QWEN_REV, repositories=QWEN_MODELS, package="qwen-tts==0.1.1"))
    verified = json.loads((args.dataset / "manifest.json").read_text(encoding="utf-8"))["files"]
    reference = {name: verified[name] for name in ("reference.wav", "reference.f5.txt")}
    manifest = dict(track=args.track, run_id=args.run_id, gpu=gpu, source=source, split=split,
                    reference=reference, plan=plan)
    print(json.dumps(manifest, indent=2), flush=True)
    if not args.execute:
        print("Plan only. Use --execute on the training host to begin.")
        return
    os.umask(0o077)
    run.mkdir(parents=True, exist_ok=False)
    os.environ.update(WANDB_MODE="disabled", HF_HUB_DISABLE_TELEMETRY="1", DO_NOT_TRACK="1",
                      ACCELERATE_MIXED_PRECISION=gpu["precision"], PYTHONUTF8="1",
                      HF_HOME=str(LAB / "cache/huggingface"))
    record = run / "manifest.json"
    manifest["status"] = "started"
    record.write_text(json.dumps(manifest, indent=2), encoding="utf-8")
    if args.track == "f5":
        train_f5(run, f5, plan)
    else:
        train_qwen(run, qwen, plan)
    manifest["status"] = "trained"
    manifest["checkpoints"] = sorted(path.name for path in (run / "models").iterdir())
    record.write_text(json.dumps(manifest, indent=2), encoding="utf-8")
    print(f"Saved candidates to {run / 'models'}. Evaluation is still required.")


if __name__ == "__main__":
    try:
        main()
    except (ValueError, KeyError, ImportError, OSError, subprocess.SubprocessError, wave.Error) as error:
        sys.exit(f"Training stopped: {error}")
