#!/usr/bin/env bash
# Rebuilds restore.patch in this folder: the patch that puts Presenton and
# ElevenLabs back on top of the studio files AS THEY ARE NOW, keeping the edits
# made after the removal.
#
# Run it after changing any file listed in FILES below, and read its output:
#   bash parked/presenton-elevenlabs-2026-12-02/rebuild-restore-patch.sh
#
# How it works. The removal patch is reversed on a copy of the current files.
# The spots it can no longer restore are put back by exact replacements (the
# first Python block; a replacement that does not match exactly once stops the
# script, and then that block has to be brought up to date by hand, with
# original/ as the reference). The restored copy is checked and diffed against
# the current files, and the diff is applied to a second copy to prove that it
# gives the checked result. Only then is restore.patch replaced. No other
# studio file is changed.
#
# Left out on purpose: docs/VALIDATION.md (a log), .env and the data folder,
# see RESTORE.md. Needs docker with the studio image, python3 3.11+ and patch.
set -euo pipefail
here=$(cd "$(dirname "$(readlink -f "$0")")" && pwd)
root=$(cd "$here/../.." && pwd)
cd "$root"
FILES="docker-compose.yml studio-mcp/tools.mjs studio-mcp/server.mjs bootstrap.sh bootstrap-windows.ps1
scripts/start.sh scripts/install-autostart.sh scripts/verify-runtime.sh .codex/config.toml .cursor/mcp.json
opencode.json .env.example .gitignore AGENTS.md README.md docs/PRODUCT.md docs/SOURCES.md"
SCRIPTS="bootstrap.sh scripts/start.sh scripts/install-autostart.sh scripts/verify-runtime.sh"
tmp=$(mktemp -d /tmp/ms-restore-build.XXXXXX)
trap 'rm -rf "$tmp"' EXIT
chmod 755 "$tmp"
for f in $FILES; do
  for tree in now restored apply; do
    mkdir -p "$tmp/$tree/$(dirname "$f")"
    cp -p "$f" "$tmp/$tree/$f"
  done
done
r="$tmp/restored"

# The removal patch also holds hunks for docs/VALIDATION.md: give them a target
# and drop it afterwards.
cp -p docs/VALIDATION.md "$r/docs/VALIDATION.md"
(cd "$r" && patch -R -p1 --no-backup-if-mismatch < "$here/removal.patch" > "$tmp/patch.log" 2>&1) || true
echo "reverse of the removal patch: $(grep -c 'FAILED at' "$tmp/patch.log" || true) hunk(s) did not apply; the exact replacements below cover them (docs/VALIDATION.md is not restored at all)"
find "$r" \( -name '*.rej' -o -name '*.orig' \) -delete
rm -f "$r/docs/VALIDATION.md"

python3 - "$r" <<'PY'
import sys
from pathlib import Path
root = Path(sys.argv[1])

def swap(name, old, new):
    path = root / name
    text = path.read_text(encoding='utf-8')
    if text.count(old) != 1:
        raise SystemExit(f'{name}: expected exactly one match, found {text.count(old)}: {old[:60]!r}')
    path.write_text(text.replace(old, new), encoding='utf-8')

# AGENTS.md: the pitch route and the note on the client configs.
agents = (root / 'AGENTS.md').read_text(encoding='utf-8')
row = next(line for line in agents.split('\n') if line.startswith('| Pitch / commercial proposal |'))
swap('AGENTS.md', row, '| Pitch / commercial proposal, PPTX/PDF | Presenton MCP with brand template and UI screenshots; enable the decks profile only as needed |')
swap('AGENTS.md',
     "`.claude/skills` are compatibility symlinks.\nUse authenticated storage state",
     "`.claude/skills` are compatibility symlinks.\nEnable Presenton in the client's config only when its container is running and\nits API key exists.\nUse authenticated storage state")

# README.md: the editor note, the Presenton MCP command and the note on keys.
swap('README.md',
     "В редакторе переменные должны быть унаследованы из терминала либо заданы\nподдерживаемым им способом.\n",
     "Codex/OpenCode по умолчанию не включают Presenton; Cursor подключится к нему\nпосле запуска профиля и задания PRESENTON_API_KEY. В редакторе переменные\nдолжны быть унаследованы из терминала либо заданы поддерживаемым им способом.\n")
swap('README.md',
     "Внешняя LLM агента всё равно использует свой API: это не полностью автономная\nот интернета система.\n",
     "Presenton к Claude Code подключается отдельно, после экспорта `.env`:\n\n```bash\n"
     "claude mcp add --transport http --scope project presenton http://localhost:5000/mcp --header 'Authorization: Bearer ${PRESENTON_API_KEY}'\n```\n\n"
     "В актуальном Presenton CAN_CHANGE_KEYS — устаревшая, игнорируемая переменная.\n"
     "Она сохранена в Compose по исходному заданию; права администратора/пользователя\n"
     "управляют ключами. После настройки администратора получите пользовательский\n"
     "API-ключ Presenton и задайте PRESENTON_API_KEY для MCP. Community отключена.\n"
     "Внешние LLM/изображения и опциональный ElevenLabs всё равно используют свои\n"
     "API: это не полностью автономная от интернета система.\n")

# bootstrap.sh: the closing hints.
hint = "echo 'Claude Code: node scripts/connect-claude-code.mjs, run with the Node of the computer where Claude Code runs (see README).'\n"
swap('bootstrap.sh', hint, hint +
     "echo 'Presenton for Claude Code (run after exporting .env):'\n"
     "cat <<'CLAUDE_COMMANDS'\n"
     "claude mcp add --transport http --scope project presenton http://localhost:5000/mcp --header 'Authorization: Bearer ${PRESENTON_API_KEY}'\n"
     "CLAUDE_COMMANDS\n"
     "echo 'Presenton uses the optional decks profile. Stop it before heavy video work if RAM pressure rises.'\n")
print('exact replacements applied: AGENTS.md (2), README.md (2), bootstrap.sh (1)')
PY

echo "=== checks of the restored copy"
for f in $SCRIPTS; do bash -n "$r/$f"; done
echo "   bash -n ok: $SCRIPTS"
services=$(docker compose -f "$r/docker-compose.yml" --env-file "$here/original/.env.example" --profile decks config --services | sort | tr '\n' ' ')
echo "   compose services with the decks profile: $services"
[ "$services" = "presenton studio tts " ] || { echo "   UNEXPECTED list of services; restore.patch left as it was"; exit 1; }
python3 - "$r" <<'PY'
import json, sys, tomllib
from pathlib import Path
r = Path(sys.argv[1])
cursor = json.loads((r / '.cursor/mcp.json').read_text()); opencode = json.loads((r / 'opencode.json').read_text())
codex = tomllib.loads((r / '.codex/config.toml').read_text())
print('   client configs parse; servers:', sorted(cursor['mcpServers']), sorted(opencode['mcp']), sorted(codex['mcp_servers']))
# Each file must show both what the restore brings back and what was added after the removal.
marks = {
  'docker-compose.yml': ['ms-presenton', 'ELEVENLABS_API_KEY'],
  'studio-mcp/tools.mjs': ["provider === 'elevenlabs'", 'api.elevenlabs.io'],
  'studio-mcp/server.mjs': ["'auto', 'local', 'elevenlabs'", 'instructionsFor', 'x-studio-host-dir'],
  'bootstrap.sh': ['--with-presenton', 'THIRD_PARTY.md', 'connect-claude-code.mjs'],
  'scripts/start.sh': ['--with-presenton'], 'scripts/install-autostart.sh': ['--with-presenton'],
  'scripts/verify-runtime.sh': ['localhost:5000'], '.env.example': ['PRESENTON_API_KEY=', 'ELEVENLABS_API_KEY='],
  '.gitignore': ['workspace/decks/presenton/*'], 'bootstrap-windows.ps1': ['workspace\\decks\\presenton'],
  'AGENTS.md': ['Presenton MCP with brand template', '## Slidev decks', '## Teasers', 'THIRD_PARTY.md'],
  'README.md': ['bash bootstrap.sh --with-presenton', 'connect-claude-code.mjs', 'Навыки агента', 'CAN_CHANGE_KEYS'],
  'docs/PRODUCT.md': ['Presenton MCP, брендбук', 'ElevenLabs'], 'docs/SOURCES.md': ['presenton/presenton#readme', 'THIRD_PARTY.md'],
}
bad = [(name, mark) for name, wanted in marks.items() for mark in wanted if mark not in (r / name).read_text(encoding='utf-8-sig')]
print('   markers of both the restored parts and the later edits:', 'all present' if not bad else f'MISSING {bad}')
stale = [name for name in marks if 'RESTORE.md' in (r / name).read_text(encoding='utf-8-sig')]
print('   files still pointing at RESTORE.md:', stale or 'none')
if bad or stale:
    raise SystemExit('   the restored copy is not right; restore.patch left as it was')
PY
docker run --rm --network none -v "$r/studio-mcp:/t:ro" media-studio-studio:latest sh -c 'node --check /t/tools.mjs && node --check /t/server.mjs'
echo "   node --check ok: restored tools.mjs and server.mjs"
[ "$(head -c 3 "$r/bootstrap-windows.ps1" | od -An -tx1 | tr -d ' \n')" = efbbbf ] || { echo "   bootstrap-windows.ps1 LOST ITS BOM; restore.patch left as it was"; exit 1; }
echo "   bootstrap-windows.ps1 keeps its BOM"

echo "=== restore.patch"
new="$tmp/restore.patch"
: > "$new"
for f in $FILES; do
  diff -u --label "a/$f" --label "b/$f" "$tmp/now/$f" "$r/$f" >> "$new" || true
done
(cd "$tmp/apply" && patch -p1 --fuzz=0 --no-backup-if-mismatch < "$new" > "$tmp/apply.log" 2>&1) || { echo "   THE NEW PATCH DOES NOT APPLY; restore.patch left as it was"; cat "$tmp/apply.log"; exit 1; }
if grep -qE 'offset|fuzz' "$tmp/apply.log"; then echo "   APPLIED WITH AN OFFSET OR FUZZ; restore.patch left as it was"; cat "$tmp/apply.log"; exit 1; fi
for f in $FILES; do
  cmp -s "$tmp/apply/$f" "$r/$f" || { echo "   DIFFERS after applying: $f; restore.patch left as it was"; exit 1; }
done
for f in $SCRIPTS; do
  [ "$(stat -c %a "$tmp/apply/$f")" = "$(stat -c %a "$f")" ] || { echo "   MODE CHANGED by patching: $f; restore.patch left as it was"; exit 1; }
done
summary="$(grep -c '^@@' "$new") hunks in $(grep -c '^+++ ' "$new") files, $(wc -l < "$new") lines"
if [ -f "$here/restore.patch" ] && cmp -s "$new" "$here/restore.patch"; then
  echo "   restore.patch is already up to date: $summary"
else
  cp "$new" "$here/restore.patch"
  chmod 644 "$here/restore.patch"
  echo "   restore.patch rewritten: $summary"
fi
echo "   it applies to the current files without offsets and gives the checked restored copy; script modes survive"
