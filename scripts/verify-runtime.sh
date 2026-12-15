#!/usr/bin/env bash
set -euo pipefail
cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.."
docker compose config --quiet
curl --fail --silent http://localhost:8090/health; echo
health=$(curl --fail --silent http://localhost:8004/health)
printf '%s\n' "$health"
expected=$(docker compose exec -T tts printenv TTS_DEVICE)
printf '%s' "$health" | python3 -c '
import json, sys
device = json.load(sys.stdin).get("device")
expected = sys.argv[1].strip()
if device not in ("cpu", "cuda") or expected not in ("auto", device):
    sys.exit(f"FAIL: expected TTS device {expected}, got {device}. Rebuild with bash bootstrap.sh.")
print(f"OK: speech device {device}")
' "$expected"
# Docker Desktop can leave a container with an empty folder in place of the
# project after an engine restart (reboot, wsl --shutdown, Desktop restart).
# A marker file shows whether both services really see the host folders.
marker=".mount-check-$$"
trap 'rm -f -- "workspace/$marker" "workspace/brand/voice/$marker"' EXIT
: > "workspace/$marker"; : > "workspace/brand/voice/$marker"
if ! docker compose exec -T studio test -e "/workspace/$marker" || ! docker compose exec -T tts test -e "/voices/$marker"; then
  echo 'FAIL: a container does not see the project folders (stale bind mount). Recreate the containers:' >&2
  echo '  bash scripts/start.sh' >&2
  exit 1
fi
rm -f -- "workspace/$marker" "workspace/brand/voice/$marker"
echo 'OK: studio and tts see the project folders'
docker compose exec -T studio sh -ec 'ffmpeg -hide_banner -encoders 2>/dev/null | grep -w libx264; /opt/node_modules/.bin/playwright --version; slidev --version; v2 --version'
# HyperFrames must use the headless shell that Playwright installed. Without it
# the first brag_hyperframes render downloads about 280 MB into the container.
docker compose exec -T studio sh -c 'test -x "$HYPERFRAMES_BROWSER_PATH" && echo "OK: HyperFrames $(timeout 20 hyperframes --version 2>/dev/null | head -n 1) renders with $("$HYPERFRAMES_BROWSER_PATH" --version)"' \
  || { echo 'FAIL: HYPERFRAMES_BROWSER_PATH does not point at a browser. Rebuild the image: docker compose build studio' >&2; exit 1; }
docker compose exec -T studio node /opt/studio-scripts/smoke-demo.mjs --check-mcp
docker compose exec -T studio sh -ec 'test -s "$STUDIO_MOTION_DIR/dist/index.html" && cd "$STUDIO_MOTION_DIR" && node --input-type=module -e "import \"@remotion/renderer\"; import \"three\";"'
if [ "${1:-}" = '--media' ]; then
  curl --fail --silent -X POST http://localhost:8004/v1/unload; echo
  docker compose exec -T studio flock -w 300 /gpu-lock/heavy.lock node /opt/studio-tests/render-integration.mjs
  docker compose exec -T studio flock -w 300 /gpu-lock/heavy.lock node /opt/studio-tests/effects-integration.mjs
  docker compose exec -T studio flock -w 300 /gpu-lock/heavy.lock node /opt/studio-tests/motion-integration.mjs
fi
echo 'OK: runtime checks passed. Voice synthesis/render quality is checked separately with smoke-demo and inspect_media.'
