# The range store: overscan, pan, zoom and refine (#304)

Board PromQL range panels and Explore's range run read their data from one **range store** per
page instead of one request per window. The store holds data as **buckets** of 256 grid points,
shares them across panels, pans, zooms and refreshes, prefetches one window either side of a line
panel, and fills a zoom from the same query held at other steps, so a pan or a zoom paints in its
first frame. It implements [ADR-0038](../../designs/adr/0038-page-range-store-and-scope-lease.md)
and [ADR-0039](../../designs/adr/0039-data-crossfade-on-the-seam.md); the user's view is in
[Boards](../user/boards.md#zoom-and-pan).

| Module | Role |
|---|---|
| `src/data/buckets.ts` | bucket math: `bucketOf`, `bucketStartMs`, `bucketLastMs`; the requests' lengths: `RUN_BUCKETS`, `padOf`, `windowsOf`, `settleMs` |
| `src/data/rangeStore.ts` | the store: identities, segments, writes, freshness, assembly, scope and lease, jobs, the ladder and coarse first |
| `src/data/rangeStitch.ts` | stitching segment parts, slicing the visible grid, the completeness merge |
| `src/data/rangeFill.ts` | the rank 0 fill from other steps (Part B) |
| `src/data/rangeScheduler.ts` | the page's one scheduler of board range requests |
| `src/data/rangeContext.ts` | the page's wiring of [the context gate](#the-context-gate-562): `watchForeground`, `armingEvent`, `armOnGesture`, `markContext` |
| `src/boards/rangeView.ts` | `planRangeView`, `chunkable`, `usesRangeMacro`, `ladderOf`, `coarseStep` |
| `src/boards/panelStore.ts` | the panel run's store helpers: `useStoreRun`, `outcomeOf`, the lease gate |
| `src/boards/comparisonRun.ts` | `layerSeries`: the 3D view's day and week layers through the store ([engine 3D](engine-3d.md#comparison-layers)) |
| `src/data/useRangeStore.ts` | `useRangeStore`: the store made on first use in the providers' slot (`src/app/providers.tsx`, so none of it is in the initial bundle) and wired there: the session's scope epochs observed at their receipt time, a dropped tenant's queries removed, the lease ticked every second, and the context gate's watchers installed |

## Buckets and identities

Bucket `k` at step `s` covers the grid points `k·256·s … (k·256 + 255)·s`. A PromQL range value at
a grid time depends on that time, the step and the **length of the request** (below), so buckets
fetched apart by requests of one length stitch into one chart. A **run** is the buckets of one
request: `from` is its first point, `to` the last point of its pad, and `step_ms` the step, a PromQL
ladder entry (`PROM_LADDER_MS`); the BFF checks it is on the ladder (else 400 `/step_ms`) and plans
as before (`promGridAt` mirrors the server's `PromGridStep`, checked against
`wire/fixtures/json/promql-step-at.json`).

### One length per step (#811)

PulsusDB answers a longer request from a coarser rollup level: with its documented defaults raw
samples below 1 h, 60 s blocks from 1 h, 12 min blocks from 24 h, 2 h blocks from 7 d and 1 d blocks
from 90 d. An installation can move these points, the function and its window matter too, and the
answer doesn't name its level. If a first load asked for 26 h and a refresh for 4 h, the newest part
of the chart would be finer than the rest, with a visible edge.

So **every request of a step has one length**, whatever it is for: a first load, a refresh, a pan, a
flank, the coarse pass or the ladder ([ADR-0087](../../designs/adr/0087-range-requests-of-one-length-per-step.md)).
It covers `RUN_BUCKETS` buckets (n) and a **pad** (`padOf`) of points after them, which are dropped:
the end of a request cuts the level's last block off, so its last points differ from another
request's. The pad covers a block of the next coarser documented level. The length is
`(256 n − 1 + pad) × step`. The level is what the documented defaults give; another installation may
give another one, but the same one to every part.

| Step | 15 s | 30 s | 60 s | 2 m | 5 m | 10 m | 12 m | 15 m | 30 m | 1 h | 2 h | 3 h | 6 h | 12 h | 1 d |
|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|
| n | 4 | 3 | 4 | 2 | 1 | 3 | 3 | 2 | 1 | 4 | 4 | 2 | 1 | 1 | 4 |
| Pad, points | 48 | 24 | 12 | 6 | 4 | 12 | 10 | 8 | 4 | 24 | 12 | 8 | 4 | 4 | 4 |
| Level | 60 s | 60 s | 60 s | 60 s | 60 s | 12 m | 12 m | 12 m | 12 m | 2 h | 2 h | 2 h | 2 h | 1 d | 1 d |

`windowsOf(buckets, n)` turns the buckets that are missing into requests, newest first: each ends at
the newest bucket not covered yet and reaches n buckets back (or starts at bucket 0). A request can
therefore bring buckets nobody asked for; `need` is the oldest one that was. Limits:

- At 15 s, 30 s, 10 min, 1 h and 12 h the level is coarser than the step.
- Where an installation switches just below a length in the table, the level is coarser there. Parts
  match up to a level of `pad` steps; past it the last points of a join may differ.
- A panel that sends one request per window may change its level as a whole when its window crosses a
  switch point.

**A query too heavy for the fixed length.** At 15 s a request covers 4.5 h, also for a 5 min window, and
PulsusDB's limits on samples, memory and time grow with the length. When a visible request that is
longer than the window needs is refused for its cost (`tooBroad`) or times out at the server, the
load ends with a `StoreBypass` and the panel asks for its window alone, in one request, which has one
level too. For `REFUSED_MS` (5 min) windows shorter than the store's request take the single request at
once (`bypassed(view)`), so a tick doesn't send the heavy query again; a window as long as the request
uses the store, and so does another step. When the window is as long as the request, the refusal is the
panel's error. A client timeout (`StalledRequest`: the connection stalled) is always the error. A
coarse pass refused at such a length is left out and the fine pass goes on. After any refusal for its
cost, but a 3D layer's, an identity gets no flanks, ladder or coarse pass for the same 5 min.

An **identity** is `{tenant, scope, text, vars, rate, rangeMs, stepMs}`: the scope epoch (below),
the raw text, the variables the text references, the rate chip, the window the range macros see
(`$__range`, `$__range_s`, `$__range_ms`; null when the text uses none, else the window and sent as
`range_ms`) and the step. Its JSON is the `idKey`. Every step of one query (the identity without
`stepMs`) is a **family**.

`planRangeView` turns a panel's window and width into a **view**: the visible grid (`promGrid` of
the window at `sampleWidthPx(width)`, two points per CSS px (Explore's bars of a query whose window grows with the step at most a step per 4 px of plot, `ViewInput.bars`, on the ladder too and without a coarse pass); see
[the PromQL step](boards.md#the-promql-step-two-points-per-css-px)), its visible run, and for a line panel the **flanks**: one
window either side, the left one clamped at bucket 0 and the right one cut after the clock anchor's
bucket (no future buckets).

| Eligible (store-backed) | Not (today's single request, through the scheduler) |
|---|---|
| a PromQL range run of a board panel whose saved vis is `line`, or of Explore | an instant run; a LogQL run; a board panel of another kind (`auto`, bars, heatmap, stat, …) |
| `chunkable(text)`: no `@ start()` / `@ end()` | `@ start()` / `@ end()` (the value depends on the request window) |
| no bar chart baseline run | a bar chart with a baseline offset or its ghost |
| not degraded (#147) | a degraded run |
| not bypassed (below) | a bypassed identity |
| no `rank` (a run per step) | a ranked run (#543, [stable top-k](panels.md#stable-top-k-543)): its set depends on the whole window, so it is one direct request, never cut into buckets |

Flanks and the ladder are for these line panels and Explore's chart. Board panels of other kinds
keep one request per window: their recorded e2e data selects windows by start, and their pan and
zoom are not the issue's subject.

## The panel run

The panel's TanStack key is unchanged (`panelRunKey`); the store sits behind it:

| Moment | What happens |
|---|---|
| render | the view; `initialData` = the store's assembly when every visible bucket is held and fresh, so a pan inside held data paints with no request |
| query function | `store.load(owner, view, signal)`: resolves when every visible bucket is held and fresh; a `StoreBypass` falls back to the single request |
| effect | `retain(owner, view)`; cleanup `release(owner)` (deferred a microtask, so a StrictMode replay cancels nothing) |
| store event | the latest assembly goes into the key's data when its visible part changed (`Assembled.vsig`: a refetch landed); flanks alone wait for the next view, which they feed from its first frame, so a prefetch landing never clears the frame's keyboard crosshair or hover |
| placeholder | the view's latest assembly of either rank (Part B's rank 0 fill, or its own data once held), so the panel never drops back to loading between the fill and the answer; else the previous window's outcome, but only under the same scope epoch and a valid lease |
| a view the held data no longer satisfies | Refresh now under an absolute window keeps the key but moves the refresh epoch: the run refetches when `store.fresh(view)` is false (Explore's Run moves a local epoch the same way) |
| rapid Refresh now (#561) | the shell's refetch runs in the click, before the render, so it loads the previous epoch's view: it waits on that epoch's request in flight and sends none. The render's refetch then supersedes it at once, without waiting for it to settle: the new epoch's visible-run request cancels the older one in the store. Every click sends one visible-run request, each superseded one is cancelled, and the view ends on the last click's answer, followed by its flanks and ladder only. A click during the cold load (no data yet) is superseded alike: the load in flight is cancelled, then the run refetched. Explore's run does the same |
| one query, two runs (#596) | the board panel behind an open panel editor and the editor's preview run the same text under one key and one view. Which view a load is for is kept per query, not per run, and compared by value (identity, refresh epoch and clock anchor), so the load either run starts counts as the other's: neither takes it for an older load to cancel. Each request of a run with the editor open is sent once |

The outcome carries `result` (the **visible** slice: the legend, the table, auto-vis and every
non-line consumer), `held` (the held span the line frame draws), `fit` (the visible grid) and
`scope`. A line frame gets the held span with `fit`, so its auto value axis and its summary's min,
max and last describe only the visible window (T02 §4.3 v1 note): data held off screen never moves
the axis, and on Canvas 2D the crosshair and the hover pick only the samples inside `fit`. The panel host carries `data-store` (`held`, `bypass` or `off`) and `data-rank`.

## Assembly and presence

The **held span** is the visible run plus the contiguous held flank buckets. When one segment is exactly
the held span, its series are the frame's by identity. A segment is a copy of its response's kept
buckets, so a store-backed frame gets its values by value; by reference on the MT engine (ADR-0034)
goes only the answer of a line panel outside the store. Otherwise the parts are stitched by value into one shared `timestamps` array,
each key's `values` NaN-filled and its `absent` mask 1-filled, and each part copied at its offset.

A series a part does not return is **absent** there. Absent points and present `NaN`s both draw as
gaps, never interpolated, but stay distinct: `RangeResult.absent` marks, per series, the points the
BFF sent as `null` (JSON) or as null slots (DSF validity bitmap). The visible slice keeps a series
iff it has a present point in the slice, whatever its values: an all-`NaN` present series stays,
an absent one goes, a series only in a flank is in `held` only. Series keep the order of first
sight (segments ascending in time, each in server order).

`completeness` of the visible slice: `truncated` if any part is; warnings and infos in order,
deduplicated; the query id, data age, read cache and `planned` from the part holding the visible
grid's last point.

## Writes, ordering and freshness

Each job takes a generation number when it starts. A response is stored per bucket only if its
generation, refresh epoch and anchor are all at least the held bucket's **and the held bucket isn't
fresh** for the job: a request is longer than what it was sent for, and what is on screen must not
change for the rest of it. An aborted job's response is never stored, nor is a response under another
scope. What is stored is a copy (`stitch`) that spans the replaced buckets, so a refresh keeps only
its tail, not the buckets before it. When every bucket is kept, nothing is stored. A load past the lease
(below) replaces its volatile buckets although they count as fresh for the same anchor.

A load ends when all its requests have, or as soon as every visible bucket is held and fresh: an older
request that it also waited for can then fail or stall without a trace on the panel.

| Bucket `k` of segment `s` | Fresh for view `v` when |
|---|---|
| settled: it ends before `s.anchorMs − settleMs(step, pad)`, the longer of 5 min and the pad (12 min at 15 s, 30 s and 60 s; 20 min at 5 min): the level's last blocks are complete by then | `s.epoch === v.epoch` |
| volatile | `s.epoch === v.epoch` and `s.anchorMs === v.anchorMs` |

So pans and zooms reuse everything; a relative-window refresh (the anchor moves) refetches only the
volatile and the new buckets of the visible run (**live extension**); Refresh now always moves the
refresh epoch, a relative window included (`refreshNow`; an auto-refresh tick uses `refreshTick`,
which does not when the window moves), so it refetches every held bucket: the visible run, the
flanks and the ladder.

The background passes (the flanks and the zoom-out ladder) take a looser rule, `prefetchFresh`: a
volatile bucket of theirs fetched under the view's refresh epoch at an anchor at most
`PREFETCH_MAX_AGE_MS` (2 min) older is kept. So an auto-refresh tick (every 30 s on a typical
board) sends one request per line panel, its visible head, not its flanks and both ladder levels
too; they are fetched again once they are older than 2 min, or at once when a pan or zoom makes them
the visible run (the visible run is always held to the strict rule above). A flank bucket kept this
way is a stale span of the held data (hatched where it is drawn) until it is fetched again.
Held buckets that are not fresh are **stale**: they are still drawn, under a subtle 45° hatch in
the unknown state colour at 12 % (`data-stale-span`, PRF-026, T04-018), until their refetch lands.

## Scope epoch and lease (ADR-0038)

The store holds only data this session already received from the BFF under a scope check; the BFF
is the only boundary. The **scope epoch** is the BFF's hash of the principal, the binding (the
endpoint and the credential reference only as hashes) and the data scope; `scope_seq` orders epochs.
Both come with the bootstrap's tenants and with every range response
(`X-Pulsus-Scope-Epoch`, `X-Pulsus-Scope-Seq`, on errors after tenant resolution too).

| Rule | Behaviour |
|---|---|
| order | an epoch is accepted only with a sequence not below the current one, and never once retired: a stale bootstrap render or a late response is ignored and its data discarded |
| change | a newer epoch drops the tenant: jobs aborted, segments deleted, its `['data', …]` queries removed |
| `scope_denied` | a 403 drops the tenant |
| tenant switch | the board's provider drops the previous tenant |
| lease | every reuse of store data (initial data, a placeholder, a load, a mounted panel's data) needs the current epoch confirmed less than 5 min ago, at the receipt time of a response or of the bootstrap (never a render's time); past it nothing cached is painted: a mounted panel revalidates, and the next load fetches its visible run before any cached paint |

A response without scope headers (the stub, an older BFF) confirms the current epoch.

## The scheduler

Every board range request of the page runs through one scheduler (`useRangeStore().scheduler`, `src/data/useRangeStore.ts`):
store jobs, the single requests of bypassed and ineligible panels (`exec`), and LogQL frames and
their volume.

| Rule | Value |
|---|---|
| classes | the **foreground**: `interactive` (a visible run's newest request, `exec`) > `refine` (its other requests, and Part B's fine pass); the **context** (`isContext`): `prefetch` (flanks) > `background` (the ladder); FIFO within a class |
| in flight | at most N; at most L non-interactive ([limits](#limits-by-protocol)); at most `contextCap` = max(1, ⌊L / 2⌋) context jobs (2 on HTTP/1.1, 5 at the HTTP/2 default) |
| disposable | `disposable(key, true)` marks a running job no view needs (a kept pass, [below](#the-context-gate-562)): when an interactive job finds N running, or refine finds no slot, the newest disposable job is aborted for good (`onDropped`) before any preemption |
| hold | `hold(true)`: no context job starts (running ones finish); `hold(false)` pumps at once. The store holds while [the context gate](#the-context-gate-562) is shut. `stats()` reports `contextInFlight` and `held` |
| reserved slot | while startable non-interactive work waits and none runs, interactive holds at most N − 1; held context is not startable, so it reserves no slot |
| preemption | an interactive job finding exactly N running, with ≥ 2 non-interactive of which ≥ 1 context, aborts the newest **context** job and requeues it at the head of its class. `refine`, the visible fine pass, is never preempted: at the cap a new interactive job waits for one response (refine holds at most L slots, so N − L stay free). Above N (after the caps dropped) it waits for running work to fall to N |
| fetch priority | interactive `high`, refine `auto`, the rest `low` |
| cancellation | `retain` cancels every job that brings no wanted bucket (one already held fresh doesn't count) in the same call (HTTP/2 RST); a newer job for the same run cancels the older, unless a bucket the older one was asked for isn't held fresh and it will bring it (`coveringJob`): a tick during a slow cold load sends one request beside it and the cold one goes on; no linger. On a `release`, a visible pass already answering is kept ([below](#the-context-gate-562)) |

### Limits by protocol

N/L depend on how the browser reaches the API (#554):

| Connection | N / L |
|---|---|
| HTTP/1.1, or unknown | 6 / 4 (`HTTP1_LIMITS`): a browser opens about 6 connections per host |
| HTTP/2 or HTTP/3 | the bootstrap's `http2_limits`: config `client.http2_in_flight` / `client.http2_low_in_flight` ([server configuration](../server/README.md#configuration)), default 16 / 10 (`MULTIPLEXED_LIMITS`) |

- **Detection.** `connectionLimits()` (the default `LimitsSource` of `createScheduler`) keeps the
  most recently completed Resource Timing entry of this app's own API (the page's origin, since `HttpApi`'s base URL
  is '', and path `/api/dash/`; the bootstrap is the first) through a `PerformanceObserver`
  (`type: 'resource'`, `buffered: true`). It observes rather than scanning `getEntriesByType`, so
  a full resource-timing buffer (250 entries by default, which a long-lived board exceeds) cannot
  freeze the value. "Most recently completed" is by `responseEnd` (else `startTime + duration`),
  a running maximum across observer batches: entries arrive in start order, and an older request
  can finish last. Entries of other origins never count. That entry's `nextHopProtocol` decides:
  `h2` or `h3` the configured caps; `http/1.1`, an empty value (a cache hit, a response without
  timing data) or anything else HTTP/1.1's, with no fallback to an older entry. Without
  `PerformanceObserver` the caps stay 6 / 4.
- **Event-driven, no latch.** `current()` reads the observer's latest value directly. An observer
  batch that changes the protocol's class (`h2`/`h3` or not) calls the source's `onChange`, and
  the scheduler pumps in a microtask with no other event: queued jobs start up to the new cap, or a
  drop (for example a later response over HTTP/1.1) applies on that pump. Running jobs are not
  aborted; the scheduler only stops filling above the lower cap.
- **Configuration.** `useRangeStore` hands each session's `http2Limits` to `scheduler.configure`,
  which refills freed room at once. `toSession` keeps them only within the server's bounds (N 6 to
  64, L 1 to N − 1); absent (an older BFF, the stub) or out of bounds, the caps stay 6 / 4 over
  any protocol.
- The limits are read at every pump, so jobs already running are never aborted when they change.

## A minimum step and a data interval

A view of a panel with a minimum step (`RangeView.minMs`, [ADR-0092](../../designs/adr/0092-a-minimum-step-and-a-data-interval.md)) takes the
least step of the ladder at or over it, so its requests have that step's length and pad like any other's. The ladder's levels and the coarse
pass are bounded by it too: none is finer than the view, and one at the view's step is left out.

A query's data interval (`RangeIdentity.scrapeMs`) sets its rate windows, so at one step two intervals are other values: it is in the
identity **and** the family key, as a tagged last member `{"scrapeMs":60000}`, and is left out at 15 s. Entries without it have the keys of
before, a fill never comes from another interval, and each request of the identity sends it as `scrape_ms`.

## Zoom (Part B)

| Producer | When |
|---|---|
| the **zoom-out ladder** | once [armed](#the-context-gate-562), after a line view's flanks are fresh (`prefetchFresh`): 3× and 9× the window about its centre, each at its own `promGrid` step (two points per CSS px), `background`; a level at the view's step or the previous level's is skipped, and so is one that takes more than `LADDER_MAX_REQUESTS` (3) requests: a zoom-out then loads it as any cold view (24 h at 632 px: the 3× level at 2 min takes 5, so only the 10 min one is prefetched); a relative refresh keeps its volatile head up to `PREFETCH_MAX_AGE_MS` |
| **coarse first** (PRF-027) | a cold line view (nothing held at its step, no fill covering it): a run at `coarseStep` (`promGrid` at a quarter of the sample width: half a point per CSS px) `interactive`, then the fine run `refine` once the view has been unchanged for 120 ms (T07-011); skipped when the coarse step equals the fine one, and when it would take **two or more requests and at least as many as the fine one** (24 h at 632 px: 2 and 2). The newest fine window then goes in its place, `interactive`; the others follow as `refine` after the same 120 ms, so every panel of a board still has a picture first (most of its window; the rest is a gap until its request lands). A failed coarse pass (or first window) fails the load at once (its error is the panel's), except a refused one (429): the fine pass is sent all the same. Once the fine answer is held, the coarse pass's error counts for nothing |
| the **fill** | `peekFilled` (a panel reads it through `filledOf`, so an answer fetched ahead renders no panel): missing visible buckets drawn from the family's other steps at their own sample times (never resampled), the step nearest the view's by ratio (a tie to the finer); a span nothing covers is a gap. While less than half of the window on screen is held at the view's step, one other step that covers all of the window draws it alone (a fine block beside a coarse rest reads as a change in the data), unless its last value is older than the held blocks' |
| the **busy retry** (`whenFree` in `data/whenFree.ts`, which the [single requests](boards.md#a-refused-request-is-asked-for-again-813) share) | a run at the view's own step, one of whose needed buckets (`need` to its newest) is on screen, that is refused (429 `busy`) is sent again up to three times, after at least 0.5, 1 and 2 s (`BUSY_WAITS_MS`), or after `Retry-After` when that is longer, at most 5 s, plus up to a fifth. It keeps its scheduler slot while it waits, and a release, a view change or a scope change ends the wait; so does leaving the screen (looked at every 100 ms). Coarse passes, flanks and the ladder aren't sent again, except a flank that a view has come to wait for (its `need` then reaches down to that view's bucket) |

A fill is **rank 0** and is the panel's placeholder; the view's own step is **rank 1**. Ranks never
regress: rank 1 is assembled from view-step buckets only. When the rank 1 answer replaces a rank 0
fill of the same key, the line frame's data carries `transition: 'crossfade'`: both engines fade
the series over 150 ms (ADR-0039); under [reduced motion](visual-design.md#reduced-motion-and-the-motion-preference) `ChartFrame` cuts.
Worked numbers at 600 CSS px (1 200 points):

| Window | View step | Coarse step | 3× level | 9× level |
|---|---|---|---|---|
| 1 h | 15 s | none (12 s → 15 s) | skipped (15 s) | 30 s |
| 6 h | 15 s | 60 s | 60 s | 120 s, not prefetched (4 requests or more) |
| 24 h | 60 s | 300 s, skipped (it saves no request) | 300 s, not prefetched | 600 s |

And at 400 CSS px (a quarter-width panel): 6 h is 30 s, coarse 120 s, 3× 60 s, 9× 300 s.

The coarse pass is only a placeholder: once every visible bucket is held at the view's step the
panel shows rank 1, and a coarse answer that lands later (after a range change, behind the range
morph) is stored but never replaces it (`usePanelRun.test.tsx`, "the coarse placeholder gives way").

Zooming out 3× about the centre lands on the 3× level's step and buckets: full resolution, and no
request where that level was prefetched.

## The context gate (#562)

The flanks and the zoom-out ladder are **context**: work that serves a later gesture, not what is
on screen. On a cold board they used to compete with the panels still loading, and auto-refresh
ticks resubmitted (and cancelled) them. The page's store is **gated** (`createRangeStore({
context: 'gated' })` in `useRangeStore`), so a cold line panel sends only its coarse and fine
requests (2 or 3 in all at 6 h, 24 h and 7 d) until the page is quiet.

| Rule | Behaviour |
|---|---|
| foreground | `watchForeground` counts the queries `['data', 'panel', …]` and `['data', 'explore', …]` that are fetching (at most once per microtask after query-cache events) and calls `store.setForeground(n > 0)`. `['data', 'events', …]` never counts |
| gate | shut at creation: context jobs are queued, not started (`scheduler.hold(true)`). It opens `CONTEXT_QUIET_MS` (1 s) after the foreground went quiet, and shuts again as soon as a foreground query fetches (running context jobs finish) |
| ladder | fetched only once **armed**. Arming gestures (`armOnGesture`, capture-phase passive listeners on the document): a pointer press inside a chart frame (`[data-chart-frame]`), a wheel inside one with Alt, Meta or Ctrl (a zoom), or a window key `[ ] - =` (INT-032, `windowKeyAction`). It also arms itself after the gate has stayed open `LADDER_IDLE_MS` (5 s); a busy period restarts that wait, and so does a view retained while open (a view served from held data sends no fetch). Arming advances every retained line view at once |
| disarm | when the last owner is released (a route change), the ladder waits for the next gesture or idle period |
| released while answering | when a panel is released (scrolled out, unmounted) while its coarse or fine pass is in flight, a pass whose response headers have arrived (`RangeRequest.onHeaders`, before the body is read) is kept: it finishes into the store under the usual write and eviction rules, and a returning panel waits on it or reads it held instead of sending it again. A kept pass is aborted when its owner returns with another view (it is superseded), when the last owner goes (the page left the board or Explore), and by the scheduler when a visible request waits at a cap (it is `disposable`: the first to give its slot, before any preemption, and never requeued). A pass with no response yet is aborted as before, and the released panel's load (its owner id is tracked only until its loads settle) stops there instead of sending it again while the panel is away: it ends with what is held (the coarse fill, rank 0), and the returning panel, no longer fresh, loads again; a view change (a pan, a zoom) still cancels the passes it supersedes (PRF-030) |
| refresh ticks | a flank or ladder job in flight (or queued) under the view's refresh epoch at an anchor at most `PREFETCH_MAX_AGE_MS` older covers its buckets (`prefetchCovering`, used by the flanks and the ladder only; the visible run keeps the strict `coveringJob`), so a tick neither resubmits nor cancels it. Refresh now moves the epoch, so it refetches as before |
| attributes | `markContext` mirrors the gate on the root element: `data-range-context` `held` or `open`, `data-range-ladder` `off` or `armed` (read by `e2e:board-context` and the load measurement) |
| eager | `createRangeStore` without `context` (unit tests, an injected store) is **eager**: always open and armed, today's behaviour; `setForeground` does nothing |

Limits and fallbacks:

- A board that is always fetching (a short auto-refresh over slow queries) may never open the
  gate. Pans then fetch with the usual loading state. Panel queries are bounded by the request
  timeout, so a hung request cannot hold the gate for good.
- Until a view's flank for the pan's direction is held (it starts 1 s after the last panel lands),
  a pan or zoom loads its window instead of painting from held data. That flank being held is
  what PRF-028's "fully refined" means on a board.
- Explore's chart shares the store and the gate.

## Memory and bypass

| Holder | Bound |
|---|---|
| segments, pinned included | `STORE_BYTES` 128 MiB; LRU over the unpinned (a segment is pinned while a retained view wants one of its buckets, so the buckets that only the request's length added stay with it) |
| stitched spans of retained views | `ASSEMBLY_BYTES` 64 MiB; flank buckets trimmed outermost first |
| one held span | `HELD_CELLS` 2²¹ series × points (at two points per CSS px a 1 000 px line view holds about 6 000 points with its flanks: about 350 series before it bypasses) |
| responses in flight | at most N ([limits](#limits-by-protocol)); once an identity's series count is known, flank and ladder runs whose needed buckets are past `HELD_CELLS` are not requested |

A segment counts `8 × points × (series + 1) + points × series / 8` bytes. The bounds are checked for
the copy that is stored: first with every bucket the answer brings, then only from `need` on. A
**visible** run over `HELD_CELLS`, a view whose visible buckets alone are (by the series of
those held: checked before it sends more and when its requests are in), a run that still does not fit after evicting every unpinned segment, or a response not
on the grid that was asked for, marks the identity **bypassed**: the panel takes today's single
request (its 500-series cap and notices, `data-store="bypass"`). A flank or ladder run over a bound
is dropped and that identity's flanks stop until its view changes. `createRangeStore({ enabled:
false })` turns the store off (every run takes the single request); the unit suites of the
single-request path use it.

## Gates

`unit:range-store` (`src/data/*.test.ts`, with the level cases in
`rangeStore.oneLevel.test.ts`; `src/boards/rangeView.test.ts`,
`src/boards/usePanelRun.test.tsx`, the Explore case), `e2e:board-overscan` (O1–O6), the Go halves
(`TestPromGridStep`, `TestRangeStepMs`, `TestRangeScopeHeaders`, `TestScopeEpoch`,
`itest:scope-seq`), `e2e:board-context` (C1–C6, the context gate, with the fake transcripts
`context-wave`, `context-slow` and `context-crawl`), `e2e:board-one-level` (the fake's `level` series
is the level a request of its length would get) and the report-only `bench:range-stitch`
(`BENCH=1 npx vitest run src/data/rangeStore.bench.test.ts`).

## Design references

- [ADR-0038](../../designs/adr/0038-page-range-store-and-scope-lease.md),
  [ADR-0039](../../designs/adr/0039-data-crossfade-on-the-seam.md),
  [ADR-0075](../../designs/adr/0075-board-context-waits-for-the-foreground.md) (the context gate),
  [ADR-0087](../../designs/adr/0087-range-requests-of-one-length-per-step.md) (one length per step)
- [T04](../../designs/technical/T04-wire-format-and-data-plane.md) §6.1 (the memory tier), §4.4,
  §5.2, §5.4 v1 notes; T04-017, T04-018
- [T07](../../designs/technical/T07-scene-query-planner.md) T07-011, T07-012 v1, §4.6 v1 note
- [T02](../../designs/technical/T02-vis-engine.md) §4.3 v1 note, T02-007
- [09](../../designs/product/09-performance-contract.md) PRF-026, PRF-027, PRF-028, PRF-030
