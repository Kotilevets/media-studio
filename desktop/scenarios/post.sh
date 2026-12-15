. /desktop/lib.sh
F=$CLIPDIR/${CLIP:-zotero-writer-demo}.mp4
ffprobe -v error -show_entries format=duration:stream=codec_name,width,height,r_frame_rate -of default=nw=1 "$F"
for t in 8 22; do ffmpeg -nostdin -loglevel error -y -ss $t -i "$F" -frames:v 1 "$SHOTDIR/clip-t$t.png"; done
ffmpeg -nostdin -loglevel error -y -sseof -1 -i "$F" -frames:v 1 -update 1 "$SHOTDIR/clip-end.png"
ls -la "$F"
