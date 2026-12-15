"""Choose the Compose files from Docker's capabilities, without sourcing .env."""
import argparse
import json
import shutil
import subprocess
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
BASE = ["compose", "-f", "docker-compose.yml"]
GPU = ["-f", "docker-compose.gpu.yml"]


def docker(*args, timeout=30):
    # Compose's resolved configuration contains credentials. Never print it.
    result = subprocess.run(["docker", *args], cwd=ROOT, timeout=timeout,
                            stdout=subprocess.PIPE, stderr=subprocess.PIPE,
                            encoding="utf-8", errors="replace", stdin=subprocess.DEVNULL)
    if result.returncode:
        raise RuntimeError(f"Docker {args[0]} failed")
    return result.stdout.strip()


def probe_gpu():
    # A host driver alone does not tell us whether Docker can use the device.
    image = "media-studio-tts"
    try:
        docker("image", "inspect", "--format", "{{.Id}}", image)
    except RuntimeError:
        image = "ubuntu:22.04"
    try:
        return docker("run", "--rm", "--network", "none", "--gpus", "1",
                      "--entrypoint", "nvidia-smi", image,
                      "--query-gpu=name,memory.total", "--format=csv,noheader", timeout=90)
    except (RuntimeError, subprocess.TimeoutExpired):
        return ""


def select_backend(requested, runtimes):
    if requested not in ("auto", "cpu", "nvidia"):
        raise ValueError("STUDIO_ACCELERATOR must be auto, cpu or nvidia.")
    if requested != "cpu" and (requested == "nvidia" or "nvidia" in runtimes
                               or shutil.which("nvidia-smi") or Path("/dev/dxg").exists()
                               or Path("/dev/nvidiactl").exists()):
        gpu = probe_gpu()
        if gpu and "no devices" not in gpu.lower():
            print(f"Docker NVIDIA device: {gpu}", file=sys.stderr)
            return "nvidia"
        if requested == "nvidia":
            raise RuntimeError("Docker cannot access NVIDIA. Check the driver and Docker GPU "
                               "support or set STUDIO_ACCELERATOR=cpu.")
        print("NVIDIA probe failed. Using CPU.", file=sys.stderr)
    return "cpu"


def detect(override=None):
    try:
        docker("compose", "version")
        info = docker("info", "--format", "{{.OSType}}|{{.Architecture}}|{{.NCPU}}|"
                      "{{.MemTotal}}|{{range $k, $v := .Runtimes}}{{$k}} {{end}}")
    except RuntimeError as error:
        raise RuntimeError("Start Docker with Linux containers and the Compose v2 plugin. "
                           "On WSL, enable Docker Desktop integration.") from error
    os_type, arch, cpus, ram, runtimes = info.split("|")
    if os_type != "linux" or arch not in ("x86_64", "amd64"):
        raise RuntimeError(f"Docker reports {os_type}/{arch}. This build requires Linux x86-64 containers.")
    gib = int(ram) / 2**30
    print(f"Docker {os_type}/{arch}, {cpus} CPUs, {gib:.1f} GiB RAM", file=sys.stderr)
    if gib < 7.5:
        print("Low Docker RAM. Large renders or local speech may run out of memory.", file=sys.stderr)
    try:
        config = json.loads(docker(*BASE, "config", "--format", "json"))
    except RuntimeError as error:
        raise RuntimeError("Check Docker Compose and .env with 'docker compose config --quiet'.") from error
    requested = override or config["x-studio-accelerator"]
    backend = select_backend(requested, runtimes.split())
    if backend == "nvidia":
        docker(*BASE, *GPU, "config", "--quiet")
    print(f"Media Studio: {backend} (requested {requested})", file=sys.stderr)
    return {"backend": backend, "requested": requested}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--accelerator", choices=["auto", "cpu", "nvidia"])
    parser.add_argument("--json", action="store_true")
    args = parser.parse_args()
    try:
        report = detect(args.accelerator)
    except (ValueError, KeyError, OSError, RuntimeError, subprocess.TimeoutExpired) as error:
        sys.exit(f"FAIL: {error}")
    print(json.dumps(report) if args.json else report["backend"])


if __name__ == "__main__":
    main()
