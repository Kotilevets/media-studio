#!/usr/bin/env bash
# Starts the studio after a reboot, `wsl --shutdown` or a Docker Desktop restart.
#
# The containers are created anew on purpose. Docker Desktop does not keep bind
# mounts of WSL folders across an engine restart: a container that the engine
# starts by itself can see empty folders in place of the project. For the same
# reason the services have no restart policy. Images are not rebuilt here; use
# bootstrap.sh after changing the code.
set -euo pipefail
cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.."
case "$(pwd -P)" in /mnt/*) echo 'FAIL: run the project from ~/media-studio inside Linux.' >&2; exit 1 ;; esac
compose=(docker compose)
for argument in "$@"; do
  case "$argument" in
    --with-presenton) compose+=(--profile decks) ;;
    *) echo 'Usage: bash scripts/start.sh [--with-presenton]' >&2; exit 2 ;;
  esac
done
docker info >/dev/null || { echo 'FAIL: Docker is not reachable. Start Docker Desktop and enable WSL integration for this distribution.' >&2; exit 1; }
"${compose[@]}" up -d --no-build --force-recreate --wait --wait-timeout 300
bash scripts/verify-runtime.sh
