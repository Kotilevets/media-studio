#!/usr/bin/env bash
set -euo pipefail
cd -- "$(dirname -- "${BASH_SOURCE[0]}")"
root=$(pwd -P)
source scripts/runtime.sh
if [ "$#" = 1 ] && [ "$1" = --check ]; then studio_configure; exit 0; fi
if [ "$#" -gt 0 ]; then echo "Usage: bash bootstrap.sh [--check]" >&2; exit 2; fi
studio_check_path "$root"
studio_configure
df -h "$root"
echo 'Check free space on the Docker storage disk too. Allow about 30 GiB for a fresh build and models.'
mkdir -p workspace/{brand/voice,auth,decks/slidev,videos} .agents/skills .claude empty-project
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
# The third-party skills in .agents/ are reviewed copies pinned to the commits
# listed in .agents/THIRD_PARTY.md. While they are present nothing is fetched:
# `skills add` would put the newest, unreviewed versions over them, together
# with the publishing skills that were left out on purpose.
if [ -f .agents/skills/brag/SKILL.md ] && [ -f .agents/skills/ppt-slide-composer/SKILL.md ]; then
  echo 'Skills: the reviewed copies in .agents/ are kept (see .agents/THIRD_PARTY.md); nothing is downloaded.'
else
  echo 'WARN: bundled skills are missing. Restore .agents from the project checkout for slides and teasers.' >&2
fi
export COMPOSE_PARALLEL_LIMIT=1 COMPOSE_BAKE=false
"${compose[@]}" config --quiet
# Build sequentially to reduce peak RAM; a second up --build is unnecessary.
"${compose[@]}" build tts
"${compose[@]}" build studio
# Containers are always created anew: Docker Desktop does not keep bind mounts
# of WSL folders across an engine restart, so an old container may hold an
# empty folder in place of the project. See scripts/start.sh.
studio_start
echo 'After a reboot or Docker restart: bash scripts/start.sh'
echo 'Before starting an MCP agent: set -a; source .env; set +a'
echo 'Claude Code: node scripts/connect-claude-code.mjs, run with the Node of the computer where Claude Code runs (see README).'
