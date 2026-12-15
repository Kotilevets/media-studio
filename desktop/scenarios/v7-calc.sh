# course video 7 (recorded): formulas in LibreOffice Calc; rows 11-16 prepared, the median of B is typed live
. /desktop/lib.sh
wmctrl -a scenarios; sleep 1; key ctrl+Home; sleep 0.5
rec_start v7-calc; sleep 2
key ctrl+Home; sleep 1.2
for i in 1 2 3 4 5 6 7 8 9 10; do key Down; done; key Right; sleep 2.5; shot k2
key Down; sleep 2.2; key Down; sleep 2.5; shot k3
key Down; sleep 2.5; key Right; sleep 1.2
typ "=МЕДИАНА(" 140; sleep 0.4; typ "C2:C9)" 140; sleep 1.2; shot k4; key Return; sleep 2
key Up; sleep 2.8; shot k5
key Down; sleep 2.5; shot k6
key Left; sleep 2.5; key Down; sleep 2.5; shot k7
sleep 1; rec_stop
