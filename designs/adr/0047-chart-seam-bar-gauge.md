# ADR-0047: The chart engine seam carries the bar gauge (`bargauge`, 2 000 `categories` rows, row scroll, `setFocusMark`); amends 0014 §3

| | |
|---|---|
| **Status** | Accepted (2026-11-29, on merge of #415, under the owner's standing authorisation for pipeline design changes) |
| **Amends** | [ADR-0014](0014-typescript-react-web-client.md) §3, the `ChartFrame` seam, after [ADR-0028](0028-chart-seam-bar-chart.md) and [ADR-0029](0029-bar-chart-keys-and-brush.md): one vis kind, a larger row cap for it, its wheel, and `setFocusMark` on one more kind ([ADR-0027](0027-geomap-frame-seam.md) defined it for the geomap). The rest of ADR-0014 is unchanged |
| **Source** | Issue #415 (T22 B3: the bar gauge panel) |
| **See** | [T22](../technical/T22-value-categorical-and-table-panels.md) §4.7.6, §4.7.7 (T22-021 to T22-023, T22-028 to T22-030); [T28](../technical/T28-field-configuration-and-import.md) (units, thresholds); VIZ-101, VIZ-102 |

## Context

T22 draws the bar gauge from the same reduced rows as the bar chart: the panel reduces, sorts,
caps and evaluates thresholds, and the engine draws the drawn rows in data order. Unlike the bar
chart, every row shares one scale that the panel resolves (T22-028), the rows have three fill modes
(T22-030), and up to 2 000 rows are virtualised and scroll on the engine's camera (T22-029). The
issue chip (T22-023) must focus a row that may be scrolled away. The seam (ADR-0028) caps
`categories` at 200 rows, ignores a bar chart's wheel, and has no call that moves a bar chart's
keyboard focus.

The bar gauge's GPU marks (M3 fills, tracks, LCD segments and ticks; M8 names and values; M9 glyphs)
come from #69, which is not merged. T22-021 lets a kind draw on Canvas 2D until its engine marks
land; the kind joins `ENGINE_KINDS` in the issue that adds them.

## Decision

1. **The kind.** `VisKind` adds `bargauge`. The spec:

   ```ts
   export interface BargaugeSpec {
     kind: 'bargauge'; title: string; unit: Unit;
     orientation: 'horizontal' | 'vertical';
     mode: 'basic' | 'gradient' | 'lcd';
     track: boolean;                   // the headroom up to max, in surface-2
     scale: ValueRange;                // the shared scale, resolved by the panel; finite, min < max
     thresholds?: ThresholdLine[];     // the steps: ticks, the gradient's stops, the LCD's states
     direction?: 'above' | 'below';    // absent = above
     names?: 'hidden';                 // set by the fit, or by the layout without room
     density?: 'compact';              // 20 px rows instead of 24
   }
   ```

   Its data is the bar chart's `categories` (the drawn rows in draw order, and the coverage).
2. **Validation.** For `bargauge`, `validateFrameData` returns `kind` unless the data is
   `categories`; `{ code: 'cap'; count; max: 2000 }` over 2 000 rows (`MAX_GAUGE_ROWS`); `key` as
   for the bar chart. The panel caps (`capMarks`, T22-006); the engine never does.
3. **One layout, in every engine.** `gaugeCap(spec, cssW)` is 2 000 horizontally and
   ⌊(cssW − 2 · space.2) / 24⌋ columns vertically; `gaugeLayout(spec, rows, cssW, cssH, measure)`
   gives the row or column pitch (24–32 px rows, 20 in compact; 24–64 px columns), the track span,
   the name column (≤ 40 % of the width, middle-fitted with `distinctLabels`), the glyph slot, the
   value column (its width from the mono advance, so every caller gets the same number) and, for
   rows, the scroll range. The panel's fit and every engine call it.
4. **Drawing.** Per T22-030: `basic` fills in the row's state colour, else its series colour;
   `gradient` ramps through the steps' colours along the whole track, else the series colour from
   70 % to full alpha; `lcd` draws 4 px segments with 2 px gaps, each lit one in the state of its
   own centre on the scale (`lcdStates`), each unlit one as track. Each step is a 1 px tick across
   the track. A non-OK row draws its glyph before its value. Forced colours draw flat fills, the
   glyphs, and a `CanvasText` outline on the track. The selection dims per ADR-0025; the grow-in
   and hover emphasis are the bar chart's.
5. **Rows scroll on the engine.** A horizontal gauge whose rows overflow scrolls them inside the
   frame: a plain wheel (no Ctrl or Meta) scrolls by its delta (lines as rows, pages as the
   viewport) and is kept by the frame (`preventDefault`); a wheel that cannot move (rows that fit,
   or an end) is the page's. Only the rows in view are drawn. A scrollbar thumb shows the position.
6. **Input.** The bar gauge's pointer, keys and brush are the bar chart's (ADR-0028 §4, ADR-0029):
   `mark`, `pick`, the mirror listbox as the key target, the Shift brush, Enter and Space. Its
   bands are in content coordinates; `mark` reports the view position, and a keyboard move scrolls
   its row into view before `mark` goes out. `FrameEvents` and `PickEvent` are unchanged.
7. **`setFocusMark(key)` on a bar gauge** makes the row of `key` the keyboard focus and scrolls it
   into view; with the key target focused it also emits the keyboard `mark`. Before the first draw,
   the key is held and applied after it. On other kinds than the geomap and the bar gauge it stays a
   no-op.
8. **Summary.** As a bar chart's (ADR-0028 §5) with `kind: 'bargauge'`, the plot being the tracks'
   area, `valueAxis` `{ scale.min, scale.max, manual: false }`, `namesHidden` when no name is drawn
   and no `valuesHidden`.
9. **Every engine implements (1)–(8) before `bargauge` joins `ENGINE_KINDS`** (T22-021). Until #69
   lands M3, M8 and M9, the routing frame sends a bar gauge to Canvas 2D, also under `engine=wasm`;
   `golden:gallery` and `golden:interim-gallery` draw its pages on Canvas 2D.

## Consequences

- The seam gains one kind and one issue bound; existing kinds draw and report exactly as before.
- `BarPick` (the Canvas 2D pick model of the bar chart) gains `scroll` and `gauge` (null for a bar
  chart); `BarHooks` gains an optional `wheel`. `BarContext.model` reads only the rows, the label
  and the unit, so `barAction` serves both kinds; the Inspector's `mark` target stays `barchart`
  (Explore has no bar gauge).
- The engine work in #69 (M3, M8, M9) and the 3D form (#420: an M11 box per row on a ⌈√n⌉ grid
  with a translucent track box) build on this spec and layout.
- There is no dependency or bundle change beyond the new modules.

## Alternatives considered

| Alternative | Why not |
|---|---|
| A DOM list of 2 000 rows | T22-021: every metrics kind draws through the seam; a DOM list is neither the engine's nor morphs to 3D |
| The engine resolves the scale | T22-028 resolves it over every pre-cap row and the steps; the engine sees only the drawn rows |
| A new `focusRow` call on the seam | `setFocusMark` already means "this mark is the focus"; the bar gauge reuses it with the same null rule |
| Raising `MAX_CATEGORIES` for every kind | The bar chart's 200-bar cap is its legibility bound (T22-006); only the virtualised gauge holds more |
