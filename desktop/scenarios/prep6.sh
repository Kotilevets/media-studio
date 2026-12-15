# (course video 6: own document) Prepare a clean, repeatable state (not recorded): empty Zotero library with the GOST style, fresh Writer doc.
. /desktop/lib.sh
/desktop/desk apps-stop
rm -rf /root/Zotero; mkdir -p /root/Zotero/styles
curl -fsSL -m 30 -o /root/Zotero/styles/gost-r-7-0-5-2008-numeric.csl \
  https://raw.githubusercontent.com/citation-style-language/styles/master/gost-r-7-0-5-2008-numeric.csl && echo "csl ok" || echo "csl FAILED"
grep -o '<id>[^<]*' /root/Zotero/styles/gost-r-7-0-5-2008-numeric.csl | head -1
sed -i '/export.lastStyle/d' /root/zprofile/user.js
echo 'user_pref("extensions.zotero.export.lastStyle", "http://www.zotero.org/styles/gost-r-7-0-5-2008-numeric");' >> /root/zprofile/user.js
soffice --headless --convert-to odt --outdir /tmp/desk /desktop/scenarios/v6doc.html >/dev/null 2>&1; mv -f /tmp/desk/v6doc.odt /tmp/desk/test.odt; ls -la /tmp/desk/test.odt
grep -q sync.reminder.setUp /root/zprofile/user.js || echo 'user_pref("extensions.zotero.sync.reminder.setUp.enabled", false);' >> /root/zprofile/user.js
/desktop/desk apps-start; sleep 40
if wmctrl -l | grep -q "Plugin Installation"; then wmctrl -a "Zotero LibreOffice Plugin Installation"; sleep 1; click 1091 741; sleep 2; fi
wmctrl -a "Моя библиотека"; sleep 1.5; shot p1-zotero
wmctrl -a "test.odt"; sleep 1.5
# LibreOffice reopens the "Поле" dialog if it was open when it was closed: close it (harmless click on the page otherwise)
click 1121 746; sleep 1
smove 900 600; xdotool keydown ctrl; for i in 1 2 3 4; do xdotool click 4; sleep 0.15; done; xdotool keyup ctrl; sleep 1
shot p2-writer
# the Zotero toolbar of Writer only appears after it is switched off and on (View > Toolbars > Zotero)
click 128 11; sleep 0.8; click 200 112; sleep 0.8; click 564 788; sleep 1.5
click 128 11; sleep 0.8; click 200 112; sleep 0.8; click 564 788; sleep 2.5
shot p3-writer-toolbar
