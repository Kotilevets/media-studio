# Media Studio 2.0 validation on 2026-12-15

## Portable startup

The new source passed 38 Node tests and 35 Python tests, including nine
hardware and Compose checks. Both PowerShell 5.1 and 7.7 selected the expected
configuration for CPU, NVIDIA and automatic mode with Docker Desktop.
The Bash checks ran in WSL2. A separate physical Linux PC and a full native
Windows installation remain untested.

An isolated Compose project ran the new CPU image and the existing Studio
image with the updated source mounted. Neither container received a GPU.
With a two-CPU quota per container, both health checks passed. MCP connected,
FFmpeg selected libx264, and all three integration tests passed. They covered
incremental video edits, audio effects, Remotion and the Three.js orbit.

A separate CPU speech test used four CPUs, a 6 GiB container memory limit,
and a synthetic reference from FFmpeg. The local Qwen3-TTS 0.6B model returned
a 1.36-second, 24 kHz WAV through `tts_generate`. The two Russian words were
intelligible on review. This short test does not measure long-form performance
or the fidelity of a personal voice. A disposable NVIDIA container selected
CUDA, BF16 and the 1.7B model on the available 8 GiB GPU.

## Original notebook installation

The installed server in Ubuntu-24.04 reports 2.0.0. The independent voice
service remains at 1.1.0. Both containers passed their health and mount checks.
The MCP client verified the six tools, including the expanded `render_video`
schema, and rejected a path outside the workspace.

| Check | Result |
| --- | --- |
| Node test suite | 36 passed |
| Installer and local image import | 3 and 8 Python tests passed |
| Voice service | 9 mock-model tests passed, CUDA available. No new speech was generated or reviewed. |
| Original incremental renderer | Real FFmpeg encoding, one-scene edit, retiming, reuse and decode passed |
| Sound effects | FFmpeg verified gain, overlap limiting, sample position, pause padding and scene cutoff |
| New renderer | Offline Chromium rendered a local PNG title, chart and Three.js orbit. A chart edit reused the other two segments. Editing only the effect reused all three. FFmpeg decoded all 36 test frames. |
| GSAP example | Offline HyperFrames produced 120 frames at 1080p. Runtime and layout checks passed. Lint warned about local fonts and nested timeline markup. |
| Installed MCP export | The four-scene example produced a 16-second H.264 video at 1920 × 1080 and 30 fps. NVENC encoded all four segments. Repeating the request reused the assembly. |

The visual review caught a chart heading that collapsed during initial layout.
The template now measures explicit composition column widths. Standard and
long Cyrillic headings were checked, including the six-row chart. The
integration test checks decoded heading pixels as well as file metadata.
Three.js uses software WebGL. NVENC accelerates the separate encoding step.
The tests used synthetic media and local files. They made no ImageGen requests.

For new projects, see [motion and sound](MOTION.md). The original notes below
describe version 1.1. Version 2.0 adds full-frame output, silent scenes and
separate effects to the render tool. Embedded HyperFrames audio still belongs
to the standalone HyperFrames route.

# Validation of media-studio 1.1 — deployed run of 2026-12-02

The package was deployed to `~/media-studio` (ext4) in WSL2 Ubuntu-24.04 on the
target laptop and run end to end. Host facts measured during the run: Intel
i9-13900H, NVIDIA GeForce RTX 4060 Laptop GPU with 8188 MiB, WSL limited to
12 CPUs and 9 GB, Docker 29.1.2, Compose 2.40.3. The only Linux user of the
distribution is root, so `~` is `/root`.

An evening run on the same day (22:20–23:15) closed most of the checks that the
first run had left open. The GPU was busy with an unrelated job at that time
(more than 7 of 8.2 GB of VRAM in use), so no speech was synthesized: the
narration in those checks was copies of the `first-demo` scene tracks. The test
projects were removed afterwards and `first-demo` was not changed. Results of
that run are marked "evening run" below.

A late run (2026-12-02 23:30 to 2026-12-03 00:40) connected the studio to
Claude Code, installed the third-party skills and removed Presenton and
ElevenLabs at the owner's request. The GPU was still busy, so again no speech
was synthesized. Its results are marked "late run", and its changes are listed
in their own section below.

A run on 2026-12-03 installed the HyperFrames skills that `brag` reads, added
numpy to the studio image and called the studio's tools from a Claude Code
session for the first time. The teaser route was checked on two throwaway
projects with a test composition (Cyrillic text, a bundled music track, one
sound effect); both were removed afterwards. No speech was synthesized in this
run either. Its results are marked "2026-12-03", and its changes are listed in
their own section below. Later the same day `/brag --full` was run end to end
for the first time, on a trial project about the studio's own demo page
(`workspace/videos/brag-trial-studio`), and then a second time for a teaser of
an outside project, the owner's `multiautoresearcher`
(`workspace/videos/m-teaser`). Both teasers had a bundled music track. In the
evening the owner had all music removed from the studio and chose to delete
both projects with it: their rows below record what was run, and the files no
longer exist. After that, the same evening, the first speech since the first
run was synthesized, for a narrated demo of that outside project with the
voice placed inside a HyperFrames composition (`workspace/videos/m-demo`); it
has its own row.

| Check | Result |
| --- | --- |
| `bash bootstrap.sh` | PASS (exit 0): host checks, `.env` with a generated token, symlinks, sequential builds, start. The skills step was skipped in that run (no host `npx`); the skills were installed later from reviewed copies, see "Third-party skills" below. `bootstrap.sh` was not run again after the late-run changes: only `bash -n` and `docker compose config` were checked |
| GPU passthrough | PASS: `nvidia-smi` in `nvidia/cuda:12.4.1-base-ubuntu22.04` shows the RTX 4060 Laptop GPU, 8188 MiB |
| TTS image build | PASS after two fixes listed below |
| Studio image build | PASS: Node 22.23.5, Playwright 1.65.1, Slidev 53.2.1, v2 0.11.3, HyperFrames 0.10.7, explainroo present. Rebuilt on 2026-12-03 with a new layer for `python3-numpy` (numpy 1.24.2); the earlier layers came from the cache, FFmpeg and HyperFrames kept their versions |
| Health endpoints | PASS: `:8090/health` ok with 6 tools; `:8004/health` with `cuda_available: true` |
| Unit tests inside the images | PASS: Node 29/29 in the evening run (27/27 before the two tests added then), again in the late run after the rebuild and after the rebuild of 2026-12-03, Python 12/12 in the first run (`tts/` has not changed since) |
| `bash scripts/verify-runtime.sh --media` | PASS, including the real FFmpeg encode/patch/retime/decode test; PASS again in the late run after the rebuild and after the rebuild of 2026-12-03 |
| NVENC | PASS: real `h264_nvenc` initialisation; renders report `codec: h264_nvenc` |
| Qwen3-TTS synthesis on CUDA | PASS: 1.7B model, sdpa, bfloat16. First request with model load 57 s, warm request 9 s for about 6 s of speech. VRAM peak 5.3 GB without a transcript and 5.8 GB with one; container memory 3.3–4.0 GiB of the 4.69 GiB limit; `/v1/unload` returns VRAM to the idle level |
| Model load without network | PASS: synthesis in a container started with `--network none` |
| Voice reference | `speaker.wav` prepared by `scripts/prepare-voice.sh` from the lecture recording, start 278.6 s, 14.7 s, mono 24 kHz PCM16, no clipping. `speaker.txt` is empty on request; a machine draft of the transcript is in `workspace/.validation/voice-check/` |
| Intelligibility of the clone | PASS: Whisper transcribed four generated clips back to the input text word for word, in both cloning modes |
| Narrated UI demo (`smoke-demo.mjs`) | PASS (exit 0): v2 init, speech, Chromium capture, 1080p30 H.264 + AAC render, v2 save, six frames |
| Visual review of frames | DONE by a vision agent. Three defects were found on the first pass and fixed: oversized subtitles, tiny button text on the bundled demo page, title plates outside the rounded window. The second pass is clean |
| One-scene edit | PASS: `tts_generate(scene_updates)`, `capture_ui(scene_ids)`, `render_video(sync_tts, scene_updates)` regenerated only `details`; `overview` came from the cache |
| v2 | PASS: init, save (v1–v5), log, status, comments, diff UI answering HTTP 200 on `:4173`; login/push/clone/update are refused by the wrapper |
| v2 `restore` | PASS in the evening run on a copy of `first-demo`, after the fix listed below (before it the command was refused). `restore v2` saved v6: all 15 media files matched the hashes that v2 had recorded for v2, the tracked text files matched except `.v2/commit.json`, and a capture file that only v5 had was gone. `restore 5` then saved v7 with 24 of 24 media files matching v5. The original project stayed at v5 |
| Slidev | PASS: `export_pdf` of a Cyrillic deck, both pages inspected. Evening run, a three-slide Cyrillic deck with `fonts.provider: none` and the Inter font of the image: `export_png` gave three 1960x1104 images (one inspected); `build_spa` gave a 41-file static site whose `index.html` points outside only for the Slidev favicon on cdn.jsdelivr.net (the other files were not searched); `start_preview` answered HTTP 200 on `:3030` from WSL and from Windows and showed the deck in a browser; `stop_preview` closed the port |
| MCP access control | PASS: 403 without the bearer token and for a foreign `Host`; all published ports are bound to 127.0.0.1. Evening run, from Windows PowerShell: `initialize` and `tools/list` on `http://localhost:8090/mcp` return 200 with the six tools, and 403 without the token |
| Presenton | REMOVED on 2026-12-02 at the owner's request. It was never run here: it needs provider keys and a password, and its image was not pulled. The files as they were and the way back: `parked/presenton-elevenlabs-2026-12-02/` |
| `render_video`, `slides_video` mode | PASS (evening run): an HTML scene and a 1600x900 PNG scene with per-scene narration rendered to 11.57 s of 1080p30 `h264_nvenc`; the same call again reused both scenes in 2 s; a caption patch re-rendered only the patched scene; frames inspected (title plates, Inter in the HTML scene, the PNG fitted into the frame, the patched caption). A second project with one narration file split by `duration_sec` rendered to 11.2 s |
| `render_video`, `brag_hyperframes` mode | PASS after two fixes listed below (evening run): an 8-second 1080p composition with Cyrillic text and a GSAP timeline (`hyperframes lint`: 0 errors) rendered through MCP with an 11.2 s narration to 1080p30 `h264_nvenc` in 38–45 s; frames inspected (the composition sits inside the studio's rounded window with the caption over it, and its last frame is held after it ends). The same call again reuses the scene in 1 s. No browser is downloaded, and `hyperframes doctor` reports Chrome from `HYPERFRAMES_BROWSER_PATH`. 2026-12-03, called from a Claude Code session with a silent file as the narration: the 30-second test composition rendered in 62 s and its 60-second version in 122 s, both to 1080p30 `h264_nvenc`; frames inspected (Cyrillic text in the font of the composition, inside the studio's window). The delivered file carries the narration only. The composition held a music track and an effect; the render that HyperFrames made inside the work folder had them (mean volume -25 dB) and the delivered file was silent (-91 dB). By the code the call is refused without `narration_audio`, and the video lasts as long as that file |
| HyperFrames without network | PARTIAL (evening run): in a container started with `--network none` and an empty cache the render exits 0 and the GSAP animation plays, but Cyrillic text is drawn with a fallback typeface. See Known limits |
| `capture_ui` with `auth_profile` | PASS (evening run) on a throwaway page served inside the studio container. With `workspace/auth/<profile>.json`, a Playwright storage state holding one cookie and one localStorage entry, the page received the cookie and showed the stored token (server log and screenshot). Without the parameter the same page showed the signed-out state. A profile that does not exist returns an error that names the missing file. No login to a real product was tried, and the studio has no tool that creates the profile file |
| ElevenLabs | REMOVED on 2026-12-02 together with Presenton. It was never run here: it needs an API key. `tts_generate` now accepts `provider` `auto` or `local` only |
| Removal of Presenton and ElevenLabs | DONE (late run). Compose lists the services `tts` and `studio` only; `tools/list` offers `provider` `auto` and `local`, and a call with `elevenlabs` is refused by the input check without creating a project folder; the three client configs parse and name the server `studio` only; no Presenton container or image exists. Right after the removal its patch, applied in reverse, gave back the 18 files as they were. `restore.patch` brings both components back on top of the later edits; it was checked on a copy only (applies without fuzz, the scripts pass `bash -n`, Compose with the `decks` profile lists three services) and the restored state was not run. `rebuild-restore-patch.sh` in the same folder rebuilds that patch when the covered files change later; run on the unchanged files it produced the same patch byte for byte |
| Claude Code connection | PASS (late run). `scripts/connect-claude-code.mjs`, run with the Windows Node, registered the server `media-studio` at user scope through the `claude` 2.1.334 binary of the desktop app; `claude mcp get media-studio` reports "Connected" and "Timeout: 3600000ms". On `initialize` the server returns its instructions: with the folder of the checkout when the client sends `X-Studio-Host-Dir`, with a generic sentence otherwise, also for a broken, multi-line or over-long header value. 2026-12-03: the tools were called from a Claude Code session of the desktop app, which received the server's instructions with the folder of the checkout. `inspect_media` and `v2_control` (init, save, log) answered within seconds; two `render_video` calls ran for 62 s and for 122 s on the server (from the time of the plan file to the time of the result file) and each returned its result to the session. Longer calls, and `tts_generate`, `capture_ui` and `build_slidev` from a session, were not tried |
| Third-party skills | INSTALLED on 2026-12-02 as reviewed copies pinned to commits, see `.agents/THIRD_PARTY.md`: `brag`, and the slide kit of slidev-ppt-agent without its preview, publish and deployment skills. Every installed file matched the git object of the reviewed commit by hash. Added on 2026-12-03: the HyperFrames skills `hyperframes`, `hyperframes-cli` and `media-use` from the `hyperframes` 0.10.7 package of the studio image, without their `scripts/` folders. `scripts/hyperframes-skills.sh` found the 133 files equal to the ones in the image, before and after the rebuild, and a separate SHA-256 list taken from the image agreed. NOT RUN: the slide pipeline as a whole. The `brag` workflow as a whole has its own row below |
| Slide kit deck | PASS (late run) with the rebuilt image. A two-slide Cyrillic deck made as `AGENTS.md` says, with the four kit folders copied into the deck, went through `build_slidev` to PNG and PDF in 6–14 s. The card, the `mdi` icon, the badge and the metric classes are drawn (pages inspected); `inspect_media` returned both PDF pages; a kit validator ran with the container's Node. The same deck with `theme: seriph` fails on Slidev's 30-second page timeout until the cover slide gets its own `background:`; with a colour it exports in 7 s. See Known limits |
| HyperFrames CLI for the teaser route | PASS (late run) in the container under the lease: `init --example blank --non-interactive --skip-skills`, `check` (passed in 6 s), `snapshot` (two frames and a contact sheet), `beats` on a bundled track (320 beats, 120 bpm). `init` writes its own AGENTS.md, CLAUDE.md and package.json into the composition folder. 2026-12-03, on the test composition: `lint` (0 errors), `check --json` (`ok`, warnings only), `snapshot`, `info`, `compositions`, `timeline --json`, `keyframes --json`, `beats` (108 beats, 110 bpm), `audio <file> --json`, `docs data-attributes`; `doctor --json` is not `ok` only because a newer release exists; `telemetry status` prints "disabled", source `DO_NOT_TRACK` |
| Teaser with its own sound | PASS (2026-12-03). `hyperframes render` in the container under the lease: 30 s of video at `--quality draft` in 51 s, 60 s at `--quality delivery` in 1 min 43 s; both files are full-frame 1920x1080 at 30 fps with AAC stereo sound from the composition (mean volume -25 dB). The poster steps of `brag` ran with the FFmpeg of the container and kept the 1800 frames and the sound. In a project made by `v2_control(init)` the file was copied to `out/final.mp4`, and `v2_control(save)` saved v1 with `render: out/final.mp4`, the composition and its assets; v2 warns that `brag-output/` is outside its layout |
| Audio data for audio-reactive motion | PASS (2026-12-03): `extract-audio-data.py` of the `media-use` skill, run from the copy inside the image with the numpy of the image, wrote 4918 frames of 8 bands for a 164-second bundled track and 1800 frames for a 60-second one, in 1 s each |
| Cyrillic font from the composition folder | PASS (2026-12-03): Inter Bold, copied from the image into `assets/fonts/` and declared with `@font-face` under a name of its own, draws the Russian text in snapshots and renders. `snapshot` in a container started with `--network none` gave the same typeface. No font cache folder appeared in the studio container. A whole render without network was not repeated with this composition |
| `/brag --full` end to end | PASS (2026-12-03) on the project `brag-trial-studio`, an 18-second teaser of the studio's demo page `studio-mcp/demo.html`. Done in order: the nine questions, `brag-plan.md`, `composition-brief.md`, a composition of `index.html` and two scene files with Inter from the image, a bundled track with its cue preset, three effects and a glow driven by the track's loudness. `lint` and `check --json` ended with 0 errors and 0 warnings (55 contrast checks); `snapshot --at` gave 11 frames and two contact sheets in 5 s; `render --quality delivery` took 43–45 s and the poster steps 16 s. `out/final.mp4` is 1920x1080 at 30 fps, 540 frames, with AAC stereo sound; `v2_control(save)` saved v1 and v2; `inspect_media` returned 8 frames, and they were looked at. Sound: with the volumes that `brag` names the file measured -25.7 LUFS and the click peaked 10 dB above the music; with the track at 1.0 and the effects at 0.5 it measures -16.6 LUFS with a true peak of -1.2 dBTP (`ebur128`), and `hyperframes audio` puts the steepest rise at 8.73 s, where the click is. The sound was measured, not heard. Not part of the run: a voice track, blocks of `hyperframes-registry`, `normalize-audio`. The project was deleted the same evening together with the music |
| Teaser of an outside project | PASS (2026-12-03) on the project `m-teaser`, a 24.6-second teaser of the owner's `multiautoresearcher`, made by the route of the row above. That project was read from its working copy, read-only: its settings, databases, run folders and exports were not opened, and its code was not run. Five scene files; three of them recreate pages of its web interface from the templates and the style sheet, with the texts of the project. The topic, the user name, the run name, the dates and the rows of the selection are stand-ins, listed in `brag-plan.md` together with what was simplified. The page scenes share one set of classes declared in `index.html`; a pointer, a colour flood and the glow are elements of `index.html` that run across the scene changes. The music starts 2.2 s into a bundled track (`data-media-start`); the four presses, the table rows and the list sit on beats from the track's cue preset. `check --json` raised `line_unread` once on the way (a line on screen for 2.0 s against a floor of 2.4 s), fixed by retiming the first scene; `lint` and `check --json` ended with 0 errors and 0 warnings (116 contrast checks). `snapshot --at` gave 22 frames in 18 s; `render --quality delivery` took 1 min 20 s and 1 min 25 s, the poster steps 19–21 s. `out/final.mp4` is 1920x1080 at 30 fps, 738 frames, with AAC stereo sound. Sound: with the track at 1.0 and the effects at 0.4 the first render measured -15.2 LUFS with a true peak of -1.2 dBTP (`ebur128`), so no level was changed. `v2_control(save)` saved v1 and, after one defect found in the frames (a placeholder bar wider than its table column), v2; `inspect_media` returned 12 frames each time, and they were looked at. The sound was measured, not heard. Not part of the run: a voice track, blocks of `hyperframes-registry`, `normalize-audio`. The project was deleted the same evening together with the music |
| Narrated demo with the voice in the composition | PASS (2026-12-03, evening) on the project `m-demo`: 77.7 s about the owner's `multiautoresearcher`, the owner's cloned voice, burned-in captions, no music and no sound effects. `tts_generate` made twelve scene recordings (72.4 s of speech) in 232 s; the GPU was free before the call and the model was unloaded after it. The composition lies in `src/composition` of a project made by `v2_control(init)`: seven scene files, four of which recreate pages of the web interface from the templates and the style sheet; fifteen captions and a pointer are elements of `index.html`; each recording is its own `<audio>` element. The outside project was read from its working copy, read-only, and its code was not run; the topic, the user name, the run name, the dates and the rows of the selection are stand-ins, and the last screen says so. The recordings measured -27.8 LUFS together, so copies raised with FFmpeg (a gain and a limiter at 0.84, 48 kHz) went into the composition. `check --json` raised four craft warnings on the way (`first_frame_empty`, `line_unread` twice, `dead_stretch`); `lint` and `check --json` ended with 0 errors and 0 warnings (80 contrast checks). 30 frames from `snapshot --at` were looked at. `render --quality delivery` took 2 min 25 s each time. With a gain of 12 dB the file measured -13.2 LUFS; with 10 dB it measures -15.0 LUFS with a true peak of -1.1 dBTP and a loudness range of 2.5 LU (`ebur128`). `out/final.mp4` is 1920x1080 at 30 fps with AAC stereo sound at 48 kHz, 10 MB; `silencedetect` on it finds the speech from 0.77 s to 75.4 s with the pauses where the composition puts the recordings. `v2_control(save)` saved v1 (76 files); `inspect_media` returned 12 frames, and they were looked at. The Claude Code session had started before the studio after a reboot of the laptop and never got its connection, so `v2_control`, `tts_generate` and `inspect_media` were called through `workspace/.validation/mcp-client/ms_call.mjs` inside the studio container. The voice was measured, not heard, and its words were not checked by a recogniser: no recognition model was found in the studio's caches, and a download needs the owner's word |
| Voice likeness by ear | NOT DONE: nobody has listened to the reference or to the clones |
| WSL swap | PASS after a host fix made on request at 09:30: the `swapFile=C:\\wsl-swap.vhdx` line was removed from `%USERPROFILE%\.wslconfig` (a non-administrator cannot create a file in the root of C:, so WSL ran with 0 swap). Backup: `.wslconfig.bak-20261202-092818`. After `wsl --shutdown`, `free -h` shows 8.0 GiB of swap |
| Restart of WSL and Docker Desktop | DONE once. All containers came back, but the TTS container that the engine started by itself saw an EMPTY `/voices` and synthesis answered 400 "Missing voice reference". Recreating the container restored the mount. See the last fix below |
| `bash scripts/start.sh` from a stopped state | PASS: both containers recreated, mount check and runtime checks pass; synthesis (59 s with model load), NVENC and Chromium work after the restart |
| Autostart unit `media-studio.service` | PASS under systemd: installed and enabled by `scripts/install-autostart.sh`; `systemctl restart media-studio` ended with `Result=success`, recreated both containers and passed the runtime checks. With Docker unreachable and a wait limit the script gives up with exit 1 and touches nothing. Removal and reinstallation verified |
| Autostart on a real boot | PASS at 14:02: Docker Desktop stopped, `wsl --shutdown`, Docker Desktop started. Docker Desktop itself launched the distribution, systemd started the unit at 14:01:57, Docker was reachable after 5 s, both containers were created anew and the runtime checks passed at 14:02:51 on the first attempt; nothing was run inside Ubuntu by hand in that interval. TTS saw the voice files and a synthesis request returned 200. That first request took 148 s because the model was read from a cold disk cache. Swap stayed at 8.0 GiB. The first start of Docker Desktop in this test failed on its own Secrets Engine socket, a known fault of this laptop that is unrelated to the studio; it started after the two socket folders were renamed |

## Fixes made during this run

- `tts/Dockerfile.tts`: each package-index host is pinned for the build step to
  an address that completes a TLS handshake (two of four PyPI addresses reset
  TLS on this network); `pip check` compares against the base image, whose own
  `ninja` package already fails the check.
- `docker-compose.yml`, `.env.example`: `PIP_INDEX_URL` selects the index.
- `tts/server.py`: a cached model is loaded from its local snapshot directory.
  With a repository id, transformers 4.57.3 called the Hub API on every load
  and failed offline.
- `studio-mcp/tools.mjs`: `v2_control(init)` no longer sets `GIT_WORK_TREE`
  without `GIT_DIR` (git refused to run) and the discovery ceiling is the parent
  folder. `save` passes `--render` and at least one `--change`, which v2 0.11
  requires; `changes`, `resolves` and `model` are new optional inputs. After
  `v2 init` a local-only rule is appended to the guide that v2 writes, and
  `.render/` is added to `.v2ignore`.
- `studio/helpers/video-composer.mjs`: the encoder probe used a 128x128 frame,
  below the NVENC minimum, so every render silently fell back to libx264.
  Subtitles are about 45 px instead of 82 px. Title plates are clipped by the
  rounded window.
- `studio-mcp/demo.html`: invalid `font` shorthand on the button.
- `scripts/prepare-voice.sh`: without host FFmpeg it uses the already built
  TTS image before pulling a public one.
- `tests/`: checks for the v2 save arguments and for local model resolution;
  the integration test removes its media after a pass.
- `.wslconfig.example`, `README.md`, `AGENTS.md`, `docs/BUILD-NETWORK.md`:
  updated to match the above.
- Bind mounts across an engine restart. Docker Desktop does not keep bind
  mounts of WSL folders when the engine restarts; a container that the engine
  starts by itself can get an empty folder. `docker-compose.yml` therefore sets
  `restart: "no"`, the new `scripts/start.sh` creates the containers anew and
  runs the checks, `bootstrap.sh` always recreates the containers, and
  `scripts/verify-runtime.sh` writes a marker file on the host and requires
  both services to see it. The check was tested both ways: it passes on a good
  mount and fails with exit 1 when the TTS container is given an empty folder.
  Not determined: why Docker Desktop records the same folder sometimes as its
  own shared mount and sometimes as a raw path. In eight trial starts it was a
  raw path for most folders, so nothing here relies on either form.

## Fixes made in the evening run

- `studio/Dockerfile.studio`: HyperFrames had no browser. `hyperframes doctor`
  reported "Chrome Headless Shell is required for local rendering". Asked for
  its browser, the CLI downloaded 283 MB into the container (seen once with
  `hyperframes browser path`; that download was deleted), and a container loses
  such a download at every `start.sh`, because the containers are created
  anew. The image now links the headless shell that Playwright already ships to
  `/opt/chrome-headless-shell` and sets `HYPERFRAMES_BROWSER_PATH`. It also sets
  `HYPERFRAMES_SKIP_SKILLS=1`, so `hyperframes init` does not install agent
  skills on its own, and `DO_NOT_TRACK=1`.
- `studio/helpers/artifact-cache.mjs`: the HyperFrames CLI rewrites
  `.hyperframes/video-state.json` inside the composition on every render. The
  folder was part of the scene hash, so an unchanged composition was rendered
  again on every call (two identical calls: 40 s and 38 s). `.hyperframes` is now
  left out of the hash, as v2 itself leaves it out of versions; the second
  identical call takes 1 s.
- `studio-mcp/tools.mjs`: the log of the v2 diff preview was written into the
  video folder, where v2 counts it as an unsaved change and refuses to restore
  ("1 unsaved change(s) would be lost: v2-preview.log"). The log now goes to
  `.render/`, which `.v2ignore` keeps out of the versions. A log left in a video
  folder by an earlier run is moved there at the next `v2_control` call, unless a
  saved version tracks it. `first-demo` still has such a log.
- `scripts/verify-runtime.sh`: fails when `HYPERFRAMES_BROWSER_PATH` does not
  point at a browser.
- `tests/`: one test for each of the two code fixes. The cache test fails
  against the helpers as they were before the fix.

Changing a helper changes the engine identity that every cached segment is
keyed by, so the next render of an existing project such as `first-demo`
encodes its scenes once more.

## Changes of the late run

- Presenton and ElevenLabs are removed: the `presenton` service and the
  `ELEVENLABS_*` variables in `docker-compose.yml`, the ElevenLabs branch in
  `studio-mcp/tools.mjs` and its value in `studio-mcp/server.mjs`, the
  `--with-presenton` option of `bootstrap.sh`, `scripts/start.sh` and
  `scripts/install-autostart.sh`, the port check in
  `scripts/verify-runtime.sh`, the `presenton` server in the three client
  configs, their lines in `.env.example` and in the local `.env` (all of them
  still had the values of the example), the data folder and the descriptions.
  The files as they were, the patch and the way back are in
  `parked/presenton-elevenlabs-2026-12-02/`. `docs/USER-BRIEF.md` is the
  original brief and was left as it is.
- `scripts/connect-claude-code.mjs` is new: it registers the studio in Claude
  Code with a one-hour per-server timeout and the folder of the checkout.
- `studio-mcp/server.mjs` returns instructions on `initialize`.
- `.agents/` holds the reviewed third-party skills and `THIRD_PARTY.md`;
  `bootstrap.sh` no longer fetches skills over them.
- `studio/Dockerfile.studio` adds `@iconify-json/mdi` 1.2.3 and
  `@slidev/theme-seriph` 0.25.0 for the slide kit. `.dockerignore` keeps
  `.agents` and `parked` out of the build context.
- `AGENTS.md` has the sections "Slidev decks" and "Teasers"; the pitch route
  now points at Slidev and says that PPTX is not available.

None of these touches `studio/helpers`, so the cached segments of existing
projects stay valid.

## Changes of 2026-12-03

- `.agents/skills/hyperframes`, `hyperframes-cli` and `media-use` are new: the
  instructions and assets of the three HyperFrames skills, copied from the
  `hyperframes` package of the studio image without their `scripts/` folders.
  `.agents/THIRD_PARTY.md` says what was left out and why.
- `scripts/hyperframes-skills.sh` is new: it compares these copies with the
  image and, with `--install`, replaces them with the image's files.
- `studio/Dockerfile.studio` adds `python3-numpy`, which the audio helper of
  the `media-use` skill needs.
- `AGENTS.md`, "Teasers": the HyperFrames skills and how their commands are run
  here; what is not used; the font for Russian text; and two ways to render. A
  teaser whose sound is in the composition is rendered by the HyperFrames CLI
  in the container. The earlier text sent every teaser through
  `render_video`, which delivers the narration as the only sound.
- `README.md`, `docs/SOURCES.md` and `.agents/THIRD_PARTY.md` describe the
  above. `parked/presenton-elevenlabs-2026-12-02/rebuild-restore-patch.sh`
  rebuilt `restore.patch` after these edits.
- `AGENTS.md`, "Teasers", after the full run of `brag`: scene files, the two
  `check` warnings met on the way, how the loudness of the music drives motion,
  and that sound levels are set from a measurement of the rendered file. The
  restore patch was rebuilt again.
- `AGENTS.md`, "Teasers", after the second teaser: shared classes and
  cross-scene elements in `index.html`, `display` switches on the timeline, the
  reading-time warning of `check`, `data-media-start`, and the second loudness
  measurement. The restore patch needed no change: its rebuild script found
  it up to date.
- `workspace/.validation/teaser-helper/ms_brag.sh` is new: the wrapper through
  which the commands of both teaser runs were issued (check, snapshots,
  render, poster steps, loudness, a copy for the owner). Nothing in the studio
  calls it.
- All music is removed, at the owner's request (evening). Deleted: the folder
  `.agents/skills/brag/assets/music` (five tracks, their ten cue presets and a
  README, 16 files) and, by the owner's choice, both teaser projects whole,
  `workspace/videos/m-teaser` and `workspace/videos/brag-trial-studio`, with
  their versions, and the copies of the two videos that the owner had been
  given; an hour later also the frames that `inspect_media` had taken of the
  two teasers (two folders under `workspace/.inspect`), which the first pass
  had missed. Left as they are: the sound effects, the voice reference and
  `first-demo` (340 files before and after). Not touched either: audio that
  ships inside third-party packages of the two images. In the studio image
  these are the sound effects of the HyperFrames package and a narration of an
  explainroo example; in the TTS image, test and sample clips of Gradio, SciPy
  and IPython, two of which (`cantina.wav` and `sax.wav` of Gradio) are short
  pieces of music. Nothing in the studio reads them, and removing them takes a
  rebuild of the image.
- After that removal: `AGENTS.md` says that no route adds music and that the
  music steps of `brag` are skipped; `.agents/THIRD_PARTY.md` records the
  deleted folder; the wrapper `ms_brag.sh` lost its two music modes, takes the
  folder of the composition and the name of the rendered file as options, and
  has a mode that copies the scene recordings of `tts_generate` into a
  composition.
- `workspace/.validation/mcp-client/ms_call.mjs` is new: it calls one tool of
  the studio's MCP server from inside the studio container, with the token of
  the container's environment, which it does not print. It was written for a
  session whose own connection to the studio had not come up; the argument
  files of the narrated demo are beside it in `m-demo/`. Nothing in the studio
  calls it.
- The `poster` mode of `ms_brag.sh`, rewritten with the other modes, was run
  on a throwaway copy of the demo's render: 2331 frames before and after, the
  sound kept, frame 0 equal to the frame at 30 s (SSIM 0.996), 18 s. The copy
  was removed, and the demo itself has no poster frame.
- `AGENTS.md`, after the narrated demo: "Teasers" says how a voice goes into a
  composition (one `<audio>` element for each recording, raised copies, the
  captions, what `check` counts as change on screen), and the last section
  tells a studio that is down from a session that lost its connection to a
  healthy one. The restore patch needed no change: its rebuild script found
  it up to date.
- `README.md`, "Навыки агента": one paragraph says that the studio has no
  music and where the rule is written. The restore patch was rebuilt after it
  (32 hunks in 17 files), and the rebuild script checked it on a copy.

None of these touches `studio/helpers` either, and the FFmpeg of the image
kept its version.

## Known limits

- The click zoom crops the right edge of wide rows for about two seconds.
  `zoom_on_clicks: false` disables it for a render.
- `v2 save` warns that media lies outside its `assets/` and `out/` layout. The
  versions are saved; the studio keeps its own layout.
- The audio track that `render_video` delivers is AAC mono at 24 kHz, the
  native rate of the model. A HyperFrames render carries AAC stereo at 48 kHz;
  a voice in it is the same signal in both channels and measures about 3 LU
  louder than the mono recording.
- The versions v1–v5 of `first-demo` were produced by test runs of this
  validation, including one save made by hand.
- The containers have no restart policy. On this laptop the systemd unit
  `media-studio.service` starts the studio once per boot of the distribution;
  after a restart of Docker Desktop alone, `bash scripts/start.sh` is required.
- HyperFrames takes the font families named in a composition from Google Fonts
  on first use and caches them inside the container, so the cache is empty again
  after `start.sh`. Without network the render still passes and GSAP comes from
  the CLI's own copy, but in the test the Cyrillic text was drawn with another
  typeface than online. A font file shipped inside the composition folder and
  declared with `@font-face` avoids this (checked with `snapshot` without
  network on 2026-12-03).
- HyperFrames draws in software inside WSL (no hardware WebGL): the 8-second
  test composition took 14–27 s on its own and 38–45 s through `render_video`;
  the 30-second one of 2026-12-03 took 51 s and 62 s, its 60-second version
  1 min 43 s at delivery quality and 122 s through `render_video`. The
  18-second trial teaser took 43–45 s at delivery quality, the 24.6-second
  one 1 min 20 s to 1 min 25 s, the 77.7-second narrated demo 2 min 25 s.
- An agent session that starts before the studio has no studio tools until a
  new session is started (seen after a reboot of the laptop, when Docker
  Desktop also needed its socket folders renamed before it started). The
  client in `workspace/.validation/mcp-client/` reaches the same server from
  inside the container.
- The words of a synthesized narration are not checked by a recogniser on this
  route. Listen to the file, or have a recognition model downloaded on the
  owner's word.
- The volumes that `brag` names give a quiet mix (-25.7 LUFS in the trial).
  Levels are set from a measurement of the rendered file (`AGENTS.md`,
  "Teasers"); nobody has listened to the result.
- The poster steps of `brag` put the poster picture in place of frame 0: a
  teaser opens with one frame of a later scene.
- A render that is running when the laptop goes to sleep finishes after it
  wakes, and the time it reports includes the sleep (210 minutes for the
  30-second composition on the night of 2026-12-03).
- `render_video` puts a HyperFrames composition into the same rounded window on
  the gradient as a UI recording; it is not delivered full-frame.
- `render_video` in `brag_hyperframes` mode needs a narration file and delivers
  it as the only sound: sound placed in the composition is not in the file. A
  teaser with its own sound is rendered by the HyperFrames CLI in
  the container, full-frame and without the studio's window (`AGENTS.md`,
  "Teasers").
- The Dockerfile installs the newest `hyperframes` at build time; the checks
  above were made with 0.10.7, and 0.10.10 was out on 2026-12-03. The
  HyperFrames skills in `.agents/skills` come from 0.10.7; after a rebuild that
  brings another version `bash scripts/hyperframes-skills.sh` reports the
  difference.
- `hyperframes-registry`, the fourth skill that `brag` reads, is not in the
  package and is not installed; the registry commands `catalog` and `add` are
  not used.
- The helper scripts of the HyperFrames skills are not copied to `.agents`.
  Only `extract-audio-data.py` was run, from the copy inside the image, for
  the two teasers that had music.
- The studio has no music since the evening of 2026-12-03. The tracks that
  came with `brag` can return only from the reviewed commit named in
  `.agents/THIRD_PARTY.md`, and only on the owner's word.
- `v2 restore` refuses to run while the folder has unsaved changes (seen with
  one untracked file): save a version first.
- `build_slidev` reports success even when a slide shows "An error occurred on
  this slide" (seen with a missing icon collection): the exported pages have to
  be looked at.
- Slidev 53 takes a `css:` list in the headmatter for the name of a CSS engine
  and loads none of the listed files; the slide kit's styles come through
  `styles/index.css` of the deck.
- The cover layout of the `seriph` theme asks a closed Unsplash address for its
  default background. The request hangs for about 55 s, and the export fails on
  Slidev's 30-second page timeout unless the cover slide sets `background:`.
- The image has the Slidev themes `default` and `seriph` and the `mdi` icon
  collection; anything else needs a rebuild.
- No route produces PPTX since Presenton was removed.
- The `hyperframes` CLI looks up its newest version on the network when it runs
  (seen in the output of `beats`) and prints how to upgrade the project. The
  studio does not upgrade it.
