#!/bin/bash
# Virtual 1920x1080 display + session bus + light window manager, then wait.
export DISPLAY=:99
mkdir -p /root/.config/openbox /root/zprofile /tmp/desk
cp /desktop/openbox-rc.xml /root/.config/openbox/rc.xml
cp /desktop/zotero-user.js /root/zprofile/user.js
mkdir -p /root/.config/libreoffice/4/user && cp /desktop/lo-registrymodifications.xcu /root/.config/libreoffice/4/user/registrymodifications.xcu
rm -f /tmp/.X99-lock
Xvfb :99 -screen 0 1920x1080x24 -nolisten tcp -ac +extension XFIXES >/tmp/desk/xvfb.log 2>&1 &
for i in $(seq 1 50); do xdpyinfo -display :99 >/dev/null 2>&1 && break; sleep 0.2; done
eval "$(dbus-launch --sh-syntax)"
echo "export DBUS_SESSION_BUS_ADDRESS='$DBUS_SESSION_BUS_ADDRESS'" > /tmp/desk/env
xsetroot -solid '#1b2a41' -cursor_name left_ptr
openbox >/tmp/desk/openbox.log 2>&1 &
echo ready > /tmp/desk/ready
wait
