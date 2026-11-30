# ADR-0057: The chart seam carries the gauge and the bullet (`gauge`, `bullet` over `stats`, the shared tile layout, Canvas 2D until an arc mark); amends 0014 §3

| | |
|---|---|
| **Status** | Accepted (on merge of #431, under the owner's standing authorisation for pipeline design changes) |
| **Amends** | [ADR-0014](0014-typescript-react-web-client.md) §3, the `ChartFrame` seam, after [ADR-0051](0051-chart-seam-stat-tiles.md) (the stat's tiles) and [ADR-0047](0047-chart-seam-bar-gauge.md) (the bar gauge): two kinds over the stat's tile data, their layout shared by every engine and the DOM, and their interaction in the DOM. The rest is unchanged |
| **Source** | Issues #430 (T22 D1: the plans, auto-vis row 7 and the gauge version) and #431 (T22 D2: the panels) |
| **See** | [T22](../technical/T22-value-categorical-and-table-panels.md) §4.8 (T22-021, T22-023, T22-031 to T22-034); [T29](../technical/T29-3d-forms-of-the-metrics-kinds.md); VIZ-039, VIZ-096, VIZ-097, VIZ-102 |

## Context

T22 §4.8 adds two value kinds over the stat's tiles: the **gauge**, a 240° arc kept for parity and
imports, and the **bullet**, the default for a value against a threshold or a target (VIZ-039).
Both read the stat's reduced, named, capped tiles and its baseline run (T22-012), and both must
make problems stand out (T22-023). The GPU engine has no arc mark yet (#69 Part 6), so the gauge
cannot be drawn there; the bullet's bars could be, but a kind joins `ENGINE_KINDS` only when every
mark it draws is the engine's (T22-021).

## Decision

1. **The kinds.** `VisKind` adds `gauge` and `bullet`. Their data is the stat's
   `{ kind: 'stats'; tiles; coverage }` (ADR-0051), 0 to 64 tiles: none draws an empty frame, more
   is `cap`, and the tiles' keys and sparklines are validated as the stat's.
2. **The specs.** Both carry what the panel's plan (`vis/gauge.ts`) resolved, so no engine reduces,
   scales or evaluates thresholds:

   ```ts
   interface GaugeRange { from: number; to: number; state: 'ok' | ThresholdState }
   // shared: title, unit, scale: ValueRange, ranges: GaugeRange[], thresholds?, direction?,
   //         baselineOffset?
   GaugeSpec  = { kind: 'gauge';  bands: boolean; … }
   BulletSpec = { kind: 'bullet'; orientation: 'horizontal' | 'vertical'; target: number | null; … }
   ```

   `ranges` are the threshold bands over the scale (`gaugeBands`); an engine finds a tile's band
   with `bandAt` and its alpha with `bandAlpha` (`engine/canvas2d/gaugeTiles.ts`).
3. **The layout.** `gaugeTileRects(spec, n, w, h)` places the tiles for every engine and the DOM:
   gauges on the stat's ⌈√n⌉ grid (`statGrid`), bullets one per row (horizontal) or column
   (vertical), wrapping into more lanes so each stays at least 24 px thick. `arcGeometry` gives a
   gauge tile's arc (12 % of its smaller side, at least 6 px, with room for the 4 px band ring);
   below 64 × 64 px it is null, and the tile keeps its value and glyph (`Arc hidden: tile too small`
   under the frame).
4. **The marks.** As T22-032 and T22-033 say. The bullet's measure goes through the shared bar fill
   (`barFill.ts`, the sheen of #476). Colours come only from `StateEncoding` and the theme tokens;
   the gauge's OK band ring is the raised surface (`surface-hover`, the token set has no
   `surface-3`) and `text-secondary` is `text-muted`. A selection dims the other tiles and rings its
   own (T25-006).
5. **Interaction stays in the DOM.** As the stat's (ADR-0051 decision 6): a button over each tile
   from `gaugeTileRects`, one tab stop, arrows, Home and End; a click, Enter or Space inspects a
   `mark` target of kind `gauge` or `bullet` that adds `target` and `scale`; Shift+arrows brush tiles
   from the focused one into the page selection; Esc clears it. The group's description says the
   values are reduced over the window, as no crosshair applies. Shift+T swaps the tiles for the
   table view (`name, value, target, min, max, state, baseline, delta, drawn`).
6. **Every engine.** Both kinds draw on Canvas 2D in every engine mode, and neither joins
   `ENGINE_KINDS`, until #69 adds the marks: M5 (the track, value arc and band ring), M3 (the
   bullet's ranges, measure and target), M1 (ticks and the bullet's axis), M8 (text) and M9
   (glyphs). The GPU engine then draws the same `FrameData` with the same layout functions, and
   `golden:gallery` holds T1 = T2 = Canvas 2D. The 3D forms are T22 §4.8.1's (#432).

## Consequences

- `ChartFrame` gains `onBrushKeys`, the tiles' brush; `FrameEvents` and `FrameInit` gain nothing.
- `InspectTarget` (the `mark` target) gains the optional `target` and `scale`.
- The panel editor offers both kinds; Explore draws neither (its auto vis never picks a bullet: it
  stores no threshold or target) and opens their query on Auto.
- No dependency or bundle change.

## Alternatives considered

| Alternative | Why not |
|---|---|
| The gauge as a new `stats` mode of the stat spec | The kinds differ in marks, layout and options; one spec with mode switches would make every engine branch on them |
| The bullet as a bar gauge row | A bar gauge has no target, baseline or tile focus, and its rows are `categories`, not the stat's tiles with their baseline run |
| Tile hits as engine events | The tiles are fixed rectangles the DOM covers exactly, as the stat's |
