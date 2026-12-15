#!/usr/bin/env bash
# Keeps the HyperFrames skills in .agents/skills equal to the ones that ship
# inside the hyperframes package of the studio image, so the agent's guidance
# matches the CLI that actually runs.
#
#   bash scripts/hyperframes-skills.sh            compare only; exit 1 on a difference
#   bash scripts/hyperframes-skills.sh --install  replace the copies with the image's files
#
# Only instructions and assets are copied. The skills' scripts/ folders stay in
# the image on purpose: they hold a launcher that downloads the newest CLI from
# npm and helpers that call external services and send usage telemetry. The
# studio runs the CLI, and the one helper it needs, inside the container, where
# telemetry is off (AGENTS.md, "Teasers"). Installing is the owner's decision
# and comes after a read of the new files (.agents/THIRD_PARTY.md).
set -euo pipefail
cd "$(dirname "$(readlink -f "$0")")/.."
usage='Usage: bash scripts/hyperframes-skills.sh [--install]'
mode=check
if [ "$#" -gt 1 ]; then echo "$usage" >&2; exit 2; fi
case "${1:-}" in
  '') ;;
  --install) mode=install ;;
  *) echo "$usage" >&2; exit 2 ;;
esac
package=/usr/local/lib/node_modules/hyperframes
skills='hyperframes hyperframes-cli media-use'
dest=.agents/skills
if ! docker compose exec -T studio true 2>/dev/null; then
  echo 'FAIL: the studio container is not running (bash scripts/start.sh).' >&2; exit 1
fi
version=$(docker compose exec -T studio node -p "require('$package/package.json').version")
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
# shellcheck disable=SC2086
docker compose exec -T studio tar -C "$package/dist/skills" --exclude='*/scripts' -cf - $skills \
  | tar --no-same-owner -xf - -C "$tmp"
if [ -n "$(find "$tmp" ! -type f ! -type d -print -quit)" ] || [ -n "$(find "$tmp" -path '*/scripts/*' -print -quit)" ]; then
  echo 'FAIL: the archive from the image holds links or a scripts folder; nothing was changed.' >&2; exit 1
fi
count=$(find "$tmp" -type f | wc -l)
if [ "$count" -eq 0 ]; then
  echo "FAIL: the image holds no skills at $package/dist/skills; nothing was changed." >&2; exit 1
fi

compare() {
  local differs=0 out s
  for s in $skills; do
    if [ ! -d "$dest/$s" ]; then
      differs=1; echo "  $s: not installed"
    elif ! out=$(diff -rq "$tmp/$s" "$dest/$s" 2>&1); then
      differs=1; printf '%s\n' "$out" | sed "s#$tmp#image:#g; s/^/  /" | head -n 20
    fi
  done
  return "$differs"
}

if compare; then
  echo "HyperFrames skills: $count files in $dest equal the ones in the image (hyperframes $version)."
  exit 0
fi
if [ "$mode" = check ]; then
  echo "HyperFrames skills in $dest differ from the image (hyperframes $version)." >&2
  echo 'After the owner agrees and the new files are read: bash scripts/hyperframes-skills.sh --install' >&2
  exit 1
fi
mkdir -p "$dest"
for s in $skills; do
  rm -rf "${dest:?}/$s"
  cp -r "$tmp/$s" "$dest/$s"
  find "$dest/$s" -type d -exec chmod 755 {} +
  find "$dest/$s" -type f -exec chmod 644 {} +
done
if compare; then
  echo "HyperFrames skills installed: $count files from hyperframes $version. Record the version in .agents/THIRD_PARTY.md."
else
  echo 'FAIL: the copies still differ from the image after the installation.' >&2; exit 1
fi
