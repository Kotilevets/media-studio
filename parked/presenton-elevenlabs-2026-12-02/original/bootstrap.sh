#!/usr/bin/env bash
set -euo pipefail
cd -- "$(dirname -- "${BASH_SOURCE[0]}")"
root=$(pwd -P)
case "$root" in /mnt/*) echo 'FAIL: extract this project into ~/media-studio on the Linux filesystem.' >&2; exit 1 ;; esac
case "$(uname -r | tr '[:upper:]' '[:lower:]')" in *wsl2*|*microsoft-standard*) ;; *) echo 'FAIL: run bootstrap in WSL2 Ubuntu.' >&2; exit 1 ;; esac
case "$(findmnt -n -o FSTYPE -T "$root")" in ext2|ext3|ext4|btrfs|xfs) ;; *) echo 'FAIL: the project must use a Linux filesystem.' >&2; exit 1 ;; esac
with_presenton=0
for argument in "$@"; do
  case "$argument" in --with-presenton) with_presenton=1 ;; *) echo "Unknown option: $argument" >&2; exit 2 ;; esac
done
for command in docker python3; do command -v "$command" >/dev/null || { echo "FAIL: $command is required." >&2; exit 1; }; done
docker --version
docker compose version
docker info >/dev/null
df -h "$root"
available=$(df -PB1 "$root" | awk 'NR==2{print $4}')
if [ "$available" -lt 32212254720 ]; then echo 'FAIL: at least 30 GiB free is required before building/downloading weights.' >&2; exit 1; fi
docker run --rm --gpus all nvidia/cuda:12.4.1-base-ubuntu22.04 nvidia-smi
gpu=$(docker run --rm --gpus all nvidia/cuda:12.4.1-base-ubuntu22.04 nvidia-smi --query-gpu=name,memory.total --format=csv,noheader,nounits)
printf '%s\n' "$gpu"
printf '%s\n' "$gpu" | awk -F, '/NVIDIA GeForce RTX 4060 Laptop GPU/ {if (($2+0)>=7680 && ($2+0)<=8704) ok=1} END {exit !ok}' || {
  echo 'FAIL: expected RTX 4060 Laptop GPU with about 8 GiB VRAM. Check Docker Desktop WSL2 integration and the Windows driver; do not install Linux NVIDIA drivers.' >&2; exit 1;
}
mkdir -p workspace/{brand/voice,auth,decks/presenton,decks/slidev,videos} .agents/skills .claude empty-project
if [ ! -e .env ]; then (umask 077; cp .env.example .env); fi
python3 - <<'PY'
from pathlib import Path
import secrets
path = Path('.env')
text = path.read_text(encoding='utf-8-sig')
lines = text.splitlines()
found = False
for index, line in enumerate(lines):
    if line.startswith('STUDIO_MCP_TOKEN='):
        found = True
        if not line.partition('=')[2].strip():
            lines[index] = 'STUDIO_MCP_TOKEN=' + secrets.token_hex(32)
if not found:
    lines.append('STUDIO_MCP_TOKEN=' + secrets.token_hex(32))
path.write_text('\n'.join(lines) + '\n', encoding='utf-8')
path.chmod(0o600)
PY
if [ -e CLAUDE.md ] && [ ! -L CLAUDE.md ]; then cp -p CLAUDE.md "CLAUDE.md.bak.$(date +%Y%m%d-%H%M%S)"; fi
ln -sfn AGENTS.md CLAUDE.md
if [ -e .claude/skills ] && [ ! -L .claude/skills ]; then
  echo 'FAIL: .claude/skills is an existing directory. Merge it into .agents/skills before creating the shared symlink.' >&2; exit 1
fi
ln -sfn ../.agents/skills .claude/skills
if command -v npx >/dev/null; then
  npx --yes skills add latent-spaces/brag --skill brag --agent codex --yes || echo 'WARN: brag skill could not be installed; retry when network access is available.'
  npx --yes skills add Rory-X/slidev-ppt-agent --agent codex --yes || echo 'WARN: slidev skill could not be installed; retry when network access is available.'
else
  echo 'WARN: host npx is unavailable; skill installation skipped. The Docker tools are still built below.'
fi
export COMPOSE_PARALLEL_LIMIT=1 COMPOSE_BAKE=false
compose=(docker compose)
if [ "$with_presenton" = 1 ]; then
  python3 - <<'PY'
from pathlib import Path
settings = dict(line.split('=', 1) for line in Path('.env').read_text().splitlines() if '=' in line and not line.startswith('#'))
if not settings.get('PRESENTON_AUTH_PASSWORD', '').strip():
    raise SystemExit('FAIL: set PRESENTON_AUTH_PASSWORD in .env before enabling Presenton.')
if settings.get('LLM', 'openai').strip() in ('ollama', 'lmstudio'):
    raise SystemExit('FAIL: use an external LLM provider on this 16 GiB host.')
PY
  compose+=(--profile decks)
fi
"${compose[@]}" config --quiet
# Build sequentially to reduce peak RAM; a second up --build is unnecessary.
"${compose[@]}" build tts
"${compose[@]}" build studio
# Containers are always created anew: Docker Desktop does not keep bind mounts
# of WSL folders across an engine restart, so an old container may hold an
# empty folder in place of the project. See scripts/start.sh.
"${compose[@]}" up -d --no-build --force-recreate
"${compose[@]}" ps
echo 'Run: bash scripts/verify-runtime.sh'
echo 'After a reboot, wsl --shutdown or a Docker Desktop restart: bash scripts/start.sh'
echo 'Before starting an MCP agent: set -a; source .env; set +a'
echo 'Claude setup commands (run after exporting .env):'
cat <<'CLAUDE_COMMANDS'
claude mcp add --transport http --scope project studio http://localhost:8090/mcp --header 'Authorization: Bearer ${STUDIO_MCP_TOKEN}'
claude mcp add --transport http --scope project presenton http://localhost:5000/mcp --header 'Authorization: Bearer ${PRESENTON_API_KEY}'
CLAUDE_COMMANDS
echo 'Presenton uses the optional decks profile. Stop it before heavy video work if RAM pressure rises.'
