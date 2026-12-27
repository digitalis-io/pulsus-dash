# ADR-0051: The chart engine seam carries stat tiles and the pie (`stats`, the stat modes, the tile grid, `pie`); amends 0014 §3

| | |
|---|---|
| **Status** | Accepted (decisions 1–7 on merge of #174, decision 8 on merge of #175, under the owner's standing authorisation for pipeline design changes) |
| **Amends** | [ADR-0014](0014-typescript-react-web-client.md) §3, the `ChartFrame` seam, after [ADR-0022](0022-chart-thresholds-and-stat-sparkline.md), [ADR-0028](0028-chart-seam-bar-chart.md) and [ADR-0037](0037-stat-graph-mode-none.md): one data member, the stat spec's modes, the tile grid every engine lays out, the stat's value axis in the summary, and the pie kind with its validation. ADR-0037 decision 3 is amended: a board stat now sets `graphMode` explicitly. The rest is unchanged |
| **Source** | Issues #174 (T22 I2: stat tiles, modes and the baseline delta) and #175 (T22 I3: pie and donut with the guard) |
| **See** | [T22](../technical/T22-value-categorical-and-table-panels.md) §4.1, §4.2, §4.3, §4.5, §5.1, §6.1 (T22-004, T22-006, T22-009, T22-012, T22-014, T22-023); [T29](../technical/T29-3d-forms-of-the-metrics-kinds.md) §4.2, T29-007 (the 3D forms); VIZ-038, VIZ-057, VIZ-067, VIZ-095, VIZ-102 |

## Context

The stat seam (ADR-0022, ADR-0037) draws one value from a scalar or the first series, with a
sparkline. T22 adds stat tiles: a grid of up to 64 reduced series, each named, coloured by its state
and with a delta against a baseline run, and the board options `colourMode`, `textMode`, `layout`,
`orientation` and `min`/`max`, which the board validated but no renderer honoured. The panel must
reduce, cap and evaluate thresholds (T22 §2), and the GPU engine (#69) must draw the same tiles in
the same places as the Canvas 2D fallback.

## Decision

1. **The data.** `FrameData` adds `{ kind: 'stats'; tiles: StatTile[]; coverage: Coverage }`, the
   drawn tiles in draw order and the panel's coverage (T22 §5.1). A `StatTile` is a `Mark` with
   `spark: { timestamps; values } | null`, its merged series (null for an instant or scalar
   answer). `validateFrameData` for `stat` accepts it with 1 to 64 tiles (`cap` otherwise), keys of
   16 lower-case hex digits that do not repeat (`key`), and well-formed sparklines (`length`,
   `order`). Scalars and series stay valid as before.
2. **The spec.** The stat `VisSpec` (`StatSpec`) gains optional members; absent means the drawing
   of ADR-0022 and ADR-0037:

   ```ts
   colourMode?: 'value' | 'background' | 'none';         // absent = background (value before 2026-12-25)
   textMode?: 'auto' | 'value' | 'valueAndName' | 'name'; // absent = auto
   orientation?: 'auto' | 'horizontal' | 'vertical';      // the grid; absent = auto
   valueRange?: ValueRange;                               // every sparkline's axis; absent = each its own
   baselineOffset?: '1h' | '1d' | '7d' | '28d';           // the tile readout's "<b> 1 d ago"
   ```

3. **The grid.** One tile fills the frame. Several are laid out by `statGrid(n, w, h,
   orientation)` (`engine/canvas2d/statLayout.ts`, shared by every engine and the DOM layer):
   ⌈√n⌉ columns (`auto`), one row (`horizontal`) or one column (`vertical`), in reading order, with
   whole-pixel edges and a `space-1` gap. `statTextMode(textMode, n)` gives the text: `auto` is the
   value alone for one tile and value and name in a grid; a grid always names its tiles (T22-004).
4. **The marks.** A tile with no state, name or baseline draws exactly the single stat of ADR-0022.
   With `colourMode: 'value'` a non-OK value is in its state's text colour (an OK value keeps the
   text colour: problems stand out, T22-023) and every sparkline keeps its series colour; with
   `background` the tile is the state colour at 20 % alpha; with `none` neither. Every non-OK tile
   draws its glyph before the value (VIZ-067). The delta (T22-012) is computed from the tile's value
   and baseline and the coverage's baseline completeness by one pure function
   (`vis/statDelta.ts`) in `text-muted`, never in a state colour. A selection dims the tiles it does
   not hold and rings the ones it does (T25-006).
5. **The summary.** A stat with a drawn sparkline reports its axis in `FrameSummary.valueAxis`
   (`manual` when `valueRange` is set; was null for stat). A `stats` frame reports `seriesTotal` =
   `coverage.total`, `seriesShown` = `coverage.drawn`, and its `coverage`.
6. **Interaction stays in the DOM.** The engine emits no new event for tiles: `ChartFrame` places a
   button over each tile from `statGrid`, one tab stop with arrows, Home and End in reading order
   (T22-010), whose click or Enter sends the Inspector a `mark` target of kind `stat` (T22-007,
   T25-002), and whose hover or focus shows the readout card.
7. **Every engine.** Stats draw on Canvas 2D in every engine mode until #69 adds the marks (M8 text,
   M1 sparkline, M3 tile fill, M9 glyphs) and the GPU engine draws `stats` frames with the same
   `statGrid`; the 3D form is T29's stat columns (#454).
8. **The pie (#175).** `VisKind` adds `pie`; its spec is
   `{ kind: 'pie'; title; unit; donut: boolean; labels: 'percent' | 'value' | 'name' | 'none';
   ghost; anomaly }` and its data the bar chart's `categories`. The panel has already run the
   T22-009 guard and merged the wedges thinner than 6 px into `other (n)` (key `other:pie`, its
   `members` listed, drawn last), so `validateFrameData` for `pie` gives, in order: `kind` unless
   `categories`; `cap` over 6 rows; the new `{ code: 'parts'; parts }` for negative or non-finite
   values; `key` for a malformed or repeated key (the aggregate's own key is allowed). Every engine
   lays the pie out with `pieLayout` (`engine/canvas2d/pieLayout.ts`): centred, radius half the
   smaller side less `space-2`, the drawn radius, hole and tilt by its style (T22 §4.2), wedges clockwise from 12 o'clock in
   draw order with `CATEGORY_PATTERNS[i]` (the aggregate `OTHER_PATTERN`), (only the chosen style `3d` is
   tilted, T22-001, T29-007). Interaction is a DOM layer as the stat's: hit paths from `pieLayout`, a
   mirror listbox (the one tab stop) and a legend; picks are the bar chart's `PickEvent`s, so
   `barAction` decides them (an aggregate inspects its members and filters nothing, T22-007).
   `LayerInput` gains `pattern(name)`, the engine's cached pattern tiles in `pattern-ink`. The
   OpenAPI `PlannedQuery` gains the optional `partition` (T22 §4.5). The GPU engine draws pies when
   #69 adds M5 wedges and M8 text; the 3D form is T29-007's comparison rings (#456).

## Consequences

- `ChartFrame`, `FrameEvents` and `FrameInit` gain nothing; the tiles' DOM layer reads the frame's
  plot size from the summary.
- A board stat's spec sets `colourMode`, `textMode`, `graphMode` and `orientation` explicitly (T22
  `unit:stat-defaults`); the drawing of a default stat is unchanged (`golden:interim-gallery`
  `stat-sparkline`).
- No dependency or bundle change.

## Alternatives considered

| Alternative | Why not |
|---|---|
| One `ChartFrame` per tile | 64 canvases and frames per panel; the GPU engine draws one scene per panel |
| Tile hits as engine events (`mark`, `pick`) | The tiles are fixed rectangles the DOM can cover exactly; buttons give keys, focus and names for free |
| State colour on every OK value | A grid of green numbers hides the one that is failing (VIZ-102) |
| Pie hits as engine events | A wedge is a fixed path the DOM can cover exactly; the time camera under it stays untouched |
