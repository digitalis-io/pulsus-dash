# ADR-0049: 3D forms of the metrics kinds: two equal-pose classes, and comparison layers on the categorical seam

| | |
|---|---|
| **Status** | Proposed |
| **Amends** | [ADR-0014](0014-typescript-react-web-client.md) §3 (the categories and histogram `FrameData` gain an optional member); the #69 seam ADR's `FrameData.comparison` (line only) is generalised |
| **Source** | Issue #404; owner decision D16 (2026-11-29) |
| **See** | [T29](../technical/T29-3d-forms-of-the-metrics-kinds.md); [T27](../technical/T27-time-series-style-axes-and-overlays.md) T27-011, T27-012; [05](../product/05-visualisation-catalogue.md) VIZ-031, VIZ-038 |

## Context

D16 makes every metrics chart morph into a 3D form whose depth carries data. T27-011 requires the
front orthographic pose to equal the 2D picture, which holds when the 3D form keeps the 2D axes and
adds Z. Kinds whose 2D vertical is a category (state rows, stat and gauge tiles, table rows) move that
category onto Z, and at yaw 0 their rows would collapse. One-series categorical kinds (bar chart, pie,
ungrouped histogram) have no field to put on Z at all. VIZ-038 banned a 3D pie outright.

## Decision

1. **Two equal-pose classes.** *Front* kinds keep the 2D axes and add Z; T27-011 holds as written on
   the front layer. *Top* kinds carry `Depth.h3` per instance: in 3D the 2D row becomes Z and Y the
   height, and the top orthographic pose shows the 2D layout. Both morph per T27-012 from the
   bit-equal `Plot2D` frame at p = 0, with no new camera contract: `y(p) = mix(y2d, h3, p)`,
   `z(p) = lane × spacing × p`. Every `DepthPlan` names its class.
2. **Comparison layers for the categorical kinds.** The bar chart, pie and ungrouped histogram take
   depth from the panel's query at −1 d and −7 d, as the one-series line does. The categories and
   histogram `FrameData` gain `comparison?: readonly ComparisonLayer<F>[]`, filled only while the
   view is 3D. Layers match marks by key, and a missing key draws nothing.
3. **The pie in 3D** is comparison rings in the X–Y plane, one ring per layer along Z. It is never
   tilted, and the >6-part guard still turns it into the bar chart (VIZ-038 amended, following D16).

## Consequences

- No 3D form needs a camera pose other than #69's endpoints, and the morph still uploads nothing.
- Two extra queries run per one-series categorical panel, and only in 3D.
- Older engines ignore `comparison` on these kinds and draw the `now` layer alone.
