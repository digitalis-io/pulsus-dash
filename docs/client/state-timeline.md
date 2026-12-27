# State timeline

A state timeline draws one row per series and time across: each value as a health state or a
category, and missing data as Unknown (#170;
[T21](../../designs/technical/T21-time-and-distribution-panels.md) §4, §5,
[ADR-0041](../../designs/adr/0041-state-timeline-seam.md)). It is a `VisSpec` kind,
`stateTimeline`, on the chart seam, drawn by the interim Canvas 2D engine now. Boards save it
with board spec v18; Explore offers it too, and its auto-vis picks it for state-like results.

## Where the code is

| Path | What |
|---|---|
| `src/vis/valueMappings.ts` | The value mappings (T21-011): matching, the stored-to-seam conversion, the rules the board spec checks, the defaults and the import rule for no-data mappings. The one module #158's field configuration folds in. |
| `src/vis/transforms/stateRuns.ts` | `coverage`, `stateRuns`, `rowRuns`, `categoriesOf`, `reduceRow`, `hitTest`, `segmentOf`, `listsOf` and the reduction count and text (T21-003 to T21-005). Pure. |
| `src/vis/transforms/summaryFacts.ts` | The summary facts (T21-010). |
| `src/vis/transforms/stateTable.ts` | The table and CSV rows (one per part) and the legend entries. |
| `src/boards/vanished.ts` | The key memory of T21-008 (b): series a complete refresh no longer returned. |
| `src/engine/canvas2d/stateTimeline.ts` | The Canvas 2D layout, marks, labels, summary and pick. |
| `src/engine/canvas2d/stateInput.ts` | The keyboard: mark by mark, row by row, Enter and Escape. The focus holds a refresh and is kept by row and time, so it stays on the same mark in new data; it ends once its time is out of the window the refresh goes to, and goes neither to the gap that the held or gliding view has before its data nor to a mark that will be out of view. |
| `src/engine/canvas2d/patternTiles.ts` | The 6 × 6 px pattern tiles, shared with the geomap. |
| `src/charts/StateTimelineChart.tsx` | The chart in its cell: the frame, the legend, the info button, the pager, the meter and the table (Shift+T). |
| `src/charts/StateLegend.tsx`, `StateTooltip.tsx`, `stateText.ts`, `stateTarget.ts`, `useStateMembers.ts` | The legend, the readout, the slider's text, the Inspector target and the panel's member lists. |
| `src/inspector/stateModel.ts` | The `stateRun` target in the Inspector. |
| `src/pages/board/StateOptionsField.tsx` | The panel editor's options. |
| `src/dev/galleryStates.ts`, `StateGalleryPage.tsx` | The gallery at `/t/<tenant>/dev/states` (dev and stub builds). |

## Spec and data

`StateTimelineSpec` is `{kind, title, unit, mappings, showValues, rowHeight, perPage, page?, alerts?}`.
`page` is the pager's, not a board key. The data is a `series` frame; its optional `stepMs` is
the query step and the gap threshold (T21-004). Without it the frame uses the smallest step
between samples. `validateFrameData` accepts series and refuses a non-positive step.

Board panels plan the spec through `framePlan` and add the panel's options
(`withStateOptions` in `boards/panelRun.ts`); the data carries the range result's step.

## Value mappings

A mapping matches a value, a range (from ≤ v < to) or no data (`nan`: null, NaN and uncovered
time); the first match wins. Booleans arrive as 1 and 0. A `state` colour makes a **health value**
(a solid fill, the state glyph at the start of the run where it fits, see
[Glyphs only where they fit](#glyphs-only-where-they-fit)); a `series` colour, or no mapping, makes
a **category**. Categories are numbered once across the frame: series mappings first, in mapping
order, then unmapped values in order of first appearance. A category is told apart without colour
by its visible name: the value text on the run, the legend, the tooltip and the Inspector. The first
seven are assigned the patterns `backDiagonal`, `horizontal`, `vertical`, `dots`, `crossHatch`,
`checker` and `dashes` (never repeated), drawn on the runs and the legend swatches only under the
[Patterns on charts](charts.md#patterns-on-charts-opt-in) preference; the rest merge into "other
(n)" in `category-other` (with the `grid` pattern under the preference). A `nan` mapping only renames no data: its colour is
always Unknown, and the board spec refuses any other.

`importSpecialMapping` is the import rule (T21 §4.5, for #158): a null or NaN mapping keeps its
text, its colour becomes Unknown, and the report notes "no-data colour kept as Unknown"
(`api/fixtures/board-spec/import-null-mapping.json`).

## Coverage, runs and reductions

`coverage` splits the window into parts per series: each sample covers up to the next sample,
one step, or the window's end. Every other part is uncovered, Unknown, with the text of the
first `nan` mapping or "no data", drawn with the subtle hatch (always, whatever the preference). A trailing uncovered part shorter than a
step after a sample is not yet due and stays blank; a series with no samples is Unknown over the
whole window. A vanished series reads "no longer returned", whatever the `nan` mapping says.

A sample goes forward from its time, as a value read at that moment does. When the query's windows cover the step (`PanelRun.perStep`,
`perStep` in Explore) or the server applied a rate, `framePlan` moves the times back by the step instead (T21-004, #857). Else the last point, when it lies past the end of a window up to now, gets the time of that end
(`readBy`). `asOf` decides that from the page's range (`to` is `now`), and `ExploreResult.asOfMs`, then `FrameData.asOfMs`, keeps it for every plan of the answer. `newestAt` says whether that newest sample holds at the drawn window's end:
while the window the frame is set to (`FrameController.setToMs`) reaches `asOfMs`, so all through a refresh's glide and while the pointer holds it, and not after a pan or zoom away. The sample keeps its own time. It is a part of no length when its state differs from the one before. `reduceRow` makes the last run its own mark. The page marker (`pageWorst`)
counts what the rows draw (`worstIn`, one pass per series that stops at the window's end).

Adjacent parts with the same drawn text, colour and pattern merge into a run, whatever their raw
values: the run keeps its parts, `mixed`, `distinct` and `samples`. A run narrower than 6 CSS px
is short; consecutive short runs become one **reduction mark**, "n states", drawn as a neutral
half-height bar in the `reduced` token. The bar never takes a member's colour; watch, degraded and
failing members are drawn in theirs, each in its place. `overlays` places these and a newest run under 6 px (the widths are T21-003's); they are drawn after all of
the row's marks, and the pointer and a click ask them first. When one is wider than it lasted, `StateSummary.widened` puts "Short problems are drawn wider than they lasted" first on the meter line, which takes up to three lines and has all of it in its title, and in the ⓘ button's tooltip. The line takes its height from the rows, so it could push the row it is about to the next page and go with it. So once shown its room stays (the most it needed, for this size and query) until a page has every row and none needs it (#856). A
glyph is drawn only by the fit rule below. The meter line reads "k reduced
marks (n parts): hover or zoom to identify" while any is drawn.

## Drawing

Rows are 16 to 28 CSS px; a page holds at most `perPage` rows that fit. With linked alert rules (#856) the marks and lanes
have a band under the last row (`laneBandOf`, 18 to 33 px): the rows shrink first, and only at 16 px do up to three move to the next page. Where
`min(48, 16 × rows)` px wouldn't be left for them there is no band. Past 500 series the
frame draws the first 500, and the frame's notice reads "Showing 500 of N series". The label
column (at most 168 px, or 30 % of the frame) names each row, with the glyph of its worst alert
state; healthy rows are muted. A row's name is the one the line legend gives its series (T22-018):
its own name (a per-query legend name), else the panel's `vis.legendFormat` rendered
(`namedSeries` in `src/vis/legendFormat.ts`, applied in `StateTimelineChart`), else its full label
set. The table view and CSV use the same name. A run is a lit bar in its colour (`litRun`: lighter along
the top, deeper along the bottom, 4 px corners from 10 px wide). Healthy runs are quieter (86 %) and
without a glow, and a watch, degraded or failing run glows in its own colour, so alerts stand out; no-data
runs and forced colours are flat; the pager shows the worst state of any
other page that holds alerts. Value texts are drawn when they fit (`showValues`: `auto` needs a
14 px bar, `always` only room, `never` none), in whichever of the background or text colour
contrasts more with the fill, on a clean patch where a pattern lies.

The page selection dims the other rows to `dimmed`, rings the selected series' bar in `focus`
and draws the interval as a `selection` band. Event markers are drawn as on the other time kinds.
The camera is the shared time camera: Alt or Cmd + wheel zooms, a drag pans, a right drag brushes;
a range change and a refresh glide unless motion is reduced.

### Glyphs only where they fit

Owner decision 2026-11-30 (T21-003 as amended), in `src/engine/canvas2d/stateGlyphs.ts`:

| Case | Drawn |
|---|---|
| A health run at least `GLYPH_FIT` wide (the 11 px glyph and 4 px each side: 19 CSS px) on a bar at least `GLYPH_FIT_H` (15 px) tall | its glyph at its start, the value text after it |
| A narrower run | no glyph of its own: never squashed, clipped, overlapped or partial |
| Adjacent narrow run marks of one state whose visible span fits | one glyph, centred on the span, knocked out of the shared fill |
| A reduction mark | no glyph (it claims no state); it ends a span |
| Patterns preference on, or forced colours, and a narrow watch, degraded or failing run left without a glyph | a top-edge tick, knocked out of its fill, 1 device px wide, one per device px (the worst state there) |

No two glyphs touch: a wide run's glyph keeps 4 px inside its run and a centred glyph its span's
padding. On a wide range the rows are clean colour bars; glyphs appear as the view zooms in. The
glyph stays in the legend, the tooltip and the Inspector. The gallery entries `state-timeline-wide`
and `state-timeline-zoomed` (`/dev/states`) show both ends, in the goldens.

## Interaction

- **Hover:** the readout card lists the part at the pointer (its glyph, text and raw value,
  "(in other)" for a member of "other (n)"), "Shown as" when a reduction or another text is drawn,
  a reduction's first 8 members and "+k more", and the run's interval.
- **Click, or Enter or Space on the focused mark:** `select` with the `segment` item. The page
  writes the selection (the series and the run's interval) and opens the Inspector with the
  `stateRun` target: the value is the part, "Shown as" the drawn mark, suffixed "(reduced: n
  parts)" on a reduction, and the member lists resolve through the panel's `resolveMembers`.
  A click on empty plot clears the selection. Esc follows the Inspector's ladder.
- **Keys (the chart's slider focused):** ← and → move mark by mark (wide runs and reductions
  alike), ↑ and ↓ move to the same instant in the next row, Home and End go to a row's ends,
  Escape clears the focus. The slider's value text reads the focused part and what is shown.
- **Shift+T:** the table of every part (series, run, from, to, value, text, display text,
  state) with Export CSV. Shift+T again returns to the chart.

## Key memory

`VanishedKeys` remembers, per query context (the panel, the expanded query and the window span),
the keys and labels it has seen. Only a complete refresh (not truncated, no warnings) appends
the keys it no longer returned, with no samples and `vanished: true`; an incomplete one changes
nothing. The meter reads "N series no longer returned". The memory is in-page only.

## Summary facts

`FrameSummary.states` carries the rows, pages, reductions and vanished count, and
`FrameSummary.facts` the current state (the highest-ranked at the last covered instant on the
drawn page) and the latest transition into it. #160 turns the facts into screen-reader text.

## The GPU engine

The WASM engine draws only line charts today, so every state timeline frame goes to Canvas 2D
behind the `ChartFrame` seam (`engine/route.ts`). The engine port (T21 I-E, after #69) needs
these marks, and runs the same transforms and fixtures:

- instanced rectangles with a pattern id per instance (solid, the seven category patterns, grid
  and hatch) and per-instance alpha (M3);
- the neutral half-height reduction bar and the alert runs over it (M3);
- the state glyph atlas with a halo disc (M9);
- the axis, row label and value texts (M8);
- the selection band and the focus ring (M3, M1).

No seam change is needed for the port. A 3D form (rows of entities in depth, time across, state
as extruded segments, morphing from the 2D form) is planned with the engine's 3D model (#69, #94;
T21 §4.3 points the state timeline's 3D row to #404). The 2D seam types already carry what it
needs: the rows, the runs and their states.

## Gates

`unit:state-runs` (`stateRuns.test.ts`, `vanished.test.ts`, `valueMappings.test.ts`,
`Canvas2DEngine.state.test.ts`), `unit:summary-facts`, `unit:autovis-table` (row 9),
`unit:board-spec` (`v18-stateTimeline.json`, the `state-*` rows of `invalid.json`, Go and TS),
`unit:inspector-model` (`stateModel.test.ts`), `e2e:chart-select` and `e2e:table-csv`
(`e2e/state-timeline.spec.ts`), `golden:interim-gallery` and `golden:greyscale` (the state
entries of `e2e/golden-gallery.spec.ts`), and `bench:frame-interim-time-kinds`
(`e2e/perf-chart-redraw.spec.ts`, report only).
