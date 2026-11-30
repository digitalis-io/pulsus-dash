# ADR-0055: A refresh's window goes with its answer, however late; under reduced motion it cuts with it, unhatched

| | |
|---|---|
| **Status** | Proposed |
| **Amends** | [ADR-0048](0048-board-refresh-follow-glides-together.md) decision 3 (the hold) and decision 5 (no hatch only during a follow); [T02](../technical/T02-vis-engine.md) T02-007's v1 note (the refresh follow) |
| **Source** | An answer slower than the 3 s hold glided without its data and then cut in; under reduced motion a refresh cut at once to the new window and hatched its loading span until the answer came |
| **See** | [docs/client/range-morph.md](../../docs/client/range-morph.md) (the refresh follow); [ADR-0054](0054-refresh-glide-frames-hold-the-summary.md) |

## Context

A refresh (an auto-refresh tick or Refresh now that moves a relative window forward at the same
width, or the refresh epoch of a fixed range) holds the chart until its answer is in, then glides
(ADR-0048). The hold was the frame controller's: `ChartFrame` sent the window to the frame as
`follow` at once, and the controller let the glide go when the data came or when `FOLLOW_HOLD_MS`
(3 s) passed. Over a slow link (a data source behind a tunnel, a busy one) a line's head bucket can
take several seconds. The chart then glided at 3 s over the old data, leaving the new edge empty,
and the answer cut in when it arrived: the jump the follow exists to remove.

Under reduced motion a refresh was sent as `cut` at once. The chart jumped to the new window with
the old data and, because the range store marks the span a refresh refetches as stale (#304), the
whole loading span was hatched until the answer came, usually a fraction of a second later. The
hatch says "this data is stale"; here it flashed over data that was about to be replaced.

## Decision

1. **The window waits with the data.** `ChartFrame` does not send a refresh's window when the window
   changes. It keeps it as a pending refresh and sends it, as `follow`, immediately before the
   answer (`setTimeWindow` then `setData`), so the controller glides at once with the data. While
   the answer loads, nothing on screen changes.
2. **The hold.** A pending refresh waits while its load runs, up to `REFRESH_LOAD_HOLD_MS` (15 s)
   from the first refresh of the wait. With no load in flight it waits `FOLLOW_HOLD_MS` (3 s). When
   it expires, the window goes alone: the chart glides over the data on screen, the store's stale
   spans show, and the late answer cuts in when it comes. A load that ends without a new answer (a
   failure) sends the window with the data shown, as before, once the load has not started again
   within `NO_ANSWER_SETTLE_MS` (100 ms): Refresh now cancels a refetch and runs it again in one
   task, and the run reports the gap as a finished load. A fixed range's refresh, whose refetch
   starts after the commit that moves the refresh epoch, does not take that commit's data as its
   answer.
3. **Reduced motion holds too.** Under reduced motion a refresh is held the same way and then sent
   as `cut` with its answer, so the window and the data change in one frame. While it is held the
   chart draws the stale spans of the data on screen (none), not the loading window's. A fixed
   range's refresh under reduced motion sends no window; its answer cuts in. The hatch shows only
   after a hold that expired, and after a refresh that failed.
4. **The board's gate is unchanged** (ADR-0048 decisions 1 and 2). A pending refresh whose hold
   expires leaves the gate.
5. **Diagnosis (development builds only).** When a refresh does not glide with its answer, the
   chart's host carries `data-follow-cut` with the reason (`reduced-motion`, `hold-expired`,
   `no-answer`) and the console logs it with the frame and its engine. The host also carries
   `data-glide-frames`, the number of motion frames the glide on screen drew. Release builds have
   neither.

## Consequences

- An answer up to 15 s late glides with its data. Before it, the chart shows the previous window
  and answer, unhatched.
- Under reduced motion a refresh no longer flashes the hatch; the hatch is for data that stays
  stale (a failed refresh, a hold that expired, a new range or zoom whose data is not in).
- The controller's own hold (`FOLLOW_HOLD_MS`) still covers a frame that gets a follow window
  without `ChartFrame`; through `ChartFrame` the window and the data now arrive together.
- `e2e:board-refresh-follow` gains F4 (a 4.5 s answer glides when it lands, no hatch) and F5
  (reduced motion: held, one cut with the answer, no hatch). `e2e:board-overscan` O5 and O6 under
  reduced motion assert no hatch.

## Alternatives considered

| Alternative | Why not |
|---|---|
| Raise `FOLLOW_HOLD_MS` in the controller | The controller does not know whether a load is running: a chart with nothing loading would wait the longer hold for nothing |
| A "loading" input on the chart seam | A seam change for both engines, for what `ChartFrame` already knows (`fetching`) |
| Keep the hatch under reduced motion | It flashes over data replaced a moment later, the case ADR-0048 decision 5 removed for the follow |
