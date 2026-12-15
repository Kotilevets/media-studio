# Third-party agent skills in this studio

These are reviewed copies. `brag` and the slide kit are pinned to fixed
commits: before installation every file that an agent would read or run was
read (instructions to the agent, scripts, network addresses), and the files
were then copied straight from the git objects of the reviewed commit and
compared by hash. Nothing from these repositories was executed. Installed on
2026-12-02. The HyperFrames skills were added on 2026-12-03 from the package
inside the studio image and were reviewed in another way; see their section.

Do not update these copies and do not add other skills without the owner's
decision. `bootstrap.sh` leaves them alone while they are present. How they are
used here is described in `AGENTS.md` ("Slidev decks" and "Teasers").

## brag

- Source: https://github.com/latent-spaces/brag, commit
  `06379432a9243c951dfcc051153be18d2d261044` ("Release 0.6.0", 2026-11-15).
- Licence: MIT, `skills/brag/LICENSE`.
- Bundled sound: the sound effects are CC0 (Kenney.nl). The skill also came
  with five music tracks, "Happy Beats / Business Moves" by Sascha Ende
  (ende.app) under CC BY 4.0. On 2026-12-03 the owner had all music removed
  from the studio: the folder `assets/music` (the tracks, their ten cue
  presets and its README, 16 files) is deleted and is not to be fetched again
  without the owner's word. The studio adds no music to a video (`AGENTS.md`).
- Taken: the folder `skills/brag` of the repository (290 files: `SKILL.md`,
  `slim.md`, `references/`, `scripts/`, `assets/music`, `assets/sfx`) and the
  repository's `LICENSE`. Since the music was deleted the copy differs from the
  reviewed commit by those 16 files.
- Left out: the separate skill `skills/brag-slim` (its `SKILL.md` is the same
  file as the bundled `slim.md`), the plugin manifests (`.claude-plugin`,
  `.codex-plugin`, `plugin.json`, `.opencode`), `docs/`, `examples/` and the
  repository's own `scripts/`.
- What the skill asks of the machine: its full workflow reads the HyperFrames
  skills (`hyperframes`, `hyperframes-cli`, `hyperframes-registry`,
  `media-use`; three of the four are installed, see "HyperFrames skills"
  below) and runs `npx hyperframes` commands;
  `scripts/analyze_music_cues.py` is run through `uv`, which the studio does
  not have. It tells the agent to keep the work local and not to read `.env`
  or other secret files.

## slidev-ppt-agent

- Source: https://github.com/Rory-X/slidev-ppt-agent, commit
  `a9cd4f134e0f275eb7879b2cf76e938fdaaee65b` (2026-04-27).
- Licence: the README says MIT; the repository has no licence file.
- Upstream it is an npm scaffolder (`npx slidev-ppt-agent create`) that copies
  skills, roles and a design system into a new project. The scaffolder itself
  is not used here. The files were taken from the repository root, which is
  newer than the copy in its npm payload (`assets/`; three `SKILL.md` files
  differ).
- Taken:
  - `skills/ppt-research`, `skills/ppt-design-director`,
    `skills/ppt-outline-architect`, `skills/ppt-slide-composer`,
    `skills/ppt-review` (one `SKILL.md` each);
  - `skills/slidev` (55 files): the Slidev project's own skill as vendored in
    that repository (its `skills-lock.json` names `slidevjs/slidev` as the
    source);
  - `agents/researcher.md`, `designer.md`, `architect.md`, `composer.md`,
    `reviewer.md`;
  - `slidev-ppt-agent/design-system` (47 files), `schemas` (5), `scripts`
    (four validators, `harness-utils.js` and `package.json`; plain Node, no
    packages) and the repository's `AGENTS.md` as `UPSTREAM-AGENTS.md`.
- Left out, on purpose:
  - `skills/deploy-to-vercel` (from `vercel-labs/agent-skills`): its scripts
    upload the project as an archive to a Vercel endpoint;
  - `skills/ppt-publish`: deployment to Vercel or GitHub Pages;
  - `skills/ppt-preview` and `agents/engineer.md`: they run `npx slidev` and a
    local preview server; here `build_slidev` does the builds and the preview;
  - the slash commands (`.claude/commands`), the Cursor files, the npm command
    line tool (`bin/`, `src/`, `templates/`, `test/`), `assets/`,
    `package.json`, `vercel.json` and the READMEs.
- Notes: the skills, the role files and the validator messages are partly in
  Chinese. The kit's page templates use `<mdi-...>` icons and its package
  template names the `seriph` theme; the studio image carries
  `@iconify-json/mdi` 1.2.3 and `@slidev/theme-seriph` 0.25.0 for that.

## HyperFrames skills

- Source: the npm package `hyperframes` 0.10.7 as it is installed in the
  studio image, folder `/usr/local/lib/node_modules/hyperframes/dist/skills`.
  The package is under Apache-2.0; its repository is
  https://github.com/heygen-com/hyperframes (`packages/cli`). The skills are
  versioned with the CLI, so these copies describe the CLI that runs here.
- Installed on 2026-12-03 with `bash scripts/hyperframes-skills.sh --install`.
  Without the option the same script compares the copies with the image and
  exits 1 on a difference.
- Taken: `hyperframes`, `hyperframes-cli` and `media-use` without their
  `scripts/` folders, 133 files: 77 Markdown files, 26 HTML pages of the frame
  presets, 19 MP3 sound effects, 6 font files, 3 font licence texts and 2 JSON
  indexes. Each one has the SHA-256 of the file in the image.
- Left out, on purpose: the 116 files under `hyperframes/scripts`,
  `media-use/scripts` and `media-use/audio/scripts`. They hold
  - `plugin-cli.mjs`, the launcher that every `npx hyperframes` in the skills
    stands for. From a copy in `.agents` it runs
    `npx --yes hyperframes@>=0.9.80`: it downloads the newest CLI from npm and
    runs it on the computer of the agent, outside the container;
  - helpers that call external services: the HeyGen API (speech, voices, the
    music catalogue, avatar video), Gemini, ElevenLabs, Openverse, hosts for
    logos and map tiles, model downloads from GitHub;
  - the code of the usage beacon (PostHog, tied to the HeyGen account when the
    person is signed in).

  The same files stay inside the image. The studio ran one of them there,
  `media-use/audio/scripts/extract-audio-data.py`, which reads a local audio
  file with FFmpeg and numpy and calls nothing else. It read the music of the
  two teasers of 2026-12-03 and has had no use since the music was removed.
- Not in the package, so not installed: `hyperframes-registry` (ready-made
  blocks; its commands `catalog` and `add` download source from the `main`
  branch of the HyperFrames repository on GitHub) and the other skills that
  these three name (`reverse-any-video`, `style-sampling`, `slideshow`,
  `figma`, `remotion-to-hyperframes`).
- Review: every text file of the three skills, the left-out scripts included,
  was searched for network addresses, credential variables, hidden and
  bidirectional characters and HTML comments. Read in full: the three
  `SKILL.md` files, the launcher, the telemetry code, and the references on
  installation, the skill lifecycle, the composition format, sound, beats, the
  audio engine, audio-reactive motion and the local media commands. The other
  references (film types, story, motion, look, captions, grading, cloud
  rendering) and the frame presets were searched, not read line by line.
- What the skills ask of an agent and this studio does not do: a usage note to
  HeyGen at the start of every skill (`hyperframes events`) and feedback after
  a render; a sign-in to HeyGen for the music catalogue, the asset search and
  the voices; cloud rendering, sharing and publishing; the Studio preview and
  the desktop app; upgrades of the CLI and of the skills; model downloads for
  speech, transcription and cutouts. `AGENTS.md` ("Teasers") says what is done
  instead.
- Bundled media: the 19 sound effects in `media-use/audio/assets/sfx` are
  under the Pixabay Content License, no attribution required (`CREDITS.md`
  there). The fonts of the `code-editorial` frame preset (EB Garamond, Inter,
  JetBrains Mono) are under the SIL Open Font License, texts beside them. The
  HTML pages of the frame presets load GSAP from cdn.jsdelivr.net and fonts
  from Google Fonts when a browser opens them.
- Version: `studio/Dockerfile.studio` installs `hyperframes` without a version,
  so a rebuild without the layer cache can bring a newer CLI. After such a
  rebuild `bash scripts/hyperframes-skills.sh` reports the difference. The
  copies are replaced only after the owner agrees and the new files are read.

## Studio additions

- `slidev-ppt-agent/styles/index.css` is not from upstream. Slidev 53 takes the
  `css:` list that the composer skill writes into the headmatter for the name
  of a CSS engine and loads none of the listed files (seen in a test deck: the
  warning "Unsupported Atomic CSS engine", and the design-system classes had no
  effect). Slidev loads `styles/index.css` of the deck folder, so this file
  imports the three design-system style sheets.

## Media Studio 2.0 motion graphics

See [sources, licenses and local adaptations](../docs/AUTHORING-SKILLS.md) for the reviewed motion-design and remotion-best-practices project skills.
