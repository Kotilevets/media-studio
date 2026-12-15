# StudioScene

The local renderer passes the following props to the 1920 × 1080 Remotion
composition. These are internal render inputs. The studio controls the frame
count and reads any local image before calling the composition.

| Prop | Input |
| --- | --- |
| `template` | `title`, `chart` or `orbit` |
| `fps` | 30 or 60 |
| `frames` | 1–36,120 whole frames, including any pause |
| `title` | 1–96 characters |
| `subtitle` | Optional secondary text, up to 144 characters |
| `accent` | Six-digit hex colour, default `#38bdf8`. Dark colours are lightened for contrast. |
| `image` | Optional for `title` only. Base64 PNG, JPEG or WebP data URI, ideally a still image with a centred subject. |
| `data` | Required for `chart` only. An ordered array of 1–6 objects with a `label` of 1–40 characters and a finite numeric `value` from 0 to 999,999,999. |

For example, this scene runs for four seconds.

```json
{
  "template": "chart",
  "fps": 30,
  "frames": 120,
  "title": "Время обработки",
  "subtitle": "Секунды на один запрос",
  "accent": "#38bdf8",
  "data": [
    { "label": "До обновления", "value": 4.7 },
    { "label": "После обновления", "value": 1.3 }
  ]
}
```

Bars preserve the ratios of the supplied values throughout the reveal. Values
are shown to two decimal places at most. A positive value that would round to
zero appears as `<0.01`. If every value is zero the tracks stay empty.

The title uses animated contours when no image is supplied. The orbit scene
uses WebGL 2 and seeks its Three.js objects to the current frame. The templates
use system fonts with Cyrillic support, make no external asset requests and
leave the bottom 170 pixels clear of text for the studio's separate captions.
All three scenes are silent. The studio handles narration and timing.
