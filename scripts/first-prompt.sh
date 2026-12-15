#!/usr/bin/env bash
set -euo pipefail
cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.."
agent=${1:-codex}
case "$agent" in codex|claude|opencode) ;; *) echo 'Usage: bash scripts/first-prompt.sh [codex|claude|opencode]' >&2; exit 2 ;; esac
if [ ! -f .env ]; then echo 'Configure .env and run bootstrap first.' >&2; exit 1; fi
if ! command -v "$agent" >/dev/null; then echo "Install/authenticate $agent in Ubuntu first, or copy examples/first-demo.prompt.txt into your MCP-enabled client." >&2; exit 1; fi
set -a
source .env
set +a
prompt=$(cat examples/first-demo.prompt.txt)
if [ "$agent" = opencode ]; then exec opencode run "$prompt"; else exec "$agent" "$prompt"; fi
