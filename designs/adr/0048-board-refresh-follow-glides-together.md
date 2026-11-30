# ADR-0048: A board's charts glide together on a refresh, after its slowest answer; the hold is 3 s

| | |
|---|---|
| **Status** | Proposed |
| **Amends** | [T02](../technical/T02-vis-engine.md) T02-007 v1 note (the refresh follow): the hold becomes 3 s, on a board the glide waits for the board's answers, and a follow shows no stale hatch. The follow's motion, its interaction rule and reduced motion are unchanged; #304's hatch is unchanged outside a follow |
| **Source** | The refresh follow did not animate on a board of real panels: each refresh showed single-frame jumps scattered over 1–2 s |
| **See** | [docs/client/range-morph.md](../../docs/client/range-morph.md) (the refresh follow); [ADR-0038](0038-page-range-store-and-scope-lease.md) (the range store) |

## Context

The refresh follow (T02-007 v1 note) holds a chart until the refresh's answer is in, then glides the
camera to the new window over `motion.range-follow` (350 ms). The glide is a time-based tween,
driven on the main thread: Canvas 2D redraws the layer, the GPU engine writes a Camera record, per
animation frame.

On a board of real panels a refresh's answers do not come in together. Against a real data source
the stats answer in 100–400 ms and a line chart's head bucket (64 minutes of 15 s steps) in about
1–1.5 s, behind the board's request cap. Each answer commits a render of its panel, which on a
board of a dozen panels takes the main thread for 50–500 ms. Each chart glided as soon as its own
answer was in, so its 350 ms ran while the other panels' answers were being rendered: it drew one
to three frames, and the tween ended between them. Recorded at 25 fps the board showed
single-frame jumps scattered over 1–2 s, with almost no run of changed frames.

Two more causes made it worse. A panel's run makes a new spec object on every load; `ChartFrame`
sent it to the frame each time, and a new spec is a layout input: the layer was redrawn and the
hover dropped, so a chart under the pointer glided when its answer came in. And the slowest answers
took more than the 2 s hold, so the chart glided without them and the new data then cut in.

The stub board of the existing e2e test has two panels with answers at once, so none of this showed
there.

## Decision

1. **The follow gate.** A board has one `FollowGate` (`state/followGate.ts`, `FollowGateContext`).
   A chart that holds a follow's answer back while it loads (`fetching` after a `follow`) takes part
   in it. When its answer is in, it waits while another chart of the board still loads its own;
   when the last one is in, every waiting chart gets its data in the same task, so all glides start
   in one animation frame, after the renders of the answers. A chart with no load in flight is
   never waited for; one that unmounts or changes its window another way stops taking part (its
   data goes with the new window).
2. **The round's deadline.** A round starts with the first chart that holds an answer back and ends
   when none loads. It waits at most `FOLLOW_GATE_MS` (2.5 s) from its start; after that each answer
   goes as it comes.
3. **The hold** (`FOLLOW_HOLD_MS`) is 3 s, so the slowest real answers are in before a chart glides
   without them, and the gate's deadline ends before it.
4. **An equal spec keeps its identity.** `ChartFrame` sends the spec to the frame only when it
   changed by value, so a refresh is not a layout input and the hover and a held follow stay.
5. **No stale hatch during a follow** (coordinator decision, 2026-11-30). While a follow holds the
   drawn answer, `ChartFrame` draws the stale spans of the data on screen, not the range store's
   spans for the loading window (on a short window its head bucket covers the whole plot, so the
   whole plot flashed hatched on every refresh). When the answer is given to the frame the store's
   spans show again: none after a fresh answer, the stale spans after a refresh that failed.
   Outside a follow (a new range, a zoom, a refresh under reduced motion) stale data is hatched at
   once, as #304 (PRF-026's hatching) has it.
6. Explore and other surfaces without a gate glide on their own answer; rule 5 applies everywhere.

## Consequences

- On a board, a refresh is one motion: the charts hold, then glide together over 350 ms on a main
  thread that is no longer rendering answers. A refresh's answer is drawn at most 2.5 s after the
  tick (was as soon as it came, but a fast chart now waits for the slowest).
- The hold's limit moves from 2 s to 3 s; an answer slower than that still glides without its data
  and cuts in when it arrives.
- `e2e:board-refresh-follow` runs a board of four stats and two line charts on the PulsusDB fake,
  with step-aligned answers that come in after 150, 600 and 1 100 ms, and checks that every chart
  glides, that all start in the same frame, and that a chart under the pointer waits.

## Alternatives considered

| Alternative | Why not |
|---|---|
| A frame-clamped tween clock (each frame advances the glide by at most one frame's time) | A stall still freezes the glide; it shows a pause instead of a jump, and the glide runs late into the next answer's render |
| Make each answer's render cheaper | Needed anyway, but each panel's render still lands somewhere in another's glide; only the order fixes it |
| Glide at once, data later | The data would cut in after the glide: the jump the follow removed |
