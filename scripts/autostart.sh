#!/usr/bin/env bash
# Run by the optional media-studio systemd unit when this WSL distribution boots
# (see scripts/install-autostart.sh).
#
# Docker Desktop provides the engine from outside the distribution: its CLI and
# socket appear here only after the WSL integration is ready. The script waits
# for Docker and then starts the studio exactly as scripts/start.sh does.
set -uo pipefail
cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.."
wait_limit=${MEDIA_STUDIO_DOCKER_WAIT_SEC:-0}  # 0 means: wait as long as it takes
waited=0
until docker info >/dev/null 2>&1; do
  if [ "$wait_limit" -gt 0 ] && [ "$waited" -ge "$wait_limit" ]; then
    echo "Docker did not become reachable in ${wait_limit} s. Start the studio later: bash scripts/start.sh" >&2
    exit 1
  fi
  sleep 5
  waited=$((waited + 5))
done
echo "Docker is reachable after ${waited} s of waiting"
# Folder mounts of the integration can lag behind the engine. start.sh checks
# them, so a failed attempt is repeated before giving up.
for attempt in 1 2 3; do
  if bash scripts/start.sh "$@"; then
    echo "media-studio started (attempt $attempt)"
    exit 0
  fi
  echo "start attempt $attempt failed" >&2
  sleep 20
done
echo 'media-studio did not start. See: journalctl -u media-studio. Then run: bash scripts/start.sh' >&2
exit 1
