"""Run one local speech job with the studio's exclusive GPU lease."""
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
from urllib.request import build_opener, ProxyHandler, Request


def main(args):
    os.umask(0o077)
    temp = Path(os.environ["TMPDIR"])
    temp.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(dir=temp) as private:
        os.environ["TMPDIR"] = private
        command = [sys.executable, "-B", "-m", "voice_lab.inference", *args]
        if args and args[0] in ("pack", "slides"):
            # Never forward an internal API call to the host's HTTP proxy.
            request = Request("http://tts:8004/v1/unload", method="POST")
            with build_opener(ProxyHandler({})).open(request, timeout=300) as reply:
                state = json.load(reply)
            if state.get("status") != "unloaded" or state.get("model_loaded") is not False:
                raise RuntimeError("The studio has not released its speech model")
            command = ["flock", "-w", "300", "/gpu-lock/heavy.lock", *command]
        return subprocess.run(command).returncode


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
