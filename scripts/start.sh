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
source scripts/runtime.sh
if [ "$#" = 1 ] && [ "$1" = --check ]; then studio_configure; exit 0; fi
if [ "$#" -gt 0 ]; then echo 'Usage: bash scripts/start.sh [--check]' >&2; exit 2; fi
studio_check_path "$(pwd -P)"
studio_configure
for image in $("${compose[@]}" config --images); do
  if ! docker image inspect "$image" >/dev/null 2>&1; then
    echo "Missing $image for $backend. Run bash bootstrap.sh to build this configuration." >&2
    exit 1
  fi
done
studio_start
