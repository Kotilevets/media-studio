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

| Check | Result |
| --- | --- |
| `bash bootstrap.sh` | PASS (exit 0): host checks, `.env` with a generated token, symlinks, sequential builds, start. The skills step was skipped: no host `npx`, and the third-party skills were not installed |
| GPU passthrough | PASS: `nvidia-smi` in `nvidia/cuda:12.4.1-base-ubuntu22.04` shows the RTX 4060 Laptop GPU, 8188 MiB |
| TTS image build | PASS after two fixes listed below |
| Studio image build | PASS: Node 22.23.5, Playwright 1.65.1, Slidev 53.2.1, v2 0.11.3, HyperFrames 0.10.7, explainroo present |
| Health endpoints | PASS: `:8090/health` ok with 6 tools; `:8004/health` with `cuda_available: true` |
| Unit tests inside the images | PASS: Node 29/29 in the evening run (27/27 before the two tests added then), Python 12/12 in the first run (`tts/` has not changed since) |
| `bash scripts/verify-runtime.sh --media` | PASS, including the real FFmpeg encode/patch/retime/decode test |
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
| Presenton | NOT RUN: needs provider keys and `PRESENTON_AUTH_PASSWORD` in `.env`; the image was not pulled |
| `render_video`, `slides_video` mode | PASS (evening run): an HTML scene and a 1600x900 PNG scene with per-scene narration rendered to 11.57 s of 1080p30 `h264_nvenc`; the same call again reused both scenes in 2 s; a caption patch re-rendered only the patched scene; frames inspected (title plates, Inter in the HTML scene, the PNG fitted into the frame, the patched caption). A second project with one narration file split by `duration_sec` rendered to 11.2 s |
| `render_video`, `brag_hyperframes` mode | PASS after two fixes listed below (evening run): an 8-second 1080p composition with Cyrillic text and a GSAP timeline (`hyperframes lint`: 0 errors) rendered through MCP with an 11.2 s narration to 1080p30 `h264_nvenc` in 38–45 s; frames inspected (the composition sits inside the studio's rounded window with the caption over it, and its last frame is held after it ends). The same call again reuses the scene in 1 s. No browser is downloaded, and `hyperframes doctor` reports Chrome from `HYPERFRAMES_BROWSER_PATH`. The `brag` skill is not installed and was not run |
| HyperFrames without network | PARTIAL (evening run): in a container started with `--network none` and an empty cache the render exits 0 and the GSAP animation plays, but Cyrillic text is drawn with a fallback typeface. See Known limits |
| `capture_ui` with `auth_profile` | PASS (evening run) on a throwaway page served inside the studio container. With `workspace/auth/<profile>.json`, a Playwright storage state holding one cookie and one localStorage entry, the page received the cookie and showed the stored token (server log and screenshot). Without the parameter the same page showed the signed-out state. A profile that does not exist returns an error that names the missing file. No login to a real product was tried, and the studio has no tool that creates the profile file |
| ElevenLabs | NOT RUN: needs an ElevenLabs API key |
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

## Known limits

- The click zoom crops the right edge of wide rows for about two seconds.
  `zoom_on_clicks: false` disables it for a render.
- `v2 save` warns that media lies outside its `assets/` and `out/` layout. The
  versions are saved; the studio keeps its own layout.
- The delivered audio track is AAC mono at 24 kHz, the native rate of the model.
- The versions v1–v5 of `first-demo` were produced by test runs of this
  validation, including one save made by hand.
- The containers have no restart policy. On this laptop the systemd unit
  `media-studio.service` starts the studio once per boot of the distribution;
  after a restart of Docker Desktop alone, `bash scripts/start.sh` is required.
- HyperFrames takes the font families named in a composition from Google Fonts
  on first use and caches them inside the container, so the cache is empty again
  after `start.sh`. Without network the render still passes and GSAP comes from
  the CLI's own copy, but in the test the Cyrillic text was drawn with another
  typeface than online. Font files shipped inside the composition folder were
  not tested.
- HyperFrames draws in software inside WSL (no hardware WebGL): the 8-second
  test composition took 14–27 s on its own and 38–45 s through `render_video`.
- `render_video` puts a HyperFrames composition into the same rounded window on
  the gradient as a UI recording; it is not delivered full-frame.
- The Dockerfile installs the newest `hyperframes` at build time; the checks
  above were made with 0.10.7.
- `v2 restore` refuses to run while the folder has unsaved changes (seen with
  one untracked file): save a version first.
