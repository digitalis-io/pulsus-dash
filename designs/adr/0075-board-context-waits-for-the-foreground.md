# ADR-0075: Board context waits for the foreground; the zoom-out ladder on demand

| | |
|---|---|
| **Status** | Accepted (on merge of #562) |
| **Amends** | [ADR-0038](0038-page-range-store-and-scope-lease.md) §2 (the flanks start once the page is quiet, not as soon as the visible run is fresh), §9 (a separate cap for context jobs, preemption of context jobs only, held context reserves no slot); the flank and ladder covering rule |
| **Source** | Issue #562 (a board load sends each panel query up to 6 times for the zoomed-out context) |
| **See** | [T07](../technical/T07-scene-query-planner.md) §4.6 v1 note, T07-011, T07-012 v1; [09](../product/09-performance-contract.md) PRF-027, PRF-028 v1 note, PRF-030; [T04](../technical/T04-wire-format-and-data-plane.md) T04-013 |

## Context

Measured cold loads of a Kubernetes board (6 h window) sent a line panel's text up to 9 times.
Per line view the range store sends the coarse pass, the fine pass, the left flank (the right one
is clamped at now), the 3× ladder level (one or two requests: split where the coarse pass already
holds buckets at the same step) and the 9× level. Two kinds of request were wasted on top:

- The scheduler preempted `refine`, the visible fine pass, because it counted as
  non-interactive: one fine run was aborted twice and sent three times, once after its response
  headers had arrived.
- Flank and ladder jobs are keyed by clock anchor, and a job covered a bucket only at the same
  anchor. Each relative refresh tick resubmitted them, and the newer job cancelled the older one in
  flight.

The flanks and the ladder (the **context**) serve a later gesture, not what is on screen, yet they
competed with the panels still loading.

## Decision

1. **Context classes.** `prefetch` (the flanks) and `background` (the ladder) are the context;
   `interactive` and `refine` are the foreground.
2. **A page-wide context gate.** The page's store queues context jobs but does not start them
   while any panel or Explore query (`['data', 'panel' | 'explore', …]`) is fetching. The gate opens
   once none has fetched for 1 s and shuts again when one does; running context jobs finish.
   Event queries do not count. A store that is not wired to the page (tests) is eager: always open.
3. **The ladder on demand.** The zoom-out ladder is fetched only once armed: by a pointer press or
   a zoom wheel inside a chart frame, by a window key (`[ ] - =`), or after the gate has stayed open
   for 5 s (a busy period restarts that wait). Releasing the last view disarms it.
4. **A separate context cap.** At most `max(1, ⌊L / 2⌋)` context jobs run (2 over HTTP/1.1, 5 at
   the HTTP/2 default of 16 / 10). Preemption takes only the newest running context job, and only
   while at least two non-interactive jobs run (the reserved slot's progress); `refine` is never
   preempted. Held context is not startable, so it reserves no interactive slot.
5. **Context jobs survive anchor ticks.** A flank or ladder job in flight or queued under the
   view's refresh epoch, at an anchor at most `PREFETCH_MAX_AGE_MS` (2 min) older, covers its
   buckets, as `prefetchFresh` already keeps their data. The visible run keeps the strict rule
   (T04-018), and the write order of ADR-0038 §2 is unchanged, so a late answer at an older anchor
   never overwrites a newer bucket. Refresh now moves the epoch, so it refetches as before.
6. **A released visible pass that is answering is kept** (review r1). When a panel is released
   (scrolled out, unmounted) while its coarse or fine pass is in flight, a pass whose response
   headers have arrived finishes into the store under the usual write and eviction rules, and a
   returning panel reuses it (it waits on it, or reads it held) instead of sending it again. A pass
   with no response yet is aborted as before (T04-013), and the released panel's load stops
   instead of sending it again while the panel is away (it ends with its held coarse fill; the
   returning panel loads again). A view change (a pan, a zoom) still cancels
   the passes it supersedes (PRF-030). A kept pass is aborted when its owner returns with another
   view, when the last owner goes (the page left the board or Explore), and whenever a visible
   request waits at a scheduler cap: it gives its slot first, before any preemption, and is never
   requeued (review r2).

Coarse and fine stay (PRF-027): a cold line text costs at most two requests until the page is
quiet.

## Consequences

- A cold board's requests fall to the visible passes first; flanks follow 1 s after the last panel
  lands and the ladder on the first gesture or after 5 s.
- A pan or zoom in the first second or so after the load fetches its window with the usual loading
  state instead of painting from held data. PRF-028's "fully refined" means that the flank data
  for the pan's direction is held (fetched after the gate opened), not merely that the gate is
  open.
- A board that is always fetching (a short auto-refresh over slow queries) may never open the gate;
  pans then load as without a store. Panel queries are bounded by the request timeout, so a hung
  request cannot hold it for good.
- At the cap, a new interactive request waits for one response instead of aborting a fine pass;
  refine holds at most L slots, so N − L stay free for interactive.
- The page's root element carries `data-range-context` (`held`, `open`) and `data-range-ladder`
  (`off`, `armed`) for the e2e tests and the load measurement.

## Alternatives considered

| Alternative | Why not |
|---|---|
| Drop the coarse pass | Breaks PRF-027 and the zoom-in rank 0 paint |
| A gate per panel | Early panels' context still competes with later visible panels |
| Gate in the store's `advance` | Holding queued jobs in the scheduler is simpler and keeps one place for admission |
| A BFF cache or request coalescing | No duplicate requests remain within a page; PulsusDB caches |
