---
name: remotion-best-practices
description: >
  Plan, render or revise local Media Studio video scenes with the Remotion
  title, chart and orbit templates. Use for narrated or explicitly silent
  motion graphics and for reviewing the studio's trusted templates.
license: MIT
metadata:
  upstream: "openai/plugins@b81fd9eb0c96f5cfa06cab4479560bdec4c52592"
  upstream-skill-version: "4.0.506"
---

# Remotion in Media Studio

Read the studio's `AGENTS.md` and `workspace/brand/brand.md` first. Use
`render_video` with `mode: "remotion"` for local motion graphics. Keep the
project in `/workspace/videos/<project_slug>/` and treat `/project` as read-only.
Send only scene data. Never pass JavaScript, TSX, remote URLs, shell commands
or package names as scene content. Use the studio queue and GPU lease.
Do not install packages, start a separate preview server or upload assets.

## Plan the scenes

1. Pick a stable ID for each scene. Choose 30 or 60 fps for the entire project.
   For a new video, initialize local version history with `v2_control`.
2. For narration, call `tts_generate` first. Use the exact returned timings
   and per-scene audio paths. Keep the spoken copy in `tts_text`, readable
   subtitles in `subtitle_text` and display copy in `motion.title` or
   `motion.subtitle`. Let the speech service unload before rendering.
3. If the scene is intentionally silent, set `silent: true` and supply a
   positive `duration_sec`. Leave enough time to read the final state.
   Do not add music.
4. Choose one template per scene. Keep a single focal point, short labels
   and a consistent accent. See [Motion Design](../motion-design/SKILL.md)
   for timing and choreography.

| Template | Use | Scene content |
| --- | --- | --- |
| `title` | Opening claim, section heading or closing line | Put an optional local `image_path` beside `motion` on the scene |
| `chart` | Compare quantities that use the same units | Supply `motion.data` with short labels and numeric values from the user's source |
| `orbit` | A short visual interlude around a headline | Keep the words short and leave the visual room to move |

## Example input to render_video

This silent example uses illustrative values. Use verified figures in a real
video. The optional `motion.accent` sets the accent color.

```json
{
  "project_slug": "weekly-report",
  "mode": "remotion",
  "fps": 30,
  "scenes": [
    {
      "id": "opening",
      "silent": true,
      "duration_sec": 3,
      "motion": {
        "template": "title",
        "title": "Weekly report",
        "subtitle": "Orders shipped",
        "accent": "#66D9B3"
      }
    },
    {
      "id": "orders",
      "silent": true,
      "duration_sec": 5,
      "motion": {
        "template": "chart",
        "title": "Orders shipped",
        "accent": "#66D9B3",
        "data": [
          {"label": "Last week", "value": 82},
          {"label": "This week", "value": 96}
        ]
      }
    }
  ]
}
```

## Revise and review

Keep IDs stable. Use `scene_updates` with the changed scenes and include
the full `motion` object when editing its fields. For changed narration,
patch the speech first, then synchronize the render using `sync_tts`.
Check which scene IDs were rendered or reused. Save with `v2_control`
using the original prompt, a concise message and the visible changes.

Call `inspect_media` for five or six output frames and examine them for
cropped images, clipped chart labels, subtitle collisions and poor contrast.
Listen to narrated output before delivery. Report any checks you could not
perform. After a fix, save and review again.

## Trusted template development

Only when the user requests changes to the renderer itself, consult the
upstream references on [timing](remotion-markup/timing.md) and
[sequences](remotion-markup/sequencing.md). These examples describe React
components. They are outside the scene input schema. Verify APIs against
the runtime pinned by the studio before changing a template.

Derive motion from `useCurrentFrame()` and `useVideoConfig().fps`. Inside a
sequence, frame zero is local to that sequence. Clamp progress at both
ends. Drive camera and object motion from the same frame and avoid clocks,
unseeded randomness, CSS transitions and independent animation loops.
Check the first, midpoint and last frame, then seek back to the midpoint
to confirm the result is repeatable.
