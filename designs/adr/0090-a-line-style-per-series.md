# ADR-0090: A line series may have a style of its own; amends 0043 and 0071

| | |
|---|---|
| **Status** | Accepted (on merge of #565 part B) |
| **Amends** | [ADR-0043](0043-line-spec-style.md) decision 3 and its consequence "at most one draw per frame for a fill": one fill draw per group; [ADR-0071](0071-field-formats-on-the-chart-seam.md) decision 2 (who sets an axis's unit) and decision 5 (per-series style) |
| **Source** | #565 part B (T28 F-1b on `line`) |
| **See** | [T27](../technical/T27-time-series-style-axes-and-overlays.md) T27-004 to T27-006, T27-010, T27-014; [T28](../technical/T28-field-configuration-and-import.md) §6; [ADR-0032](0032-selection-dims-as-one-layer.md), [ADR-0036](0036-line-spec-area.md) |

## Context

A line panel had one style. Bars with a line over them, a dashed limit beside filled traffic, or
last week as a thin line all need a style per series. The renderers drew the right axis's series
of a two-axis panel in two ways: the GPU engine as plain lines, Canvas 2D in the panel's style.
Overrides (T28) select series; the engine must not learn selectors, option keys or merging.

## Decision

1. **The seam carries whole styles.** `SeriesStyle` is `{ axis?, own? }`. `own` is a complete
   `LineStyle`, present whenever an override sets a `style`. The host merges option keys once
   (`resolveOwn` in `vis/style.ts`, called by `panelFields.ts`): the override's over what the series is drawn with when nothing styles it.
2. **What a series is drawn with** without an `own`: the panel's `style`, except on the right
   axis beside left series, where it is a plain line of the panel's width, stack, transform and
   missing data, without fill, points, dashes or bars (`plainOf`). Both renderers do so.
3. **Groups.** A renderer splits the shown series by side and by equal style (`styleGroups`): left
   before right, then the group without an `own`, then by first series. Domains, ticks, stacks, the
   summary, hover rows and the 2D pick keep reading each axis's whole data. One group per axis is
   the picture and the draw list of before.
4. **Passes over all groups:** fills and automatic areas; bars; strokes and points group by group;
   the problem series. So no fill or bar covers a line, whichever series it belongs to.
5. **One dim layer** holds a selection's unmatched plain lines of all groups, and a hover's of one
   axis. The matched lines are drawn last.
6. **In 3D a fill or mark names the Line it belongs to** (`owner`), and passes that sweep over
   every Line are items of their own (`MarkItem::Sweep`). The front pose is the 2D picture.
7. **The deferred total is per Line item** (axis and stack group), with its own read-back. This also
   mends two-axis panels, where the last item's total stood for all.
8. **With any `own`, the host writes both axes' units**, percent included. The sides are those of the
   units alone, so a style on one series never changes how the others stack, and two units never share a
   percent stack. A series whose own style takes it out of the panel's percent stack, or into one, goes
   to the right axis when no series is there; the others keep their axis and look, in any order.

## Consequences

- A panel without `own` sends the spec it sent before. Its picture is unchanged, except: a
  selection dims right-axis series too; at panel width 0 right-axis series show; on Canvas 2D a
  right-axis series beside left ones is plain, as on the engine; isolated from the legend, a right-axis
  series stays the plain line it was; and under forced colours or reduced transparency a panel that was
  its fill alone (width 0) is a line, not nothing.
- The tooltip's stacked total is one for each stack of two or more series; a stack of one has none.
- Each group is a chunk of its own: its series' samples copied in the worker for each build, as the
  split by axis already was, and uploaded once while the data and the styles stay. A series is in
  one group, so the uploads do not grow with the number of styles.
- A renderer that meets an unknown style member ignores it; board spec v34 validates before.

## Alternatives considered

| Alternative | Why not |
|---|---|
| Shares of 100 % as one unit of their own for the automatic right axis | Bytes and seconds would share a stack as soon as one series has any style, and the first series to leave a stack would push the others to the right, where they lose their fill |
| Partial styles on the seam, merged in each renderer | Three mergers to keep equal, and the base differs by side |
| Style per series as uniforms of one Line item | Bars, points and dashes are other pipelines, and the passes must interleave over all series |
| Draw the groups one after another, each complete | A later group's fill covers an earlier group's line |
