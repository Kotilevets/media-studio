# Recorded demo: Zotero adds a real source by DOI, then Writer gets a GOST citation + bibliography.
# Run prep.sh first (clean state), then: PROJECT=<studio project> desk run demo-zotero-writer.sh
. /desktop/lib.sh
DOI="${DOI:-10.25683/volbi.2025.70.1192}"
wmctrl -a "Моя библиотека"; sleep 1; smove 960 540
rec_start "${CLIP:-zotero-writer-demo}"
sleep 1
click 268 92; sleep 0.8; typ "$DOI" 45; sleep 0.7; key Return; sleep 7; shot r1-zotero-added; sleep 1
wmctrl -a "test.odt"; sleep 1; click 900 900; key ctrl+End; sleep 0.5
click 1275 43; sleep 3; shot r2-style-dialog
sleep 1.5; key Return; sleep 2.5
typ "Богоуд" 70; sleep 1.5; shot r3-search; key Return; sleep 1.2; key Return; sleep 2.5
key ctrl+End; key Return; sleep 0.4; click 1372 43; sleep 3.2; shot r4-bibliography
sleep 0.5
rec_stop
