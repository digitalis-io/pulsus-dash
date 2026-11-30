# ADR-0041: The chart seam gains the state timeline: its spec, the `segment` item, the summary's states and facts, and frame-owned keys

| | |
|---|---|
| **Status** | Accepted (on merge of #170) |
| **Amends** | [ADR-0014](0014-typescript-react-web-client.md) §3 (the seam's kinds, items, events and summary) and §4 (the interim Canvas 2D engine draws the state timeline) |
| **Source** | Issue #170 (T21 I-A) |
| **See** | [T21](../technical/T21-time-and-distribution-panels.md) §4, §5 (T21-002 to T21-011); [T25](../technical/T25-inspector-and-pivots.md) §5 (`stateRun`, member lists); [05](../product/05-visualisation-catalogue.md) VIZ-009 |

## Context

T21 Part 1 defines the state timeline: one row per series, time across, values drawn as health
states or categories through value mappings, missing data as Unknown, runs narrower than 6 px
merged into neutral reduction marks, and a click that opens the Inspector with the part under the
pointer and what is drawn there. The seam (ADR-0014 §3) had no such kind, no item for a segment,
no place for a frame's reduction count or summary facts, and no way for a frame to own its keys
while keeping the shared time camera.

## Decision

1. `VisKind` gains `stateTimeline`, and `VisSpec` gains `StateTimelineSpec` (`mappings`,
   `showValues`, `rowHeight`, `perPage` as T21 §5, plus the pager's `page`). `HealthState`,
   `MappedColour`, `DisplayColour`, `ValueMatch`, `ValueMapping`, `PartFacts`, `RunFacts` and
   `RunMember` are the T21 §5 types. The state timeline's data is a `series` frame whose optional
   `stepMs` is the gap threshold; `SeriesFrame` gains `vanished?: true` (T21-008 (b)).
2. `HoverItem` gains `segment`: the part, its run, `displayed` and `reason` (T21-005), with the
   complete member lists of `displayed` (`lists`) and its part count (`parts`). A state timeline's
   hover is a `StateHoverEvent` (no rows, the item); `select` carries the same item for a click,
   and for Enter or Space on the frame's focused mark.
3. `FrameSummary` gains `states` (total, capped, page, pages, rows, reduced marks and parts,
   vanished series, the worst alert state per page) and `facts` (T21-010).
4. `FrameInit` gains `panelId`: run ids are `panelId:key:fromMs` (`…:r…` for a reduction), unique
   per panel. The page resolves "+k more" with the lists the last inspects carried
   (`registerMembers`, T25-011).
5. The shared camera's `Stage` gains optional `key` and `blur`: a frame whose marks have their
   own keyboard (the state timeline: mark by mark, row by row, T21-005) takes the keys before the
   crosshair keys. The state timeline keeps the time camera, the brush, the range morph and the
   refresh glide.
6. **Canvas 2D** draws the kind now (§4): rows of 16 to 28 px, pages, the 500-row cap, patterns
   from a shared tile cache, the reduction mark in a new `reduced` token, and the selection's dim,
   ring and band. The WASM engine has no rect, pattern or glyph marks yet, so the routing engine
   keeps every state timeline frame on Canvas 2D; the engine port (T21 I-E, after #69) draws the
   same marks from the same transforms and fixtures with no seam change.

## Consequences

- The transforms (`vis/transforms/stateRuns.ts`) are pure and shared by the frame, the table and
  CSV, and the engine port's fixtures.
- The value mappings live in one module (`vis/valueMappings.ts`) that #158 can fold into the
  general field configuration with the same meaning.
- Board spec v18 stores the kind and its options (T21 §5); the upcast is the identity.
