# ADR-0043: The histogram on the seam: a `histogram` spec and frame, `bin` and `xRange` items, the band in the spec

| | |
|---|---|
| **Status** | Accepted (on merge of #208) |
| **Amends** | [ADR-0014](0014-typescript-react-web-client.md) §3 (the seam gains a kind, a frame and two hover items) |
| **Source** | Issue #208 (T21 part 2a, I-F-b) |
| **See** | [T21](../technical/T21-time-and-distribution-panels.md) §5, T21-012 to T21-016; [T25](../technical/T25-inspector-and-pivots.md) T25-011; [ADR-0025](0025-chart-frame-selection.md), [ADR-0028](0028-chart-seam-bar-chart.md) |

## Context

T21 §5 adopts the histogram's seam types: `VisKind` `histogram`, `HistogramSpec`, the
`HistogramFrame` data, the `bin` hover item, a nullable `HoverEvent.tMs`, an `XRangeEvent` and a
new `ChartFrame.setXRange`. A new frame method and a new event key would change the routing frame,
the controlled frame and the WASM frame, which the engine's text, axes and 3D work (#69) is
changing at the same time; and every chart is to move to the engine later without another seam
change (owner decision D16).

## Decision

1. `VisKind` gains `histogram`; `VisSpec` gains `HistogramSpec` as T21 §5 gives it, plus
   `xRange?: { from, to } | null`: the value brush's band, raw bin edges. The band is part of the
   spec, which the routing frames already forward, in place of `ChartFrame.setXRange`.
2. `FrameData` gains `{ kind: 'histogram'; histogram: HistogramFrame }`, validated by
   `histogramFrameValid` (`FrameDataIssue` `{ code: 'bins' }`).
3. `HoverItem` gains `bin` (T21 §5) and `xRange` `{ first, last, from, to }`. The value brush is a
   `select` whose item is an `xRange` (`XRangeEvent`), in place of a new event key. A histogram's
   hover is a `BinHoverEvent`: `tMs` null, no rows, the `bin` item.
4. `FrameSummary` gains `histogram` (bins, groups, the edge labels drawn, the cumulative axis, the
   band and whether a selection dims, the isolated-tail bins) and `facts` (T21-015); its
   `valueAxis` is the count axis.
5. `BinInspectorTarget` adds to T21 §5: `range` (the axis text of the bin), `groupBy` (for
   "L: (no value)"), and `keys` (the bin's series, the selection).
6. The interim Canvas 2D engine draws the histogram behind the seam; the routing engine keeps the
   kind on Canvas 2D until the engine has the marks (I-F2, #209). The selection read
   (`selectedCounts`) runs in the frame in 8 ms steps (T21-016).
7. A histogram worker the page cannot start (no worker support, or a Trusted Types or CSP refusal
   of its script, [ADR-0026](0026-engine-csp-and-worker-policy.md), [ADR-0033](0033-st-render-worker-script.md)) leaves every later run of the page on the main thread, once,
   with no repeated report, as the table worker does (#448), until the worker policy is decided.

## Consequences

- No new `ChartFrame` method or `FrameEvents` key: the routing, controlled and WASM frames are
  unchanged, and the engine port draws the same spec and emits the same items.
- A band change is a spec change: the frame redraws its layer, which a histogram's ≤ 200 × 8 bars
  allow.
- Outliers stand out: a bar with values is at least 2 px tall, and the bins of an isolated tail
  carry a caret.
