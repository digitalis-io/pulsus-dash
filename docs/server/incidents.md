# Incident grouping

The **grouper** (`internal/alerting/incidents`, #678) groups alerts into **incidents** and keeps them
in Postgres. It runs on the alerting leader in every pass, after the evaluator and before the
dispatcher, whether `alerting.delivery.enabled` is true or not. Its readers are the backtest (its
recall and lead time, [alert rules API](alert-rules-api.md#backtest)), since #694 routing by
incident (a policy node with `groupBy: ["@incident"]` pages once per incident,
[routing](alert-routing.md#routing-by-incident)), and since #695 the [incident API](#the-incident-api)
and the [live feed](alert-feed.md#incident-subscriptions).

This page is for developers and operators. The user's view is
[Alerting](../user/alerting.md#incidents); the operator's runbook is
[Operating alerting](../operations/alerting.md#incident-grouping).

Design: [T16](../../designs/technical/T16-alert-evaluator.md) §4.6, §4.6.1 (grouping as built,
the frontier and the stamps) and §4.6.2 (origins, merges, roles and the topology seam, #693; the
writer, #706), [ADR-0080](../../designs/adr/0080-incident-groups-wait-for-the-grouper.md),
[ADR-0081](../../designs/adr/0081-stage-1-origins-reach-the-grouper-as-timed-results.md),
[ADR-0082](../../designs/adr/0082-stage-1-runs-on-the-alerting-leader-once-per-input-set.md),
[T15](../../designs/technical/T15-ai-rca-engine.md) §4.2 (stage 1, [RCA stage 1](rca-stage1.md)),
§4.5.1 (the backtest's history), §4.15 and §5.1 (the incident API and feed, #695), T16-006 (fenced
leader writes), T16-012 (sticky, reserved), T16-026 (acks within one second), T16-042 (merges);
[T12](../../designs/technical/T12-entity-catalogue.md) §5.4 and T12-018 (the topology cache's loader
contract, #707);
[T11](../../designs/technical/T11-postgres-schema.md) §4.5 (the tables, the resolve guard) and
§4.13.1 (the prune bound), T11-003, T11-017 (audit); [ADR-0073](../../designs/adr/0073-leader-elected-alert-evaluation.md),
[ADR-0012](../../designs/adr/0012-derived-state-in-postgres.md); requirements AI-039 (the grouping
store and fold, the topology term), SCN-006 (the grouping seams), EST-046 (the 60 s refresh),
ALR-011 (recall and lead time), IA-009 (`INC-n`),
and the data side of ALR-016, ALR-018, ALR-028, ALR-039, ALR-042 and ALR-043 (#695).

## What groups

An alert (a rule's instance, by its labels hash) **enters** when its transition goes to `firing`,
or to `pending` at SEV1 or SEV2 (early grouping). It **leaves** on `normal`, `resolved` or `paused`.
Other states (`nodata`, `error`, `pending` at SEV3 or SEV4) are ignored. Acks (events with an
`actor`) are never grouped. The alert's entity is its `entity_id` label; no label is no entity.

An entering alert that is not already in an incident is scored against every **candidate**: an
open incident with activity in the last 15 minutes (activity is the latest onset or leave):

```
score = 0.5·[origin] + 0.3·e^(−hops) + 0.2·[within]
within = the onset is in [incident start − 10 min, incident's last onset + 10 min]
```

The best candidate with a score of at least 0.45 is joined (ties: the earlier start, then the lower
number). Otherwise the alert opens a new incident. `origin` holds when the candidate has an
[origin](#origins-merges-and-roles-693) that explains the alert's entity; `hops` comes from the
organisation's [topology](#the-topology-seam) (0 for the same entity; no path otherwise until T12
provides a graph). Since #706 [stage 1](rca-stage1.md) writes every open incident's origin; no
topology or graph is wired in `serve` yet (#720), so stage 1 explains only an incident's own
entities: an alert joins an incident on **the same entity** whose onsets chain within 10 minutes,
or (by the origin term) one whose origin explains that entity. Two incidents whose origins name the
same entity's same episode **merge** (below). An alert without an entity always opens its
own incident (its score is at most 0.2, or 0.7 by an origin, which needs an entity). One topology
hop scores at most 0.31, so the graph alone changes no decision; with an origin it orders
candidates.

| Event | Effect |
|---|---|
| Enter, the alert active in an incident | its last Enter moves; the incident's activity and severity follow |
| Enter, the alert left an incident after this time | an interval already closed: only the incident's start may move earlier |
| Enter, the alert left an incident before this time | it re-enters the latest such incident that is open, or resolved within the last 15 minutes and **not by a human** and **not merged** (reopened; a reopen clears the incident's ack, #695) |
| Enter, otherwise | the candidates above: join, or open a new incident |
| Leave, after the alert's last Enter | the alert leaves; the incident resolves when no alert is active, at the latest leave |
| Leave, otherwise | ignored: it closes an interval already folded |
| Rule deleted at D | every active alert of the rule leaves at D; its Enters at or after D are dropped |
| Analysis (a stage-1 result) | the incident's origin, roles and merges ([below](#origins-merges-and-roles-693)) |

A **human-resolved** incident (resolved through the [API](#the-incident-api), `resolved_by` set) is
never re-entered: its alerts left at the resolve, a Leave of one is ignored, and its next Enter
joins or opens another incident. The database's [resolve guard](#the-resolve-guard) enforces this
against any writer.

An incident's severity is the highest of its alerts' and never lowers. Its title and owner team are
those of the rule of the alert that opened it. Incidents are numbered per organisation from 1
(`INC-n`) in the order they are opened, through `org_sequences`; numbers are never reused. A visit
takes its new incidents' numbers in one statement (`TakeIncidentNumbers`, #737), consecutive in
state order; the sequence row stays locked until the visit commits, so a concurrent visit waits,
and a rolled-back visit uses no number up.

## Order: the watermark and late events

Transition events can commit out of event-time order (ticks of different rules, retries). The
grouper folds in **event-time order** with a bounded wait:

1. Per organisation it keeps a cursor (`after_id`, the last outbox id read) and a **watermark** `w`.
2. Each visit reads up to a batch of transition events after the cursor (1 000, or less after a
   [timeout](#capacity-737)). An event at or before `w` is **late**; the others are **held** in
   `incident_grouper_pending`.
3. The watermark moves to `now − L` (L = 2 minutes, the lateness bound) when the read was not full,
   or to `newest event time − L` when it was (a whole batch). It never moves back.
4. The held events at or before the new watermark are folded in event-time order (time, then
   Cut, Delete, Leave, Analysis, Enter, then rule, labels hash, incident, id). The others stay
   held.

So the result does not depend on arrival order or batch splits as long as an event arrives within
L of its time (`prop:incident-fold-batching`). Without the frontier (below), incidents appear about
**L after onset**.

### The frontier (#694)

The evaluator knows when every transition event before a time is committed, so the grouper need
not wait for the watermark. At the end of each pass the evaluator publishes, per organisation, a
**frontier** F (T16 §4.6.1): the earliest of the pass time and, over the organisation's rules (the
heartbeat rule excluded), the tick of a job in flight, the due tick, and the newest grid tick of a
rule not yet loaded; floored to the microsecond. Every transition event timed strictly before F is
committed. With it:

- an event is **settled** when it is at or before the watermark or strictly before the frontier
  (an event at exactly F may still be in flight); a fresh settled event is late;
- each visit reads the frontier for its own term only (`Progress(org, token)`); after a read that
  was not full the persisted frontier becomes `max(f, F)` (`incident_grouper_state.frontier`); the
  held events settled under the new watermark and frontier fold at once, with the deletions
  settled under them;
- the evaluator never dispatches a tick below its organisation's **floor**, the highest frontier it
  published in the term or read from `incident_grouper_state.frontier` (at its term load and at a
  rule's reload): a due tick below it runs at the floor's next whole millisecond instead (off the
  grid, so the next tick realigns; the grid ticks skipped are missed, `notRun`). So a rule created,
  resumed, rescheduled, restored or reloaded after a publish never writes an event behind a
  frontier already used.

So with no tick in flight an event folds in the pass that commits it. A tick in flight holds F for
at most the query timeout (30 s); with nothing published (a term starting) the watermark applies
(L). The organisations the evaluator wrote in its last pass are visited first, and skip the idle
rule. L itself is unchanged.

A rule deletion is not an evaluator event: a deletion whose `deleted_at` is before the frontier but
that commits after the grouper read the deletions is applied at the next visit, possibly after
events past it were folded (with the watermark alone this needed a delete transaction open for
more than L).

### Stamps and the instance mapping (#694)

Each visit writes, in the same transaction:

| Folded | Written |
|---|---|
| An Enter (an active update, a closed interval, a re-entry, a join, a new incident) | its state transition (`alert_transitions` row at the event's time) stamped with the incident it touched |
| A Leave that ended the alert | its state transition stamped with the incident it left |
| An ignored Leave, a Cut, a Delete; a flag row | nothing |
| Every changed alert, after the fold | `alert_instances.incident_id`: the incident it is active in, else null (only where it still names the incident it left) |
| A recovery's Fresh Enter | no stamp (no transition at the episode start is rewritten); the instance maps to its new incident |

A stamp is written once (`incident_id IS NULL`), the only UPDATE `pulsus_app` may run on
`alert_transitions` (T11 §4.13.1). The dispatcher reads the stamps and, without one (after a
recovery, or for a transition a previous release folded), the membership rows that cover the
episode's start to place an episode in its incident's group. The instance mapping is for readers
of the live state.

A **late** event (for example catch-up ticks after an outage) is folded on its own, first, in the
same visit: it may join or open an open incident (moving its start earlier), but it never touches
a resolved one. Only the open incidents decide it (a late Enter inside a closed interval of a
resolved incident is decided afresh), so the result does not depend on which resolved incidents
the visit's other events happened to load.

## Origins, merges and roles (#693)

Part 1 of #693 builds the grouper's side behind two seams. Since #706 [stage 1](rca-stage1.md)
writes the origin results on the alerting leader; the T12 graph implementing the topology is wired
in #720. Until then stage 1 runs degraded on each incident's own entities.

### Origin results (ADR-0081)

Stage 1 of the AI RCA (T15) answers an incident with an **origin**: a unit (1 to 200 characters), an
origin entity (optional, at most 256), the entities it explains (at most 500, each 1 to 256) and the
origin episode's start (`onset`, #706); or a **clear** (unit `''`, no entity, nothing explained).
The leader's [stage-1 runner](rca-stage1.md) writes it to `incident_origin_results`
(`OrgTx.InsertOriginResult`, after `incidents.ValidateOrigin`, which also sorts and deduplicates
the explained entities and admits a clear). A result is an **event**, not a state read "as of now":

1. Each visit reads up to 1 000 results of the organisation in id order. A result never read before
   is stamped once, in the visit's transaction: `at = StampAt(created_at, w, f) = max(created_at,
   w + 1 µs, f)` over the **committed** watermark and frontier. So a fresh stamp is never settled
   under the bounds already committed: a result is never late, and it folds in event-time order
   with the alerts' events, whichever visit read it (`prop:incident-fold-batching`).
2. The results join the held events as `Analysis` events at `at`; they are due when the watermark
   or the frontier passes `at` (about one evaluator pass with the frontier, else within L). A held
   result does not move a full read's watermark.
3. A folded result is deleted in the visit that folds it; a kept one waits in its table. An
   organisation with result rows is not idle.
4. A visit whose read was full (1 000 rows) leaves the organisation active, so the rest of a backlog
   is read on the next pass, not after the idle delay.
5. A result outside the bounds is deleted, counted as `failed_total{reason="decode"}` and logged
   (`alerting_incident_grouper_decode` with `origin_result`).
6. The recovery deletes every result with the held events, and every stage-1 run record
   (`incident_origin_runs`, #706): none is applied after a cut, and the incidents it opens run
   afresh.
7. **Fold-time validation (#706, ADR-0082 decision A).** A due result that carries an `onset` and
   is not a clear is checked first, in the visit's transaction: is there an active member on its
   entity, in any incident of the organisation, whose instance is `pending` or `firing` with
   `active_at = onset`? If not, its episode ended after stage 1 read it: the result is deleted with
   the folded ones, counted in `dash_alerting_incident_origin_obsolete_total`, logged at debug
   (`alerting_incident_origin_obsolete`) and never applied or merged on. A result without an
   `onset` (the test writer `incidentstest.WriteOrigin`) is not checked; `Fold` stays pure.
8. **The origin term's limits (#706).** Before each fold the grouper checks every loaded open
   incident's origin whose unit names an onset with the same query (to the millisecond): an origin
   whose episode ended (its clear not folded yet), or one more than an hour older than the entering
   alert, scores no origin term. A unit without an onset (the test writer) has no such limit.
9. **The clear.** A clear removes the incident's origin (`origin_*` null) and sets every member's
   role to `none`; it never merges. A clear for a merged incident is ignored.

### OnCommit (#706)

`Options.OnCommit(w, org, incidents)` is called after each **committed** organisation visit
(never a fenced, failed or rolled-back one) with the pass's writer, the organisation and the
incidents the visit changed that are open and not merged after it (in state order; the recovery's
fresh incidents included). `serve` wires it to the stage-1 runner's queue (`rca.Runner.Enqueue`,
non-blocking). A visit that changed nothing calls nothing.

### The origin term and roles

An Analysis applies only to an incident that is loaded, open and not merged; otherwise it is
ignored (and still deleted). The incident takes the origin (`origin_unit`, `origin_entity_key`,
`origin_explained`, `origin_at`), replacing any earlier one: a later result may change the unit,
and nobody leaves. While it has an origin, an entering alert whose entity the origin explains
scores the origin term (0.5) against it: with the 0.2 of an onset within 10 minutes it joins
(0.7), on its own it still clears 0.45. A late Enter may join an open incident by its origin,
never a resolved or merged one.

Every member has a **role** (`incident_alerts.role`): `origin` when its entity is the origin
entity, `victim` when the origin explains its entity, `none` otherwise or without an origin. Roles
are recomputed after an Analysis, a merge, and a join or re-entry into the incident; a member row
is written only when its role changes.

### Merges

After an Analysis sets incident c's origin, its **merge set** is c and every other open incident
whose origin has the same unit, **less** every incident with a sticky member (T16-012) or resolved
by a human. If c was removed, or fewer than two remain, nothing merges. Otherwise the earliest of the
set in number order (the lowest number; incidents opened in the same visit come last) survives and
every other one merges into it, in number order (T16-042):

| Who | Effect |
|---|---|
| Each member m of the loser s, into the survivor t | t's copy (or s's copy when t has none): **active** when either copy is (left time cleared), joined at the earlier join, last entered at the later; both inactive: the earlier join, the later last Enter and the later leave |
| s's active members | end at the result's time `at` |
| t | the earlier opening, the later onset and activity, the higher severity, the result's origin, roles recomputed |
| s | resolved at `at`, `merged_into = t`, its activity at least `at`; its own origin, title and ack stay (the ack is frozen from the merge on) |
| Every incident merged into s | now names t (path compression): one hop, always to an unmerged incident |

A merge adds no transition stamp and sends nothing: the groups already placed keep their keys
(ADR-0077 §3, ADR-0080), an alert's later episode follows its latest Enter stamp
([routing](alert-routing.md#merges)), and a moved active alert's `alert_instances.incident_id`
names the survivor. A merged incident never changes again (the guard below), is never re-entered,
joined or merged, and its alerts re-enter their copies in the survivor.

### Writes, in order

In the visit's transaction, after the fold:

1. every changed incident; one merged in this fold is written with its merge cleared (a new one is
   its members' foreign key);
2. every changed member, the moved ones included: the losers are not frozen yet, so the guard lets
   their leaves through;
3. the ack clearing of reopened incidents (#695), before any merge is set, so an incident
   reopened and merged in one fold loses its ack;
4. the incidents merged in this fold, with `merged_into` (the final survivor) and resolved; then
   `RepointMerged` per merge, in fold order, for the incidents merged earlier and not loaded. From
   here the guard freezes them, their members and their ack;
5. the transition stamps (none from a merge) and the instance mapping (#694).

### The topology seam

`Options.Topology` (`incidents.TopologyFunc`, `func(ctx, org) (Hops, error)`) is the
organisation's topology for one visit, asked only when the visit folds something; nil (as `serve`
wires it in this release) is `SameEntity` for every organisation. `incidents.GraphHops(g)` turns an
`incidents.Graph` (`Neighbours(e)`: the entity keys one hop away, dependency and runs-on edges in
both directions; stage 1's scope uses the same interface) into Hops: 0 on the same entity, else a breadth-first search up to 3 hops; -1
beyond 3, for no entity, or once the search visited more than 10 000 entities. A topology error
makes the visit use `SameEntity`, counts `dash_alerting_incident_topology_unavailable_total` and
logs `alerting_incident_topology_unavailable` (warn); the visit commits.

### The topology cache (#707 part 1)

`incidents.TopologyCache` is the topology for the leader's grouper: its `Topology` method is a
`TopologyFunc` that answers from memory, and its `Run` loads organisations' graphs in the
background through an `incidents.GraphLoader`. **It is not wired in `serve` yet**: the loader over
the T12 entity tables is part 2 (#720), so `Options.Topology` stays nil and every decision is
unchanged. Part 2 sets `Topology: cache.Topology` and runs `cache.Run` beside the grouper.

**The snapshot.** `BuildSnapshot(ctx, GraphData, maxEdges)` turns a loader's `GraphData` (its
edges, its aliases from a non-canonical `entity_id` value to the canonical key, and `AsOf`) into an
immutable `Snapshot`: the keys interned in byte order, every edge in both directions, sorted
neighbours, with self-loops, edges with an empty key and duplicates dropped, and the aliases whose
key and value are non-empty and differ. It fails with `ErrGraphTooLarge` over the edge cap (checked
first) and with `ctx.Err()` at the start of each phase, every 65 536 steps of each pass (edges,
keys, pairs, rows, aliases; across the rows, a row over 65 536 entries is radix sorted with
checks in its passes) and before it returns. The one step that cannot stop part-way is the sort of
the keys (strings): about 0.3 s for the 1.3M keys of `bench:incident-topology-estate`, and a job
overrunning its deadline there is still bounded by abandonment at `JobTimeout + Grace`. `Snapshot.Hops()` is one visit's
`Hops`, equal to `GraphHops` over the same graph after both sides are canonicalised: the hop search
from an entity keeps its **ball** (the first 10 000 keys the breadth-first search discovers within
3 hops, neighbours in ascending order) and answers the least hop of the candidate's keys in it. The
closure memoises balls up to 1 000 000 entries in total (past that, a ball is computed and dropped),
so one Enter's candidates cost a lookup each. An empty snapshot answers exactly `SameEntity`.

**The answers.** `Topology(ctx, org)` takes the mutex only, never calls the loader and never waits
on a load. An entry's **answer** is a snapshot, or `none` when the loader returned `ErrNoGraph` (the
organisation has no graph), with `freshAt` = the earlier of the source's `AsOf` and the job's start
(`none`: the start).

| Entry for the organisation | Answer | Side effect |
|---|---|---|
| absent | `ErrTopologyLoad` | entry created; `Run` woken |
| no load finished yet, or every load so far failed | `ErrTopologyLoad` | asked time updated |
| `none`, age ≤ `Stale` | `SameEntity` (not an outage, not counted) | `Run` woken if due |
| `none`, age > `Stale` | `ErrTopologyStale` | `Run` woken |
| snapshot, age ≤ `Stale` | the snapshot's `Hops()` | `Run` woken if due |
| snapshot, age > `Stale` | `ErrTopologyStale` | `Run` woken |

The age is `Clock() − freshAt`, both on the Postgres clock. Only `ok` and `none` loads replace an
answer; a failed or too-large load keeps it, so it expires after `Stale` either way. On an error
the grouper uses `SameEntity`, counts `dash_alerting_incident_topology_unavailable_total` once and
commits the visit. A new leader counts that metric until its first load of an organisation.

**Scheduling.** `Run` is one dispatcher plus at most `Workers` job goroutines. It dispatches every
second, on a wake and whenever a job ends; each dispatch:

1. abandons the jobs started more than `JobTimeout + Grace` ago: the slot is freed, the
   organisation is marked **stuck** until the job's goroutine exits (even across an idle
   eviction, so a loader that ignores its ctx leaks at most one goroutine per organisation), and
   its late result is discarded;
2. drops the entries not asked for `Idle` and without a job (their edges leave the gauge);
3. starts the due loads, earliest due first, while slots are free. A never-loaded organisation is
   due from its **first** ask, which later asks do not move, so it keeps its place in the queue;
   equal due times go in arrival order (first ask), never by organisation id. An organisation is due when it
   has no job, is not stuck, and was never loaded or its last job **started** `Refresh` ago. One
   job per organisation, never two at once: a job longer than `Refresh` is followed at the next
   dispatch after it ends.

A job loads and builds under one `JobTimeout` deadline, without the mutex. When `Run`'s ctx ends,
it stops dispatching, waits at most `Grace` for the jobs in flight and closes; a result arriving
after that, or from a cancelled job, changes nothing and counts nothing. A result returned after
the job's `JobTimeout` (by a loader or build that overran its deadline) counts as `error` and
keeps the answer, whether it was a graph or `ErrNoGraph`.

| Option | Default | Meaning |
|---|---|---|
| `Refresh` | 60 s (EST-046) | the nominal start cadence of an organisation's loads, not a completion bound |
| `Stale` | 5 min | the age past which an answer expires |
| `Idle` | 10 min | an entry not asked for this long is dropped |
| `JobTimeout` | 20 s | one job's deadline, load and build together |
| `Grace` | 5 s | past `JobTimeout + Grace` a job is abandoned; `Run` waits this long when stopping |
| `Workers` | 4 | job slots |
| `MaxEdges` | 3 000 000 | the edge cap of one organisation's graph |

`Loader` and `Clock` (the grouper's clock) are required.

**The loader contract** (part 2 must meet it, [T12](../../designs/technical/T12-entity-catalogue.md)
§5.4): `LoadGraph(ctx, org)` reads only `org` (under RLS on the read pool), returns dependency and
runs-on edges between canonical keys plus the aliases to them, returns within 1 s of ctx's
cancellation or deadline, and sets `AsOf` to the source's last completed refresh, at most 60 s
before the read and advancing on every refresh.

**Capacity.** Healthy organisations' (load + build), plus each failing one's `JobTimeout + Grace`
+ 1 s detection tick, must sum to at most 0.8 × `Refresh` × `Workers` per refresh: 192
worker-seconds at the defaults. The supported tiers, and the bounds they give a healthy
organisation (queue wait Q, the gap between two successful completions, and the worst age, which
includes the 60 s `AsOf` lag the contract allows):

| Tier | Organisations | Per organisation | Q | Completion gap | Worst age (vs `Stale` 300 s) |
|---|---|---|---|---|---|
| Standard | ≤ 48, ≤ 2 timing out | ≤ 250 000 edges; load ≤ 2 s; build ≤ 1 s | 46.75 s | ≤ 111 s | ≤ 171 s |
| Large estate | ≤ 8, ≤ 1 timing out | ≤ 3M edges; load ≤ 8 s; build ≤ 8 s | 30.5 s | ≤ 108 s | ≤ 168 s |

Inside a tier a healthy organisation's answer never expires. Beyond one, answers can expire (watch
`dash_alerting_incident_topology_refresh_lag_seconds`); the hops are then `SameEntity`, never wrong.

**Leader memory.** Only the leader asks, so only the leader holds snapshots; a former leader's
entries drop after `Idle`. A 2.2M-edge estate's snapshot plus its loaded data takes about 200 MB
(`bench:incident-topology-estate` bounds it at 400 MB); while an organisation reloads, its old and
new snapshots coexist, for at most `Workers` organisations at once. A visit's `Hops` closure adds
4 bytes of scratch per key of the organisation's graph (about 5 MB for that estate) on its first
hop search, plus its memo.

## One visit

Every visit is one fenced, organisation-bound transaction (`leader.Writer.Write`): the state row is
read `FOR UPDATE`, then the events, the held events, the deletions (`alert_rules.deleted_at` of the
rules of the folded events and of the rules with active alerts), the incidents the fold may touch
(open ones, and those resolved at or after the earliest folded time − 15 minutes, with their
alerts), the fold, the new numbers, the changed rows, the held rows, and the cursor and watermark.
A deposed leader's visit fails on the fence and writes nothing; the next term resumes from the
committed state. A visit is written even when it reads nothing, so the watermark moves and a
deleted rule's alerts leave once the watermark passes the deletion.

Organisations are visited round-robin, those the evaluator's last pass wrote first; no new
organisation is started after 300 ms of a pass. An organisation whose last visit read nothing and
held nothing is visited every 5 s, not every pass, unless the evaluator just wrote it.
The organisation list is cached for 10 s.

### Capacity (#737)

**Indexed candidates.** Without a topology (every organisation until #720) an Enter scores only
the open incidents with a member on its entity or an origin explaining it: any other incident
scores at most the time term (0.2), below the 0.45 to join, and an Enter without an `entity_id` has
no candidate and opens its own incident. A stage-1 result's merge set reads only the incidents with
its unit. With a graph's hops the fold scans every open incident but scores only those whose origin
or time term holds. Either way the result is the scan's (`TestFoldIndexedEqualsScan`), and
`FoldCtx` stops a cancelled visit within 256 candidates.

**The visit goroutine.** Each visit runs in its own goroutine under a 2 s deadline (the fenced
transaction's budget), and the pass waits for it at most 2.1 s. One that has not returned by then
is left behind: the pass goes on to the next organisation, the organisation's batch halves,
`dash_alerting_incident_grouper_failed_total{reason="overrun"}` counts it and
`alerting_incident_grouper_overrun` is logged once. While it runs, passes skip that organisation
(counted as `overrun` each time) and visit the others. It never commits late: its context ends
before COMMIT, so it rolls back. If it did commit just in time, its outcome is applied (idle state,
metrics, OnCommit) by the next pass under the same term; otherwise it is discarded.

**The adaptive batch.** Each organisation's batch starts and is capped at 1 000 events. A visit
that fails on its deadline or a Postgres statement timeout (SQLSTATE 57014) halves it, not below 16;
three commits in a row double it. Other failures leave it. It bounds the outbox read and the
origin results, and a full read is one of a whole batch. It does not bound the held events that
become due together (step 4 above).

**Loading** the open incidents, with their members, is still one read per visit, O(open
incidents): at hundreds of thousands of open incidents even a small batch may overrun, which the
`overrun` and `tx` counters and the bench's `grouper-backlog` show.

## The outbox prune and recovery

The dispatcher's daily prune deletes consumed outbox events after 7 days
([retention](alert-dispatcher.md#retention)). A consumed **transition** event is deleted only once
the grouper read it: its id is at or below the organisation's cursor. Before an organisation's
first grouper visit (no state row) none is deleted. The other event kinds are never read by the
grouper and are pruned as before.

If a consumed transition event above the cursor was consumed more than the **hard cap** (14 days:
the 7-day keep plus 7 days) before the Postgres time, the prune first marks the grouper failed
(`failed_at`, Postgres time, log `alerting_incident_grouper_pruned` at error) and then prunes past
the cursor. The mark waits for a grouper visit in flight, so the two never interleave.

**A previous release's prune.** A schema-28 binary prunes consumed events after 7 days without
honouring the cursor. If it leads for longer than that (a long rolling upgrade, or a rollback),
events the grouper never read may be gone. Every visit of a running grouper writes `updated_at`
(the last visit, Postgres time), empty and idle visits included (an idle organisation is still
visited every 5 s). So at the start of every visit, when `updated_at` is more than 6 days old (the
7-day keep minus a day of margin), this release's grouper did not run for long enough for such a
prune: whatever the cursor and the event times say, it logs `alerting_incident_grouper_pruned` at
error, marks itself failed at the Postgres time and recovers at once. The gap then reads as
unavailable instead of silently incomplete. The check is conservative: a grouper stopped for more
than 6 days for any reason recovers the same way, and an organisation whose grouper keeps visiting
never does, however old its cursor.

The grouper's next visit then **recovers** with a clean cut, in one transaction:

- every open incident ends at `failed_at` (its active alerts leave then, or at their last Enter if
  later);
- every live alert (firing, or pending at SEV1 or SEV2, of a rule not deleted) enters afresh at
  the start of its current episode; these alerts group only among themselves;
- nothing from before the recovery is replayed: the held events are deleted, the cursor moves to
  the organisation's highest outbox id and the watermark to `now − L` (the frontier is kept);
- each live alert's instance maps to the incident it entered (`alert_instances.incident_id`);
- `gap_until` is set to the recovery time, read from Postgres in the recovery's transaction (as
  `failed_at` is: neither uses a replica's clock), so the cut incidents always end before it:
  incident history before it may be incomplete;
- `failed_at` is cleared, and later events fold normally.

The lag gauge (below) rises long before the cap is reached.

## The incident history (backtest)

`incidents.Source` is the backtest context's `core.IncidentSource`. For the query's entities and
window it reads, in one snapshot transaction under the request organisation's RLS:

| Step | Rule |
|---|---|
| No entity | `{available: true, incidents: []}`, no read |
| Data scope | the entities outside the caller's data scope (the one the backtest's data read uses) are dropped first, silently: the answer is the one for an entity with no incidents. Until T10 an `entity_id` label cannot be placed under scope clauses, so only the full tenant covers entities; a restricted or unset scope covers none (fail closed) |
| Health | the grouper failed, or `gap_until` after the window's start: `{available: false}` |
| Read | the incidents with an alert on one of the entities overlapping `[from, to]` (both ends inclusive; an open incident has no end), in start order, at most the limit (1 000) plus one |
| Answer | `truncated` when more matched; each incident's id (uuid), start, end (null while open) and its alerts' distinct entities in scope, sorted |
| Error | returned; the route answers 503 |

History starts when grouping started (the retained outbox, about 7 days, is grouped at the first
visit). A window before that answers `available: true` with fewer incidents: grouping did not exist
yet, nothing was lost.

## Tables (migration 29)

| Table | Holds | Written by |
|---|---|---|
| `org_sequences` | `(org_id, kind)`, `next`: kind `incident` numbers `INC-n` (its `INV-n` will share n) | the grouper |
| `incidents` | number, title (1 to 200 characters), severity, `open` or `resolved`, owner team, `opened_at` (earliest onset), `last_onset_at`, `last_activity_at`, `resolved_at` (set exactly while resolved) | the grouper |
| `incident_alerts` | one row per alert and incident: `entity_key`, `joined_at`, `last_enter_at`, `active`, `left_at` (set exactly while inactive), `sticky` (reserved for human merges and splits, T16-012) | the grouper |
| `incident_grouper_state` | per organisation: `after_id`, `cursor_at` (the event time of the last event read), `watermark`, `fencing`, `created_at` (the first visit), `updated_at` (the last visit), `failed_at`, `gap_until` | the grouper; the prune sets `failed_at` |
| `incident_grouper_pending` | the held events: id, time, rule, labels hash, body | the grouper |

All five carry the RLS template (T11-003). See [Server database](database.md#schema-migration-29).

Migration 33 (#694) adds `incident_grouper_state.frontier`, the dispatcher's `incident_routes` and
`incident_route_fallbacks`, and the app role's `UPDATE (incident_id)` on `alert_transitions`
([Server database](database.md#schema-migration-33)).

Migration 34 (#695) adds `incidents.acked_at`, `acked_by`, `unacked_at` and `resolved_by`, the
resolve guard and the feed's NOTIFY triggers on both incident tables; `migrate` then builds the
follow-up index `incident_alerts_member_active (org_id, rule_id, labels_hash) WHERE active` (the
feed rows' incident) concurrently ([Server database](database.md#schema-migration-34)).

Migration 35 (#693) adds `incidents.merged_into`, `origin_unit`, `origin_entity_key`,
`origin_explained` and `origin_at`, `incident_alerts.role` (default `none`), the
`incident_origin_results` table (RLS template; the app role may select, insert and delete, and
update `at` only) and extends the resolve guard to merged incidents; `migrate` then builds the
follow-up index `incidents_merged (org_id, merged_into) WHERE merged_into IS NOT NULL` concurrently
([Server database](database.md#schema-migration-35)).

## The incident API

Since #695 (part 1) the history service (`internal/alerting/history`, `incidents.go` and
`incidentwrite.go`) is also `core.AlertIncidents`, behind five hand-written routes
(`internal/gateway/incidents.go`, [state and history API](alert-history-api.md#incidents)):

| Route | Permission | Answer |
|---|---|---|
| `GET /api/dash/v1/alerting/incidents?status&from&to&limit&cursor` | `alert.rule.read` | `IncidentPage`, number descending; `status` `open` (default), `resolved` or `all`, and the window, both on the incident derived as below; `limit` 1 to 200 (default 50); a page scans at most 10 × `limit` incidents and, cut there, is short with a `nextCursor` |
| `GET …/incidents/{id}` | `alert.rule.read` | `IncidentDetail`: the incident, at most 200 members (active first, then by joined time) and each member's lane |
| `POST …/incidents/{id}/ack`, `…/unack` | `alert.ack` | `Incident` as the write's transaction reads it |
| `POST …/incidents/{id}/resolve` | `alert.ack` | `Incident` |

The id is `INC-n` (`^INC-[1-9][0-9]{0,17}$`). Reads run in one READ ONLY snapshot with a 5 s
statement timeout, the organisation's redaction policy and its instance key, as the alert history
reads do; a restricted data scope is refused (403 `scope.restricted`).

### Who sees what

Only the members whose rule the caller may read count (**R**; A is R's active members): the
gateway's readable set pins each rule to its owner team, and the read check is asked about each
rule as the snapshot sees it (T11-024, #530). An incident with R empty is **hidden**: the list never
shows it, the feed never sends it, and the detail and every write answer the unknown incident's
404 (the same body for an id that does not parse, an unknown number, another organisation's and a
hidden incident). Every member-derived value is computed from R:

| Field | Value |
|---|---|
| `id`, `number`, `ackedBy`, `ackedAt` | stored |
| `status`, `resolvedAt` | `open` iff A is not empty; else `resolved` at the latest `left_at` over R |
| `resolvedBy` | stored, only while the derived status is `resolved` |
| `severity` | the highest head-spec severity of R's rules |
| `openedAt`, `lastOnsetAt`, `lastActivityAt` | the earliest `joined_at`, the latest `last_enter_at`, the latest `last_enter_at` or `left_at`, over R |
| `unownedSince` | absent when acked or A is empty; else the later of `unacked_at` and the earliest `last_enter_at` over A |
| `careScore` | the interim care score below, from `severity`, `status` and \|A\| |
| `alertCount`, `activeAlertCount` | \|R\|, \|A\| |
| `title`, `firstEntity` | R's earliest-joined member's (ties: rule, labels hash) current rule title and entity, redacted |
| `entityIds` | R's distinct entities, redacted as the `entity_id` label is, sorted, at most 50 |
| `originEntity` | the entity of R's earliest-joined member with role `origin`, redacted; absent when none (#693) |
| `mergedInto` | the detail only: the incident a merged incident merged into (always the survivor, one read) |

Each member of the detail carries its `role` (`origin`, `victim` or `none`). A merged incident is
never listed (`open`, `resolved` and `all` leave it out, as do the feed's snapshot and rule notices
and the backtest's history); its detail still answers, resolved, with `mergedInto`. A merged
incident's members are a subset of its survivor's, so naming the survivor reveals nothing.

The stored severity, title, status, times and owner team never reach the wire, so a hidden
member's severity, title, onset or re-entry never shows. A caller who reads only some members can
see an incident resolved that is still open for others.

**Care score (interim, ALR-028 data).** Open: `w × (0.5 + 0.05 × min(active, 10))` with `w` = 1.0,
0.7, 0.4 and 0.2 for SEV1 to SEV4; resolved: 0; rounded to 3 decimals. Part 2's room orders by it.

### Lanes (ALR-039 data)

The detail's timeline is `[openedAt − 15 min, resolvedAt or now]`, at most its last 7 days. Per
member: its state spans (the state before the window starts at the window; `normal` spans are not
shown; the last one has no `to` while the instance is still in it), its human acks and unacks (flag
rows changing the ack bit), and its notifications (sent as, integration kind, outcome). A lane with
more than 500 transitions or 200 notifications in the window keeps the first ones and is
`truncated`.

### Writes

Each write is one organisation-bound transaction from any replica (no fence), with a 1 s lock
wait and 2 s statements (503 `query_timeout` past them):

| Write | In order | Audit |
|---|---|---|
| ack | lock the incident; unknown or R empty: 404; merged into another (#693): 409 `alerts.incident.merged`, nothing written or audited (its ack is frozen); derived `resolved`: 409 `alerts.incident.notOpen`; already acked: the answer, no write; else `acked_at` = the Postgres clock, `acked_by` = the caller | `incident.ack` `{"acked": true}` |
| unack | lock; 404 as ack; merged: 409 as ack; not acked: the answer; else the ack columns cleared and `unacked_at` = the clock | `incident.unack` `{"acked": false}` |
| resolve | the grouper's state row `FOR SHARE` (no row: 404); lock; 404 as ack; a member whose rule the caller may not read: 403 `forbidden` `incident.partialRead` (after the 404, so a hidden incident is never confirmed); resolved: the answer; else every active member leaves at t, the incident is resolved at t by the caller, and the instances stop naming it | `incident.resolve` `{"members": n}` |

An incident ack acks no member alert (bulk ack is ALR-037's) and changes no routing group. The
resolve's `FOR SHARE` waits for a grouper visit in flight (which holds the row `FOR UPDATE`), and a
later visit waits for the resolve: lock order is the state row, then the incident. Ack and unack
take no state lock; the grouper changes the ack columns only when it reopens an incident, on the
locked row. A reopen clears the ack (also when the leave and the re-entry fold in one visit), and
the incident is unowned from the re-entry.

### The resolve guard

Migration 34's `pulsus_incident_resolve_guard` (BEFORE UPDATE on `incidents`, BEFORE INSERT OR
UPDATE on `incident_alerts`), extended by migration 35, keeps a human resolve and a merge against
**any** writer, this release's grouper, a previous release's grouper or any statement of
`pulsus_app`. An incident is **frozen** once `resolved_by` or `merged_into` is set:

- an update of a frozen incident keeps `status = 'resolved'`, its `resolved_at`, its `resolved_by`
  and its merge: `merged_into` may be re-pointed to another incident (the path compression) but
  never cleared; a **merged** incident also keeps its ack (`acked_at`, `acked_by`), so neither a
  previous release's reopen of it nor any ack clearing changes it (other columns may still move);
- a member of a frozen incident is never inserted (the row is skipped), never changed and never
  moved out of it or into it (the row stays as it was).

The resolve itself ends the members before it sets `resolved_by`, so the guard never stops it. The
guard is what keeps a resolve during a rolling upgrade: a previous release's grouper believes it
reopened the incident, and nothing it writes to it sticks ([roll residual](../operations/alerting.md#incident-acks-and-resolves)).

The feed: [incident subscriptions](alert-feed.md#incident-subscriptions).

## Metrics and logs

| Metric | Type | Meaning |
|---|---|---|
| `dash_alerting_incidents_opened_total` | counter | incidents opened (leader only) |
| `dash_alerting_incident_grouper_failed_total{reason}` | counter | `decode`: an event body or an invalid origin result skipped; `tx`: an organisation visit rolled back (retried next pass); `overrun`: a visit left behind past 2.1 s, or a pass that skipped its organisation while it ran (#737) |
| `dash_alerting_incident_topology_unavailable_total` | counter | visits whose organisation topology failed: they scored hops as `SameEntity` (#693) |
| `dash_alerting_incident_topology_loads_total{result}` | counter | topology cache loads: `ok`, `none` (no graph), `error`, `too_large`; all four start at 0 (#707) |
| `dash_alerting_incident_topology_edges` | gauge | distinct edges the topology cache holds, over its organisations (#707) |
| `dash_alerting_incident_topology_abandoned_total` | counter | topology jobs abandoned past `JobTimeout + Grace` (#707) |
| `dash_alerting_incident_topology_refresh_lag_seconds` | gauge | the oldest cached topology answer's age, set at each dispatch (#707) |
| `dash_alerting_incident_origin_obsolete_total` | counter | stage-1 results discarded at fold because their origin episode was no longer live (#706) |
| `dash_alerting_incident_grouper_lag_seconds` | gauge | age of the oldest transition event above any organisation's cursor (every replica, with the [backlog gauges](../operations/alerting.md#the-backlog)) |

Logs: `alerting_incident_grouper_failed` (warn: `stage`, `org`, `batch` for a visit, `error`),
`alerting_incident_grouper_overrun` (warn: `org`, `waited`, `batch`; once per visit left behind),
`alerting_incident_grouper_decode` (warn: `org`, `event` or `origin_result`),
`alerting_incident_topology_unavailable` (warn: `org`, `error`), `alerting_incident_topology_load_failed`
(warn: `org`, `result` = `error`, `too_large` or `abandoned`; never the loader's error text, which
may name entities, T12-018), `alerting_incident_origin_obsolete` (debug: `org`, `origin_result`,
`incident`), `alerting_incident_grouper_recovered`
(warn: `org`, `failed_at`, `gap_until`, `live`, `opened`), `alerting_incident_grouper_visit` (debug,
with `merged`)
and `alerting_incident_grouper_pruned` (error), from the prune at the hard cap or from the grouper
when a previous release's prune deleted events it never read.

## Limits

- Until the T12 graph is wired (#720), stage 1 explains only an incident's own entities: grouping
  and merges are by the same entity (merges on the same episode only).
- 1 000 origin results per organisation visit; a hop search stops at 3 hops or 10 000 entities.
- The topology cache: 3 000 000 edges per organisation (`ErrGraphTooLarge` keeps the previous
  answer), a memo of 1 000 000 ball entries per visit, and no loader in `serve` until #720.
- With the evaluator's frontier an incident appears in the pass that commits its first event; a
  tick in flight holds it for up to 30 s, and without a published frontier it waits for L (2 min).
- 1 000 events per organisation visit at most (16 at least after timeouts); 300 ms per pass before
  no new organisation starts; a visit waited for at most 2.1 s.
- Loading the open incidents is O(open incidents) per visit (a targeted load is a follow-up).
- The history read returns at most 1 000 incidents (`truncated` beyond).
- The history is unavailable while the grouper is failed, and for windows starting before its gap.

## Not built yet

These follow #678 (T16 §4.6, §4.8, §4.15):

- the T12 graph behind the topology cache and stage 1's graph: the `GraphLoader` over the T12
  entity tables, its RLS itest, the estate bench with the Postgres read, the `serve` wiring and
  the production-wired storyboard replay `e2e:storyboard-f0` (#720, after #383, #326, #335 and
  #331);
- the ownership seam of owner-of-origin routing (#703 part 1 builds the routing behind it, see
  [routing](alert-routing.md#routing-to-the-owner-of-the-origin); #723 maps teams to contact points);
- the rest of #695, each its own part: the incidents room in the client (part 2: the live list in
  care order, member swimlanes, the chrome's `⚠ n` from `myUnacked`), human merge and split with
  `sticky` (part 3), `INV-n` investigations (part 4), and the calendar and archive search (part 5).

## Tests

`TestScore`, `TestClassify`, `TestFold*` (with `TestFoldLateEnterLoadIndependent`), `TestSettle`, `TestApplyDeletions` and
`prop:incident-fold-batching` (`TestFoldBatching`: 300 seeded random histories, any arrival order
within L and any batch split, the state reloaded between passes, equal to one fold); the
`itest:incident-grouping` itests `TestGrouper*` (numbers, fencing, deletions, the reap, bad bodies, `TestGrouperN1PruneGap`, `TestGrouperN1PruneGapNoCursor`, `TestGrouperN1PruneGapEarlyTransition`),
capacity (#737): `TestFoldIndexedEqualsScan`, `TestFoldScoresOnlyCandidates`,
`TestFoldMergeSetIndexed`, `TestFoldCtxDeadline`, `TestFoldBatching` with nil hops too, and the
itests `TestGrouperBatchShrinks`, `TestGrouperVisitOverrun`, `TestGrouperNumbersInFoldOrder`,
`TestTakeIncidentNumbers` and `TestNumbersRollBackWithVisit` (`internal/store`),
`TestIncidentSourceHistory`, `TestIncidentSourceRLS` and `TestIncidentSourceScope`; the prune's `TestPruneHonoursCursor`,
`TestPruneHardCapAndRecovery`, `TestRecoveryLostReentry`, `TestRecoveryDropsPending`,
`TestRecoveryLongGap`, `TestProlongedFailure` and `TestRecoverySkewedClock` (`internal/alerting/dispatch`); the real-source
case of `itest:backtest-route` (`TestBacktestContextPostgres`, which writes
`wire/fixtures/backtest-context/history.json` with `-update`, read by the client's figures test);
`TestServeGroupsWithoutDelivery`; and `TestIncidentsOldBinary` (`make itest-old-binary`).

Routing by incident (#694): `TestSettleFrontier`, `TestFoldStamps` and the frontier in
`prop:incident-fold-batching` (each batch split with a random frontier at or before the earliest
event still to arrive: the same incidents and stamps, nothing late); the itests
`TestGrouperFrontierFoldsNow`, `TestSettleFrontierPersistedEqualTime`, `TestGrouperStampsTransitions`
and `TestGrouperVisitsWrittenOrgFirst`; the evaluator's `TestProgressFrontier` and `TestDueTickFloor`;
and `e2e:one-page-per-incident`'s `TestFrontierLifecycle` (`cmd/pulsus-dash`).

The incident API (#695 part 1): `TestCareScore`, `TestParseIncidentID`, `TestFoldHumanResolvedNoReentry`
and `TestIncidentRoutes` (the routes and the spec); `itest:incident-api`: `TestIncidentList`,
`TestIncidentDetail`, `TestIncidentMixedVisibility`, `TestIncidentReadFilter` (history),
`TestIncidentAckUnack`, `TestIncidentAckClearedOnReopen`, `TestIncidentResolve`,
`TestIncidentResolveVisibility`, `TestIncidentResolveWaitsForGrouper`, `TestIncidentWritesRLS`,
`TestIncidentResolveGuard` and `TestMigration34` (store); `itest:incident-feed`: the `TestFeedIncident*`
tests (feed) and `TestNocQueueOneIncident` (`cmd/pulsus-dash`); and `TestIncidentAPIOldBinary` and
`TestKeepsHumanResolveOldBinary` (`make itest-old-binary`).

Origins, merges and roles (#693 part 1): `TestLessAnalysis`, `TestGraphHops`, `TestValidateOrigin`,
`TestStampAt`, `TestSettleFullIgnoresAnalysis`, `TestFoldOriginJoins`, `TestFoldOriginMerge`,
`TestFoldMergeSkips`, `TestFoldMergeStickyLowest`, `TestFoldMergeIntervals`,
`TestFoldMergedNoReentry`, `TestFoldOriginChange` and the results and merges in
`prop:incident-fold-batching` (0 to 4 results per sequence, stamped at their first read, with
`GraphHops` over e1–e2–e3: the same incidents, roles, origins, merges and stamps, nothing late, at
least 100 merges over the 300 sequences); the itests `TestGrouperOriginResults`,
`TestGrouperOriginNeverLate`, `TestGrouperMergeWrites`, `TestGrouperMergeChainCompressed`,
`TestGrouperTopology`, `TestIncidentStoryboardGrouping` (SCN-006 through the seams, with the test
writer `incidentstest.WriteOrigin` and a fixture graph) and `TestIncidentHistoryExcludesMerged`;
`TestRecoveryDropsOriginResults` (dispatch); `TestMergeGuard`, `TestOriginResultsRLS` and
`TestMigration35` (store); `TestIncidentMergedReads` (history); `TestFeedIncidentMerged` (feed);
and `TestIncidentOriginsOldBinary` (`make itest-old-binary`).

The topology cache (#707 part 1): `TestBuildSnapshot`, `TestBuildSnapshotTooLarge`,
`TestSnapshotStoryboardChain`, `TestSnapshotAliases`, `TestSnapshotEmptyIsSameEntity`,
`TestSnapshotHopsEqualsGraphHops`, and the `TestCache*` tests (the answers, staleness, refresh,
idle drop, per-organisation isolation, cancellation during a load and a build, abandonment, logging,
and `TestCacheRefreshCadence`: the tiers' completion gaps and ages under a fake clock); the itests
`TestGrouperTopologyCacheJoins` and `TestGrouperTopologyCacheUnavailable`; and
`bench:incident-topology-estate` (`make bench-incident-topology`: `TestTopologyEstateBudget`, with
the report-only `BenchmarkTopologyEstateHops`).

The writer (#706): `TestFoldOriginClear` and the clears in `prop:incident-fold-batching` (one result
in five followed by a clear); `TestGrouperOnCommit` (`itest:incident-grouping`); and
`itest:rca-stage1` ([RCA stage 1](rca-stage1.md#tests)), which covers the fold-time validation
(`TestFoldValidatesOrigin`), the clear and the recovery's run records.
