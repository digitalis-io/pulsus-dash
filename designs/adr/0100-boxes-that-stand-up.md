# ADR-0100: The chart seam gets boxes that stand up, whose flat pose is the caller's own 2D picture

| | |
|---|---|
| **Status** | Proposed (2026-12-31); the engine, the seam and `BoxScene` are built, the pages come |
| **Applies** | [ADR-0007](0007-in-house-vis-engine.md), [ADR-0014](0014-typescript-react-web-client.md) |
| **See** | [05](../product/05-visualisation-catalogue.md) VIZ-031, VIZ-086; [T23](../technical/T23-graph-trace-profile-and-hierarchy-panels.md) T23-047 |

## Context

Two pictures of traces gain from a third dimension: requests by duration, where height is how many there are, and the map of calls, where floors part the columns once lines
inside one lie over lines between them. Both are drawn on a 2D canvas first and must be the same picture when they turn.

## Decision

1. **A kind of its own**, `boxes`: boxes with a place, a size, a height and a colour, and ribbons between them. It has a 3D form only; the 2D picture stays the caller's. So it isn't one of a chart's kinds (`VisSpec`), which all have a 2D form too.
2. **Two poses.** `plan` has no perspective and no height and equals the caller's 2D picture within 1 px at every edge of a box. `stand` is a real scene (VIZ-086). Turning takes 480 ms, under reduced motion it is a cut. A place may be another one standing (columns become floors, long requests come to the front): the caller gives both and the engine mixes them, so a turn sends no geometry.
3. **The caller says what height means**, and that text stands beside the picture.
4. Labels are DOM, placed from points the engine projects; they hide when they would touch. Picking is a ray on the CPU.
5. **At most** 10,000 boxes and 2,000 ribbons; more is refused at the seam.

## Consequences

- Without a GPU the switch is off, with the reason; nothing else changes.
- The heatmap of boards isn't touched.

## Alternatives considered

| Option | Rejected because |
|---|---|
| All heatmaps on the engine | It changes every board for one page's 3D form |
| A 2D form in the engine too | Two renderers for one picture that Canvas 2D draws within a frame |
