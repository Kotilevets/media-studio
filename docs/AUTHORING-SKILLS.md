# Motion graphics authoring skills

These two project skills live under `.agents/skills/` in Media Studio.
They provide instructions for the agent. Rendering still goes through
`render_video` and the local studio queue. The skills do not install a
renderer, enable a new service or change the default route for demos.

| Task | Skill | Example request |
| --- | --- | --- |
| Plan motion or review an existing cut | `motion-design` | “Make the chart easier to follow. Let the labels settle before the next scene.” |
| Create local motion graphics | `remotion-best-practices` | “Create a silent 30 fps title card and a chart comparing 82 orders last week with 96 this week.” |

For Remotion, send a `motion` object on each scene. The project skill
includes a two-scene JSON example. Use the [scene guide](MOTION.md) and
[catalog](../examples/motion-library.json) for all 23 templates available in
Media Studio 2.4.0. The original `title`, `chart` and `orbit` remain supported.
Use a local `image_path` on a title scene, outside `motion`.
For narration, generate speech first and keep the returned timing.
See the [Voice Lab bridge](../voice_lab/BRIDGE.md) for local F5 takes.
The optional [storyboard step](STUDIO-2.4.md) accepts one shot per scene
through `plan_video`. Supply verified sources for data, tables and quotations.
Review its warnings and send the returned `render` object to `render_video`.
For intentional silence, specify `silent: true` and `duration_sec` on the
scene. The studio accepts structured data for this route. Arbitrary React
components and scripts are outside its scope.

Read [the production rules](../AGENTS.md) and `workspace/brand/brand.md`
before authoring. Keep all media under `/workspace`, leave music out, save
each revision locally and inspect the rendered result. The LottieFiles
skill provides design advice only. It adds no Lottie import or export.

## Reviewed sources

Reviewed on 2026-12-15. Revisit these pins only with owner approval. For
each update, review the changed text and license, compare any unmodified
files against the pinned Git blobs and preserve the local production rules.

### LottieFiles Motion Design

- [LottieFiles/motion-design-skill at d77a9fc8cb371cab1ba5420df5bfd232cd14c9bb](https://github.com/LottieFiles/motion-design-skill/tree/d77a9fc8cb371cab1ba5420df5bfd232cd14c9bb/skills/motion-design)
  identifies the skill as version `1.0.0`.
- The MIT license and copyright notice from the [upstream license](https://github.com/LottieFiles/motion-design-skill/blob/d77a9fc8cb371cab1ba5420df5bfd232cd14c9bb/LICENSE)
  are preserved in `motion-design/LICENSE`.
- The 16 design references in `director/`, `patterns/` and `reference/`
  are unchanged. `SKILL.md` has a narrower description and local production
  guidance. The hosted Creator MCP handoff and `reference/export-and-render.md`
  were removed. All 18 original skill files matched the pinned GitHub blobs
  before adaptation.

### Remotion Best Practices

- [OpenAI's plugin directory at b81fd9eb0c96f5cfa06cab4479560bdec4c52592](https://github.com/openai/plugins/tree/b81fd9eb0c96f5cfa06cab4479560bdec4c52592/plugins/remotion)
  contains plugin `1.0.7` and skill `4.0.506`. These numbers describe the
  authoring guidance. The renderer is versioned and licensed separately.
- The [plugin manifest](https://github.com/openai/plugins/blob/b81fd9eb0c96f5cfa06cab4479560bdec4c52592/plugins/remotion/.codex-plugin/plugin.json)
  credits Remotion and specifies MIT. The plugin tree has no separate
  license file. `remotion-best-practices/LICENSE` records this attribution
  and includes the full standard MIT terms.
- The [upstream skill](https://github.com/openai/plugins/tree/b81fd9eb0c96f5cfa06cab4479560bdec4c52592/plugins/remotion/skills/remotion-best-practices)
  routes to many workflows. Its `SKILL.md` was rewritten for the local
  scene templates, audio timing, cache and review workflow. Only
  `remotion-markup/timing.md` and `remotion-markup/sequencing.md` were
  copied verbatim and verified against their Git blobs. Their code snippets
  are references for maintainers of the trusted renderer.
- Excluded the rest of the plugin, including scaffolding, installation,
  upgrades, preview servers, mapping scripts, network providers, cloud
  rendering and publishing. No plugin manifest, icons, executable tools or
  service configuration are needed for this subset.

All retained text was reviewed. The skills contain only Markdown and license
files. No upstream scripts were run.
