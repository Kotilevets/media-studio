# Shared by bootstrap.sh and scripts/start.sh from the repository root.
studio_check_path() {
  case "$(uname -s)" in
    Linux) ;;
    *) echo 'Use Linux or WSL2, or run bootstrap-windows.ps1 with Docker Desktop.' >&2; return 1 ;;
  esac
  # WSL Windows drive mounts can lose Unix permissions and symlinks. Native
  # Linux installations on /mnt/data or other local disks are fine.
  case "$(uname -r)" in
    *[Mm]icrosoft*|*WSL*)
      case "$1/" in /mnt/[a-zA-Z]/*)
        echo 'Clone into the WSL Linux filesystem (e.g. ~/media-studio), or use bootstrap-windows.ps1 from Windows.' >&2
        return 1 ;;
      esac ;;
  esac
}

studio_configure() {
  for tool in docker python3 curl; do
    command -v "$tool" >/dev/null || { echo "Missing command: $tool" >&2; return 1; }
  done
  local report
  report=$(python3 scripts/hardware.py --json) || return 1
  read -r backend requested <<< "$(python3 -c 'import json,sys; d=json.loads(sys.argv[1]); print(d["backend"],d["requested"])' "$report")"
  compose=(docker compose -f docker-compose.yml)
  export STUDIO_GPU_TTS_DEVICE=auto
  if [ "$backend" = nvidia ]; then
    compose+=(-f docker-compose.gpu.yml)
    if [ "$requested" = nvidia ]; then export STUDIO_GPU_TTS_DEVICE=cuda; fi
  fi
  "${compose[@]}" config --quiet
}

studio_start() {
  "${compose[@]}" up -d --no-build --force-recreate --wait --wait-timeout 300
  bash scripts/verify-runtime.sh
}
