"""Launch the optional local Voice Lab bridge with the studio's existing image and lock."""
import argparse
from pathlib import Path
import subprocess


def command(root, lab, cpu):
    fmt = '{{.Image}} {{range .Mounts}}{{if eq .Destination "/gpu-lock"}}{{.Name}}{{end}}{{end}}'
    info = subprocess.check_output(["docker", "inspect", "ms-tts", "--format", fmt], text=True).split()
    if len(info) != 2:
        raise RuntimeError("Cannot identify the studio's image and shared GPU lock volume")
    image, lock = info
    target = "/lab/workspace/voice-lab"
    env = {
        "V2_NO_CLOUD": "1", "HF_HUB_OFFLINE": "1", "HF_HOME": target + "/cache/huggingface",
        "HF_HUB_DISABLE_TELEMETRY": "1", "WANDB_MODE": "disabled", "DO_NOT_TRACK": "1",
        "PYTHONUTF8": "1", "PYTHONPATH": f"{target}/.f5-linux:{target}/.asr-linux:/lab",
        "TMPDIR": target + "/temp", "XDG_CACHE_HOME": target + "/cache",
        "OMP_NUM_THREADS": "3", "OPENBLAS_NUM_THREADS": "1",
    }
    if cpu:
        env.update(CUDA_VISIBLE_DEVICES="", NVIDIA_VISIBLE_DEVICES="void")
    return ["docker", "run", "--rm", "--init", "--pull", "never", "--network", "none",
            "--name", "ms-voice-lab", *([] if cpu else ["--gpus", "all"]),
            "--entrypoint", "python", "-v", lock + ":/gpu-lock", "-v", f"{lab}:{target}",
            "-v", f"{root / 'voice_lab'}:/lab/voice_lab:ro", "-w", "/lab",
            *(arg for key, value in env.items() for arg in ("-e", key + "=" + value)),
            image, "-B", "-u", "-m", "voice_lab.bridge"]


def main():
    root = Path(__file__).resolve().parents[1]
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--detach", action="store_true", help="Run in the background until docker stop ms-voice-lab")
    parser.add_argument("--cpu", action="store_true", help="ASR alignment only")
    parser.add_argument("--lab", type=Path, default=root / "workspace" / "voice-lab",
                        help="Same private voice-lab directory mounted in the studio")
    args = parser.parse_args()
    lab = args.lab.resolve(strict=True)
    if not args.cpu and any(not (lab / part).is_dir() for part in (".f5-linux", ".asr-linux", "cache/huggingface")):
        parser.error("Prepare the local Linux dependencies and model caches first. See voice_lab/BRIDGE.md")
    cmd = command(root, lab, args.cpu)
    if args.detach:
        cmd.insert(2, '--detach')
    return subprocess.call(cmd)


if __name__ == "__main__":
    raise SystemExit(main())
