# ADR-0087: Range requests of one length per step

| | |
|---|---|
| **Status** | Proposed |
| **Amends** | [ADR-0038](0038-page-range-store-and-scope-lease.md) §1 (a value also depends on the length of its request; one request is a fixed number of buckets and a pad, not up to 42), §2 (a bucket that is still fresh is kept when an answer brings it again), §4 (a bucket is settled after the longer of 5 min and the pad) |
| **Amended by** | [ADR-0092](0092-a-minimum-step-and-a-data-interval.md) (the store's identity: a query's data interval is part of it, left out at 15 s) |
| **Applies** | [ADR-0039](0039-data-crossfade-on-the-seam.md) (ranks), [ADR-0075](0075-board-context-waits-for-the-foreground.md) (the context gate) |
| **Source** | #811, #819 (decision 10); #811's plan reviews r1 and r2 (the pad, the first picture of a cold board, requests that a view waits for) |
| **See** | [T04](../technical/T04-wire-format-and-data-plane.md) §6.1, [T07](../technical/T07-scene-query-planner.md) §4.3, §4.6; [09](../product/09-performance-contract.md) PRF-026, PRF-027, PRF-028; `e2e:board-one-level`, `unit:range-store` ([T05](../technical/T05-testing-and-performance.md) §7.1) |

## Context

PulsusDB picks the rollup level of a range query from its length, not from its step. ADR-0038 fetches a
chart in parts and took it that a value depends only on its time and the step. A first load of 24 h asked for
26 h and got 12 min blocks; the auto-refresh asked for the newest 4 h and got 60 s blocks. The newest part of
every such chart was finer than the rest, with an edge between them, and one hour's values changed by up to
63 % when a refresh replaced them.

The client can't predict the level: the switch points are settings of the installation, they also move with
the function and its rate window, and the answer doesn't name the level. Two requests of one length do give
the same values at every step tried, except for their last points: the end of a request cuts the last block off.

## Decision

**Every range request of a step has one length, whatever it is for.** The length is a number of 256-step
buckets fixed per step, and a pad of points after them that are dropped.

1. **The length** is `(256 n − 1 + pad) × step`. n is chosen per step so that a view takes few requests and
   the documented defaults give a level that fits the step: 4 at 15 s, 3 at 30 s, 4 at 60 s, 2 at 2 min, 1 at
   5 min, 3 at 10 and 12 min, 2 at 15 min, 1 at 30 min, 4 at 1 h and 2 h, 2 at 3 h, 1 at 6 h and 12 h, 4 at 1 d.
2. **The pad** covers one block of the next coarser documented level, and is at least 4 points. So the end
   cuts no block of a point that is kept, also where an installation switches earlier.
3. **Which buckets.** Missing buckets are covered newest first; each request ends at the newest bucket not
   covered yet and reaches n buckets back. It may bring buckets that nobody asked for.
4. **Writes.** A bucket that is still fresh keeps its data when an answer brings it again, so what is on
   screen doesn't change for a flank. The store keeps a copy of the replaced buckets only: a refresh doesn't
   hold on to the rest of its answer.
5. **Settled.** A bucket is settled when it ended longer ago than 5 min and than the pad: only then are its
   last blocks complete.
6. **The coarse pass** of a cold view is left out when it would take two or more requests and at least as
   many as the refined one. The newest refined request then goes at the coarse pass's priority and the others
   at the refined pass's, so every panel of a board has a picture before the others are completed.
7. **The ladder** leaves out a level that takes more than 3 requests.
8. **A slow load goes on.** A refresh asks for the same run as a cold load in flight. It doesn't cancel that
   request while a view waits for its older buckets.
9. **A query too heavy for the length.** When a visible request that is longer than the window needs is refused
   for its cost, or times out at the server, the panel asks for its window alone, in one request. Windows
   shorter than the store's request do so for 5 min; longer ones and other steps use the store.
10. **The 3D view's day and week layers** come from the store when the data on screen came from it, at the same
   step and so in the same requests. A layer sends one request at a time. When the data on screen is a single
   request of the window (9), so is each layer. This follows the data shown, not whether the store would take the
   query again: when the 5 min of 9 end, nothing is sent and nothing changes until the next refresh, which takes
   the current data and both layers back to the store. A layer that is refused, for its cost or its size,
   fails with its notice. The current data stays as it is and stays in the store. For 5 min after a refusal for
   its cost, a layer that would need a request fails with that reason and sends none; one that is held is drawn.

## Consequences

- The level of a chart changes only with its step. This holds for boards and Explore, on any installation,
  without reading its settings.
- A cold 24 h or 7 d line panel takes 2 requests, as before, and 6 h takes 3 instead of 2. A refresh stays at
  1, but asks for 1 036 points at a 60 s step instead of 256.
- A store-backed line frame gets its data by value. An answer has points that are dropped, so it is never the
  drawn data itself, and [ADR-0034](0034-grid-part-joined-into-one-chunk.md)'s chunk by reference serves only
  panels outside the store. Before, it served a store-backed panel only until its flanks were in.
- **Limits: 5 min.** One bucket a request: a cold 7 d chart wider than 672 px takes 9 refined requests, where it
  took 1. Three buckets would take 3, but give 12 min blocks at a 5 min step, also for 2 to 5 days.
- **Limits: 30 s.** A 30 s step has three buckets a request, so that it gets 60 s blocks: a 24 h chart
  wider than 960 px takes 4 or 5 refined requests, where it took 1. The coarse pass still comes first.
- **Limits: the ladder's cap.** A zoom-out to a level of more than 3 requests loads it as any new view, first
  from what is held. That is 3× of 24 h at half the board's width, and 3× and 9× of 6 h at its full width.
- **Limits: coarser than the step.** At 15 s, 30 s, 10 min, 1 h and 12 h the documented level is coarser than
  the step, as before.
- **Limits: an early switch.** Where an installation switches just below a length above, the level is coarser
  there. Parts match up to a level of `pad` steps; past it the last points of a join may differ.
- **Limits: single requests.** A panel that sends one request per window may change its level as a whole when
  its window crosses a switch point.
- **Limits: heavy queries.** A request at 15 s covers 4.5 h whatever the window, so a query near PulsusDB's
  limits on samples or time can be refused where its window alone would pass. Decision 9 keeps the panel
  working and at one level. It then has no prefetch, asks for its whole window at each refresh, and every 5 min
  one more heavy query is tried.
- **The 3D view.** The day layer at 24 h, and both layers at 7 d, lie in the flank before the window, so they
  take no request once it is held. If 3D is opened before that, they send the flank's requests sooner: up to 10
  for a wide 7 d chart, two at a time. The week layer takes 2 requests at 24 h (4 when wider than 960 px) and 3
  or 4 at 2 d, where it took 1. With 3D opened early, a page sends 5 requests at 24 h instead of 3 (12 instead
  of 8 when wide) and 9 at 2 d instead of 6. A refresh asks for neither layer again, where it took 2 requests.
- **Limits: a heavy layer.** A query near PulsusDB's limits can have its layers refused where their window alone
  would pass. They fail rather than show another level. The current data's flanks, ladder and coarse pass go on.
- **The backtest (#814)** has its own lengths, 6 h and 23 h, since its level must be near the evaluator's
  raw samples and not the step's ([T16](../technical/T16-alert-evaluator.md) §4.5.1).

## Alternatives considered

| Alternative | Rejected because |
|---|---|
| One bucket per request | About 4 times the requests: 30 panels of 24 h take 15 s to complete instead of 3 |
| A refresh as long as the first load | Flanks, pans and zooms still get another level |
| The BFF splits a request into equal parts | Up to 54 upstream queries for a view, against 16 slots per tenant: refusals |
| Mark the parts by their level and fetch again | The answer doesn't name its level |
| Lengths from the installation's settings | The settings aren't readable over the API, and the function moves the switch points |
