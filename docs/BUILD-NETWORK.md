# Recovering a TTS package download failure

## Cause found on 2026-12-02

On the target laptop two of the four addresses behind `pypi.org` and
`files.pythonhosted.org` (151.101.0.223 and 151.101.64.223) reset the TLS
handshake; 151.101.128.223 and 151.101.192.223 answer normally. pip therefore
failed or passed depending on the DNS answer order: one build needed seven of
its eight retries, another one failed outright.

`tts/Dockerfile.tts` now probes each index host before installing and pins it,
for that build step only, to an address that completes a TLS handshake. No
address is hard-coded and certificate verification is unchanged. The build log
shows the choice as `package index: pypi.org -> <address>`.

`PIP_INDEX_URL` in `.env` selects another index when PyPI is unreachable on
every address; Compose passes it to the build, so a plain
`docker compose build tts` or `bash bootstrap.sh` is enough. The command-line
`--build-arg` form below still works. A changed index value reruns the pip step.

The same build also showed that the PyTorch base image itself fails
`pip check` ("ninja 1.11.1.1 is not supported on this platform"). The
Dockerfile compares the check before and after installation and stops only on
conflicts that the installation adds.

## History of the first failure

The first administrator-console build downloaded the CUDA base and completed
apt installation, then failed with repeated `SSLEOFError` requests to
`https://pypi.org/simple/qwen-tts/`. The subsequent "No matching distribution"
message does not establish a missing package version: qwen-tts 0.1.1 exists.
The underlying interruption (route, VPN, proxy or another network issue) has not
been identified. A longer timeout alone does not repair a persistent TLS EOF.

The Dockerfile keeps PyPI as its default and accepts a build-time index override.
It uses one index; torch/torchaudio 2.5.1 are already supplied by the CUDA base.
The version constraints, pip check and import checks are retained. The BuildKit
pip cache preserves completed downloads from future attempts, without including
that cache in the resulting image. Keep the existing Docker layer cache.

From the project directory in the user's working administrator PowerShell,
try the documented Tsinghua HTTPS mirror for this build only:

```powershell
docker compose --env-file .env.example --progress plain build --build-arg "PIP_INDEX_URL=https://mirrors.tuna.tsinghua.edu.cn/pypi/web/simple" tts
if ($LASTEXITCODE -ne 0) { throw "TTS build failed; keep the full network error" }

docker compose --env-file .env.example --progress plain build studio
if ($LASTEXITCODE -ne 0) { throw "Studio build failed" }
```

The override changes the public package download provider only for the TTS build.
TLS certificate verification stays enabled. No voice files or model weights are
uploaded. To return to PyPI, omit `--build-arg` on the next build. Do not use
`--no-cache` or prune images to troubleshoot this download failure.

If the mirror also fails, run this diagnostic in the same administrator console.
It uses the already downloaded base, reads index pages without installing
packages, and prints the TLS error class. An index-page success does not prove
that every package-file download will succeed.

```powershell
@'
import ssl
import urllib.request

urls = [
    "https://pypi.org/simple/qwen-tts/",
    "https://mirrors.tuna.tsinghua.edu.cn/pypi/web/simple/qwen-tts/",
]
print(ssl.OPENSSL_VERSION, flush=True)
for url in urls:
    try:
        with urllib.request.urlopen(url, timeout=20) as response:
            print(url, "HTTP", response.status, flush=True)
    except Exception as error:
        print(url, type(error).__name__, str(error), flush=True)
'@ | docker run --rm -i pytorch/pytorch:2.5.1-cuda12.4-cudnn9-runtime python -
```

Neither the new build nor GPU synthesis is confirmed until the administrator
console returns a successful build and the subsequent runtime checks pass.
