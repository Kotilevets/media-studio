# course video 6, parts B and C (recorded): cite in Writer, bibliography, automatic renumbering
. /desktop/lib.sh
wmctrl -a "test.odt"; sleep 1.5; shot b0
rec_start v6b-writer; sleep 1.5
key ctrl+Home ctrl+Down ctrl+Down ctrl+Down Left; sleep 1
click 1275 43; sleep 3; shot b1
key Return; sleep 2.5
typ "locations" 70; sleep 2; shot b2; key Return; sleep 1.2; key Return; sleep 3; shot b3
key ctrl+End; sleep 0.6; click 1372 43; sleep 4; shot b4
sleep 1.5; rec_stop
rec_start v6c-renumber; sleep 1.5
key ctrl+Home ctrl+Down ctrl+Down Left; sleep 1
click 1275 43; sleep 3; shot c0; typ "Designing" 70; sleep 2; shot c1; key Return; sleep 1.2; key Return; sleep 4; shot c2
sleep 2.5; rec_stop
