"""Local, single-consumer Voice Lab worker. See BRIDGE.md."""
from __future__ import annotations

import os
import re
import subprocess
import sys
import tempfile
import time

from . import inference as v

MODELS = {
    "f5-v002": ("igor-v002-f5-01", "epoch-025", "evaluation-v002-final"),
    "f5-v003": ("igor-v003-low", "epoch-020", "evaluation-v003"),
}
QUEUE = v.LAB / "bridge"
UUID = re.compile(r"[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}")


def validate(request):
    if not isinstance(request, dict) or type(request.get("deadline")) is not int:
        raise ValueError("Invalid job")
    if not time.time() * 1000 < request["deadline"] <= time.time() * 1000 + 960_000:
        raise ValueError("Expired job")
    if request.get("operation") == "align" and set(request) == {"operation", "deadline"}:
        return
    if request.get("operation") != "speak" or request.get("engine") not in MODELS or set(request) != {
            "operation", "engine", "deadline", "scenes"}:
        raise ValueError("Invalid Voice Lab operation")
    scenes = request["scenes"]
    if not isinstance(scenes, list) or not 1 <= len(scenes) <= 100:
        raise ValueError("Invalid batch")
    ids = set()
    for row in scenes:
        if (not isinstance(row, dict) or set(row) != {"id", "text", "seed"}
                or not isinstance(row["id"], str) or not re.fullmatch(r"[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}", row["id"])
                or row["id"].lower() in ids or not isinstance(row["text"], str) or not row["text"].strip()
                or len(row["text"]) > 4000 or type(row["seed"]) is not int or not 0 <= row["seed"] < 2**32):
            raise ValueError("Invalid scene, text or seed")
        ids.add(row["id"].lower())


def speak(folder, request):
    run_id, epoch, evaluation = MODELS[request["engine"]]
    run = v.inside(v.LAB, "runs", run_id)
    state = v.read(v.inside(run, "manifest.json"))
    label = run_id + "." + epoch
    model = v.inside(run, "models", epoch + ".safetensors")
    if (state["track"] != "f5" or state["run_id"] != run_id or state["status"] != "trained"
            or model.name not in state["checkpoints"]):
        raise ValueError("Missing trained checkpoint")
    reference = v.inside(v.LAB, "datasets", "v002")
    v.verify_reference(reference, state)
    v.verify_selection(v.inside(v.LAB, evaluation), label, model, state, timing="extended", steps=32)
    rows = v.plan(request["scenes"], "f5", v.accent_model())
    speaker = v.Narrator("f5", model, reference, v.inside(run, "vocab.txt"), timing="extended", steps=32)
    if any(speaker.settings.get(k) != val for k, val in v.reference_identity(state).items()):
        raise ValueError("Reference changed during setup")
    index = 1
    for row, scene in zip(rows, request["scenes"], strict=True):
        if not folder.exists() or request["deadline"] < time.time() * 1000:
            raise TimeoutError("Job cancelled")
        speaker.render(row, scene["seed"], v.inside(folder, "take-" + row["id"] + ".wav"),
                       run_id=folder.name, chunk_index=index, checkpoint=label)
        index += len(row["chunks"])


def execute(folder):
    request = v.read(v.inside(folder, "active.json"))
    validate(request)
    result = {"ok": True}
    if request["operation"] == "speak":
        if os.environ.get("CUDA_VISIBLE_DEVICES") == "":
            raise RuntimeError("The CPU bridge only supports alignment")
        speak(folder, request)
    else:
        from .align_words import align
        audio = v.inside(folder, "input.wav")
        if not audio.is_file() or audio.stat().st_size > 90_000_000:
            raise ValueError("Expected a single scene WAV")
        with audio.open("rb") as stream:
            header = stream.read(12)
        if header[:4] != b"RIFF" or header[8:] != b"WAVE":
            raise ValueError("Missing WAV header")
        result["words"] = align(audio)
    v.dump(v.inside(folder, "result.tmp"), result)


def serve():
    # Keep the heartbeat alive while a child owns the lease. A child exits and
    # frees its CUDA context before the result becomes visible to the studio.
    ready = v.inside(QUEUE, "ready")
    while True:
        ready.touch()
        for folder in QUEUE.iterdir():
            if not UUID.fullmatch(folder.name) or folder.is_symlink() or not folder.is_dir():
                continue
            try:
                request = v.inside(folder, "request.json")
                if not request.is_file() or request.stat().st_size > 2_000_000:
                    continue
                request.rename(v.inside(folder, "active.json"))
                cmd = ["flock", "-w", "300", "/gpu-lock/heavy.lock",
                       sys.executable, "-B", "-m", "voice_lab.bridge", folder.name]
                with subprocess.Popen(cmd, stdin=subprocess.DEVNULL) as child:
                    while child.poll() is None:
                        ready.touch()
                        try:
                            child.wait(timeout=1)
                        except subprocess.TimeoutExpired:
                            continue
                if not folder.is_dir():
                    continue
                output = v.inside(folder, "result.tmp")
                if child.returncode:
                    print("Voice Lab job failed under the shared lease", flush=True)
                    v.dump(v.inside(folder, "failed.tmp"), {"ok": False})
                    output = folder / "failed.tmp"
                output.rename(v.inside(folder, "result.json"))
            except (OSError, ValueError):
                # The studio can cancel and remove its private queue directory.
                continue
        time.sleep(0.25)


def main():
    if os.environ.get("V2_NO_CLOUD") != "1" or os.environ.get("HF_HUB_OFFLINE") != "1":
        raise RuntimeError("Start the offline Voice Lab container via start_bridge")
    os.umask(0o077)
    QUEUE.mkdir(exist_ok=True)
    if QUEUE.is_symlink():
        raise ValueError("Unexpected bridge link")
    if len(sys.argv) == 1:
        print("Voice Lab ready for local studio jobs", flush=True)
        return serve()
    if len(sys.argv) != 2 or not UUID.fullmatch(sys.argv[1]):
        raise ValueError("Invalid job ID")
    temp = v.inside(v.LAB, "temp")
    temp.mkdir(exist_ok=True)
    with tempfile.TemporaryDirectory(dir=temp) as private:
        tempfile.tempdir = private
        try:
            execute(v.inside(QUEUE, sys.argv[1]))
        except Exception as error:
            # Never write transcripts, private filenames or reference data to Docker logs.
            print(f"Voice Lab failed ({type(error).__name__})", file=sys.stderr)
            return 1


if __name__ == "__main__":
    sys.exit(main())
