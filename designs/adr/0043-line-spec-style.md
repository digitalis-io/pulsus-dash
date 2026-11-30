# ADR-0043: The line `VisSpec` carries `style`; both engines draw fills and stacks from it; amends 0014 §3

| | |
|---|---|
| **Status** | Accepted (on merge of #405) |
| **Amends** | [ADR-0014](0014-typescript-react-web-client.md) §3 (the chart engine seam): optional members on the line spec and on a hover row. [ADR-0036](0036-line-spec-area.md) is unchanged: it is the `auto` fill |
| **Source** | Issue #405 (T27 I-1); [T27](../technical/T27-time-series-style-axes-and-overlays.md) §5, which names this ADR |
| **See** | [T27](../technical/T27-time-series-style-axes-and-overlays.md) T27-003, T27-004, T27-010, §6; [T05](../technical/T05-testing-and-performance.md) §7.1 (`unit:style-geometry`, `unit:board-spec-style`, `unit:engine-fixtures`, `golden:gallery`, `golden:interim-gallery`) |

## Context

T27 gives line panels a fill (opacity and gradient) and stacking (normal, percent, groups), drawn
the same by the GPU engine (ADR-0031) and by Canvas 2D (T27-010). The seam carries data and
validated specs only (ADR-0014 §3), and both engines must build the same geometry from the same
spec. A stacked tooltip shows each series' own value, while its dot and its click sit on the
stacked top.

## Decision

1. The line `VisSpec` gains, both optional (absent: the picture before):

   ```ts
   readonly style?: LineStyle;                      // T27 §5; this ADR's members: fill, stack
   readonly thresholdDirection?: 'above' | 'below'; // the `scheme` fill's steps; absent = above
   ```

   `LineStyle` is `{ fill: 'auto' | null | { opacity: 0–100, gradient: 'none' | 'opacity' | 'hue' |
   'scheme' }, stack: null | { mode: 'normal' | 'percent', group } }`. The issues of T27 I-2 to I-4
   add their members to it. `fill: 'auto'` is ADR-0036 (`area`); `null` draws no fill.
2. **Stacks are the engines' own work**, each in f64 on the CPU from the raw series: Canvas 2D in
   `vis/style.ts`, the engine in `dash-scene::style` in the render worker (cached per data and
   stack). The rule is T27-004; the two agree bit for bit on `engine/fixtures/style-stack.json`.
   The line, the summary, the auto domain and the range morph's target read the tops; a percent
   stack's value axis is in percent.
3. **The fill is CPU geometry**: per series, a band from its base (stacked) or the plot's floor to
   its line over the line's joins and its joins across the plot's edges, split where top and base
   cross, clipped to the plot rectangle, painted vertically (`none`, `opacity`, `hue` ±12° OKLCH,
   `scheme` per threshold step). Canvas 2D fills the polygons with a canvas gradient; the engine
   draws them as one triangle list (`MarkItem::Fill`) over the guides and under the strokes, with
   per-vertex colours, on T1 and T2 alike. The polygons agree bit for bit
   (`engine/fixtures/style-bands.json`).
4. `HoverRow` gains `drawn?: number`: where a row is drawn when that differs from `value` (a stacked
   series' top). `value` stays the series' own value; the tooltip adds a stacked total.
5. The application resolves the style from the panel's options (board spec v20) and sends `fill:
   null` under forced colours or reduced transparency, as ADR-0036 decision 5.

## Consequences

- No new method or event; `ChartFrame`, `FrameEvents` and `FrameInit` are unchanged.
- The engine adds one render pipeline and at most one draw per frame for a fill, no compute pass
  and no read-back; a stacked frame holds a second chunk (the tops) with the raw values beside it.
- The stacked bands stay in data space (times, tops, bases), so the 3D depth layers of T27 §4.3
  (#69, #410) can place each layer at its own z without restacking.
- One style per panel until field overrides (T28, #158) supply per-series styles; bars take the
  keys with bars on the engine.

## Alternatives considered

| Alternative | Why not |
|---|---|
| Stack on the main thread and send the tops as data | Two copies of every stacked frame on the seam, and the raw values would travel beside them; T27-010 puts the stack in each engine |
| Fill bands with a depth or stencil trick over the ADR-0036 area pass | Needs a depth-stencil attachment on WebGL2 (ADR-0036) and cannot draw a negative pile or a base |
| A fragment-shader band over the decimated instances | The base and top series decimate into different instance runs; pairing them needs a new compute pass |
