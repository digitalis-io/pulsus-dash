# Engine text and axes

The GPU engine draws its own text (#69 Part 1): the time and value axis labels, the threshold and
event labels, the right axis and the 3D wall labels. There is no 2D canvas context and no DOM text
over the plot; the same Rust path runs in the browser and in the native goldens. This page
documents the M8 text mark ([T02](../../designs/technical/T02-vis-engine.md) §4.2), the fonts and
atlases, the fallback chain and the axes.

## Pieces

| Piece | Where | What it does |
|---|---|---|
| `dash-text` | `engine/crates/dash-text` | Loads faces (WOFF2 decoded in the worker), shapes and measures with `rustybuzz`, picks a face per cluster, holds the atlas and runtime glyph pages, sanitises label text |
| `dash-axes` | `time.rs`, `labels.rs` | Time ticks and their labels (a port of the client's `timeTicks`, with the zone table); label measuring, fitting and truncation; threshold and event label placement |
| `dash-scene` | `text_layer.rs` | Turns a frame's ticks and labels into `TextRun`s and `Chip`s |
| `dash-marks` | `text/` | The MSDF text pipeline: instanced glyph quads, chips, plane, billboard and wall anchors (3D) |
| `xtask` | `gen-msdf`, `gen-fallback` | Generates the Latin atlases and the fallback faces |
| client | `engine/wasm/atlas.ts` | Verifies and fetches the atlases and faces; posts them to the worker |

## Fonts and atlases

The two UI faces are the very files the DOM uses (`client/src/assets/fonts/inter*.woff2`,
`jetbrains-mono*.woff2`), so advances and outlines are the DOM's. The common glyphs' fields are
precomputed into Latin MSDF atlases in `client/src/assets/msdf/latin/` (`inter.json`,
`inter-0.png`, `jetbrains-mono.json`, `jetbrains-mono-0.png`): 28 texels per em, a distance range
of 3.5 texels. Any other glyph of a loaded face is generated at run time (`fdsm`) into one of four
1024² runtime pages; the least recently used page is evicted, never one the current frame drew
from.

Regenerate the atlases after a font change and check them (`ci:msdf-gen`):

```sh
cd engine
cargo xtask gen-msdf           # writes client/src/assets/msdf/latin/
cargo xtask gen-msdf --check   # exits 1 if the committed atlases differ or a font's hash changed
```

**Font-to-atlas hash.** Each atlas JSON records the SHA-384 of the font it was made from. The xtask
checks it before generating, and the client checks it at boot against the integrity manifest
(`verifyAtlas`): a stale atlas logs `pulsus engine: atlas-stale` once (never the file's name, #611) and the engine stays
off (`AtlasStale`); every chart draws on Canvas 2D, and the session is not marked as failed. The
files load in parallel (#651): every atlas's JSON at once, then its pages and its face together,
each verified by its manifest SHA-384. Each atlas's font is checked as its JSON arrives, before its
face is fetched: a font the manifest does not list, lists with another hash, or the build does not
hold is a stale atlas. All of this runs beside the engine's compile and the render worker's boot
([engine](engine.md), "The render worker starts as soon as the module compiles"). The
Brotli total of the atlases is budgeted at 250 KB
([T03 §7.3](../../designs/technical/T03-browser-runtime.md#73-wasm-size-budget)).

## The fallback chain

A cluster is drawn in the first face that has every glyph of it:

1. Inter (UI text) or JetBrains Mono (numbers on axes);
2. Noto Sans, Noto Sans Symbols 2, Noto Sans Math;
3. by script: Noto Sans JP (a JIS level 1 subset for Han, kana), Arabic, Hebrew, Devanagari, Thai;
4. the last-resort box: a box holding the code point's hex value. Nothing is ever drawn as
   `.notdef`.

The fallback faces (`client/src/assets/fonts/fallback/*.woff2`, OFL, see `SOURCES.md`) are lazy:
the worker asks for a face (`face-need`) the first time a label needs it, the main thread fetches
it and posts it (`face`), and the label is redrawn with it. Until then the frame keeps
presenting without that label but reports no `drawn`, so a frame is ready only with all its text
(`ChartFrame` mirrors it as `data-frame-drawn`). A face that fails to load (`face-failed`)
draws its clusters as boxes. They are not part of the eager budget: `npm run size` measures each
face as its own `fallback-face` row (≤ 1 100 KB) and the atlases as `engine-atlases` (≤ 250 KB),
both outside `fonts` and the client total. Regenerate them from the
upstream sources with `cargo xtask gen-fallback --src <dir>`: it subsets the CJK and Math faces,
drops hinting and the MATH table, and writes null-transform WOFF2.

**Limitation:** the CJK fallback covers kana and the JIS level 1 Han set only. Hangul and Han
characters outside JIS level 1 have no fallback face yet and draw as hexadecimal boxes, even
though the full script face has their glyphs. Lazy per-script CJK coverage for them is #474.

## Sanitising

Label text comes from users and queries. `sanitise` removes control characters and bidi controls
and changes nothing else; markup such as `<script>` is drawn as its literal glyphs
([T02-019](../../designs/technical/T02-vis-engine.md)). There is no HTML anywhere on this path.

## Axes

- **Value axis.** The ticks are `value_ticks`, the labels `format_value` in the frame's unit
  (`dash-units`), drawn in JetBrains Mono so digits share one advance. A label wider than a held
  band is drawn in compact form (`format_compact`, T02-011); an axis too narrow for one label draws
  none and keeps its gridlines.
- **Time axis.** `time_ticks` is a port of the client's `timeTicks`, label for label (en-GB
  formats), checked by `unit:time-ticks-parity` against `engine/fixtures/time-ticks.json`. The time
  zone comes as a zone table: the controller sends the frame's offsets over its window ± one span
  (`frame_set_zone`) when the window leaves the covered range or its span changes 2×; UTC frames send
  none.
- **Labels.** Ticks never overlap and never leave the axis (`unit:ticks-prop`).
- **Right axis.** A spec with `axes: [{side: 'left'}, {side: 'right'}]` and
  `seriesStyle[key].axis = 'right'` draws those series on their own scale with its labels at the
  right. In 3D the right axis's series stand on lanes behind a one-lane gap
  ([T27](../../designs/technical/T27-time-series-style-axes-and-overlays.md) §4.3).

## Threshold and event labels

The engine places threshold and event labels with the rules of Canvas 2D
([ADR-0022](../../designs/adr/0022-chart-thresholds-and-stat-sparkline.md),
[ADR-0023](../../designs/adr/0023-chart-event-markers.md)): chips in the state colours, the event
glyphs, truncation with an ellipsis and `+N` for crowded events. The frame summary's
`thresholdLabels` and `eventLabels` carry their boxes, so ChartFrame's keyboard-reachable label
buttons sit over them (`e2e:engine-labels`).

## Testing hooks

In the probe build (`VITE_ENGINE_PROBE`), `window.__dashTest` exposes `probe-text` (the face of
each cluster of a frame's labels), `probe-contexts` (every canvas context in the page and the
worker), `probe-device` and `probe-instances`. Release builds do not contain them.

## Limits and errors

| Case | Behaviour |
|---|---|
| Atlas hash differs from the font | `AtlasStale`, one warning, Canvas 2D for the session's charts |
| Atlas or UI face fetch fails | the engine does not boot; Canvas 2D |
| Fallback face fetch fails | its clusters draw as last-resort boxes |
| Runtime pages full | the least recently used page not drawn this frame is evicted and refilled |
| A label longer than its room | truncated with `…`; the full text stays in the summary |

## Designs

[T02](../../designs/technical/T02-vis-engine.md) §4.2 (M8), T02-006, T02-011, T02-018, T02-019;
[T03 §7.3](../../designs/technical/T03-browser-runtime.md#73-wasm-size-budget);
[T27](../../designs/technical/T27-time-series-style-axes-and-overlays.md) §4.3;
[ADR-0044](../../designs/adr/0044-chart-3d-view-and-engine-rebind.md).
