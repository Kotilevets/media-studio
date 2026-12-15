#!/usr/bin/env bash
# Installs or removes the systemd unit that starts the studio when this WSL
# distribution boots. The unit only runs scripts/autostart.sh; it does not stop
# the containers and does not change their restart policy.
#
#   bash scripts/install-autostart.sh                    install and enable
#   bash scripts/install-autostart.sh --with-presenton   also start the decks profile
#   bash scripts/install-autostart.sh --remove           disable and delete the unit
set -euo pipefail
cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.."
root=$(pwd -P)
unit=/etc/systemd/system/media-studio.service
usage() { echo 'Usage: bash scripts/install-autostart.sh [--with-presenton | --remove]' >&2; exit 2; }
remove=0
extra=''
for argument in "$@"; do
  case "$argument" in
    --remove) remove=1 ;;
    --with-presenton) extra=' --with-presenton' ;;
    *) usage ;;
  esac
done
case "$root" in /mnt/*) echo 'FAIL: the project must live on the Linux filesystem.' >&2; exit 1 ;; esac
case "$root" in *[[:space:]%]*) echo 'FAIL: the project path contains a space or a percent sign; systemd needs a plain path.' >&2; exit 1 ;; esac
[ "$(id -u)" = 0 ] || { echo 'FAIL: run as root: sudo bash scripts/install-autostart.sh' >&2; exit 1; }
[ "$(cat /proc/1/comm 2>/dev/null)" = systemd ] || {
  echo 'FAIL: systemd is not running here. Put "[boot]" and "systemd=true" into /etc/wsl.conf, then run wsl --shutdown.' >&2; exit 1; }

if [ "$remove" = 1 ]; then
  systemctl disable media-studio.service >/dev/null 2>&1 || true
  systemctl stop media-studio.service >/dev/null 2>&1 || true
  rm -f -- "$unit"
  systemctl daemon-reload
  systemctl reset-failed media-studio.service >/dev/null 2>&1 || true
  echo 'Removed. The running containers were not touched; start the studio with bash scripts/start.sh.'
  exit 0
fi

cat > "$unit" <<UNIT
[Unit]
Description=media-studio: start the studio containers once Docker Desktop is reachable
Documentation=file://$root/README.md
ConditionPathExists=$root/scripts/autostart.sh

[Service]
# Not a oneshot: the wait for Docker must not hold up the boot target.
Type=exec
RemainAfterExit=yes
Environment=HOME=${HOME:-/root}
WorkingDirectory=$root
ExecStart=/usr/bin/env bash $root/scripts/autostart.sh$extra

[Install]
WantedBy=multi-user.target
UNIT
chmod 644 "$unit"
systemctl daemon-reload
systemctl enable media-studio.service
echo "Installed $unit"
echo 'It runs at the next boot of this distribution. Run it now:  systemctl restart media-studio'
echo 'State and log:  systemctl status media-studio ; journalctl -u media-studio -b'
