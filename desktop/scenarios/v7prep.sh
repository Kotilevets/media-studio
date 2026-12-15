# course video 7 (not recorded): LibreOffice Calc with the course table S01-S08
. /desktop/lib.sh
/desktop/desk apps-stop; sleep 4; pkill -f soffice.bin; sleep 2
mkdir -p /tmp/desk/c; cd /tmp/desk/c; rm -f scenarios.*
# table file prepared beforehand (scenarios.ods, same data as scenarios.csv of the course)
: no csv needed
ls -la
cp /desktop/scenarios/scenarios.fods /tmp/desk/c/; nohup soffice --nologo --norestore --calc /tmp/desk/c/scenarios.fods >/tmp/desk/calc.log 2>&1 &
sleep 18; wmctrl -l; wmctrl -a scenarios; sleep 1
click 400 300; sleep 0.5; smove 700 450; xdotool keydown ctrl; for i in 1 2 3 4 5 6 7 8; do xdotool click 4; sleep 0.2; done; xdotool keyup ctrl; sleep 1
key ctrl+Home; sleep 0.5; shot k1
