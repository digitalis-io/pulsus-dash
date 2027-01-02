# Charts

Every chart in the client is one `<ChartFrame>` on one `<canvas>`, drawn by a chart engine behind the
seam of [ADR-0014](../../designs/adr/0014-typescript-react-web-client.md) §3 (amended by
[ADR-0019](../../designs/adr/0019-chart-frame-drawn-event-and-frame-id.md),
[ADR-0020](../../designs/adr/0020-chart-camera-commit-and-value-range.md),
[ADR-0022](../../designs/adr/0022-chart-thresholds-and-stat-sparkline.md),
[ADR-0023](../../designs/adr/0023-chart-event-markers.md),
[ADR-0025](../../designs/adr/0025-chart-frame-selection.md),
[ADR-0028](../../designs/adr/0028-chart-seam-bar-chart.md) and
[ADR-0029](../../designs/adr/0029-bar-chart-keys-and-brush.md)). Until the Rust/WASM
engine lands (#68), the engine is the in-house **interim Canvas 2D renderer** in
`client/src/engine/canvas2d/` (ADR-0014 §4; no charting library, VIZ-001, T01-002). It draws five
kinds: line, stacked bars, heatmap, stat and the bar chart ([below](#bar-chart-adr-0028)). This page covers the seam, the frame data and its
validation, number formatting, colours, axes, interactions (including zoom and pan), accessibility,
limits and the chart gallery.

## The seam

`src/engine/api.ts` holds the types the application uses; nothing else in the engine is imported by
application code.

| Type                                                       | Meaning                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| ---------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `VisSpec`                                                  | `line`, `bars` (`stacking: 'normal'`, `categoryLabel`, `categoryOrder`), `heatmap` (`unit`, `countUnit`), `stat` (an optional `graphMode`: `'sparkline'` or `'none'`, absent = `sparkline`; T22 §5.1) or `barchart` (`BarchartSpec`, below); each has a `title` and a `unit`. Line and bars take an optional `valueRange` (`{ min, max }`, `min < max`, finite): the user's value-axis pin; absent means auto (#93). Line and bars also take an optional `thresholds` (`ThresholdLine[]`: `{ value, state, label }`, `state` `watch`, `degraded` or `failing`; at most 8 drawn, in order; [ADR-0022](../../designs/adr/0022-chart-thresholds-and-stat-sparkline.md)). Data, never code                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| `BarchartSpec`                                             | `barchart` (ADR-0028): `title`, `unit`, `orientation` (`horizontal` or `vertical`), `valueLabels`, `names?: 'hidden'` (set by the panel's fit), `valueRange?`, `thresholds?`, `ghost` (a dashed bar at each finite baseline) and `anomaly` (nothing drawn until Epic #9)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| `FrameData`                                                | `series` (`SeriesFrame[]`), `heatmap` (`HeatmapFrame`), `scalar` (`ScalarFrame`) or `categories` (`CategoryRow[]`, at most 200, in draw order, and the panel's `Coverage`; ADR-0028), from `src/data/frames.ts`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| `ChartEngine.createFrame(canvas, { timeZone, keyTarget })` | One frame per canvas. `keyTarget` is the element whose key presses move the crosshair (the slider); for barchart the mirror listbox ([ADR-0029](../../designs/adr/0029-bar-chart-keys-and-brush.md)); `null` for stat                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| `ChartFrame`                                               | `setSpec`, `setData`, `setTimeWindow`, `setTheme`, `setEvents(events)` (ADR-0023: replaces the frame's `EventMarker[]`, `{ id, atMs, endMs, kind, title }` with `kind` `deploy`, `config`, `flag` or `annotation`; `[]` = none), `setSelection(sel)` (ADR-0025: the page selection `{ keys, fromMs, toMs }` drawn in the next frame; `null` = none; an equal value redraws nothing), `resize(cssW, cssH, dpr)`, `on(event, cb)` → unsubscribe, `dispose()`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| Events                                                     | `a11y` (`FrameSummary`: kind, series shown and total, window, min, max, last, plot rectangle, `valueAxis`: `{ min, max, manual }` for line and bars, `null` for heatmap and stat, `thresholdLabels`: the threshold label boxes `{ box, text, clipped }` in stack order, `[]` for heatmap and stat, ADR-0022, and `eventLabels`: the event label boxes `{ box, x, ids, text, clipped }` in x order, `[]` for stat, ADR-0023), `hover` (`HoverEvent` or `null`), `brush` (`{ fromMs, toMs, gesture: 'drag' \| 'zoomOut' }`), `select` (ADR-0025: `{ source, item }` for a click on the plot, `item` the `HoverItem` under it — `point` `{ key, tMs, value }` or `bucket` `{ index, tMs, toMs, count }` — or `null` for an empty click), `drawn` (#90), `commit` (`CommitEvent`, #93: `{ window, value, gesture }`; below), and for the bar chart `mark` (`MarkEvent` `{ source, key, index, xCss, yCss, rows }` or `null`) and `pick` (`{ keys, gesture, source }`: `gesture` `click` or `brush`, `source` `pointer` or `keyboard` (ADR-0029); `keys` `[]` is an empty click). A bar chart's summary also carries `coverage` (copied from the data), `namesHidden`, `valuesHidden` and `bars` (`{ along, ends }`: how far each bar and its value reach). That of bars over time says `binned` when a bar is the sum of several buckets |

`src/engine/index.ts` exports `defaultChartEngine()` (one `Canvas2DEngine` per page) and
`ChartEngineContext` (React context, default `defaultChartEngine()`). Tests provide a fake engine
through the context (`src/test/fakeEngine.ts`).

### Who owns what

| Concern | Owner |
|---|---|
| Context window and URL | The application. `ChartFrame` turns a `brush` event into a `chartWindow` (box zoom; absolute times, pushed) or `zoom out` (double-click) action of `useTimeContext().dispatch`, and a `commit` with a `window` into the same `chartWindow` push. Both hold the window's end at now ([the live edge](README.md#time-context-ia-020-ia-022-ia-023-int-032-t03-014-t03-017-t08-005)). The engine only proposes windows |
| Value-axis pin | The `ChartFrame` instance (`useState`), keyed by the spec's kind and unit. It is passed back to the engine as `valueRange` in the spec. It is not in the URL or the Context, and is lost on unmount, reload, or a kind or unit change |
| Validation, notices, tooltip, summary label, crosshair slider, Reset Y axis button | `ChartFrame` (`src/charts/`) |
| Scales, ticks, marks, picking, the camera (view, gesture, changed axes, band hold), layer cache | The engine frame; discarded on `dispose()` |

### Frame lifecycle

`ChartFrame` creates the canvas in its mount effect (not in JSX), so a later
`transferControlToOffscreen()` (#68) survives StrictMode's mount, unmount and mount. The effect
re-runs only when the engine, the time zone or "is stat" changes. It pushes the current spec, data,
window and theme, observes the host with `ResizeObserver` (→ `resize` with `devicePixelRatio`), and
watches `matchMedia('(resolution: <dpr>dppx)')` for DPR changes. Cleanup unsubscribes, disconnects,
calls `dispose()` and removes the canvas. Later prop changes call `setSpec`, `setData`,
`setTimeWindow` and `setTheme`; the theme comes from `html[data-theme]` through
`useResolvedTheme()`.

Inside the engine, every input stores its value, clears the hover and schedules one animation
frame. The frame redraws the layer canvas only when an input changed, records
`performance.measure('chart-draw', { detail: { kind, series } })` (then clears it), emits `a11y` when
the summary changed, and blits the layer under the overlay (crosshair, hover dots, brush band). At
most one `hover` is emitted per frame. Every draw starts with `setTransform(dpr, 0, 0, dpr, 0, 0)`,
and the backing store is `round(css × dpr)`.

Nothing redraws a frame whose inputs did not change, such as a stat tile, so a frame relies on
the browser keeping both of its bitmaps (the visible canvas and the detached layer canvas, which
every hover blit copies). Browsers do not always keep them (#296):

- **Lost context.** When the browser loses a 2D context (a GPU reset, or memory reclaimed from a
  GPU-backed canvas) it gives the canvas back blank and fires `contextrestored` on it. The frame
  listens for that event on its visible canvas and on its layer canvas, and then draws both again
  from its stored inputs.
- **Off-screen bitmap dropped silently.** Not every browser fires the context events for a 2D
  canvas, and a GPU-backed bitmap of a canvas out of view can be dropped without one. The frame
  therefore watches its visible canvas in the viewport (`canvas2d/viewport.ts`: one
  `IntersectionObserver` per page, root the viewport, threshold 0, shared by every Canvas 2D frame
  on any page) and draws both canvases again from its stored inputs each time the canvas comes
  back into view after it left. A frame that never left the viewport is not redrawn by this, and
  without `IntersectionObserver` nothing repaints on scroll.

`dispose()` removes the listeners and stops the watch. The cost is one layer draw per frame each
time it scrolls back into view. This watch is not the board's panel tracker
(`boards/visibility.ts`, T07-012), which only decides which panels run their queries.

### Adding a chart

Render `<ChartFrame spec={…} data={…} />` inside the shell (it needs the time Context and the time
zone). Give the spec a title (it names the crosshair slider and starts the summary label) and a
unit. The frame takes the full width of its container; line, bars and heatmap are
`--size-chart` (240 px) high and stat `--size-chart-stat` (120 px). With `fill` (board panels and
their full-screen view) the frame has class `fill` (`height: 100%`) instead, and takes the height of
its container, which must have a definite height; the canvas follows through the `ResizeObserver`.

## Frame data and validation

`src/data/frames.ts`:

- **`SeriesFrame`**: `key` (the BFF's `key_hash`, 16 lower-case hex digits), `labels`, `timestamps`
  (ms, strictly increasing) and `values` (`Float64Array`, same length; `NaN` is a gap).
- **`HeatmapFrame`**: `timestamps` (column starts), `bounds` (bucket upper bounds, increasing; the
  last may be `+Inf`), `counts` (row-major by time, `counts[t·B + b]`).
- **`ScalarFrame`**: `value`, `timestampMs`.

`line` and `bars` need series, `heatmap` a heatmap, `stat` a scalar or series (the last finite value
of the first series). `validateFrameData(spec, data)` returns the first problem, in this order; the
component then sends `emptyFrameData(spec)` to the engine and shows "This chart cannot show its
data: <reason>".

| Code     | Reason shown                                                                            |
| -------- | --------------------------------------------------------------------------------------- |
| `kind`   | the data does not match the chart type                                                  |
| `key`    | series key `<key>` is not a 16-digit hex hash                                           |
| `length` | series `<key>` has `<n>` timestamps and `<m>` values                                    |
| `order`  | series `<key>` timestamps are not increasing (heatmap columns report the key `heatmap`) |
| `cells`  | expected `<T>` × `<B>` heatmap cells, got `<n>`                                         |
| `bounds` | heatmap bucket bounds are not increasing (or a bound other than the last is not finite) |
| `finite` | heatmap needs at least one finite bucket bound (e.g. `[+Inf]`)                          |
| `grid`   | category `<key>` does not share the bar time buckets                                    |
| `cap`    | `<n>` bars is more than the 200 a bar chart draws                                       |

A `barchart` needs `categories`: `kind` unless it gets them, then `cap` over 200 rows, then `key`
for the first key that is not 16 hex digits or repeats. Its empty data is no rows with
`EMPTY_COVERAGE`.

`seriesName(labels)` prints `name{k="v", …}`: `__name__` first, the other keys sorted, `{}` when
there are no other labels.

## Numbers (VL-012, T08-027)

`formatValue(v, unit, digits = 3)` in `src/i18n/format.ts` formats every number the charts show.
At the default three digits: three significant digits (from 100 the rounded integer), trailing
zeros dropped. `digits` 4 to 17 gives `toPrecision(digits)` at every magnitude, trailing zeros
dropped (`1234` at 4 → `1.234k`, `123.456` at 5 → `123.46`, `6.999999999999999` at 17 →
`6.9999999999999991`); the histogram's edge labels use it (T21-013).

| Unit                                      | Examples                                                                                                                        |
| ----------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------- |
| `none`                                    | `0`, `0.0123`, `1.2k`, `-1.2k`, `1P` (SI prefixes k, M, G, T, P from 1 000; none below 1)                                       |
| `plain` (#290)                            | `2026`, `1234567`, `0.0123`: three significant digits or the rounded integer, no prefix                                         |
| `suffix`                                  | `1.2k rps`, `12.5 /s`, `1.2k req/s`                                                                                             |
| `time` (`base` ns, us, ms or s)           | `150 ns`, `120 ms`, `2.84 s`, `1 min`, `7.77 d`; the largest of ns, µs, ms, s, min, h, d whose value is at least 1; `0` → `0 s` |
| `bytes` (`prefix` absent or `iec`)        | `512 B`, `1023 B`, `1 KiB`, `1.5 GiB` (IEC: B, KiB, MiB, GiB, TiB, PiB, ×1 024)                                                 |
| `bytes`, `prefix: 'si'` (#290)            | `1.5 MB`, `999.5` → `1 kB` (SI: B, kB, MB, GB, TB, PB, ×1 000)                                                                  |
| `bits`, `prefix` `si` or `iec` (#290)     | `1.25 Gb` (b, kb, Mb, Gb, Tb, Pb); `1 Mib` (b, Kib, Mib, Gib, Tib, Pib)                                                         |
| `perSecond: true` on bytes or bits (#290) | `/s` on every scale: `1.5 KiB/s`, `1.5 kB/s`, `1.25 Gb/s`, `0.5 B/s`, `0 B/s`, `-1.5 MiB/s`                                     |
| `percent` / `percentunit`                 | `38 %` from 38 / from 0.38                                                                                                      |

Below 1, bytes and bits are `${sig(v)} B` or `b` with the per-second tail (`0.5 B/s`).
`tickBase(unit)` is the base of the value ticks: 1 024 for IEC bytes (the default) and IEC bits, so
an axis of 0 to 3 MiB/s reads `0 B/s`, `1 MiB/s`, `2 MiB/s`, `3 MiB/s`; for a time the length of a day in its unit,
so an axis of 0 to 4.6 d reads `0 s`, `1 d`, `2 d` … `5 d`; 1 000 for everything else. It stands in `canvas2d/valueTicks.ts`.
Canvas 2D's line, bars and bar-chart axes call it, and so does the Rust port (`dash_units::tick_base`,
used by `dash-axes`). `unitLabel(unit)` is the panel header's unit chip: the suffix; `s`, `ms`,
`µs`, `ns`; `B`, `B/s`, `b`, `b/s`; `%`; none for `none` and `plain`.

**Rate promotion (T22-017, #290).** `rated(unit)` in `src/vis/units.ts` is the unit of a query the
planner rated: `none` becomes `/s`; a suffix not ending in `/s` gains it (`req` → `req/s`); bytes and
bits become per second; time, percent and plain are kept. Boards resolve a panel's stored unit with
it ([Boards › Panel units](boards.md#panel-units-290)).

A value that rounds up to the next unit is carried (`999.6 ms` → `1 s`, `59.99 s` → `1 min`,
`1048575 B` → `1 MiB`). `NaN` is `—`, infinities `+Inf` and `-Inf`.

**Out-of-range form (T21-013, #208).** When the value converted to the unit's base (×100 for
`percentunit`, seconds for `time`) is c ≥ 1e21 or 0 < c < 1e−12, it is written as
`toPrecision(digits)` in exponent form plus the base tail, as `formatCompact` does: `1e21` →
`1e+21` (was `1000000P`), `2.5e22` → `2.5e+22`, `1e-4` ns → `1e-13 s` (was `0.0001 ns`), `1e22` B →
`1e+22 B` (was `8881784 PiB`), `5e21` rps → `5e+21 rps`, `1e22` bits → `1e+22 b`, `1e22` bytes per
second → `1e+22 B/s`, `1e22` plain → `1e+22`. Every other output is unchanged
(`1e19` percentunit stays `1e+21 %`, `1e-13` stays `1e-13`). Axis tick labels follow, so a value
axis of such ticks can be narrower; the Rust port (`dash-units` `format_value`, three digits only)
matches byte for byte on `engine/fixtures/format.json`, and `dash-axes` on `layout.json`. `formatHourMinute` and
`formatDayMonth` are the axis label formats (`14:05`, `19 Nov`).

`formatCompact(v, unit)` (#93) is the form of a value label under a held band: the sign, at most
four significant characters (three significant digits), an SI prefix (p, n, µ, m, k, M, G, T, P, E)
and the unit's tail. It never truncates.

| Unit                      | Converted value | Tail         | Examples                                                        |
| ------------------------- | --------------- | ------------ | --------------------------------------------------------------- |
| `none`                    | v               | (none)       | `0.000015` → `15µ`; `-1234` → `-1.23k`; `999600` → `1M`         |
| `suffix`                  | v               | ` <suffix>`  | `-0.00002` rps → `-20µ rps`                                     |
| `percent` / `percentunit` | v / v · 100     | ` %`         | `1234567` → `1.23M %`                                           |
| `plain`                   | v               | (none)       | `1536` → `1.54k`                                                |
| `bytes`                   | v               | ` B`, ` B/s` | `1536` → `1.54k B` (SI, exact in value); per second `1.54k B/s` |
| `bits`                    | v               | ` b`, ` b/s` | `1500` → `1.5k b`                                               |
| `time`                    | v in seconds    | ` s`         | ms `-3590000` → `-3.59k s`                                      |

Zero is `0` plus the tail; `NaN` and infinities are as `formatValue`. Outside
`1e-12 ≤ |converted| < 1e21` there is no prefix: the plain three-digit form is used (`1e-13`,
`1e+21`), which can be wider than the band (the label is then chipped). `compactSamples(unit)` lists
the widest compact label per prefix, `-88.8<prefix><tail>`.

## Colours (VL-002, VL-006, T01-010, T02-004, T02-005)

All chart colours come from `src/styles/tokens.ts`, generated from `design/tokens.toml`:
`seriesPalette` (the eight `series-N` colours per theme, in order) and `sequentialRamp` (the nine
`ramp-N` colours per theme, one hue, lightness stepped evenly), plus `surface-1` (background),
`hairline` (grid), `text-muted` (axis text and crosshair), `text` (stat value) and `brush` (the brush
band). State colours are never used for series (VL-003). They reach the marks only through
`StateEncoding` (`src/theme/stateEncoding.ts`, T02-004): each state has `colour` (its token per
theme), and `themeColours(t).state[s]` is `StateEncoding[s].colour[t]`, used only by the threshold
lines and labels. The marks take the state glyphs from `StateEncoding[s].glyph` as well.
Chart code reads these through `StateColours` (`src/theme/stateColours.ts`), the CSS-free half of
`StateEncoding` with the same `glyph`, `label`, `colour` and `textColour`; `StateEncoding` adds only
the DOM `className`. Code a worker imports must use `StateColours`: a CSS module's dev hot update
needs `document`, which a worker does not have.

No worker entry (`src/**/*.worker.ts`) may reach CSS, a `.tsx` component, React, or a module using
`document`, `window.`, `localStorage`, `sessionStorage` or `matchMedia` through its static value
imports. `src/workerImports.test.ts` walks each worker's import graph and fails with the offending
`module <- importer` chain. Constants a worker needs from DOM-side modules move to a leaf module,
as `MAX_SERIES` did to `src/engine/canvas2d/limits.ts`.

A series' usual colour depends only on its own labels and key:

1. If it has a `level` label (else a `detected_level` label) whose lower-cased value is in
   [08](../../designs/product/08-visual-language.md#vl-002--neutral-series-palette-with-stable-identity-colours)
   Table 8-1a, it takes that colour: `error`, `err`, `critical`, `crit`, `fatal`, `alert`,
   `emergency` → `series-6`; `warn`, `warning` → `series-2`; `info`, `informational`, `notice` →
   `series-1`; `debug` → `series-5`; `trace` → `series-4`.
2. Otherwise `series-{1 + (key_hash mod 8)}`, the low three bits of the key's last hex digit.

**In one chart** the series are told apart ([ADR-0095](../../designs/adr/0095-the-series-of-one-chart-are-told-apart.md)). `settleColours`
(`vis/settleColours.ts`) gives each series of a chart its colour: chosen ones and levels stay; of the others, in key order, as many as the colours left can tell
apart keep their usual one where it is free and else take the next free one; any beyond them have their usual one. Two frames of one key are one series. It reads keys and labels alone, so a value, a state,
the order of the answer, the legend and the view change nothing.

| Where | How it gets there |
|---|---|
| A line, bars over time | `withSeriesColours(spec, shown, held)` (`vis/distinctColours.ts`) writes `seriesStyle[key].colour` or the bars' `colours`, for those alone that are not in their usual one; `spec` itself when there is none. `distinctPlan` is `framePlan` with it (Explore, a rule's preview, an alert's chart); a board panel after its fields (`frameView`) |
| Tiles of a gauge or bullet, bars, slices | `withDistinct(marks)` sets `Mark.colourIndex`, over every mark before the cap |
| A stat | `withDistinctTiles(tiles, all, title)`, within `CALM_SERIES`, on the data of its view (`statView`, `colouredBy`): its usual colour can be the title's, which the plan doesn't have |
| A histogram's groups, a map's marks | among those drawn |
| Legends and tables | `legendRows(result, format, spec)`, `seriesRows(result, format, marks)` |
| The Inspector | `drawnColours(spec, data)` |

A store-backed line also draws series that ended before the time shown, or start after it: `beyond` ones, which go round the colours of those shown.

Heatmap cells use `ramp[rampIndex(count, max)]` (`palette.ts`): a log scale over the three decades below
the largest count, so three steps a decade; smaller counts take step 0 and zero counts are not filled
(VL-006). On a linear scale one large bucket would push every other into the lowest step.

The palette is vivid in both themes and is checked by `unit:palette` (`src/styles/seriesPalette.test.ts`):
one lightness (±3 L*), apart under each kind of colour vision, 3:1 on the surfaces, and 4.5:1 for
`text-on-tint` on it.

### Patterns on charts (opt-in)

Owner decision 2026-11-30 ([T21-003](../../designs/technical/T21-time-and-distribution-panels.md#t21-003--encoded-twice),
[T22-004](../../designs/technical/T22-value-categorical-and-table-panels.md#t22-004--colour-and-identity)):
charts draw clean colour fills (the bars keep their sheen). Series and categories are told apart
without colour by their visible names: wedge labels or leader labels, the legend and the tooltip.
Category patterns are an accessibility preference.

| | |
|---|---|
| Setting | "Patterns on charts" in the user menu's **Charts** section, beside Motion; off by default |
| Storage | `localStorage` `pulsus-dash.patterns` = `off` \| `on`; a blocked storage keeps it for the page |
| Forced colours | `(forced-colors: active)` or `(prefers-contrast: more)` turns patterns on whatever the setting |
| Script | `chartPatterns()` and `subscribePatterns` in `src/theme/chartPatterns.ts`; `useChartPatterns()` and `usePatternsPref()` in `src/theme/useChartPatterns.ts` |
| CSS | `data-patterns` (`on` or `off`) on the root, set by `installPatterns()` in `main.tsx` before the first render and kept current |

When it is on, today's patterns return exactly as they were. It governs every category pattern:
pie wedges, histogram groups (stacked), state timeline categories, geomap groups and their legend
swatches (`PieChart`, `HistogramParts`, `StateLegend`). `isIdentityPattern` in
`src/engine/patterns.ts` names the governed patterns (`CATEGORY_PATTERNS` and `grid`); the tiles
(`engine/canvas2d/patternTiles.ts`) return none for them while the preference is off, so every
painter that already asks the tiles draws a clean fill. A change redraws every frame at once (the
Canvas 2D frame subscribes). The line dashes of overlaid histogram groups are not governed.

The no-data `hatch` carries meaning, not identity: it is always drawn, at half the `pattern-ink`
alpha in 0.5 px strokes (`HATCH_ALPHA`, `HATCH_WIDTH`), and the stale-span hatch over a plot is
subtler too (opacity 0.06, half-width strokes). Health states keep their glyphs; in the state
timeline a glyph is drawn only where it fits ([state timeline](state-timeline.md#glyphs-only-where-they-fit)).

Every kind that draws category patterns is drawn by Canvas 2D (the engine draws `line` only,
`ENGINE_KINDS`), so the preference behaves the same on every renderer; an engine port of these
kinds takes the same `isIdentityPattern` gate and glyph-fit rule. The greyscale goldens are the
"patterns on" variants; the dark and light goldens show clean fills.
## Colour by

A line can be coloured by its series, its value or its threshold bands
([VIZ-150](../../designs/product/05-visualisation-catalogue.md#viz-150--colour-by-series-value-or-thresholds),
[T30](../../designs/technical/T30-colour-by.md), [ADR-0056](../../designs/adr/0056-line-colour-source-and-ramp-texture.md)).

**The option.** A board stores `vis.options.colourBy` on a line panel (board spec v27,
[boards API](../server/boards-api.md#line-colour-by-v27)): `auto` (absent), `series`, `value` or
`thresholds`. `boards/panelRun.ts` `withStyle` resolves it per view with `resolveColourBy`
(`src/vis/colourBy.ts`, T30-001) and puts the result on the seam:

| Stored | 2D | 3D |
|---|---|---|
| `auto` | series | `seriesThresholds` (Series + thresholds) when a step has a finite value, else `series` |
| `series` | series | series (the legend's colours) |
| `value` | value | value |
| `thresholds` | thresholds (`value` without steps) | the same |

`auto` keeps the 2D picture and series identity; in 3D (owner decision 2026-12-01) its lines keep
their series colours below the first threshold and take each threshold's state colour above it.
`seriesThresholds` is a resolved 3D source only, never stored. It applies to the primary value axis (the left
one, or the right one when every axis is on the right); a second axis keeps its series colours.

**The seam** (`engine/api.ts`, ADR-0056): a line `VisSpec` gains `colourBy: {d2, d3, axis}`,
`colourDomain: {lo, hi}` (raw values; absent: the value axis's auto domain, never the camera's pin
or zoom) and `bandPatterns` (forced colours). The spec carries no colour. Under forced colours
`ChartFrame` turns both sources into `series` and sets `bandPatterns` when the 2D view would be
coloured by its thresholds (T30-006).

**The value ramp** (T30-002). Five tokens per theme, `value-ramp-1` to `value-ramp-5`
(`design/tokens.toml`, emitted as `valueRamp`), dark blue, cyan, teal, orange and hot pink; OKLab
lightness rises on dark and falls on light by at least 0.05 a step. `valueRampLut(theme)` builds
256 RGBA8 texels from them, interpolated in OKLab and spaced evenly in cumulative OKLab distance.
The engine's `dash_tokens::value_ramp_lut` builds the same bytes (both are held to
`engine/fixtures/colour-by.json`, `unit:colour-by`). A value's place on the ramp is
`rampCoord(v, scale, {lo, hi})`: t = clamp((s(v) − s(lo)) / (s(hi) − s(lo)), 0, 1) on the axis scale
(linear, log or symlog), 0.5 when lo = hi.

**Thresholds** (T30-003). A value's band is `bandOf(v, lines, direction)`: the most severe step it
crosses (`above`: v ≥ value; `below` mirrored), `ok` below every step. The band's colour is its
state token through `StateEncoding`; cuts are exact at the step values.

**Drawing** (T30-004, T30-005). Canvas 2D (`src/engine/canvas2d/colourBy.ts`) strokes `value` with
one vertical `createLinearGradient` of 64 LUT stops from the domain's low row to its high row; 2D y
is linear in s(v), so this is exact. It strokes `thresholds` once per band, clipped to the band's
strip, in its state colour. A fill keeps its alpha profile: `none` and `opacity` as they are, `hue`
and `scheme` as `none`. Its paint is the ramp at each row, or each band's colour. ADR-0036's area
takes the same paint. Styled marks (dashes, dots, bars and points) are drawn in 32 ramp strips or
in the bands. The engine draws the same picture: the ramp is a 256 × 2 texture (a row per theme)
sampled per fragment at the fragment's row, and the bands are the Line item's `bands`, cut at their
device rows. A spec that differs only in these fields changes uniforms: no instance upload.

**Forced colours** (T30-006). Each band of a stroke keeps the series colour in its pattern: the base
solid, watch dashed [8, 4], degraded [4, 4], failing dotted. No colour bar is drawn. The band list
(`BandList`) names each band with its pattern and glyph.

**The colour bar, tooltip and legend** (T30-007). `charts/ColourBar.tsx` draws the bar in the room
`ChartFrame` keeps right of the canvas (`size.colour-bar-room`, 56 px). It is 8 px wide, the plot's
height, with 2 px corners. For `value` it shows the ramp as `linear-gradient(to top in oklab, …)`
with up to six ticks from the axis tick generator and the unit on top. For `thresholds` it shows
the bands at the plot's rows with their state glyphs, and the steps as ticks. Under a 240 px plot
it becomes a legend chip: "Value · lo–hi" or "Thresholds · n bands". `charts/colourScale.ts` holds
the model. The tooltip's swatch takes the colour at the row's value; with thresholds the row names
its band ("◐ Watch ≥ 80 ms"); with `seriesThresholds` a row in the base band keeps its series
swatch and the bar's base band is neutral. The hovered value is a caret on the bar. The legend's swatches take
the paint at each series' Last value (`SeriesTable`, `LegendList`, `LegendCompact`). The bar shows
the source of the view the frame is nearer. In 3D it is in the workspace modal, and across the
morph a bar shown at one end only fades with the morph's weight
([3D colour by](engine-3d.md#colour-by-in-3d)).

**Log and symlog axes** (T30-002 on T27-006). The ramp follows the primary axis's scale. Canvas 2D
places the ramp's low and high rows with the axes' `yData` and cuts the bands at the thresholds in
scale units (`linesInScale`); the engine's `colouring_of` does the same with
`dash_axes::scale::to_scale`. A domain end the scale has no value for (0 or below on log) takes the
auto domain's. The colour bar reads the axis's scale from `vis.axes` (`colourScale.ts` `scaleOf`):
its ticks are the axis's own over the domain (`resolveAxis`: decades on log, 0 and ±c·10^k on
symlog), and a value without a place on the scale has no swatch and no caret.

**Limits.** At most eight thresholds (nine bands) are used. The editor's Colour group and import
are #486.

**Gallery pages and goldens.** `line-colour-value`, `line-colour-value-log`, `line-colour-thresholds`,
`line-colour-thresholds-fill` and `line-colour-forced` are in the gallery (`golden:interim-gallery`
on Canvas 2D, `golden:gallery` layer pages on the engine, `golden:engine-colour-by`). The bands are
also shot in greyscale (`golden:greyscale`).

## Axes

- **Layout.** The plot starts after the value-label band, 8 px and the 4 px tick; 8 px from the
  top and right; the time axis takes 4 px of tick, 2 × 4 px of padding and one 14 px label line at
  the bottom. Stat has no axes. The band is the widest value label, but never narrower than the
  widest **compact** label of the unit (`minValueBand`: the 11 samples `-88.8p` … `-88.8E` plus the
  unit's tail, measured in the axis font; 42 px for plain numbers, 56 px for durations
  (`-88.8µ s`); T02-011 as amended by #93). Heatmaps use the same minimum for their bucket labels. A band that would
  leave less than 8 px of plot (`MIN_PLOT_WIDTH`, the engine's `MIN_PLOT_W`) isn't taken, on either side: the
  chart is drawn without those labels.
- **Held band** (#93). While the camera is worked the band keeps its width (below, "The band
  hold"). Each tick label is then drawn in full when it fits, else in compact form
  (`formatCompact`), else whole inside the plot: left edge at `plot.x + 4 px`, over the marks, on a
  chip in the tooltip surface colour with the corner radius and up to 4 px padding. The chip shows
  the full label when it fits the plot width, else the compact form; its padding shrinks, down to
  zero, so the chip stays inside the plot. When neither form fits the plot (a plot only a few
  pixels wide), that tick's label is omitted and its gridline remains: a label is never drawn
  partially or outside the plot
  ([T02-011](../../designs/technical/T02-vis-engine.md#t02-011--axis-bands-do-not-jitter), as
  amended by #93).
- **Value axis** (line, bars). Auto: the domain includes 0 and the data (bars: the stacked totals).
  Steps are 1, 2 or 5 × 10^k in units of 1 000^p (1 024^p for bytes), widened until labels are at
  least label height + 2 px apart. Of a time from a minute on they are those of a clock (`timeSteps`), in the largest unit that the axis
  reaches: ¼, ½, 1, 2, 5, 10, 15, 30 min; ¼, ½, 1, 2, 3, 6, 12 h; ¼, ½ and 1, 2 or 5 × 10^k d. From 10 of a unit there is no ¼ and
  from 100 no ½, which three digits couldn't say. An axis under a minute, or that spans less than one of its unit
  (5 d to 5.5 d), has the steps of a number. Grid lines are hairlines. Manual (`valueRange` set): the domain is
  exactly the range, the ticks are those of the range inside it (1e-9 relative tolerance), and the
  marks are clipped to the plot (`save`, `rect`, `clip`, `restore`); hover dots outside the plot are
  not drawn. `valueTicks` (`canvas2d/valueTicks.ts`, #97) always finishes, for every finite domain:
  - **Nice search** (`niceValueTicks`). It runs only on finite ends with `min ≤ max`, both
    magnitudes ≤ 1e300 and a span under 2^1023; at most 64 step iterations (`MAX_TICK_STEPS`), at
    most 10 001 ticks (`MAX_TICK_COUNT` intervals), and `ticks − 1 ≤ floor(h / (label + 2))`. It
    gives up (null) outside that domain, when equal ends cannot be widened (`min + 1 === min`), when
    no step fits in 64 iterations, or on any non-finite result.
  - **Short plots.** Three ticks need both gaps to hold a label, two need a plot at least
    label + 2 px tall (16 px at the 14 px label), and below that a single tick is drawn: the end
    nearer zero (the lower end on a tie).
  - **Collision check.** After the search, every tick is mapped through the renderer's own y
    (`tickY`, built on `valueFraction`); if two adjacent ticks are equal or a drawn gap is below
    (label + 2)·(1 − 1e-9) px, the nice result is dropped for the fallback. The 1e-9 relative
    slack (`GAP_TOLERANCE`) only absorbs the rounding of the y subtraction
    ([T02-011](../../designs/technical/T02-vis-engine.md#t02-011--axis-bands-do-not-jitter)).
  - **Fallback** (`extremeTicks`): `[lo, lo/2 + hi/2, hi]` when the midpoint is strictly inside and
    both drawn gaps hold a label, else `[lo, hi]` when the plot holds one gap, else the end nearer
    zero. Equal ends are first widened toward zero (`4..4` → `2..4`, `0..0` → `0..1`).
  - **Overflow mapping.** When the domain span `max − min` overflows (for example −MAX..MAX), the y
    mapping uses the halved form `(v/2 − min/2) / (max/2 − min/2)`, so the line and its labels stay
    finite; otherwise the arithmetic is unchanged.
  - **Changed outputs** (#97 plan §4.3). Ends beyond ±1e300 now get the fallback (0..1e301 →
    `[0, 5e300, 1e301]`); spans a few ulps wide that gave one tick with `min === max` now get the
    fallback; plots under one label gap show one tick instead of two; and a nice result whose
    12-digit rounding repeats a tick (a relative span under about 1e-11, such as 1..1 + 1e-11)
    gets the fallback. Everywhere else the output is byte-identical to before. Labels that format
    to the same three significant digits without their pixels colliding are a number-format
    matter, not a collision.
- **Time axis.** Steps from 1 s to 12 h and 1, 2, 7 and 14 days; the smallest step whose labels fit
  is used. Sub-day candidates are generated on the local wall clock in the browser zone and converted
  with `'compatible'` disambiguation; a candidate that does not move forward in time (the repeated
  hour when clocks go back) is dropped, and the missing hour when clocks go forward is simply absent.
  Labels: `HH:MM:SS` under a minute, `HH:MM`, and the date (`19 Nov`) at local midnight. Labels that
  would leave the plot or come closer than 8 px to the previous one are dropped. If the chosen step
  leaves no label inside a very short window, smaller steps are tried.
- **Heatmap bucket axis.** Each bucket spans its numeric interval: a log scale when there are at
  least two finite bounds, the first is positive and they cover at least three decades; otherwise
  linear. The first bucket spans from one bucket ratio (log) or from 0 (linear) below the first bound;
  if the first bound is 0 or negative, it starts one bucket width below it (`[0, 5, +Inf]` → `(-5, 0]`);
  a single bound of 0 is shown as `(-1, 0]`. A final `+Inf` bucket gets its own band at the top,
  labelled `+Inf`, with a 2 px gap below it. Log ticks are the powers of ten (plus 2 and 5 × 10^k when
  they fit).

## Marks

- **Line.** The first 500 series in input order. Each series is reduced to one column per CSS px
  (ADR-0014 §4): the polyline has a vertex at each column's first and last value, and a column with
  several samples also gets a 1-px span from min to max for each NaN-free run, so every raw extreme
  is visible and no span crosses a gap. The join from one drawn column's last value to the next
  one's first breaks only where a NaN lies between them (`gapLead`); a NaN between a column's first
  and last breaks the line inside it (`gapInner`); columns with no sample are joined over. This is
  the engine's rule (#282 Part 2b). A sample no join reaches is a dot. Line width 1.5 px, round
  joins. The value guides are 1 px `chart-grid` lines, and a 1 px `chart-axis` baseline runs along
  the plot's bottom at `round(plot.y + plot.height) − 1`.
- **Line area** (#282 Part 2b, [ADR-0036](../../designs/adr/0036-line-spec-area.md)). A line spec
  with `area: true` (every line chart in Explore and on boards: `vis/framePlan.ts`) is shaded under
  each series when 1 to 4 series are shown and there is no selection (keys or an interval, matched
  or not). Each series' area is a vertical gradient of its colour from `opacity.chart-area` ÷ shown
  (0.18, 0.09, 0.06, 0.045) at the plot's top to clear at its bottom, so stacked tints never exceed
  0.18. It lies under the line's joins only: it starts at the first drawn point, ends at the last,
  closes straight down at each and breaks where the line breaks. Like the line, it runs on to the
  first sample past each edge of the plot (`edgeSegments.ts` `edgeJoins`, clipped to the plot), so
  it never ends short of the line while a refresh glides the window. **Edges.** A join's span is split
  where the line crosses the plot's top and bottom (`canvas2d/area.ts` `areaPieces`): above the plot
  the area fills from the top, inside it from the line, below it not at all. The ends are classed in
  value space against the axis, the crossings are cut parameters on the original line, and only
  in-range values and crossing points are projected (fraction first, `tickY`), so a pinned axis far
  inside the data still gives finite coordinates. Every area is filled under a plot clip before any
  stroke. `ChartFrame` sends `area: false` under `(forced-colors: active)` or
  `(prefers-reduced-transparency: reduce)` (`charts/useAreaAllowed.ts`). Bars, heatmaps and stats
  are not shaded this way. The gallery's `line-area` and `line-area-manual` pages show it. A line
  spec's `style` other than the `auto` fill replaces this area ([Style and overlays](#style-and-overlays)).
- **Style and overlays** (#405 and #406, T27 I-1 and I-2). See [below](#style-and-overlays).
- **Stacked bars.** Categories (`labels[categoryLabel]`) stack in `categoryOrder`, then the unlisted
  ones by name; the first 500 are drawn. Bucket _i_ spans from its start to the next bucket's start
  (the last one by the previous step); bars are 1 px narrower than their span. A query whose window grows with the step
  asks for at most one step per 4 CSS px ([boards.md](boards.md#bars-one-step-per-4-px)), so a bar is one
  step. Steps under 2 CSS px are merged into bars of 4 or more (`mergeBars`, #849,
  [T02 §4.4](../../designs/technical/T02-vis-engine.md#44-lod-decimation-and-precision)): the same number into each bar,
  grouped by their time, so a pan changes none. A spec with `counts` (the log volume) adds them up; any other draws the step
  that is highest by its positive values, whole. The axis, hover, keyboard and `select` read the drawn bar, at the time of its step. The plans of bars
  (`framePlan`, `volumePlan`) move the times back by the step (`atStepStart`, the spec's `stepMs`), as a point's value is of the step that
  ends there; the time reported is the step's start for `counts`, else its end, the value's own. What is shown and said is the span (`barSpanOf`), of a
  merged sum every step it has: tooltip, crosshair, Inspector and pivots take it from the drawn bars (`barsDrawn`, #854), and `formatClockSpan` names both zones over a clock change.
  `FrameSummary.binned` is `{ steps, by: 'sum' | 'highest' }`, and the note of it (`barsNote.tsx`, `data-bars-note`) stands where the host has a place for it: `BarsNoteContext`, a store that
  the panel header, the editor's preview, full screen (beside Close) and Explore's toolbar show with `BarsNote`, so a change renders the note alone. Without a host it
  stands over the oldest bars. `useReportBars` says a new number when it has stood for 500 ms, or 3 s while fetching. It is short under a 560 px
  container. `barSpanOf` gives the step that a bar's time stands for: the tooltip, the pill, the crosshair text and the Inspector show that. A bucket whose
  interval (its start to the next start; the last one by the previous step) overlaps the window is
  kept and clipped to it, and buckets wholly outside the window are dropped, never merged into the
  edge columns.
- **Heatmap.** A column stands over the step that ends at its sample (#857): `framePlan` moves the times back by
  the step (`atStepStart`), and the newest column has at least 1 px (`barSpan`). With more buckets than CSS px, a cell is the highest of its
  pixel column's (`mergeBuckets`), missing (no fill) only when all of them are. Hover, keyboard and `select` read the column drawn, with its span
  (`TimeHoverEvent.toMs`, the `bucket` item's `toMs`) and, of several steps, their number (`steps`): "highest of n steps" in the tooltip and the Inspector; the a11y summary reads the raw buckets. A NaN cell is never filled and has no hover row (#63,
  [T02 §4.4](../../designs/technical/T02-vis-engine.md#44-lod-decimation-and-precision) gaps rule).
- **Stat** (#282 Part 2a, [Panels › Stat tiles](panels.md#stat-tiles-282-part-2a)). The formatted
  value in bold, centred, at 36 % of the frame's height (32 to 80 px, `statValuePx`; smaller when it
  would be wider than the frame), its unit at 55 % of that; the DOM subline (the threshold text) sits
  under it, and the head is `statHead(h)`, 72 px at the smallest value. With series data whose
  first series has at least one finite value in the window, and a frame at least 104 px tall
  (`SPARK_MIN_H`), a **sparkline** runs under the head: the rect `{ x: 0, y: statHead(h), width: w,
height: h − statHead(h) }`, the window across it; the finite values' max is at `y + 1.5` and their min at
  `y + 0.75 × height` (the middle of that band when they are equal), 2.1 px with round joins (1.5 px
  when dense), brightening towards now and ending in a lit dot on the newest point. It is a trend glyph: it joins the finite points inside the window across
  absent and non-finite ones (a sparse series on the step grid is mostly absent points), runs on to
  the nearest finite point past each end (clipped to the rect), and a single finite point in the
  window is a dot of radius 1.5 px. While it counts, the value is drawn with tabular figures (`fillTabular`); at rest its figures
  space naturally. Under the line an area from the first to the last
  finite point, closed straight down to the rect's bottom, fades from 42 % to clear. A
  scalar, a series with no finite value in the window, a shorter frame or a spec with
  `graphMode: 'none'` draws the value alone, its middle at 44 % of the height. The board sets `graphMode: 'none'`
  from the panel's `options.graphMode` (`boards/panelRun.ts`,
  [T22 §5.1](../../designs/technical/T22-value-categorical-and-table-panels.md#51-seam-types-every-field-readonly-in-the-files));
  absent and `sparkline` leave it absent, which draws the sparkline (#297,
  [ADR-0037](../../designs/adr/0037-stat-graph-mode-none.md)).

### Style and overlays

A line spec's `style` ([T27 §5](../../designs/technical/T27-time-series-style-axes-and-overlays.md#5-interfaces),
[ADR-0043](../../designs/adr/0043-line-spec-style.md)) is one `LineStyle` for every series without one of its own ([a style per series](#a-style-per-series)): its
`fill` and its `stack` (T27 I-1, #405), its draw members (T27 I-2, #406: below, [Draw
styles](#draw-styles)) and its interpolation and missing data (T27 I-3, #407: below,
[Interpolation and missing data](#interpolation-and-missing-data)); the value axes are #408 (below,
[Value axes](#value-axes-t27-006)); the overlays follow in #409. A board's line panel resolves it from `vis.options` (`vis/style.ts` `resolveStyle`;
the [board spec v20 keys](../server/boards-api.md#line-fill-and-stacking-v20), the [v22
keys](../server/boards-api.md#line-draw-styles-v22) and the [v23
keys](../server/boards-api.md#line-interpolation-and-missing-data-v23)):

| Option         | Style                                                                | Default        |
| -------------- | -------------------------------------------------------------------- | -------------- |
| `fillOpacity`  | `fill: { opacity, gradient }`, 0–100; absent = `'auto'` (ADR-0036)   | auto           |
| `gradientMode` | `none`, `opacity`, `hue` or `scheme` (only with `fillOpacity`)       | `none`         |
| `stack`        | `stack: { mode, group }` for `normal` and `percent`; `none` = null   | `none` (line)  |
| `stackGroup`   | the group, 1–40 of `A–Z a–z 0–9 space _ -`                           | `A`            |

**Stacks** (T27-004, `stackSeries`). Each group (axis, mode and group) stacks in legend order on the
union of its members' sample times, in f64: a series without a finite sample at a time adds 0
there and its own top is NaN there, so its line and band show the gap; `percent` divides each value
by the group's sum of |v| at that time (×100; a sum of 0 gives every share 0; a pile is held within
±100, so the shares' rounding never widens the axis past 100 %); a value ≥ 0 piles up
from 0, one < 0 down from 0 in a pile of its own. The line strokes the tops, and the summary's min,
max and last, the auto domain and the range morph's target are read from them. A percent stack's
value axis is in `percent` (0–100 %), its minimum band too (`axisUnitOf`); the tooltip keeps the
panel's unit. The hover rows carry each series' own value (`value`) and, stacked, the top it is
drawn at (`drawn`: the dots and the click's nearest row use it); the tooltip adds a **Stacked
total** row, the sum of the rows' own values, one for each stack (axis, mode and group;
`stackedTotals`, `stackSides`) of two or more series. A negated series counts with the value its row
shows. A name says only what tells it apart: the axis when both have a total, the group when an axis
has several, "100 %" when two stacks have one group name.

**Fill** (T27-003, `canvas2d/fill.ts`). With a value, every shown series is filled (no 1–4 cap, no
selection cut-off; under a selection the unmatched fills dim to `opacity.dimmed` with their lines)
before any stroke. A series' band runs from its base (a stacked series' bottom, else the fill's
floor) to its line over each of the line's joins (ADR-0036 decision 3) and the joins across the
plot's edges (`edgeJoins`), so it runs to the edges while a refresh glides the window. Each join is
a trapezoid with vertical sides, split where its top crosses its base (a series changing pile),
and clipped to the plot rectangle (so above the plot it fills from the top row and below it not at
all, decision 4); slivers under 10⁻⁹ px² are dropped.

The **floor** of an unstacked fill (`fillEnd`, `fillFloor`; the automatic area of ADR-0036 has the same) is the row of
0 on a linear axis that has it, else the edge of the plot nearest to 0: its bottom for positive values, its top where all
are negative. On a logarithmic or symlog axis it is the bottom. On two axes each group has its own (`fillEndOf`). The
paint is vertical, `top` at the plot's edge farthest from the floor and the same distance from it on the other side
(`fillGradient`), so a mirrored series looks like its mirror image; a stack's runs over the whole plot:

| `gradientMode` | Paint                                                                                              |
| -------------- | -------------------------------------------------------------------------------------------------- |
| `none`         | the series colour at `fillOpacity` %                                                               |
| `opacity`      | from `fillOpacity` % farthest from the floor to 0 at it                                            |
| `hue`          | at `fillOpacity` %, the series hue turned +12° farthest from the floor and −12° at it in OKLCH (clipped to sRGB, `hueShift`) |
| `scheme`       | each piece above a threshold row in its step's state colour (`direction` above or below, the most severe step crossed), else the series colour: breaches stand out |

With `scheme` the line takes the same bands (T27-003: "each band of the line and fill in its step's
state colour"). `schemeBands` (`engine/canvas2d/fill.ts`) cuts the plot at the threshold rows once;
the fill's pieces (`schemePieces`) and the strokes share it, so both change colour at exactly the
same row. Canvas 2D strokes each series once per band, clipped to the band's rows, in the band's
state colour (`strokeBanded`; the series colour where no step is crossed), dimmed series included;
a selected series' focus underlay keeps the focus colour. Without thresholds, or with another
gradient, the line keeps its series colour.

`ChartFrame` sends `fill: null` (no fill) with `area: false` under forced colours or reduced
transparency (ADR-0036 decision 5). The engine draws the same polygons and paints
([Engine › Styled fills and stacks](engine.md)): `engine/fixtures/style-stack.json` and
`style-bands.json` (stacks, band polygons, scheme pieces and hue turns, written by
`scripts/engine-fixtures-style.ts`) hold the TS results the Rust `dash-scene::style` equals bit for
bit (`unit:style-geometry`, `unit:engine-fixtures`), and `layer.json` holds the four gallery pages
below for the layout parity and the native goldens. **Limits:** the style is one per panel until
field overrides (T28, #158) set it per series; bars take the keys with bars on the engine (#69);
the 3D depth layers of the stacks (T27 §4.3) land with the 3D work. An older server refuses the
keys (`board.json.unknownKey` at `…/vis/options/fillOpacity`), shown as "This server does not
support these style options yet".

#### Draw styles

The draw members of `LineStyle` (T27-001, T27-005; #406) are optional on the seam: absent is
today's picture (a solid `chart-line` stroke, no points, no transform), so a gallery or Explore
spec without them draws as before. A board's line panel resolves them from its v22 options:

| Option         | Style                                                                       | Board default     |
| -------------- | --------------------------------------------------------------------------- | ----------------- |
| `drawStyle`    | `draw`: `line`, `bars` or `points`                                          | `line`            |
| `lineWidth`    | `width`, 0–10 CSS px in 0.5 steps; 0 draws no stroke                        | `chart-line` (1.5) |
| `lineStyle`    | `dash`: `solid` (null), `dash` (`[on, off]`), `dot`                         | `solid`           |
| `dash`         | the dash's `[on, off]`, integers 1–64 CSS px (only with `dash`)             | `[8, 4]`          |
| `showPoints`   | `points`: `auto`, `always` or `never`                                       | `auto`            |
| `pointSize`    | `pointSize`, the points' diameter, 1–40 CSS px                              | 5                 |
| `transform`    | `negateY: true` for `negativeY`                                             | `none`            |
| `barWidth`     | `bar.width`, 0.1–1 of the step                                              | 0.8               |
| `barAlignment` | `bar.align`: `before`, `centre` or `after` the sample time                  | `centre`          |

The geometry is `vis/drawStyle.ts`, in plot CSS px:

- **The path** of a series (`seriesPath`): one vertex per drawn column (one per CSS px) at the
  column's centre for each of its first, min, max and last samples in time order (a decimated
  column keeps its extremes, so the coverage stays lossless), joined to the next column unless a
  NaN lies between them (ADR-0036 decision 3), plus the joins to the samples just past each plot
  edge (unsnapped), so the stroke runs to the edges while a refresh glides the window. A piece of
  one vertex is a lone sample.
- **Width.** A solid line is the plain line at `width`, its focus underlay 4 px wider.
- **Dash** (`dashRuns`): `on` px drawn and `off` px skipped along each piece in screen space, from
  its first vertex and continuous over its vertices (across columns); a dash that ends on a vertex
  ends there. Each dash is stroked with butt ends and round joins at `width`.
- **Dot** (`dotCentres`): discs of diameter `width` every `3 × width + 1` px along each piece (a gap
  of `2 × width + 1`). A lone sample of a dashed or dotted line is a disc of radius `width`, as the
  plain line's.
- **Points** (`showsPoints`): discs of diameter `pointSize` at the path's in-window vertices;
  `auto` draws them when the drawn mean spacing, (x of the last − x of the first in-window sample)
  ÷ (count − 1), is at least `3 × pointSize + 4` px (a lone sample always), `always` always,
  `never` not. `draw: 'points'` draws the points alone, at every drawn vertex. Points draw over the
  line.
- **Bars** (`barRects`): one rectangle per finite sample, `bar.width` × the series' step (its
  smallest positive sample spacing; 1/20 of the window for one sample), before, centred on or after
  the sample time, from its stacked base, else from the axis floor (0, or the axis minimum when 0 is
  outside the axis) to the value, clipped to the plot. With more samples in the window than CSS px
  columns, one 1 px bar per column spans the extremes of its bars instead. Bars are the series
  colour at the fill opacity (opaque without one); no band fill or ADR-0036 area is drawn under
  bars, points only or a width of 0.
- **Negative-Y** (`negatedSeries`, `stackedOf`): every value is drawn as −v, negated before the
  stack, so a stack piles down from 0, and the auto value domain keeps 0 at its top
  (`negatedExtent`), so the picture hangs from 0; the hover rows keep v (`value`) with −v as `drawn`, and the
  legend's Last, the table view and the CSV read the data, so they show v too.

Under a selection the unmatched series' shapes are drawn at `opacity.dimmed` (no focus underlay);
the range morph sweeps and fades them as it does the line. Canvas 2D draws the shapes in
`canvas2d/drawStyle.ts`, clipped to the plot's sides, and over and under it only as far as a stroke or a
point stands out from the edge of the axis (`marksReach`; bars, and all under a pin or a hard limit, end at the plot); the engine draws the same shapes
([Engine › Draw styles](engine.md#draw-styles)) from `dash-scene::draw_style`, which equals the TS
geometry bit for bit on `engine/fixtures/style-draw.json` (paths, dashes, dots, lone samples,
`auto` points and bars, written by `scripts/engine-fixtures-draw.ts`; `unit:style-geometry`,
`unit:engine-fixtures`). The gallery pages `line-styles` (2 px dashes with every point),
`line-dots`, `line-points`, `line-bars` (stacked bars) and `line-negative` have native engine
goldens and Canvas 2D baselines. **Limits:** one style per panel until field overrides (T28,
#158), so the mirrored in/out picture (one series negated) needs them; the bars kind takes the keys
with bars on the engine (#69); the 3D forms of T27 §4.3 (#410) draw the same drawn chunk per lane.

#### Interpolation and missing data

The interpolation members of `LineStyle` (T27-002; #407) are optional on the seam too: absent is
today's picture (straight joins, a gap at every NaN). A board's line panel resolves them from its
v23 options, storing only non-defaults:

| Option              | Style                                                                       | Board default |
| ------------------- | --------------------------------------------------------------------------- | ------------- |
| `lineInterpolation` | `interpolation`: `linear`, `smooth`, `stepBefore` or `stepAfter`             | `linear`      |
| `nulls`             | `nulls`: `{ mode: 'gap' }`, `{ mode: 'zero' }` or `{ mode: 'connect', belowMs }` | `gap`      |
| `connectBelowMs`    | the connect span's `belowMs`, an integer ms ≥ 1 (only with `connect`); absent = any run | —   |
| `gapAboveMs`        | `gapAboveMs`, an integer ms ≥ 1; absent = never                              | —             |

The geometry is `vis/interpolation.ts`:

- **Steps** (`interpolatePieces`): on a series' path (see [Draw styles](#draw-styles)), every join
  between two columns gets a corner: `stepAfter` holds the first vertex's row to the next column
  and then rises or falls there; `stepBefore` rises or falls at the first column and holds the next
  vertex's row. A decimated column keeps its min/max capsule (T02-015), so the coverage is lossless.
- **Smooth**: the monotone cubic of Fritsch and Carlson over each piece's chain of joins, in plot px
  (`smoothTangents`, `hermite`). A vertex shared by two joins takes the mean of their secants, or 0
  where they differ in sign (a local extreme, so the curve never overshoots it: the S1 fixture's
  max is 10 exactly); each join's pair of tangents is then scaled into the circle of radius 3; a
  piece's end takes its join's secant. A join under 4 px stays straight (the curve is within 0.5
  px there); a longer one is cut into `ceil(dx / 2)` steps, at most 64. A column's capsule stays
  vertical and breaks the chain.
- **The fill** bends with the line: `bandPolygons` takes the mode and bends its joins
  (`interpolateJoins`): a step holds each join's top and base at its start (`stepAfter`) or end
  (`stepBefore`); smooth cuts each join into the steps of its top's and its base's curves. The
  ADR-0036 `auto` area is the plain line's, so a step or smooth line with `fillOpacity` absent draws
  no area, as a dashed one does.
- **Missing data** is a data-space transform of the series as drawn (`stackedOf`, `missingData`),
  so the fill, the stack, the hover and the 3D forms read the same samples. `zero` draws every NaN
  as 0 before the values are negated and stacked; then, on each drawn series, `connect` drops a NaN
  run whose bracketing finite samples are less than `connectBelowMs` apart (any run without it; a
  run at either end joins nothing and stays), and `gapAboveMs` inserts a NaN half way between two
  finite samples further apart than it, so the join breaks as at a NaN. The break is always a gap,
  after `zero` and `connect`. A stacked series' base is cut and bridged with its top.
- **Hover**: a zeroed NaN is drawn at 0 and its row's value is NaN; the tooltip and the crosshair's
  text read **no value** (`rowValueText`), the row sorts last and adds nothing to the stacked
  total. A bridged run has no samples, so the hover takes the nearest drawn one.

A step or smooth line replaces the plain stroke with the shapes of `canvas2d/drawStyle.ts`
(`replacesStroke`): solid, dashed or dotted along the bent path, butt ends and round joins; under a
selection the unmatched series are dimmed shape by shape with no focus underlay, as the other draw
styles. `connect`, `zero` and `gapAboveMs` alone keep the plain line, drawn from the transformed
series. The engine draws the same ([Engine › Interpolation and missing
data](engine.md#interpolation-and-missing-data)) from `dash-scene::interpolation`, equal to the TS
bit for bit on `engine/fixtures/style-interp.json` (paths under each mode, band polygons under
each mode, tangents, missing data and `zero`, written by `scripts/engine-fixtures-interp.ts`;
`unit:style-geometry`, `unit:engine-fixtures`). The gallery pages `line-step` (`stepAfter`, filled
20), `line-smooth` (smooth with every point) and `line-missing` (connected below 5 min, broken
above 5 min) have native engine goldens and Canvas 2D baselines. **Limits:** one style per panel
until field overrides (T28, #158); smooth is computed in screen space after decimation, so a zoom
that changes the columns changes the curve; the bars kind takes the keys with bars on the engine
(#69).

##### LogQL counts: a step with no log lines is 0

A LogQL metric query that counts log lines returns no sample for a step whose window holds no
line; for such a query a missing sample means 0 (T27-002, owner decision 2026-12-01). Without this
a sparse count, error lines for example, draws as isolated fragments and dots. So:

- **Detection** (`data/logCount.ts`, `isLogCountQuery`, on the editor's LogQL tokens): a query is a
  count when it calls `count_over_time`, `rate`, `bytes_over_time` or `bytes_rate`, and the rest of
  it is the vector functions `sum`, `avg`, `min`, `max`, `count`, `stddev`, `stdvar`, `topk`,
  `bottomk`, `sort`, `sort_desc`, `label_replace` and `vector` (with `by`/`without`), `or`, and
  arithmetic with a number (`… * 60`). Anything inside the range function's parentheses (the
  selector, line filters, parsers, label filters) is the log lines being counted. It is **not** a
  count with `unwrap` anywhere (`avg_over_time … | unwrap`, `quantile_over_time`, `max_over_time`,
  an unwrapped `rate`), with any other range function (`absent_over_time`, `rate_counter`, …), a
  comparison at the metric level (`… > 5`), `and` or `unless`, arithmetic between two queries (a
  ratio), or a function it does not know: there an absent sample really is missing data.
- **The grid**: `decodeLogs` puts every series of a count's answer on the full step grid
  (`onGrid`): every `start + k·step ≤ end`, its own sample where it has one, NaN at every other
  step (the steps before a series' first sample and after its last included). A series already on
  the grid is kept as it is; a grid over 100 000 points is left alone. The answer is marked
  `countLike`, and the mark travels on the `ExploreResult` (`fromRange`; a multi-query panel only
  when every ref is a count).
- **The default**: a line panel on a count with no `vis.options.nulls` resolves `nulls` `zero`
  (`resolveStyle(options, ZERO_NULLS)` in `withStyle`); Explore's Logs line takes `COUNT_STYLE`.
  An explicit `nulls` wins: `gap` keeps a gap at each step with no lines, `connect` bridges them.
  The draw style `bars` (time bars) is a line style, so it follows too. The board spec is not
  changed: the default is resolved when the panel is drawn.
- **Every path**: the board, the editor preview, the full-screen panel and Explore read the same
  decoded answer and the same style, and the engine and Canvas 2D draw `zero` the same way (above).
  The bars kind draws a NaN step as no bar, which is a 0 bar.
- **Hover**: a step drawn as 0 has no sample, so its tooltip row reads **no value**, as any zeroed
  NaN does; there is no extra note on the chart.
- **Other kinds**: stat, gauge, bar gauge, pie, bar chart and the table reduce over the finite
  samples, so their totals, means, minima and counts are unchanged. A stat's sparkline and a
  table's sparkline draw a step with no sample as 0 (`tilesOf`, the table model's `spark`), and a
  table in time rows reads 0 there (`timeRows`).

#### Value axes (T27-006)

A line spec's `axes` (T27 §5) are at most one `AxisSpec` per side. It is one type for both
renderers: the `side` and `label` of #69 Part 1's per-group axes, with the scale, limits, decimals
and placement of #408. Every member but `side` is optional, and an absent member is its default:

- `scale`: `linear` (the default); `log` with `base` 2 or 10; `symlog` with `linearThreshold` c > 0.
- `softMin`, `softMax`: they widen the auto domain only.
- `min`, `max`: hard limits; they fix the domain.
- `label`: drawn level above the axis's tick labels.
- `decimals`: the tick labels' fraction digits (absent or null: the unit's three significant
  digits). Ticks closer together than that get as few more as tell them apart (`tickTexts`, up to
  10; past that the unit's own digits), so ticks have the same label only when they differ by less than either shows.
- `placement`: `auto` (the default) or `hidden` (the axis scales its series with no tick band).

An axis with the defaults only is **plain**, and draws today's axis.

A series binds to an axis through its style's `axis`, set per series in the spec's `seriesStyle`.
A `seriesStyle` entry is a `SeriesStyle`: its `axis`, its `colour` (0 to 7, [a colour of its own](fields.md#a-colour-of-its-own-v42)), and its `own` complete style where an override
sets one ([a style per series](#a-style-per-series)). A
series is on the **right** when a right axis is specified and its style says `right`; any other
series (`left`, `hidden` or none) is on the left.

A board panel reads its stored [`vis.axes`](../server/boards-api.md#value-axes-v24) (`boards/axes.ts`
`axisSpecs`). With no left axis stored, and every finite value on its scale above 0 and spanning more
than 3 decades, it takes a log 10 left axis (`panelRun.ts` `withAxes`, VIZ-014). The values of series on
the right axis don't count, those of hidden ones do.

The geometry is `vis/axes.ts`, mirrored in `dash_axes::scale` on `engine/fixtures/axes.json`. Every
domain end, tick and label is equal; scale positions agree within 1e-12, because each runtime
computes its own logarithms. Each axis model has its domain in **data units** (`min`, `max`): the
summary, the pin, the camera and the tick labels use these. It also has its domain in **scale
units** (`lo`, `hi`), where the marks are drawn:

- **Linear**: today's ticks over [min(0, data min), data max]. Soft limits widen that extent. A hard
  limit fixes its end, and the other end stays nice; the ticks are those inside, as with the pin.
- **Log**: a value ≤ 0 has no position, so it is not drawn. The auto domain is the whole powers
  around the positive data (and the left axis's positive thresholds). Ticks sit at whole exponents:
  every m-th exponent (k mod m) for the smallest m whose labels are at least one label line and
  2 px apart. Powers are exact (`pow10`, or exact doubling for base 2).
- **Symlog**: sign(v)·log₁₀(1 + |v|/c). The candidate ticks are 0 and ±c·10^k. The auto domain
  [min(0, data min), data max] is widened out to the nearest candidate. Ticks are 0, then, outward
  on each side, each candidate that clears the last tick kept.
- **The pin** (#93, data units) wins over every limit for the session. A pin that a log axis
  cannot show (min ≤ 0) is ignored.

**Drawing** (`canvas2d/axesLayout.ts`, the engine's `dash_scene::axes`). The series split into the
left and the right **group**, and each group is drawn on its own axis:

- **Two groups.** The left group is on the primary axis, drawn left of the plot. The right group is
  on the second axis, right of the plot.
- **One group, on the right.** When every shown series is on the right, the one axis is drawn on the
  right, its tick labels in its first series' colour.
- **Scale.** A plain axis keeps today's ticks: the primary's over its group's data and the
  thresholds, the second's over its group's [min(0, lo), hi]. Any other axis is a `vis/axes.ts`
  model over its group's data. Each group's values (and stacked bases) are drawn in its own axis's
  scale units; the raw values stay in data units, for the hover.
- **Canvas 2D projection.** Canvas 2D draws every mark through the primary axis's y mapping, so
  the second group's values are projected from its axis's [lo, hi] onto the primary's
  (`scaledFrame`). Each sample lands on the same pixel as on the engine's second Line item.

Without a modelled axis, a label or a right group, today's value axis is drawn unchanged
(`lineAxes` is null).

The layout:

- **Primary band.** Today's: measured (at least the minimum band) or held. A held band's tick
  labels are today's compact forms of the data values.
- **Second axis.** Its tick labels are left-aligned past `chart-tick + space.1` right of the plot,
  in its first series' colour, and the plot is that band narrower. With `hidden` it takes no band.
- **Label.** An axis's label is drawn level above its tick labels, in a band of one label line and
  `space.1` above the plot. The left axis's label is left-aligned at the frame's left edge, the
  right axis's right-aligned at the plot's right edge (clear of the frame's corner controls), in
  that axis's colour.
- **Decimals.** These give the tick labels exactly that many fraction digits after the unit's
  scaling (`formatTick`, half up as `toFixed`).
- **Thresholds** stay on the primary axis, in its scale.
- **Hard limits** clip the marks to the plot.

The summary's `excluded` counts, in the window, the values ≤ 0 on a log axis and the values outside
a fixed range. `ChartFrame` shows them under the plot as "N ≤ 0 not shown" and "K values outside the
fixed range" (`axisNoteText`).

A line with axes does not tween its value domain on a range morph (`lineAutoDomain` is null).
Value-axis gestures still move the pin in data units, linearly, so a drag on a log axis is not even
along the screen.

#### A style per series

[ADR-0090](../../designs/adr/0090-a-line-style-per-series.md) (#565); where `own` comes from is in
[Field configuration](fields.md#a-style-per-series). `vis/style.ts`, mirrored in `dash-scene::style` on
`engine/fixtures/style-groups.json`:

- `styleFor(spec, key, split)` is the style a series is drawn in: its `own`; else, on the right axis
  while series are on both (`split`), `plainOf(spec.style)`; else `spec.style`.
- `styleGroups(spec, keys)` splits the shown series by side and equal style: left before right, then
  the group without an `own`, then by first series.
- **Passes** run over all groups: styled fills, then automatic areas; bars; strokes and points group by
  group; the problem series. One group per axis draws exactly as before.
- **Automatic area:** the 1 to 4 series rule counts every shown series; it is drawn under a plain
  stroke whose fill is `auto`, on the left axis or by an `own`.
- **Dimming:** a selection dims every group's unmatched series, the plain lines in one layer; the
  matched plain lines come last. A hover dims the other plain lines of the hovered one's axis.
- **Forced colours, reduced transparency:** `withoutFill` clears the fill of every `own`; a series that
  was its fill alone gets a line.
- **Isolating** a right-axis series keeps its plain line (`sameStyle`): as the spec's `style` when no
  series has an `own`, so the panel still counts as one without; else as its `own`. The legend's
  swatches come from the whole panel's spec.
- **Bars on the second axis** stand on its own 0 (`secondFloor`), projected like their values.
- **Swatches:** with any `own`, `swatchShapes(spec, keys)` gives each series' shape, `line`, `dash`,
  `dot`, `disc` (points alone) or `square` (bars, a fill alone). `Swatch.tsx` draws it (`data-shape`) in
  the legend table, the list and compact legends and the tooltip. The Inspector's stays a square:
  the series' colour beside its name. Without an `own`, and
  under a colour scale, a swatch is the square of before.

The gallery page is `line-mixed`.

The gallery pages are `line-log` (rates five decades apart, two zeros not shown) and
`line-two-axes` (a rate on the left and a latency on the right).

**Limits:**

- No legend ownership glyph yet; the chart colours its right axis. A board series binds right by a
  field override's `axisPlacement` ([Field configuration](fields.md)).
- An axis label is drawn level, not turned along the axis: the engine's text has no rotation.
- The heatmap and bars kinds store their axes, but draw them once bars are on the engine (#69).

#### The editor's Style section (#411)

The panel editor's **Style** section edits a `line` panel's `vis.options` style keys and `vis.axes`
(T27 §4.4, VIZ-149; user guide: [Styling line panels](../user/boards.md#styling-line-panels)). It
mounts after Unit, inside `VisExtras`, so it opens a frame after the editor.

**Model** (`boards/styleEditor.ts`, pure):

- `PRESETS` and `applyPreset`: each Shape writes its keys of `PRESET_KEYS` (`drawStyle`,
  `fillOpacity`, `gradientMode`, `stack`, `stackGroup`, `lineInterpolation`) and removes the others;
  `presetOf` finds the preset whose projection matches. The section keeps the chosen chip until any
  other edit.
- `withOptions` patches the options and stores **non-defaults only**: it drops `LINE_DEFAULTS`
  values (the T27 §6 defaults; `lineWidth` 1.5 is the `chart-line` token), `dash` without
  `lineStyle: 'dash'`, `gradientMode` without `fillOpacity`, and `stackGroup` without `stack`.
- Missing data is the exception: `withNulls` always stores the choice, and `nullsChoice` shows the
  stored choice, else the query's default. That default is `implicitNulls(result)` in
  `boards/panelRun.ts`: `zero` for a LogQL count of log lines (`countLike`), else `gap`. `withStyle`
  calls the same function, so the editor and the renderer cannot disagree.
- Axes are the other exception: `withAxis` stores every choice as made (`scale: {kind: 'linear'}`,
  `placement: 'auto'`), so a stored Linear left axis beats VIZ-014's auto log (`withAxes` only
  adds the auto log with no left axis stored). An emptied left axis is removed; a right axis stays,
  even `{}`, until `removeRightAxis`.
- `groupModified` and `resetGroup` drive each group's dot and Reset; `parseSpan` and `formatSpan`
  are the duration grammar (`<int><unit>` parts, units `ms s m h d`).

**Validation.** `newStyleErrors(prev, next)` runs `checkBoardSpec` on a one-panel probe board and
returns the errors under `/vis/options` or `/vis/axes` that `next` adds. A control applies its
edit only when there are none; otherwise it shows the first error's T22 field message under itself.
The rules are the validator's, so they cannot drift from the save.

**Draft and preview.** A valid edit goes to the board draft synchronously, on every keystroke, so
the save shortcut and a closing View-mode save always see it. Only the preview waits:
`usePreviewVis` gives the preview the draft's vis in the same render, except after a keystroke in
a text field (`onVis(next, {typing: true})`), when it shows the draft 150 ms after the last key. The
run and `implicitNulls` use the draft.

**Test signature.** The editor's preview section and each board panel carry
`data-panel-style={styleSignature(spec)}`, the JSON of a line frame spec's `{style, axes}`, so an
e2e can check that the preview draws what the saved spec draws (`e2e:panel-style-editor`).

**Controls → keys:**

| Group | Control | Keys |
|---|---|---|
| Graph | Draw style; Bar width, Bar alignment; Negative Y | `drawStyle`; `barWidth`, `barAlignment`; `transform` |
| Line | Interpolation; Width; Line style; Dash, Gap | `lineInterpolation`; `lineWidth`; `lineStyle`; `dash` |
| Fill | Fill opacity (stepper and slider); Gradient | `fillOpacity`; `gradientMode` |
| Stack | Stacking; Stack group | `stack`; `stackGroup` |
| Points | Show points; Point size | `showPoints`; `pointSize` |
| Missing data | Missing values; Connect below; Break above | `nulls`, `connectBelowMs`; `gapAboveMs` |
| Axes | Scale, Symlog threshold, Soft min/max, Min/Max, Placement, Axis label, Decimals | `axes.<side>.*` |

**Slots.** `STYLE_GROUPS` is the render order. Colour by (#486) goes first; threshold Show as and
Regions (#409) and the tooltip (#583) add their groups to it.

**Kit parts.** `kit/Stepper` (a text field with − and + out of the tab order; every keystroke
commits, typed text is never clamped, the arrows step and clamp), `kit/Slider` (a native range
input with its own keys, "Auto" while unset), `SegmentedOption.glyph` (the Interpolation glyphs,
`StyleGlyphs.tsx`), `SegmentedControl`'s `onReselect` (pressing the shown Missing values or
Placement choice stores it) and `Select`'s `placeholder` (the Scale's `Auto (<drawn>)`).

**Limits.** No Style section on `bars` panels until bars take the style keys (#69). The right
axis can be stored but no series can bind to it before field overrides (#421). An older server
that refuses the keys shows "This server does not support these style options yet" once under the
section's header.

### Threshold lines (ADR-0022, #64 Part B)

On line and bars, after the series and before the value-label chips (`engine/canvas2d/thresholdMark.ts`):

| Step       | Rule                                                                                                                                                                                                                                                                                                    |
| ---------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Domain     | The auto value domain is `withThresholds(min, max, thresholds)`: the data's (line) or the post-merge stacked totals' (bars, with 0) min and max, widened to every finite threshold; the axis still includes 0. A pinned `valueRange` is used unchanged. `FrameSummary` min, max and last stay data-only |
| Line       | For the first 8 thresholds with a finite value inside the plot: dashed (`size.chart-dash` 4 px, `size.chart-dash-gap` 5 px, #282 Part 2b), 1 px (`border.hairline`), in `colours.state[state]`, at `Math.round(y) + 0.5` across the plot. A threshold outside a pinned axis draws no line               |
| Label text | `${glyph} ${label}` for every finite threshold, drawn or not, in `AXIS_FONT` and the state colour, on a `colours.chip` box `LABEL_HEIGHT` tall with `space.1` padding, from `plot.x + space.2`                                                                                                          |
| Place      | Above its line (`y − 4 − H`), or below it when that would leave the plot; at the plot's top or bottom edge for a line off a pinned axis                                                                                                                                                                 |
| Width      | At most `maxW = max(0, min(plot.width − 16, round(plot.width / 2)))`: a longer text keeps its longest code-point prefix that fits with `…` (or the glyph alone), and is `clipped`                                                                                                                       |
| Stack      | Labels sorted by their place (ties in spec order) are pushed down so none overlaps (gap 4 px); if the last passes the plot's bottom, the boxes are shifted up whole, keeping their height and gap                                                                                                       |
| Overflow   | If the first box then leaves the plot's top, `n = floor((plot.height + 4) / (H + 4))` boxes fit: the first `n − 1` stay and the rest become one `+N` chip (axis text colour, `clipped`, `text` = their full texts joined by `; `)                                                                       |
| Leader     | A label moved from its place, or whose line is off-axis, gets a 1 px vertical leader in its state colour at `plot.x + 4`, from the box's middle to its line (or the plot edge)                                                                                                                          |

The layer redraws on every camera preview, so the lines and labels move with the value axis.

### The value handle and the overlay layer (#673)

`ChartFrame`'s `overlay?: (summary) => ReactNode` renders a DOM layer over a line's or bars' plot in
2D only (no 3D, no other kind), from the latest `FrameSummary`, as the stale hatch is placed: the
renderer never draws it, so neither engine changes. The alert window's backtest chart puts the
alert line and its handles there, and a board panel its display thresholds' drag-to-create handles
([alerts](alerts.md#the-backtest-on-the-chart-673);
[T27](../../designs/technical/T27-time-series-style-axes-and-overlays.md) T27-013 (d), VIZ-059).

`ChartFrame`'s `window?: TimeWindow` gives a chart a time window of its own instead of the page's:
the backtest chart shows the backtest's 1, 7 or 30 days whatever the board's range. Its time axis
shows that window, its gestures commit nothing to the page's window, and the page's refreshes do not
hold it.

`src/charts/valueY.ts` maps the left axis as drawn (`summary.valueAxis`, data units, through
`toScale` and its inverse):

| Function | Rule |
|---|---|
| `valueToY(v, summary, scale)` | `plot.y + plot.height × (1 − (toScale(v) − toScale(min)) / (toScale(max) − toScale(min)))`; null without a value axis, off the axis or where the scale has no position (≤ 0 on log); the caller pins it at the plot's edge |
| `yToValue(y, summary, scale)` | the inverse, clamped to [min, max] |
| `snap(v, span)` | the pointer only: to q = 10^⌊log₁₀(span / 100)⌋ (0–3 → 0.01), float noise removed |
| `stepValue(v, span, dir, big, min?, max?)` | a key: v ± 1 % of the span (Shift 10 %), clamped, then `Number(x.toPrecision(15))`; never snapped (0–3 from 1.5: ↑ 1.53, Shift ↑ 1.8) |

`ValueHandle` (`src/charts/ValueHandle.tsx`, `ValueHandle.module.css`) is the one value gesture:

| | |
|---|---|
| Parts | a line across the plot at the value (`alert`: 1.5 px solid `[data-alert-line]`; `display`: a dashed ghost shown only when moved), an 8 px hit strip, a notch at the plot's right edge (a 24 px target around a 12 px mark, WCAG 2.5.8) (`role="slider"`, `aria-valuemin`/`max` the axis, `aria-orientation="vertical"`; filled for an alert, hollow for a display threshold) and a chip (`surface-2`, radius `xs`, a 3 px health-coloured edge, `elevation-1`, tabular numerals) |
| Keys | ↑/↓ `stepValue` (Shift ×10), each live and, unless `commitOnKey` is false, committed; Enter commits; Esc during a drag cancels it back to `value` (`onCancel`) |
| Pointer | a press captures the pointer; each move is `snap(yToValue(clientY − host top))`, reported to `onLive`; the release commits once |
| Frame | one `requestAnimationFrame` per frame writes the position (`transform`), the chip and `aria-valuenow`/`aria-valuetext` of the live value through CSSOM (T01-010): a move renders no React state |
| Reset | a new `value`, axis or `reset` number puts the live value back |
| Forced colours | the alert line is the only solid horizontal (`CanvasText`), the alert notch filled and the display notch hollow (`Canvas`), focus `Highlight` |

The handle never changes the axis: a value off it sits at the edge.

`StaticValueLine` (#627, the same file) draws an alert line and its chip at a fixed value with
nothing focusable (a managed rule's backtest). #526 part B gives it three options, whose defaults
keep #627's picture:

| Option | Effect |
|---|---|
| `off: 'pin' \| 'hide'` | `pin` (default): a value off the axis sits at the plot's edge; `hide`: no line |
| `notch: boolean` | the filled 12 px notch mark at the plot's right edge (no target) |
| `chip: StaticChip \| null` | absent: #627's chip at the line; `null`: none; `{ y, arrow, onPress }`: a `<button>` (`[data-alert-chip]`) whose top is `y`, right-aligned 16 px inside the plot's right edge, `CHIP_H` high (one 11 px line and its padding), its text the chip after the arrow (`↑`, `↓`, `↑↓` or none) |

`timeToX(summary, t)` (`valueY.ts`) is the x of a time on the summary's plot, clamped to it (the
backtest's lanes and a board panel's alert lanes).

### A board panel's alert layer (#526 part B)

`AlertLayer` (`src/pages/board/AlertLayer.tsx`, `AlertLayer.module.css`) is a board panel's
linked rules over its 2D plot, in the `overlay` under the display thresholds' handles; the model is
`alertModel`'s ([alerts](alerts.md#the-chart-layer-526-part-b)). The renderer draws the tint and
the range areas and reserves the lanes' band ([engine](engine.md#a-board-panels-alerts-526-part-b)).

| Part | Spec |
|---|---|
| Lines | per bound a `StaticValueLine` with `off="hide"` and `notch`, in the rule's health (`[data-alert-rule-line=uid]` wraps a rule's lines and chip). With more than 3 such rules only the lines of those that fire now (at most 3) and of the chip under the pointer or the focus are drawn, as they would cover the series |
| Chip | one a rule: at its line (above it, below when there is no room), else the edge it is off with ↑/↓; a range at its upper drawn bound, else the lower; both off one side: that edge with ↑/↓; straddling: the top with ↑↓. In top order, each at least `CHIP_H + 2` px below the one above, none under the plot. They cover at most half the plot's height, and a plot under 200 px wide has none. It opens the panel's list at the rule. "+n more" (`[data-alert-more]`) under the last chip counts the rest and opens the list |
| Lanes | an SVG (`[data-alert-lanes]`) at `plot.bottom + 1`, lane k (`[data-alert-lane]`) at `5k`, 4 px on a `chart-grid` track. Firing solid; Firing·Silenced at `opacity.alert-silenced`; maintenance the same with a 1 px top edge; Pending hatched (45°, `text-muted`); NoData and Error hatched in `unknown`; Unknown dots (1 px every 3 px). One path per paint and health a lane, spans merged per pixel; open spans to the right edge |
| Fold label | `+n` (`[data-alert-fold]`, 10 px, muted), right-aligned 2 px left of lane 4 |
| Marks | `[data-alert-mark=onset\|resolved]` a 14 px badge in a 12 px row whose bottom is the plot's: ⚠ on the health's colour, ✓ outlined in `ok`; marks under 12 px apart merge and ⚠ wins; when that leaves more than 16, they merge to one a sixteenth of the plot |
| Cues | `[data-alert-cue]`: 🔇 a silenced span, 🛠 a maintenance span, at the span's centre under 10 px, else 8 px in; 16 px boxes; cues under 12 px apart on a lane group (`🔇3 🛠1`) |
| Listbox | one tab stop over the lanes, `role="listbox"` "Alert timeline", `aria-activedescendant`; an option per span drawn in the summary's window (and the fold's label, "n more rules: …"), id `alrt-{instance}-{panel}-{lane}-{i}` (`instance` from `useId`: a panel's board chart and its full screen have their own ids; `i` the span's index in the lane, stable across pans); after a pan or zoom hides the active option, the nearest drawn one in its lane is active; ←/→ in a lane, ↑/↓ to the nearest span of the next lane with one, Enter opens the alert of the span (#793; pending or unknown: `onOpenRule(rule)`), Esc clears; a 2 px ring on the active span (`Highlight` in forced colours) |
| Note | said through `PressClaim.say` in the chart's own card, as its first line (`[data-alert-tip]`), so there is one card and it lies outside the plot and the time axis: on hover (a mark, a cue's box, else the span under the pointer ± 2 px) and on the active option while the timeline has the focus: "title · State · since 12:40 · 3 firing" ("12:22–12:31"; "already firing at 12:00"), "Press for the alert", "History incomplete" after a truncated read; a mark's, over the plot, too. Times on another day than the window's end have their date |
| Presses | by the frame's `PressClaim`, never a DOM target over the plot ([alerts](alerts.md#the-chart-layer-526-part-b)); `[data-over-alert]` on the frame gives the pointer |
| Bracket | `[data-alert-focus]`, 2 px in `accent`, round the alert that the board was opened for, from the marks' row to its lane |

**Cells (#856).** On a heatmap and a state timeline the whole plot is cells. What the table measures from the plot's bottom (the marks' row, lanes, cues, fold
label, bracket, listbox, the picker) is measured from `footOf`, 12 px lower (`markRowOf`); on the other kinds that is the plot's bottom. There are no lines and chips.
`hit` answers nothing down to the plot's bottom, for a finger too, so the lowest row's hover, press, selection and brush are the chart's; a finger has the marks' row, the
lanes and 19 px under them. The renderer says how much room it left (`FrameSummary.alertBand`): with 0, or before it has drawn with the alerts, there are no lanes, no marks and no tab stop.
`ChartFrame` puts the hovered time's pill and the card's foot under that band.

Placement is in layout effects through refs and data attributes (no React state per summary);
marks and cues are written as DOM nodes; each placement is a `performance.measure('alert-layer')`
(budget 2 ms for 4 lanes × 200 spans at a 3 840 px plot, `perf:alert-layer`, report-only).

### Event markers

On line, bars and heatmap (`engine/canvas2d/eventMark.ts`, [ADR-0023](../../designs/adr/0023-chart-event-markers.md),
#64 Part C). Stat ignores events. A frame without events draws exactly as before. An empty
heatmap (no timestamps or no bounds) draws no axes or cells but still draws and reports its events.

| Step    | Rule                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| ------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Band    | Once the last `setEvents` held at least one event, in view or not, the plot starts at `space.2 + EVENT_BAND` (`EVENT_BAND` = `LABEL_HEIGHT + space.1` = 18 px) and is shorter by it (`layoutPlot(…, eventBand)`), so a pan never moves the plot. `setEvents([])` gives today's layout                                                                                                                                                                                 |
| In view | Events with a finite `atMs` inside the drawn window (the preview's during a gesture), sorted by `(atMs, id)`, at `x = Math.round(xOf(atMs)) + 0.5` of the frame's time transform                                                                                                                                                                                                                                                                                      |
| Line    | Solid, 1 px (`border.hairline`), in `colours.event` (`text-muted`), from the plot's top to its bottom, one per event in view. Order: axes, series (paths, bars, cells), thresholds, **event lines**, value-label chips, **event labels**, overlay. Clipped to the plot when the value axis is pinned                                                                                                                                                                  |
| Text    | `${glyph} ${title}` with ◆ deploy, ⚙ config, ⚑ flag (`theme/glyphs.ts`, T02-008); a note is its title alone. `AXIS_FONT`, `colours.axisText`, `textBaseline: 'top'`, at `y = space.2`, through `fillText` only (T02-019)                                                                                                                                                                                                                                              |
| Groups  | In order, an event joins the current group while it is less than `size.target-min` (24 px) right of the group's first line, else it starts a group                                                                                                                                                                                                                                                                                                                    |
| Bounds  | The band is `[L, R] = [plot.x, plot.x + plot.width]`. Group i's anchor is `a_i = max(L, firstX_i − 4)`, its limit `a_{i+1} − 4` (the last's is `R`), and `lo_i` is the previous box's right `+ 4` (the first's is `L`). No box leaves `[L, R]` or comes within 4 px of another                                                                                                                                                                                        |
| Forms   | A single event's forms are the full label, `fitText` (the longest prefix of at least 2 code points with `…`, `engine/canvas2d/text.ts`) and the short form (the glyph, or the first code point with `…`). A group of two or more is a chip: `+N`, or `99+` past 99                                                                                                                                                                                                    |
| Place   | (a) Left-aligned at `a_i` with room `limit − a_i`: the full label, then `fitText`. (b) Else right-aligned at the limit with room `limit − lo_i`: every form. (c) Else the group merges into the previous placed group as a chip, which is placed again from (a); repeated as needed. (d) With no previous group, every group becomes one chip with limit `R`; if neither (a) nor (b) fits it, there is one box `{ x: L, width: R − L }` without text holding every id |
| Summary | One `EventLabelBox` per placed group: `box` (`y = space.2`, `LABEL_HEIGHT` tall, the drawn width), `x` (its first member's line), `ids` in `(atMs, id)` order, `text` (every member's full label joined by `; `) and `clipped` (anything but a whole single label). Every event in view is in exactly one box. The boxes are part of the summary, so a change emits `a11y` again                                                                                      |

`setEvents` with the same array does nothing. A change that gains or loses every event moves the
plot, so it clears the hover as any layout input does; other changes redraw the layer only. The
layer redraws on every camera preview, so the markers follow a pan or a zoom before its commit.

### The same rules on the engine (#68 Part C2c1)

The WASM engine's line frames draw the threshold lines and event lines by these rules
([engine](engine.md#thresholds-and-event-markers-part-c2c1)): the first 8 thresholds, the
`withThresholds` auto domain, the dashes as Canvas 2D strokes them (from `plot.x`, 5 on 4 off,
offset 0, cut at the plot's right edge), the event band once the frame holds an event, and one
`text-muted` column per event in view. Their labels wait for the engine's text mark (#69), so its
summary's `thresholdLabels` and `eventLabels` stay empty. One difference: on an auto axis an event
at the window's end (or rounding to it) is drawn in the plot's last column, where Canvas 2D strokes
it one column outside the plot (it clips only under a pinned axis, as the engine does then).

The parity fixture `engine/fixtures/layer.json` (`client/scripts/engine-fixtures-layer.ts`, part of
`npm run engine-fixtures`) runs `drawLayer` with a recording 2D context on the gallery's
`line-thresholds` and `line-events` and on cases with thresholds above, below and inside the data,
a NaN, 10 lines, a pinned axis, a line at the plot's top, no events, events out of view, NaN, at
both window ends (auto and pinned) and 30 s apart, at 1118×240 and 300×150 at DPR 1 and 2 (and
800×240 for the probe cases; the gallery pages also at 1155×240, DPR 1: the page's chart in the
1440 px e2e viewport, which `canvas2d parity` reads, #687). Each frame records the plot, the domain, the label band, the event
band, `layoutPlot` with it, every dashed stroke (its y, ends, pattern, offset, colour and dash runs)
and every event stroke (its x, colour and clip), and the summary's label boxes. The Rust tests
(`layer_parity`, `layout_event_band`) and the browser tests (`e2e:engine-layer`,
`canvas2d parity`) read it; `unit:engine-fixtures` keeps it fresh.

## Interaction (INT-033, IA-020 subset)

| Input                                                                     | Effect                                                                                                                                                                                                                                                                                       |
| ------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Pointer over the plot                                                     | Line: the crosshair snaps to the nearest sample of the first series; every series whose nearest sample is within half its own step is listed. Bars and heatmap: the bucket under the pointer. Heatmap pointer: the bucket row under the pointer (`≤ 0.5 s`, or `> 10 s` for the `+Inf` band) |
| Zoom and pan                                                              | The 2D camera, below                                                                                                                                                                                                                                                                         |
| Focus the crosshair slider, then `→` / `Home` or `←` / `End`              | The crosshair starts at the first or last sample (bucket). Then `←` `→` move by one, `PageUp` / `PageDown` by ten, `Home` / `End` to the ends; `Escape` or leaving the slider hides it. Ctrl, Meta and Alt combinations are left to the browser                                              |
| `↑` / `↓` on the slider                                                   | Selects the previous or next row of the tooltip; the slider's value text reads it                                                                                                                                                                                                            |
| A click on the plot (left, no modifier, < 4 px of travel, no camera move) | The engine emits `select` with the mark under it; `ChartFrame` calls `onInspect(target, 'pointer', slider)`, or `onEmptyClick()` when nothing is under it ([the Inspector](inspector.md))                                                                                                    |
| `Enter` or `Space` on the slider (keyboard crosshair)                     | `onInspect` with the slider's selected row, source `keyboard`                                                                                                                                                                                                                                |
| A stat tile with `onInspect`                                              | A transparent "Inspect <title>" button over the tile inspects its value                                                                                                                                                                                                                      |

`ChartFrame` takes two optional props from `useChartInspect` ([the Inspector](inspector.md)):
`onInspect(target, source, returnFocus)` and `onEmptyClick()`; without them a click selects
nothing, Enter is ignored and a stat has no inspect button. It reads the page selection
(`useSelection()`), passes it to the engine with `setSelection`, and mirrors its keys in
`data-selection-keys` (`''` for none). The engine draws the selection in the layer pass
(ADR-0025): unselected line series and bar segments at `opacity.dimmed` when the selection names one
of the frame's own series, a `focus` underlay under a selected line, a 2 px inner `focus` stroke on
a selected bar segment, a 2 px `focus` ring on a selected stat, and a `selection` band for an
interval on line and heatmap.

**The line rule, in both engines (#68 Part C2c2,
[ADR-0032](../../designs/adr/0032-selection-dims-as-one-layer.md)).** The unselected line series
are dimmed _together_: drawn at full alpha into one layer that is composited once at
`opacity.dimmed`, so a series' own overlaps and the crossings of two dimmed series are dimmed once,
not twice. Then, per selected series in shown order, its `focus` underlay 4 px wider and its line
(ADR-0025 decision 4). Canvas 2D keeps one scratch canvas per frame (from `createCanvas`, after
the layer canvas). For a line layer with a match: (1) under identity, the scratch is sized to the
layer's device px and cleared; (2) inside one `save`/`restore`, under the DPR transform and the
layer's own clip (pinned axis only), the unchanged `drawLineSeries` draws each unselected series
on it (strokes, dense-column spans and dots) at alpha 1; (3) on the layer, inside `save`/`restore`
under identity, one `drawImage(scratch, 0, 0)` at `dimmed`. The selected series follow on the layer
under the DPR transform at alpha 1. The scratch is released to 0×0 when the layer has no match,
when the frame is not a line chart or has no data, at a zero size and on `dispose`. Bars keep
their per-segment alpha (segments never overlap). The WASM engine draws the same layer as a
texture ([engine](engine.md#the-selection-highlight-part-c2c2)).

**Parity fixture.** `engine/fixtures/selection.json` (`client/scripts/engine-fixtures-layer.ts`,
part of `npm run engine-fixtures`) records TS `matchedKeys` over a frame's shown keys (inside,
beyond the 500 shown, foreign, non-hex, empty, and a key differing by case only), the
`drawSelectionBand` rect of `drawLayer`'s own call with its plot (inside, cut on either side,
outside on either side, `toMs` or `fromMs` null, `from = to`, DPR 1 and 2, a pinned axis), and the
crossing case's Canvas 2D series order as `[key, 'dimmed' | 'underlay' | 'line']`. The Rust
tests `selection_parity` and `selection_passes` read it; `unit:engine-fixtures` keeps it fresh.

**One rule set, two engines (#68 Part C2b).** The hover and click rules live in
`canvas2d/pick.ts` (`hoverAt`: the keyboard crosshair or the pointer's nearest sample, and
`hoverRows`; `nearestRow`, #583), `canvas2d/select.ts` (`pickItem`, line: the hover row nearest the
pointer's y, `nearestRow`) and
`data/frames.ts` (`seriesName`). The WASM engine's render worker uses a Rust port of the line
rules (`dash-scene::hover`: `hover_at`, `pick_item`, `series_name`, with `nearest_index`), with the
same arithmetic in the same order so every number is bit-equal. `npm run engine-fixtures`
writes `engine/fixtures/hover.json` from the TS functions (line-50 at every 6th sample, line-gaps,
line-1, two series of 15 s and 60 s steps, NaN samples, a manual axis; key indices 0, n − 1 and
n; 200 seeded pointers; names with quotes, backslashes, newlines, no `__name__` and keys that sort
differently by UTF-16 code unit than by code point), and `unit:hover-parity` checks the port
against it. Change the TS rule, rewrite the fixture, and the port must follow. The engine draws
the crosshair, dots and box band as `drawOverlay` does
([the engine](engine.md#hover-select-and-the-overlay-part-c2b)); the tooltip stays DOM for both.

The tooltip is a DOM readout card that never covers the plot. A pointer that rests where a
chart is being drawn gets it as the loading cover over the canvas goes (`pointerenter`). Without a cover, as on the metrics page, the
engine's frame remembers where the pointer came to and hovers it as soon as it is drawn (`FrameController.staged`). After a reload or a change of layout it
takes a move. Such a pointer doesn't hold a refresh: the chart waits only for one that has moved over it. In 3D the 2D pointer is
forgotten. The tooltip is a manual popover
(`popover="manual"`) in the top layer, so no panel, grid or dialog clips it, and it stays a DOM
descendant of its frame. `placeReadout` (`src/charts/readout.ts`, `unit` tests in
`readout.test.ts`) places it, in order:

1. above or below the plot, whichever is nearer the cursor and fits on screen, centred on the cursor;
   below, it leaves the time labels' band (26 px) free, so the hovered time stays readable;
2. right or left of the panel (the board panel `[data-panel]` around the frame, else the frame), only
   when neither fits.

The side it opens on is kept for the whole hover while it fits, so the card moves along one line and
never sweeps across the plot. Every position is clamped to the viewport with an 8 px gap. `useReadout` applies it with CSSOM
(`style.translate`, allowed by the CSP, T18-004) and sets `data-side` to the side chosen. The card
**glides** (`src/charts/glide.ts`, `unit:glide`): each display frame covers a fixed share of what is left, by
elapsed time (time constant 38 ms), so it moves at the pointer's speed at any refresh rate and lands on a
whole pixel. On a chart it follows the pointer itself between two hover answers (`track`), until a key or
a leave hands it back to the hover's anchor. While shown it only grows wider, so a shorter value does not
shift it. It fades in over `--motion-quick` (100 ms); under reduced motion it neither glides nor fades. Without popover support it falls back to an
absolute card in the frame. The same placement serves the bar chart's `MarkTooltip`, level with the
marked bar. The geomap's tooltip keeps its place beside the mark.

While the crosshair hovers a time chart, the hovered time also shows as a pill on the time axis
under the crosshair (`[data-hover-time]`, kept within the plot's width), gliding with the card. `ChartFrame`'s `onHover`
reports each hover and its end; `useHoveredValues` turns it into the legend's hovered values (the
board legend table, the compact legend and the Explore series table): the **Last** column shows the
value at the crosshair under a "Value at hh:mm" header (`[data-hovered-label]`), a series with no
sample there shows `—`, and the column reverts to Last when the hover ends. A board legend holds its height while the chart is hovered
(`useHeightLock`), since a rewrapped legend would resize the chart and so end its hover. The
height it holds is its resting one, kept by a `ResizeObserver` (border box) while nothing is
hovered: by the time the lock runs, the hovered render has already laid the legend out with the
"Value at" label, which can wrap a compact legend's chips to a second row. A heatmap's Explore table
keeps Last (its hover rows are buckets, not series).

The card shows the time and the rows sorted by value
(descending, then name; a line panel's tooltip sort can change that, [below](#tooltip-mode-and-sort-t27-016)),
20 at a time with "Rows a–b of n". With the pointer, the 20-row window
follows the pointer's height over the plot: the top of the plot shows rows 1–20, the bottom the last
20, so every series can be reached (mirrored for an ascending sort). With the keyboard, the window
is centred on the selected row.

## Hover emphasis and the legend (#535)

Owner request 2026-11-30, [T27-014](../../designs/technical/T27-time-series-style-axes-and-overlays.md#t27-014--hover-emphasis-linked-with-the-legend).
On a 2D line chart (board panels, Explore, the panel editor's preview) the series under the pointer
stands out, and its legend row with it.

- **The pick.** `canvas2d/pick.ts` `nearestLine` (`PICK_LINE_PX` = 8): of the shown series, the one
  whose drawn line passes nearest the pointer, measured to each segment between consecutive finite
  samples and to each finite sample, over the samples within 8 CSS px of the pointer in time and
  one either side; ties go to the earlier series. Away from every line there is none. `hoverAt`
  puts its key on the pointer's hover event as `lane` (the field the 3D hover already used); a
  keyboard hover has none. The engine's port is `dash-scene::hover::nearest_line`, the same
  arithmetic in the same order; `engine/fixtures/hover.json` records `lane` for its 200 seeded
  pointers and `unit:hover-parity` checks it.
- **The look.** The hovered series is stroked at 1.5× its width (`HOVER_WIDTH_SCALE`) at full alpha,
  over the other series, which are drawn onto the dim scratch at full alpha and composited once at
  60 % (`HOVER_DIMMED`), as a selection dims (ADR-0032), so crossing lines never add up. It lands in
  the same frame, with no motion. The area under the lines (ADR-0036) and the styled fills stay.
  The draw styles that replace the stroke (dashes, dots, bars) and a solid line's points are not
  emphasised, on either renderer. An active selection that dims wins: the hover then changes no
  pixel of the layer.
- **The host's series.** `ChartFrame.setEmphasis(key)` (optional on the frame API) emphasises a
  series from outside: the legend row under the pointer or holding focus, or the keyboard
  crosshair's selected row while the keyboard reads. The pointer's own line wins over it. Canvas 2D
  redraws its layer only when the emphasised series changes (`drawnEmphasis`), never per pointer
  move; the engine posts an `emphasis` message (`WasmFrame.setEmphasis`, unless equal to the last
  one) and draws it from its cached layer ([engine](engine.md#the-hover-emphasis-535)).
- **ChartFrame.** `emphasisKey` (`chartText.ts`) is the series the chart's own hover emphasises:
  the keyboard's selected row of the sorted rows, else the hover's `lane`. `onEmphasis` reports it
  (null when it goes); `emphasis` is the legend's row, sent to the frame unless the keyboard reads.
  The frame host carries the emphasised key as `data-emphasis`. The tooltip still lists every
  series at that time; the hovered row is marked (`data-hovered`, the row background and the name
  in `text` at semibold). The pointer's 20-row window still follows the pointer's height, which is
  where the hovered line is.
- **The legend.** `PanelFrame` and Explore's `ResultCard` hold the chart's key and the legend's
  key: `SeriesTable`'s `emphasisKey` (the chart's key, else the row under the pointer) highlights
  the row (`data-hovered`: the table row's hover background, the list and compact items with a
  hairline ring), and `onRowHover` reports a row's pointer and focus (`rowHover`, shared by the
  table, the list legend and the compact legend). Brush, zoom, the refresh glide and isolation
  are unchanged. Heatmap, bars and the other kinds have no emphasis.

## Tooltip mode and sort (T27-016)

#583, [T27-016](../../designs/technical/T27-time-series-style-axes-and-overlays.md#t27-016--tooltip-mode-and-sort).
A line panel's `vis.options.tooltip` ([board spec v32](../server/boards-api.md#line-tooltip-v32))
chooses what the crosshair tooltip's card shows and in which order. `withStyle`
(`boards/panelRun.ts`) resolves it over the default (`vis/tooltip.ts` `resolveTooltip`; absent =
`{ mode: 'all', sort: 'desc' }`, `TOOLTIP_DEFAULT`) onto the line `VisSpec` as `tooltip`, and
isolation keeps it. The PromQL page sets `single` on its lines, bars and heatmap
(`withOneInTooltip`, `explore/prom/several.ts`); every other chart reads the default (`tooltipOf`).

| Mode | 2D pointer | 2D keyboard | 3D (`lanes3d`) |
|---|---|---|---|
| `all` | every row in `sort` order; the 20-row window follows the pointer, mirrored for `asc` | the window around the selected row, in `sort` order | the lane row, the time, up to 5 near lanes in `sort` order, "+N more" |
| `single` | `singleRow` in the detail card (below): the hovered line's row (`lane`), else the `nearest` row; no stacked total, no row range; neither: no card | the same of the selected row | the same of the lane |
| `hidden` | no card | no card | no card |

- **One order.** `sortedRows(rows, sort)` (`chartText.ts`): `desc` by value descending, `asc`
  ascending (both with a missing value last and equal values by name), `none` the rows' draw order
  (the legend's). The card, the keyboard's ↑/↓ and Enter, the slider's value text
  (`crosshairText` reads `tooltipOf(spec)`), the emphasis (`emphasisKey`), the colour bar's caret
  and the 3D near lanes (`nearestLanes`) all use it, so the keyboard steps every series in the
  order the card shows. A pointer hover with a `lane` selects that row's index in the order.
- **No card.** `hasCard` decides; with none `useReadout` gets a null anchor (the popover closes and
  the card is `hidden`). The crosshair, the time pill, the emphasis and its legend link, the caret,
  `aria-valuetext`, ↑/↓ and Enter stay in every mode: `hidden` hides the card only, and the card is
  always `aria-hidden` (the value text is the accessible reading, INT-033).
- **`nearest`.** A 2D line pointer hover's row drawn nearest the pointer's y
  (`TimeHoverEvent.nearest`): of the rows with a finite drawn value (`drawn ?? value`, a stack's
  top), the smallest |y − pointer y|, a tie to the earlier row; a value the axis cannot place is
  never nearest. Canvas 2D measures each series on its own axis because its pick holds each axis
  group mapped onto the primary scale (`scaledFrame`); the engine's 2D pick (`PickSnap`) holds the
  second axis group as drawn (`second`: its chunk, axis, own values and source indices, absent when
  late) and merges both groups' rows in source order, the reference times being source series
  0's. `dash-scene::hover::nearest_row` is the port, and the click (`pickItem`, `pick_item`) picks
  the same row; `unit:hover-parity` checks both on `hover.json`'s H1–H5 (a tie, a stack, two axis
  groups, a right-axis series first).
- **The reach.** The hover's `nearest` is at most `NEAREST_PX` (40) from the pointer's y; a click still takes the
  nearest whatever the distance. Of stacked bars it is the segment under the pointer, else the one with the nearest
  edge (`segmentAt`, the click's too); of a heatmap its bucket. Both are Canvas 2D's alone.
- **The detail card** (`SeriesDetailCard`, `seriesDetail.ts`). The value large with its swatch, the time, a head, the
  labels, and the copy hint. The labels come from the frame's data, not from the row's name: `facts` holds, once per
  `FrameData`, each key's labels and the names whose values differ. Those come first (`pod`, `container`, `namespace`,
  `instance`, then by name), then the shared ones in `text-muted`; `id`, `image`, `name` and `uid` over 40 characters, or
  a path, last. Values lose their middle over 72 characters, those four over 40, and never their end, which may be all that tells two
  pods apart: they wrap, and where the card has no room for all rows, whole labels are left out (`fitLabels`). The values window
  (**C**) has the same order (`DetailLabel.key`), and so has a row of the metrics page's table (`shortNames`): order and cuts are `inOrder` and `shownValues` in `vis/labelOrder.ts`. No two different values of a label ever read the same: where the cut in the middle would make them so, the part that differs stays, of very long values the first place that does. The card keeps its first label even where there isn't room for all its rows. Below 700 px a row has its `brief`, the values of the fewest labels that tell all rows apart, without the labels' names. In a long
  first label of a row the last 8 letters are a part of their own that always shows (`RowName`). Boards name a series without a legend format by its whole label set, as before. The head is what stands round the label set in the row's name (the query's letter, `1d earlier`) and
  the metric when metrics differ or there is a letter; a legend's own name stays as it is.
- **Pairs.** `TooltipSpec.pairs` (key to key, both ways) names a line's own line of another time; its value is a row.
- **Same value.** `sameValue` counts the other unstacked lines with the same drawn value on the same axis.
- **The place and the size.** `placeBeside` (`readout.ts`, `near: 'window'`): right of the pointer and the crosshair, left of
  both when there is no room, narrower down to 220 px before it goes over or under the pointer and the dot
  (`TimeHoverEvent.pointY`, 32 px from the one and 12 from the other). `roomFor` says how large it may be there, and
  `fitLabels` hides the last labels until the card, as drawn, is no higher, and writes how many there are beyond those (14 at
  most). It works on the page between the card's drawing and its placing: a second render would come after it. A change of side is a cut.
  What follows the pointer glides with `FOLLOW_TAU_MS` (14), so it is in place about 50 ms after the pointer rests.
- **One dot.** `ChartFrame` calls `setOneDot(true)` in `single`: the crosshair has the dot of the hovered line, else of
  the nearest row, and from the keyboard of the host's emphasised series (`dotOf`; the engine's `Dots::one`). The same series
  stands out and is reported to the table (`emphasisKey` with the mode), so the card, the dot, the line and the row are of one.
  Of bars the row is lit; no segment is drawn otherwise.
- **Hovered values.** The legend's values (`useHoveredValues`) and the PromQL page's lit row are set in a transition:
  a long table renders after the card, and only for where the pointer is by then.
- **3D rows.** The engine's 3D hover takes the picked sample's time, and its rows are every drawn
  lane's (beyond the 2D cap and on a late axis group too, `rows_at_3d`), each at its sample nearest
  that time within half its own mean step, the picked lane's always; the keyboard's 3D hover keeps
  the 2D rows.
- **Not a layout input.** `ChartFrame` strips `tooltip` from the spec it sends the renderer
  (`withoutTooltip`), so a tooltip change keeps the engine spec's identity, the hover and a held
  follow.
- **The editor.** The Style section's last group, Tooltip: Mode (Single, All, Hidden) and Sort
  (None, Ascending, Descending), ARIA radio groups; `withTooltip` (`boards/styleEditor.ts`) stores
  only a non-default member and removes an empty tooltip; Reset removes it; presets never touch
  it.
- **Dev.** The 3D gallery takes `&tooltip=single|all|hidden` (every line page's mode) and
  `&rightFirst=1` (`line-multi`'s first series on a right axis with every second sample dropped,
  and a click selects its series) for `e2e:panel-tooltip`'s engine leg.

Gates: `unit:tooltip-options`, `unit:tooltip-single`, `unit:board-spec-style`, `unit:hover-parity`, `e2e:panel-tooltip`
(Chromium: the Canvas 2D board and the engine leg on lavapipe), `e2e:keyboard` (K8),
`golden:panel-style-editor`.

## Zoom and pan: the 2D camera (#93)

The Canvas 2D frame holds an orthographic 2D camera (T02 §4.6) as render-local state: a **view**,
the time window and the value range it draws. Every wheel, pinch, swipe or drag event changes the
view and redraws the frame from the data it already holds, with no request (T01-005). When the
gesture ends (300 ms with no wheel, or the pointer is released) the frame emits one `commit` event,
and `ChartFrame` applies it: the window becomes the Context window (one `setRange` push, so one
history entry and on a board every panel follows), and a value range becomes the chart's pin. The
code is in `src/engine/canvas2d/camera.ts` (the math), `input.ts` (input classification) and
`src/engine/controller/controller.ts` (the gesture state machine, `FrameController`).

**One controller for both engines** (#68 Part C2a2, [ADR-0030](../../designs/adr/0030-engine-camera-controller-on-main.md)).
`FrameController` was moved out of `Canvas2DFrame` unchanged: its state (the base window, the view,
the value view, the gesture, the held band, the right press, the zone, the pointer and the key
index), its listeners and every method of the gesture machine, with only these substitutions: the
frame's layer model became `Stage.model()` (`plot`, `valueDomain`, `labelW`, `pickCount`), a layer
redraw `Stage.redraw()`, a hover update `Stage.hover()`, the click's `select` `Stage.select(p)`, a
box-band redraw `Stage.boxChanged()`, and the bar chart's input the `BarHooks`. The Canvas 2D frame
is its stage over its last drawn layer; an engine frame's stage is the engine's last completed
presentation (`ControlledFrame`, [engine.md](engine.md#the-camera-controller-part-c2a2)). The #93
tests (`canvas2d/*.test.ts`, `test/cameraKit.ts`, `test/engineHarness.ts`) run unchanged against
the Canvas 2D frame; `e2e:engine-camera` runs the same cases against engine frames. Two additions
serve engine frames only: the **committed camera** (the window, value view and band of the last
external `setSpec` or `setTimeWindow`, or of the last emitted commit or fit) and `abortGesture()`,
which drops a running gesture when the stage is withdrawn and restores the committed camera, with no
`commit` or `brush`.

### Inputs (line, bars, heatmap; stat has none)

| Input (where)                                                                | Action                                                                                                                                             | Commit                                                            |
| ---------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------- |
| Plain wheel, no `Alt`/`⌘` (plot)                                             | Not consumed: the page or board scrolls; the frame emits `wheelHint` and shows "Hold Alt to zoom" ("Hold ⌘ to zoom" on Apple platforms)            | —                                                                 |
| `Alt`/`⌘`+wheel (plot)                                                       | Zoom time about the pointer                                                                                                                        | `{ window, gesture: 'wheel' }` after 300 ms idle                  |
| `Ctrl`+wheel with a whole-px `deltaY` (plot)                                 | Not consumed: the browser's page zoom (#324)                                                                                                       | —                                                                 |
| Pinch: `Ctrl`+wheel with a fractional `deltaY` (plot)                        | Zoom time about the pointer (pinch rate)                                                                                                           | As wheel                                                          |
| Safari `gesturestart` / `gesturechange` / `gestureend` (plot)                | Zoom time about the pointer by `lastScale / scale`; `Ctrl` wheels between start and end are ignored                                                | As wheel                                                          |
| `Alt`/`⌘`+`Shift`+wheel (plot)                                               | Zoom values about the pointer (line, bars); heatmap: consumed, no change                                                                           | `{ value, gesture: 'wheel' }`                                     |
| `Alt`/`⌘`+horizontal swipe, `                                                | deltaX                                                                                                                                             | >                                                                 | deltaY | ` (plot) | Pan time | `{ window, gesture: 'wheel' }` |
| Wheel anywhere else                                                          | Not consumed: the page scrolls                                                                                                                     | —                                                                 |
| Left or middle drag of 4 px or more (plot, x-axis band)                      | Pan time; the content follows the pointer                                                                                                          | `{ window, gesture: 'pan' }` (plot) or `'axis'` (band) on release |
| Left drag of 4 px or more (y-axis band; line, bars)                          | Pan values, from the auto domain when unpinned                                                                                                     | `{ value, gesture: 'axis' }` on release                           |
| Right drag, or `Alt`+left drag, of 4 px or more (plot)                       | Box zoom: on release the dragged span, both ends snapped to the brush unit (the smallest of 1 s … 1 d that is at least 4 px of time), at least 1 s; over bars of a known step at least 4 px wide, to the bars' edges, one whole bar at least, and no later than the window's end | `brush { gesture: 'drag' }`                                       |
| A press that moves less than 4 px                                            | Nothing (a click)                                                                                                                                  | —                                                                 |
| Double-click (plot)                                                          | Zoom out: twice the window, around its centre                                                                                                      | `brush { gesture: 'zoomOut' }`                                    |
| Double-click (y-axis band; line, bars)                                       | Value axis back to auto, when pinned                                                                                                               | `{ value: 'auto', gesture: 'fit' }`                               |
| Reset Y axis button                                                          | Value axis back to auto; focus moves to the crosshair slider                                                                                       | None (`ChartFrame` state)                                         |
| `Escape` on the slider, `pointercancel`, `lostpointercapture` during a press | Cancel: the view and value range are restored, no commit, no box                                                                                   | —                                                                 |
| Left press with `Ctrl` and not `⌘` (macOS secondary click)                   | Ignored                                                                                                                                            | —                                                                 |
| A finger's tap (plot)                                                        | Selects, as a click: taken from the browser's `click`, so a scroll or any other touch is the page's                                                | —                                                                 |

A time chart zooms only with `Alt`/`⌘` held or a pinch (owner decisions 2026-11-27 and 2026-11-28,
#324: `Ctrl`+wheel is the browser's page zoom on Linux and Windows; `hasZoomModifier` and
`timeWheelIntent` in `controller/input.ts`), so a plain wheel scrolls the page; the geomap keeps its own wheel
(`wheelIntent`). The pinch test (fractional `Ctrl`+wheel steps) only picks the pinch zoom rate; both
zoom time. Every consumed wheel and handled press
calls `preventDefault()` (no page scroll, browser zoom, text selection or middle-button
autoscroll); a wheel during a press is consumed and ignored.

| Constant (`input.ts`)                    | Value                                                                                               |
| ---------------------------------------- | --------------------------------------------------------------------------------------------------- |
| `WHEEL_IDLE_MS`                          | 300 ms: a wheel gesture commits after this long without a consumed wheel                            |
| `WHEEL_ZOOM_PER_PX`, `PINCH_ZOOM_PER_PX` | factor = exp(px · k), k = 0.002 (a 100 px notch zooms × 1.221) or 0.01 for a pinch                  |
| `WHEEL_LINE_PX`, `WHEEL_MAX_PX`          | `deltaMode` 1 is 16 px a line, `deltaMode` 2 is one plot height; \|px\| is clamped to 400 per event |
| `DRAG_MIN_PX`                            | 4 px (`size.chart-brush-min`)                                                                       |
| `PAGE_WHEEL_LATCH_MS`                    | 300 ms (the scroll latch)                                                                           |

The zoom hint (`charts/WheelHint.tsx`) is centred over the chart for `WHEEL_HINT_MS` (1.2 s), at
most once per `WHEEL_HINT_GAP_MS` (3 s) on the page; it fades with `--motion-standard` (no fade
under reduced motion), ignores the pointer and is `aria-hidden`. Its text goes to a polite live
region once per session.

Zones: the **plot** (edges included), the **x-axis band** below the plot within its x range, the
**y-axis band** left of the plot within its y range (line and bars only). The canvas carries the
zone under the pointer in `data-zone` and the press in progress in `data-gesture` (`pan`, `box`,
`axis-x`, `axis-y`); the cursors follow them (`grab`, `ew-resize`, `ns-resize`, `grabbing`,
`crosshair`).

### Wheel and page scroll

A plain wheel is never consumed (see above). An `Alt`/`⌘`+wheel over a plot is consumed unless the page saw an unconsumed wheel in the last 300 ms: then a
scroll already in progress keeps scrolling as it passes over a chart. This holds while the chart's
own wheel gesture is still pending too (zoom, scroll the page elsewhere, come back within 300 ms:
the page keeps scrolling, and the pending zoom commits as usual). One passive `wheel` listener
per page (`windowWheelLatch`, created with the first frame) records the `timeStamp` of every wheel
no listener prevented. A wheel over an axis band, a margin, the title, the Reset Y axis button or
outside charts is never consumed, so the page scrolls, and `Ctrl`+wheel outside plots zooms the page
as before.

### Context menu

On the plot, neither a right drag nor a right click opens the browser's menu: a right press in the
plot sets a flag that the next `contextmenu` consumes (`preventDefault`), and that a 0 ms timer
after the release, or the next press, clears. This covers both event orders (menu on press, menu
after release). A `contextmenu` with no right press in the plot (the menu key, `Shift+F10`, a right
click on an axis band or elsewhere) is not touched. The application has no context menu of its own.

### The gesture and its commit

| State | Meaning                                                                                                                                 |
| ----- | --------------------------------------------------------------------------------------------------------------------------------------- |
| idle  | The view is the base window (the last `setTimeWindow`, or the last committed view)                                                      |
| wheel | Entered by a consumed wheel, swipe or pinch; every further one re-arms the 300 ms timer; a handled press commits it at once             |
| press | Entered by a handled press; it moves the view once it has moved 4 px (box: horizontally); ends on release (commit or box), or on cancel |

The preview is f64 and is not rounded, except that time pans of a view narrower than the minimum
span move by whole ms (decided from the preview's own span). Each step records which axes it moved;
a commit carries only those axes:

- `window` is the whole-ms view (`Math.round` of both ends) when the gesture moved time and that
  differs from the base window; else `null`.
- `value` is the preview value range when the gesture moved values and that differs from the spec's
  `valueRange`; else `null`. Nothing is emitted when both are `null`.
- After a commit the frame adopts the whole-ms view as its base, so it never shows the old window
  while the URL catches up. A `setTimeWindow` during a gesture that has moved time changes only the
  base (the user's move wins); during one that has not, it is applied at once.

Limits: the time span stays between `max(1 s, ceil(plot width) ms)` and 3 650 days, inside
`0 … 9999-12-31T23:59:59.999Z`; the value span between `1e-9 · max(1, |anchor|)` and `1e300`, inside
`±1e300`. A zoom-in on a window already below the minimum changes nothing; a zoom-out goes to at
least the minimum. The point under the pointer stays under it while the width changes; the view is
shifted only when it would leave the bounds. Because the minimum is about 1 ms per CSS px, the one
rounding at the commit moves the time under the pointer by at most `0.5 · plot width / (span − 1)`
px, under 0.51 px on any width, and every window the camera emits is one the Context accepts.

### The band hold

The plot's `x` and `width` depend only on the canvas width, the kind and the value-label band, so
the frame holds the band from the first camera move: the plot does not move under the pointer
during the gesture, at its commit, or when the refetched data arrives (T02-021). Wider labels are
compacted or chipped (see Axes).

| Event                                                                                                                                                                                                                                                                                                                                                                                     | Band                                                                      |
| ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------- |
| A preview step                                                                                                                                                                                                                                                                                                                                                                            | Held at the width of the frame on screen                                  |
| Gesture end, commit, `setData`, `setSpec` with the same kind and unit and a set `valueRange`, the echoed `setTimeWindow` equal to the base window, any `setTimeWindow` during a gesture                                                                                                                                                                                                   | Kept                                                                      |
| A press that moved, then cancelled (`Escape`, `pointercancel`, `lostpointercapture`); `resize` to another size; `setSpec` with another kind or unit; `setSpec` whose `valueRange` goes from set to absent (Reset Y axis, the fit commit); an idle `setTimeWindow` to another window (picker, keys, Back, auto-refresh, another panel's commit); the pointer leaving the canvas while idle | Released: the next draw measures the labels again, and full labels return |

### The value-axis pin in `ChartFrame`

A `commit` with a value range stores a pin (`{ key: kind|unit, range }`) and the spec passed to the
engine gains `valueRange`. While pinned, a **Reset Y axis** button (accessible name
`Reset Y axis: <title>`) sits over the plot's top-left corner, placed through CSSOM. Pressing it, or
a `'auto'` commit, clears the pin. A kind or unit change clears it during render, so returning to
the old kind or unit starts unpinned. On a board, a panel whose window alone changed keeps its
previous result until the new one arrives (`usePanelRun`'s `placeholderData` with
`sameExceptWindow` over the key head, [Boards: panel runtime](boards.md#placeholder-and-loading)),
so a commit does not unmount the chart or drop its pin; a query, variable or language change still
shows `Loading`, and a visualisation change redraws the same result.

## Accessibility (T01-007)

- The canvas is `role="img"` with the summary label
  `<title>: <kind>, <n> series, <range>. Min <min>, max <max>, last <last>.` (heatmap: `<n> buckets`,
  values in the count unit). Line: min and max over every shown value, last = the highest last value.
  Bars: over the stacked totals, last = the last bucket's total. Heatmap: over all cell counts, last =
  the last column's total. Stat: the value.
- Line, bars and heatmap have a focusable `role="slider"` "Crosshair: <title>" over the plot
  (`aria-valuemin`/`max` = the window, `aria-valuenow` = the crosshair time, `aria-valuetext` =
  `<time>: <name> <value>, <i> of <n>` or "Use the arrow keys to read values"). Pointer input passes
  through it to the canvas.
- While the value axis is pinned, the summary label ends `Y axis fixed at <min> to <max>.` and the
  Reset Y axis button (at least 24 × 24 px) is in the tab order after the slider.
- With thresholds, the summary label ends `Thresholds: <state> <label>; ….` listing every threshold
  in spec order (drawn, stacked, truncated or off-axis). Each `clipped` label box (truncated, or the
  `+N` chip) gets a focusable target over the canvas (`[data-threshold-hit]`, `role="img"`, named by
  the full text), at least 24 × 24 px about the box's centre (T08-010), placed through CSSOM from
  the last summary, with a tooltip of the full text on hover and focus. Stat and heatmap have none.
- With event markers (ADR-0023), every event label box, clipped or not, gets a focusable target
  (`[data-event-hit]`, `role="img"`, `data-event-x` = the box's first line), at least 24 × 24 px
  about the box's centre and kept inside the frame, so a box without text at the plot edge stays
  reachable (T08-010). Its tooltip and accessible name list the box's events,
  `<kind> · <title> · <time>` (with `–<end>` for a ranged event; kinds "Deploy", "Config change",
  "Feature flag", "Note"), joined by `; `, in the frame's time zone (`eventText`). The summary
  label then ends `Events in view: <n>.`. A click on a marker does nothing yet (click-to-compare is
  INT-030).
- When more than 500 series arrive, a status notice says "Showing 500 of <n> series".
- A browser without a 2D canvas context shows "This browser cannot draw charts." instead.

## Histogram transforms (#208 Part 1)

The panel that draws them (Part 2) is [Histogram panel](histogram.md).

The transforms of the histogram panel over raw values live in `src/vis/transforms/`
([T21](../../designs/technical/T21-time-and-distribution-panels.md) T21-012 to T21-016). Nothing in
the app calls them yet: the panel, its Canvas 2D drawing, tooltip, meter popover, table and the
`bin` Inspector target come with #208 Part 2. They are pure and run in a per-panel worker.

| Module                | What it does                                                                                                                             |
| --------------------- | ---------------------------------------------------------------------------------------------------------------------------------------- |
| `histogram.ts`        | `histogram(input, source, o, q)`: the whole pipeline; hit regions, brush, selection reads, CDF/ECDF, meter, popover lines, summary facts |
| `bins.ts`             | `binEdges`, `scaleOf`, `binIndex`, `displayCollapsed` (T21-013), re-exported by `histogram.ts`                                           |
| `slice.ts`            | `Slicer`, `checkStep`, `yieldToMain`: 8 ms steps (`STEP_MS`) for scans on the main thread                                                |
| `histogram.worker.ts` | the worker: `onHistogramMessage`, `resultTransfer`                                                                                       |
| `histogramClient.ts`  | the main thread: `runHistogram`, `disposeHistogram`                                                                                      |

The frame types (`HistogramFrame`, `SourceGroup`, `HistogramGroup`, `HistogramCoverage`, `Labels`)
and `histogramFrameValid` are in `src/data/frames.ts`; `LINE_DASHES`, `OTHER_DASH` and the four
pattern constants in `src/engine/patterns.ts`; `SummaryFacts` in `src/engine/api.ts`. No seam
member uses them yet.

### Options

`HistogramOptions`: `binMode` `auto` | `count` | `width`, `binCount` (1…200), `binWidth` (value
units, or null), `scale` `linear` | `log`, `groupBy` (a label, or null), `groupMode` `stack` |
`overlay`, `cumulative` `none` | `cdf` | `ecdf`, and the panel `unit` (for the display guard).

### Pipeline

1. Any series with an `le` label → `{kind: 'buckets', leSeries}`: an interim notice ("Histogram
   buckets: choose Heatmap; …") until bucket histograms (#212); nothing is binned.
2. More than `MAX_HIST_SAMPLES` = 2 000 000 samples (NaN included) → `{kind: 'tooMany', samples}`.
3. Per key: ±∞ samples count as `infinite`; the rest merge (T22-003): range by timestamp, the max
   on a shared timestamp (each shared timestamp is one conflict); instant the latest finite sample,
   the max on a tie (one conflict only when the tie is at the latest timestamp).
   Each extra series of a key is a duplicate.
4. Source groups: no `groupBy` → one group "all values"; else the raw label value, "`<L>` absent"
   without it. A value equal to `other`, ending in ` (<digits>)` or equal to "`<L>` absent" is
   shown quoted; names still equal get ` (1)`, ` (2)`, … in key order. Name order is
   `Intl.Collator('en', {numeric: true})`, then code-unit order. `groupKey` is FNV-1a 64 over
   `${L}\u0000${v}` (absent: `${L}\u0001`).
5. The first exclusion that applies: outside the drawable domain (0, or 1e−290 ≤ |v| ≤ 1e290) →
   `outOfRange`; on `log`, ≤ 0 → `nonPositive`.
6. received 0 → `{kind: 'empty'}`; drawable 0 → `{kind: 'noneShown', sourceGroups}`.
7. Bins (below) over the pooled drawable values; counts per drawn group (`counts[g·k + i]`), a CSR
   of each series' counts per bin (`contrib`, by key), the sorted values per source group
   (`sorted`, for the exact ECDF) and type-7 quartiles.

**Drawn groups (T21-014).** Without `groupBy`: one group, `solid`, `LINE_DASHES[0]`, colour 0.
With it: the 7 largest source groups by drawable (ties by name), in name order, with
`CATEGORY_PATTERNS[j]`, `LINE_DASHES[j]` and `seriesColourIndex`; the rest are one group
`other (n)` (key `other`, `grid`, `OTHER_DASH`, colour index −1 = `category-other`), last. A source
group with no drawable value is not drawn (`drawnAs` −1).

### Bins (T21-013)

Edges are in value units, k + 1 finite and strictly increasing, 1 ≤ k ≤ 200, e₀ = min and e_k = max
exactly; [eᵢ, eᵢ₊₁), the last bin closed. Binning runs on v (linear) or log10 v (log), with every
span and width normalised by S = 10^`scaleOf(min, max)`. S and every nice width use the exact power
`Number('1e' + e)`, which is the same in every JS engine (`10 ** 290` is not); only log-axis edges
10^x and the terminal log rule use `10 ** x`.

| Mode      | Rule                                                                                                                                                                                          |
| --------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `count` c | c ≤ 200 evenly spaced edges                                                                                                                                                                   |
| `width` w | aligned to multiples of w; a width that is 0, subnormal or gives k > 200 widens to nice(span/200), then the next nice value (1, 2, 2.5, 5 × 10ᵉ) while k > 200; `widenedTo` is the width used |
| `auto`    | Freedman–Diaconis h = 2·IQR·n^(−1/3) (Sturges when IQR = 0), clamped to 5…200 bins, a nice width, then as `width`                                                                             |
| min = max | one bin of width nice(\|v\|·0.1) (1 at 0) around v                                                                                                                                            |

Anything else invalid (|q| > 2⁵², or still k > 200 after the widening steps) falls back to `count` 20. The guard then checks every edge is finite, increasing, positive on log and that adjacent
edges differ at `formatValue(e, unit, 17)`; if not, k is reduced to the largest that passes, down to
one bin [min, max] (`adjusted` = k; `collapsed` when its two edges still read the same). Finally, on
log, a bin whose log10 edges are equal becomes one decade centred on log10 min (`adjusted` 1).
`binLabels(edges, unit)` picks the least digits 3…17 at which every adjacent label differs; a
collapsed frame has one label "≈ " + `formatValue(e₀)`. `binRangeText` is "from – to".

### Hit regions and the value brush (T21-015)

`binLayout(f, scale, mode, width, height)` gives the edges in plot CSS px (`edgePx`: px[0] = 0, px[k]
= W exactly), the count maximum and each group's bar top and bottom. `binAtPx`: outside [0, W] →
−1, else the largest i with px[i] ≤ px, and W → the last bin. `hitTestBin`: stacked segments are
hit at least 4 px tall (grown upward), the column's top segment 3 px higher, top-down; overlaid
bars by the nearest top within 4 px, else the containing bar with the smallest count (ties: the
lower group). `brushBins(f, l, p₀, p₁)` selects the bins whose pixel extent overlaps [p₀, p₁] and
returns the raw edges `from`, `to`. `binSeries` (the keys of the series with a value in [from, to))
and `selectedCounts` (the selection's counts per group and bin, null when no key matches) scan the
CSR and call `checkStep` every 10 000 entries, so a long scan yields every 8 ms and an aborted one
rejects with an `AbortError`.

### Worker and lifecycle (T21-016, PRF-005)

`runHistogram(panelId, runId, input, source, o, q, signal)` keeps one worker per panel:

1. A pending run of the panel is rejected with an `AbortError` and its worker terminated — always
   first, so an early result also supersedes it.
2. `le` series, the sample cap and an empty input are answered on the main thread, without a
   worker.
3. Otherwise each series is copied in chunks of ≤ 25 000 samples (an empty series as one empty
   entry; later chunks carry `cont: true`). When a step reaches 8 ms after an entry, the batch is
   posted with its buffers transferred, and the run yields (`MessageChannel`). The last batch is
   posted with `last: true` and no yield.
4. The worker appends the entries per `runId` and, on the last, replies with the result, its
   frame buffers transferred. The reply of an older run, or to a terminated worker, is dropped; an
   error reply or a worker `error` rejects with an `Error` and terminates the worker; a result
   resolves the run and the worker stays for the next run.
5. Aborting `signal` terminates the worker and rejects with an `AbortError`;
   `disposeHistogram(panelId)` (on unmount, Part 2) does the same and forgets the panel.

Memory at the cap is about 64 MB in the worker. Tests replace the clock, the yield and the worker
with `setHistogramEnv` (`src/test/fakeHistogramWorker.ts`).

### Meter, popover and facts

`histogramMeterParts(c, unit)` lists, in order: `truncated`, `limited (N warnings)`, "k ≤ 0 not shown
(log)", "k infinite values not shown", "k values out of range not shown", "k duplicate series
combined; c conflicts (max kept)", "bin width widened to W (200-bin cap)", "bins adjusted to k
(number limits)"; none → `100 %`, and the panel hides the meter. `histogramCoverageText` joins them with " · ". Counts go through
`formatValue(n, none)` (2 000 000 → `2M`); the widened width through the panel unit.
`exclusionLines` gives the popover lines per source group ("B: 1 ≤ 0, 1 infinite", members of
`other (n)` as "B (in other (3)): …"), `noneShownText` the plot text of `noneShown`, and
`summaryFacts` "median <p50>; mode <bin> (<count> of <drawable>)" with the drawable extent.

### Fixtures

`src/vis/transforms/fixtures/histogram.json` holds the T21 §10 bin rows (H1–H4, H24–H26: values,
options, edges, counts, `widenedTo`, `adjusted`, `outOfRange`) and pixel rows (edge px, hits,
brushes), every number as its exact `String(x)`; interior edges, edges of the terminal log rule
(`terminalLog`) and brush endpoints compare at a relative 1e−12, other end edges exactly, and a
brush's `from`/`to` equal the frame's own edges exactly. The engine port (#209) runs the same file. Gates: `unit:dist-bins`,
`unit:summary-facts`, `unit:selection-draw`, `unit:hist-worker`, `unit:number-format`.

## Bar chart (ADR-0028)

The bar chart (`kind: 'barchart'`, #173 Part 2) draws the rows of a `categories` frame in data
order, one bar each. The panel computes the rows, the cap and the fit
([Categorical panels](panels.md#the-bar-charts-model-and-fit-173-part-2)); the engine never caps.
`engine/canvas2d/barchart.ts` lays the frame out with `barLayout` (the same function the fit uses)
and draws, in the layer pass:

- **Value axis:** horizontal, below the plot, ticks `valueTicks(lo, hi, plot width, 72, base)` with
  vertical hairlines and `formatValue` labels; vertical, in the 48 px band left of the plot, ticks
  `valueTicks(lo, hi, plot height, 14, base)`, compact labels shortened to the band, times as `formatValue` has them where all fit
  (`shortTexts`, as beside a colour bar). The auto
  domain is [min(0, drawn values, thresholds), max(0, …)], nice-rounded; a `valueRange` is used as
  it is (`valueAxis.manual` true).
- **Bars:** the category extent divided by the row count is the band; a bar is
  max(1, min(28, round(0.65 · band))) thick (about a 35 % gap), centred, from x(0) to x(v), both
  clamped to the domain, over a 1 px `chart-axis` baseline at 0. Its colour is the state colour
  when the row has a state, else `series-{1 + seriesColourIndex(row)}` (T22-004), drawn by
  `barFill.ts`: an alpha ramp from full at the value end to 70 % at the base, a 1 px lighter
  highlight on the value edge, from 6 px across a sheen (bright along one side, deep along the other)
  and a 3 px (`radius.tag`) radius on the value-end corners only; no pattern or shadow (T22-001). Under forced colours (`(forced-colors: active)`) the fill is plain.
  A non-finite value has no bar and the value label `no data`.
- **Text:** names and value labels are `BAR_FONT` (the UI sans, 12 px); names `text-muted`,
  shortened with a middle ellipsis, values `text` just past the bar end. The value-axis ticks keep
  the mono axis font.
- **Motion (`barMotion.ts`):** on the first paint and whenever the drawn keys or values change, the
  bars grow from the baseline over `motion.zoom-open` (400 ms) on `easing-spring`, the value labels
  riding the bar end and fading in. Hovering (or keyboard-focusing) a bar eases the others to 55 %
  over `motion.hover` (120 ms) on `easing-out`; a selection's `dimmed` takes precedence. The frame
  redraws its layer only while a motion runs. Under [reduced motion](visual-design.md#reduced-motion-and-the-motion-preference), and where
  `matchMedia` is missing, both land at once.
- **Time bars (`bars`):** a bucket at least 4 px wide leaves about 20 % of it as a gap (not at a
  plot edge that cuts it), shades each stacked column as one ramp (full at the stack top, 70 % at 0) and rounds the stack's top by 2 px; a narrower bucket is one flat fill at 85 % alpha. Under
  forced colours the fills are plain.
- **Names:** right-aligned in the name band (rotated −90° below the plot when vertical), the state
  glyph before the name in its state colour. Hidden names leave only the glyphs, in an 18 px
  column.
- **Value labels:** past the bar end, outside the bar, in the rooms the layout keeps, so the
  label of a bar clipped at the plot edge or of a negative bar shows whole.
- **Thresholds:** a dashed line in the state colour across the value axis; its glyph above the plot
  (horizontal) or right of it (vertical). Each glyph's box goes out in `thresholdLabels` with the
  text `glyph label` and `clipped: true`, so `ChartFrame` puts a focusable target with the full text
  over it.
- **Ghost** (`spec.ghost`, a finite `baseline`): after the bar, a 1 px dashed `text-muted`
  rectangle of the bar's thickness from 0 to the baseline.
- **Selection** (ADR-0025): with a relevant selection, the other bars, names and values at
  `dimmed`, and a focus ring inside each selected bar; no selection or a foreign one makes exactly
  the calls of no selection. Intervals and event markers are ignored.

Input ([ADR-0029](../../designs/adr/0029-bar-chart-keys-and-brush.md), #173 Part 3a): a bar chart
has no camera and no crosshair slider. `engine/canvas2d/barInput.ts` handles its pointer and the
keys of its key target, the mirror listbox:

- **Pointer:** `mark` when the band under the pointer changes (the band spans the name band and
  the plot across the category axis) and `null` once on leaving. A left press without a modifier
  released within 4 px (`DRAG_MIN_PX`) emits `pick` `{ keys: [key] or [], gesture: 'click',
source: 'pointer' }`. One that travels further brushes the bands from the press to the pointer,
  each clamped to the drawn rows: the overlay fills them with `selection` across the plot while
  dragging, and the release emits `pick` `{ keys (draw order), gesture: 'brush', source:
'pointer' }`. `pointercancel` and `lostpointercapture` end the press with no `pick`.
- **Keys** (f is the focus index, a the brush anchor, n the drawn rows): `focus` sets
  f = min(f ?? 0, n − 1) and emits a keyboard `mark`; the arrows move f by one (Right and Down
  forward), Home and End to the ends, each clamped and dropping a; with Shift, a is set to f first
  and each move also emits `pick` `{ the rows a…f in draw order, 'brush', 'keyboard' }`; Enter and
  Space emit `pick` `{ [key f], 'click', 'keyboard' }`; Escape drops a and is not prevented, so the
  Esc ladder clears the selection; `focusout` drops f and a and emits `mark` `null`. Keys with Ctrl,
  Meta or Alt are ignored and not prevented. With no rows nothing is emitted. New data drops a and,
  after the next layout, clamps f (null with no rows) and emits the keyboard `mark` again. While
  the listbox has focus, a layout with rows and no f (focus that came before the first layout, or
  rows that came back after none) sets f = 0 and marks it; and when the pointer leaves a bar or the
  chart, the keyboard `mark` of f returns, so the active option and the tooltip stay.
- **Focus mark:** in the overlay pass, a 2 px `focus` stroke around band f, from the name band's
  left edge to the plot's right edge (horizontal) or from the plot top to the name band's bottom
  (vertical). The focus mark and the brush band redraw the overlay only; the layer is kept.

Wheel, Safari gestures, double click and the context menu are ignored; `hover`, `brush`, `commit`
and `select` are never emitted.

`ChartFrame` renders `BarList`, the mirror listbox, before it creates the frame and passes it as
`keyTarget`. The listbox is visually hidden, one tab stop (`tabIndex 0`,
`aria-multiselectable`, `data-escape-ladder`, named `<title>: <n> bars`), with one option per drawn
bar in draw order (`<full name>: <value>`, then `, <state>` with thresholds; id `<listId>-<i>`).
Its `aria-activedescendant` names the option of a keyboard `mark` (absent for a pointer `mark`),
and an option is `aria-selected` while its key is in the page selection. `k more not shown` (the
rows the cap left out) is a hidden sibling `<listId>-more` that the listbox names with
`aria-describedby`. The canvas keeps `aria-describedby` = the listbox. While focus is inside a bar
frame, the frame draws a 2 px `focus` outline (T08-016). `ChartFrame` shows `MarkTooltip` outside
the panel, level with the marked bar (full name, value, `■ Failing` for a state, then the caller's `markLines`, or
`baseline <v>` with the ghost when there are none), passes `pick` to `onPick` with the listbox as
the element to return focus to, labels the canvas `<title>: <n> bars` (then the thresholds), and
shows no `Showing X of N series` notice: `CategoryChart`'s meter states the coverage. Under
`engine=wasm` the bar chart stays on Canvas 2D until the engine implements ADR-0028 and ADR-0029.

## State timeline (#170)

The `stateTimeline` kind (T21, ADR-0041): value mappings, Unknown coverage, runs and reduction
marks, the keyboard, the `segment` item and the `stateRun` Inspector target, drawn by Canvas 2D
until the engine port. See [State timeline](state-timeline.md).

## Table view and coverage meter

The kit table view and the coverage meter are documented with the categorical panels:
[`PanelTable`](panels.md#the-table-view-chartspaneltabletsx-t22-013) takes any `TableView`
(`{columns, rows: {key, drawn, cells}[]}`), or `null` rows with an `emptyText` status and Export
disabled, and a caller's `caption` and `closeLabel` (#216 Part 2a: the Board list's table);
[`CoverageMeter`](panels.md) has an optional `onNarrow` (absent: no Narrow) and `timeZone`.

## Limits

- At most 500 series per frame (the rest are dropped with the notice), at most one polyline point
  per CSS px per series (ADR-0014 §4, with the §4 note on extremes), one value axis and one time axis.
- Drawing is on the main thread (T01-003 interim exception) with a cached layer; there is no worker,
  GPU decimation or level of detail until #68.
- No legend inside the frame (board panels draw theirs in the DOM, [Boards](boards.md)), cursor sync,
  Δ vs baseline or keyboard brushing of time yet (the bar chart brushes its rows, ADR-0029). At
  most 8 threshold lines.
  Event markers are points on the time axis: a ranged event shows its end in the tooltip only (no
  region), and a click on a marker sets no comparison yet.
- Camera (#93): no inertia after a flick, no wheel zoom on an axis band (the page scrolls), no value
  zoom on heatmaps, no touch gestures, no keyboard value zoom, and no live following by other
  panels during a gesture (they follow at the commit). The band does not shrink after a 500 ms
  delay yet (T02-011's hysteresis arrives with the engine).

## The chart gallery

`/t/:tenant/dev/gallery` (development and stub builds only: the route is in the router only when
`import.meta.env.DEV` or `VITE_API_MODE` is not `http`, so `http` builds contain neither the route
nor its chunk; CI checks the `http` build's manifest). There is no navigation entry. The page draws
thirty-four charts: twenty-nine frames from seeded synthetic data for the current window (`src/dev/synth.ts`,
`src/dev/gallery.ts`, seed `GALLERY_SEED` = 20261120 plus the entry index; keys from a development
FNV-1a stand-in for `key_hash`, `src/dev/keyHash.ts`):

| Id                | Chart                                                                                                                                                                                                               |
| ----------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `line-1`          | Request rate, 1 series × 1 440 points (`rps`)                                                                                                                                                                       |
| `line-50`         | Request latency, 50 series × 1 440 points (ms)                                                                                                                                                                      |
| `line-gaps`       | Queue depth with gaps, 3 series (a NaN run, periodic NaNs, a lone point)                                                                                                                                            |
| `line-600`        | Pod memory, 600 series × 60 points (bytes; 500 shown)                                                                                                                                                               |
| `heatmap`         | Request latency distribution, 60 columns × 12 buckets (5 ms … 10 s, `+Inf`)                                                                                                                                         |
| `bars`            | Log volume by level, 5 levels × 60 buckets                                                                                                                                                                          |
| `stat`            | p99 latency, 2.84 s                                                                                                                                                                                                 |
| `line-thresholds` | Request latency with an SLO threshold, 3 series (s), watch at 250 ms and failing at 300 ms (#64 Part B)                                                                                                             |
| `stat-sparkline`  | p99 latency with a sparkline, 1 series × 120 points (ms)                                                                                                                                                            |
| `line-extreme`    | Values near the largest finite number, 1 series × 1 440 points mapped onto [−MAX, MAX] (#97)                                                                                                                        |
| `line-events`     | Request rate with deploy and change markers, 1 series × 1 440 points (`rps`): a deploy at 30 % of the window, and a config and a feature flag change 30 s apart at 70 %, gathered into a `+2` chip (#64 Part C)     |
| `line-bytes-rate` | Network receive rate, 1 series × 1 440 points in bytes per second (synthetic base 2.5 MiB/s, amplitude 0.8 MiB/s, both scaled by the series' seeded factor), on IEC ticks: `0 B/s`, `512 KiB/s`, `1 MiB/s` … (#290) |
| `stat-uptime`     | Uptime, 671 000 s → `7.77 d` (#290)                                                                                                                                                                                 |
| `line-area`       | Shaded series with a partial span and a gap (#282 Part 2b)                                                                                                                                                          |
| `line-area-manual` | Shaded series on a pinned axis [40, 80] (#282 Part 2b)                                                                                                                                                             |
| `line-fill`       | Latency with a hue fill, 2 series × 240 points (ms), `fillOpacity` 35 (#405)                                                                                                                                        |
| `line-stacked`    | Requests stacked, 4 series × 240 points (`rps`), the second only over 25–75 % of the window, the third with a NaN run at 40–50 %; opacity gradient 60 (#405)                                                       |
| `line-percent`    | Share of requests by code, 3 series 100 % stacked, flat fill 70 (#405)                                                                                                                                              |
| `line-breach`     | CPU (`percentunit`) filled and stroked in its threshold states: watch at 80 %, failing at 95 %, `scheme` 40 (#405)                                                                                                             |
| `line-styles`     | Latency dashed, 2 px, with every point, 2 series × 24 points (#406)                                                                                                                                                |
| `line-dots`       | Request baseline dotted, 2 px, 2 series × 240 points (#406)                                                                                                                                                         |
| `line-points`     | GC pauses as points, 3 series × 60 points (#406)                                                                                                                                                                    |
| `line-bars`       | Requests as stacked bars over time, 2 series × 30 points, opacity 85 (#406)                                                                                                                                         |
| `line-negative`   | Transmit drawn below zero, stacked, opacity gradient 30 (#406)                                                                                                                                                      |
| `line-step`       | Queue depth stepped (`stepAfter`) and filled 20, 2 series × 24 points (#407)                                                                                                                                       |
| `line-smooth`     | Latency smoothed with every point, 2 series × 30 points (ms) (#407)                                                                                                                                                 |
| `line-log`        | Request rates five decades apart (×1, ×100, ×10 000) on a log 10 axis; two zeros of the first counted as not shown (#408) |
| `line-two-axes`   | A request rate on the left axis and a p99 latency bound right, each axis in its first series' colour, both labelled (#408) |
| `line-mixed`      | A request rate in the panel's style, last week dashed and failed requests as bars, on the left; a p99 latency filled and smooth on the right (#565) |
| `line-missing`    | Consumer lag at 1 min: a 3 min NaN run bridged (`connect` below 5 min), a 12 min one kept, and 12 min without samples broken by `gapAboveMs` 5 min (#407)                                                         |
| `line-alerts`     | Checkout latency (s), 3 series × 240 points, with a board panel's alerts: a degraded tint over 20–35 % of the window, a failing one from 70 % to the edge, a watch range area over 0.8–1.4 s, three lanes reserved and the first series a problem series (#526 part B) |

and five bar charts (#173 Part 2, `src/dev/galleryBars.ts`), each a `barchartModel` in
`CategoryChart`, horizontal, its canvas `--size-chart` high with the meter line below:

| Id                    | Chart                                                                                                                                             |
| --------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------- |
| `barchart`            | `byVersion` (40, 7, 120, 3, 15): series colours, names and values                                                                                 |
| `barchart-thresholds` | `byVersion` and a `2.28` row of −20, watch at 30 and failing at 100: state colours and glyphs, two dashed lines, the `120` and `-20` labels whole |
| `barchart-dupes`      | {2.31, eu} 50, {2.31, us} 70, {2.30, eu} 20 by `version`: `2.31 · region="us"`, `2.31 · region="eu"`, `2.30`                                      |
| `barchart-subset`     | {2.31} 40 and {2.31, region="∅"} 60 by `version`: `2.31 · region="∅"` and `2.31 · region absent`                                                  |
| `barchart-cap`        | `many` (250 rows, only the 10 failing): the cap of ⌊206 / 14⌋ = 14 keeps the max, the min and the failing row                                     |

`?…&bench=categories` shows only `barchart-cap`, 600 px wide with a 2 800 px category extent, so
it draws 200 bars (`bench:frame-interim-categories`).

The same window always gives the same pixels; the gallery is the corpus of
`golden:interim-gallery`, `golden:greyscale` (the five bar charts with the canvas in greyscale) and
`bench:frame-interim-line` ([Build, test and CI](../development/build-and-ci.md)).
The minimum value band (#93) widened the band of the line, bars and heatmap charts, so their
baselines were re-baselined once under the `golden-update` label; stat is unchanged. The two #64 Part B
entries, `line-extreme` (#97) and `line-events` (#64 Part C) got their baselines from CI under the same label;
`line-bytes-rate` and `stat-uptime` (#290) got theirs in the pinned e2e container, as did the four
#405 pages (`line-fill`, `line-stacked`, `line-percent`, `line-breach`), which are also native
engine goldens (`dash-golden` `LAYER_PAGES`, from `layer.json`). They are not Rust parity fixtures:
`scripts/engine-fixtures.ts` selects `PARITY_LINE_IDS` (`line-1`, `line-50`, `line-gaps`,
`line-600`) and projects each summary to its parity fields, so `engine/fixtures/` is unchanged. The
script (and `scripts/threshold-draw-probe.ts`) load a CSS module as a class-name proxy, so
`StateEncoding` loads in Node.

## Replacing the engine (#68)

The WASM engine implements the same `ChartEngine` interface and is returned by
`defaultChartEngine()`; only `engine/index.ts` changes. Its line frames already run the camera
controller above (Part C2a2): zoom, pan, axis drags, the band hold and the commits behave as on
Canvas 2D; since Part C2b hover, the keyboard crosshair, the click's `select` and the box band do
too (the same rules, ported), and since Part C2c1 the threshold lines and the event lines with
the event band. It implements the threshold labels and the stat sparkline (ADR-0022), the event
labels (ADR-0023, as M9 glyphs), the selection and the `select` item (ADR-0025), and the bar chart (ADR-0028: the
`categories` data, `categoryExtent` and `barLayout` exactly, `mark`, `pick` and the drawing; and
ADR-0029: the mirror listbox as `keyTarget`, the keys, the brush, the focus mark and
`PickEvent.source`) before
it replaces `engine/index.ts`. The canvas is already created per frame
lifetime, so it can be transferred to the render worker, and `keyTarget` lets the adapter forward key
presses as the Canvas 2D engine does. Frames from the BFF arrive as Arrow (`FrameData` gains that
form in #68/#62).

## Design references

[ADR-0014](../../designs/adr/0014-typescript-react-web-client.md) §3, §4;
[ADR-0020](../../designs/adr/0020-chart-camera-commit-and-value-range.md) (`commit`, `valueRange`,
`valueAxis`); [ADR-0025](../../designs/adr/0025-chart-frame-selection.md) (`setSelection`,
`select`); [ADR-0022](../../designs/adr/0022-chart-thresholds-and-stat-sparkline.md)
(`thresholds`, `thresholdLabels`, the stat sparkline);
[ADR-0037](../../designs/adr/0037-stat-graph-mode-none.md) (the stat's `graphMode: 'none'`);
[ADR-0023](../../designs/adr/0023-chart-event-markers.md) (`setEvents`, `eventLabels`, the event
mark); [ADR-0028](../../designs/adr/0028-chart-seam-bar-chart.md) (the bar chart: `barchart`,
`categories`, `mark`, `pick`, `coverage`, the extent and the layout);
[ADR-0029](../../designs/adr/0029-bar-chart-keys-and-brush.md) (the bar chart's keys, brush, focus
mark and `PickEvent.source`);
[T22](../../designs/technical/T22-value-categorical-and-table-panels.md) (T22-001, T22-004,
T22-006, T22-008, T22-010, T22-013, §5.1);
[ADR-0007](../../designs/adr/0007-in-house-vis-engine.md);
[05 Visualisation catalogue](../../designs/product/05-visualisation-catalogue.md) (VIZ-001 library
clause, VIZ-010 gaps and stacking, VIZ-011 threshold lines and event markers, VIZ-022, VIZ-013, VIZ-067, VIZ-069, Table 5-1
Stat);
[08 Visual language](../../designs/product/08-visual-language.md) (VL-002 and Table 8-1a, VL-003,
VL-006, VL-012); [03 Interaction model](../../designs/product/03-interaction-model.md) (INT-001 and INT-002
for 2D charts, INT-007, INT-008 subset, INT-025, INT-031 subset, INT-033, and the §4.1 note of 2026-11-21);
[02 Information architecture](../../designs/product/02-information-architecture.md) (IA-020 subset);
[T01](../../designs/technical/T01-frontend-architecture.md) (T01-002, T01-003, T01-009, T01-010),
[T02](../../designs/technical/T02-vis-engine.md) (T02-003, T02-004, T02-005, T02-009, T02-011 as
amended, T02-021, §4.5, §4.6),
[T03](../../designs/technical/T03-browser-runtime.md) (T03-009, T03-013, T03-016 subset, §4.4),
[T05](../../designs/technical/T05-testing-and-performance.md) (T05-002),
[T21](../../designs/technical/T21-time-and-distribution-panels.md) (T21-012 to T21-016, §5, §10; #208 Part 1),
[T08](../../designs/technical/T08-dom-component-kit.md) (T08-010, T08-027),
[T18](../../designs/technical/T18-security.md) (T18-004).
