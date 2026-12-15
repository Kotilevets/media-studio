# Helpers for scripted, repeatable desktop sessions. Source it: . /desktop/lib.sh
export DISPLAY=:99 LANG=ru_RU.UTF-8 LC_ALL=ru_RU.UTF-8 MOZ_DISABLE_CONTENT_SANDBOX=1 GDK_BACKEND=x11
[ -f /tmp/desk/env ] && . /tmp/desk/env
PROJECT=${PROJECT:-kurs-vkr-desktop-test}
CLIPDIR=/workspace/videos/$PROJECT/assets/generated/rec
SHOTDIR=/workspace/videos/$PROJECT/assets/scratch/desktop
mkdir -p "$CLIPDIR" "$SHOTDIR"
shot()   { ffmpeg -nostdin -loglevel error -y -f x11grab -video_size 1920x1080 -i :99 -frames:v 1 "$SHOTDIR/$1.png"; }
smove()  { local cx cy i n=28; read -r cx cy < <(xdotool getmouselocation | sed -E 's/x:([0-9]+) y:([0-9]+).*/\1 \2/')
           for i in $(seq 1 $n); do xdotool mousemove $((cx+($1-cx)*i/n)) $((cy+($2-cy)*i/n)); sleep 0.012; done; }
click()  { smove "$1" "$2"; sleep 0.3; xdotool click 1; }
dclick() { smove "$1" "$2"; sleep 0.3; xdotool click --repeat 2 --delay 120 1; }
typ()    { xdotool type --delay "${2:-70}" -- "$1"; }
key()    { xdotool key --delay 120 "$@"; }
pause()  { sleep "$1"; }
rec_start() { ffmpeg -nostdin -loglevel error -y -f x11grab -framerate 30 -video_size 1920x1080 -draw_mouse 1 -i :99 \
                -c:v libx264 -preset veryfast -crf 18 -pix_fmt yuv420p -movflags +faststart "$CLIPDIR/$1.mp4" & echo $! > /tmp/desk/rec.pid; sleep 1; }
rec_stop()  { kill -INT "$(cat /tmp/desk/rec.pid)" 2>/dev/null; while kill -0 "$(cat /tmp/desk/rec.pid)" 2>/dev/null; do sleep 0.3; done; }
start_zotero() { nohup /opt/zotero/zotero -profile /root/zprofile -no-remote >/tmp/desk/zotero.log 2>&1 & }
start_writer() { nohup soffice --nologo --norestore --writer "$1" >/tmp/desk/soffice.log 2>&1 & }
