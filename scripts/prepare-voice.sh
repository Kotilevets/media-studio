#!/usr/bin/env bash
set -euo pipefail
root=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd -P)
case "$root" in /mnt/*) echo 'FAIL: run the project from ~/media-studio inside Linux.' >&2; exit 1 ;; esac
if [ "$#" -lt 1 ]; then echo 'Usage: bash scripts/prepare-voice.sh INPUT [START=00:00:00] [SECONDS=15] [NAME=speaker]' >&2; exit 2; fi
source_file=$1; start=${2:-00:00:00}; duration=${3:-15}; name=${4:-speaker}
[[ "$name" =~ ^[A-Za-z0-9_-]{1,64}$ ]] || { echo 'Invalid voice name' >&2; exit 2; }
[[ "$duration" =~ ^[0-9]+([.][0-9]+)?$ ]] || { echo 'Invalid duration' >&2; exit 2; }
case "$source_file" in [A-Za-z]:*) source_file=$(wslpath -u "$source_file") ;; esac
source_file=$(realpath -- "$source_file")
test -f "$source_file"
voice_dir=$(realpath -m "$root/workspace/brand/voice")
case "$voice_dir" in /mnt/*) echo 'FAIL: voice output resolves to a Windows mount.' >&2; exit 1 ;; esac
mkdir -p "$voice_dir"
tmp=$(mktemp --tmpdir="$voice_dir" 'voice.XXXXXXXX.wav')
trap 'rm -f -- "$tmp"' EXIT
if command -v ffmpeg >/dev/null; then
  ffmpeg -hide_banner -nostdin -y -ss "$start" -i "$source_file" -t "$duration" -map 0:a:0 -vn -ac 1 -ar 24000 -af 'highpass=f=80,loudnorm' -c:a pcm_s16le "$tmp"
else
  # No host FFmpeg: reuse the already built TTS image when it exists, so that
  # nothing extra is downloaded; otherwise fall back to a one-off public image.
  ffmpeg_image=linuxserver/ffmpeg:latest
  if docker image inspect media-studio-tts >/dev/null 2>&1; then ffmpeg_image=media-studio-tts; fi
  docker run --rm --user "$(id -u):$(id -g)" --entrypoint ffmpeg \
    -v "$(dirname "$source_file"):/input:ro" -v "$voice_dir:/output" "$ffmpeg_image" \
    -hide_banner -nostdin -y -ss "$start" -i "/input/$(basename "$source_file")" -t "$duration" \
    -map 0:a:0 -vn -ac 1 -ar 24000 -af 'highpass=f=80,loudnorm' -c:a pcm_s16le "/output/$(basename "$tmp")"
fi
python3 - "$tmp" "$duration" <<'PY'
import sys, wave
with wave.open(sys.argv[1], 'rb') as audio:
    seconds = audio.getnframes() / audio.getframerate()
    if audio.getnchannels() != 1 or audio.getframerate() != 24000 or audio.getsampwidth() != 2 or abs(seconds - float(sys.argv[2])) > .05:
        raise SystemExit('FAIL: expected mono 24 kHz PCM16 and the requested duration. Check the source/start time.')
    print(f'OK: mono, 24000 Hz, PCM16, {seconds:.3f} seconds')
PY
target="$voice_dir/$name.wav"
if [ -e "$target" ]; then cp -p -- "$target" "$target.bak.$(date +%Y%m%d-%H%M%S).$$"; fi
mv -- "$tmp" "$target"
if [ ! -e "$voice_dir/$name.txt" ]; then : > "$voice_dir/$name.txt"; fi
echo "Created: $target"
echo "Listen to this clip, then put its exact transcript into $voice_dir/$name.txt. Existing transcript text was preserved."
