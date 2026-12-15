# ms-desktop: recording LibreOffice Writer and Zotero (desktop apps)

A **separate** container (`ms-desktop`, own compose project `media-studio-desktop`). It does not change
`docker-compose.yml`, `ms-studio` or `ms-tts`. No ports are published (nothing listens on the host).

Inside: Xvfb 1920x1080 virtual display, openbox (apps start maximized, no title bars), LibreOffice Writer 24.2 (Russian UI),
Zotero (official Linux tarball; Russian UI) with its LibreOffice add-in pre-installed (`unopkg --shared`), ffmpeg (x11grab),
xdotool/wmctrl. Cyrillic fonts: Liberation 2, DejaVu, Carlito/Caladea. No GPU, no music, no local LLM.
`./workspace` is mounted at `/workspace` (same files as the studio) and `./desktop` at `/desktop` (scripts, editable without a rebuild).

## Start / stop
    bash desktop/start.sh                                   # build the first time (~6 min) and (re)create the container
    docker compose -f docker-compose.desktop.yml stop       # stop (frees ~2 GB RAM); `start.sh` brings it back
    docker compose -f docker-compose.desktop.yml down       # remove the container (image stays)

## Record a session
    D="docker exec -e PROJECT=<studio-project> ms-desktop"
    $D /desktop/desk run prep.sh                    # NOT recorded: clean Zotero library, fresh Writer doc, GOST style preselected (~70 s)
    $D /desktop/desk run demo-zotero-writer.sh      # recorded demo (~36 s): Zotero adds a source by DOI, Writer gets a [1] citation + bibliography
Clips land in `/workspace/videos/<project>/assets/generated/rec/<name>.mp4` (1920x1080, 30 fps, H.264, no audio) and can be used as
`demo_ui` / `source_video` scenes like the browser recordings. Screenshots (for checking) go to `assets/scratch/desktop/` (v2 never saves it).
Change the source with `DOI=<doi>` / `CLIP=<name>` (pass with `docker exec -e`).

## Write your own scenario
Put `scenarios/<name>.sh` in `desktop/scenarios/` and `. /desktop/lib.sh` in it. Helpers: `click X Y` (smooth mouse move, 1920x1080
coordinates), `typ "text" [delay_ms]` (Cyrillic works), `key ctrl+End`, `shot <name>`, `rec_start <name>` / `rec_stop`,
`start_zotero`, `start_writer file.odt`. Always `shot` and look at the result before recording: coordinates depend on the UI state.
Zotero's own add-in toolbar in Writer: Add/Edit Citation x=1275, Add Annotation 1307, Add Note 1339, Add/Edit Bibliography 1372, y=43
(prep.sh makes it visible: the toolbar only appears after View > Toolbars > Zotero is switched off and on again).

## Facts and caveats
* Zotero adds items by DOI from the real Crossref/doi.org data (checked 2026-12-08, DOI 10.25683/volbi.2025.70.1192). Nothing is faked.
* The GOST style `gost-r-7-0-5-2008-numeric` is downloaded by prep.sh from the public CSL styles repository into the Zotero data dir.
* The Zotero release channel now gives Zotero 10 (not 7); the Writer add-in is v9.0.2 and works.
* Zotero's add-in installer window ("Zotero LibreOffice Plugin Installation") appears on every start because it runs as root; prep.sh
  closes it with Cancel (the add-in is already installed for all users in the image).
* Writer is not Word. In the course it must be called LibreOffice Writer; Word-specific menus are different.
* Do not put real accounts into Zotero here (no sync). Keep recordings with voice out of git/cloud as before.

## Сценарии курса ВКР (08.12.2026)
- В образ ms-desktop добавлен libreoffice-calc (Dockerfile.desktop) — для видео 7.
- Сценарии записи v6/v7 (Zotero+Writer, Calc) лежат в desktop/scenarios; таблицу Calc готовить как .fods с формулами, набор кириллицы через xdotool ненадёжен.
