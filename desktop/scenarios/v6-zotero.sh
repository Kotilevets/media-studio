# course video 6, part A (recorded): add two real sources to Zotero by DOI
. /desktop/lib.sh
wmctrl -a "Моя библиотека"; sleep 1; smove 960 540
rec_start v6a-zotero; sleep 1.5
click 268 92; sleep 0.8; typ "10.1145/2556288.2557265" 45; sleep 0.7; key Return; sleep 9; shot a1
click 268 92; sleep 0.8; typ "10.1016/j.intcom.2012.03.002" 45; sleep 0.7; key Return; sleep 9; shot a2
sleep 2; rec_stop
