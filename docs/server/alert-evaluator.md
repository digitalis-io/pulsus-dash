# Alert evaluator loop

The evaluator runs the alert rules on the [alerting leader](alerting-leader.md). Every `serve`
process keeps a warm cache of compiled rules. While a process leads, its work pass schedules each
rule's due tick on a grid in Postgres time and queues the tick for a bounded worker pool, which
runs the queue between passes. A worker
asks the `QuerySource` for the rule's answer and steps every instance through the
[evaluator core](alert-core.md). The pass then commits finished rule ticks in fenced transactions:
instance state, transitions, carries, outbox events, the rule's last evaluated tick, its
evaluation stats and the replay hours. Memory moves on only after a commit, so a new leader carries on from what is in Postgres.

In production `serve`, the `QuerySource` is the [alert query source](alert-query-source.md). It
plans each rule's PromQL or LogQL query as a panel does and sends it in PulsusDB's alerting lane.
The tests use `evaltest.FakeSource`.

Design: [ADR-0073](../../designs/adr/0073-leader-elected-alert-evaluation.md) §3 to §7;
[ADR-0084](../../designs/adr/0084-leader-liveness-is-scheduler-progress.md) (progress marks, `Step`,
the term change);
[T16](../../designs/technical/T16-alert-evaluator.md) §4.2, §4.3, T16-006, T16-007, T16-011,
T16-029, T16-030 and T16-037, and §4.3's carries (#666); [T11](../../designs/technical/T11-postgres-schema.md) §4.6, §4.13.1,
T11-008, T11-010 and T11-011; [ADR-0069](../../designs/adr/0069-alert-rules-own-their-queries-and-links.md)
§6; ALR-004, ALR-047 and ALR-088 in [07](../../designs/product/07-alerting.md); ENT-029 in
[11](../../designs/product/11-enterprise.md).

## The pass

The leader's candidate calls `Evaluator.Work` every 500 ms, and `Evaluator.Step` after each of
the grouper, the dispatcher and the heartbeat provisioning. A pass never waits for a query, a load
or a reload:

| Step | What happens |
|---|---|
| New term | A new fence starts a new term: workers, four reloaders and a loader start, and nothing from the previous term carries over. The loader reads `rules_for_eval` (each rule's `last_eval_at`) and then every organisation's instances, with a 10 s deadline per attempt. A failed attempt is logged as `alerting_load_failed` and retried after 1, 2, 4 and then every 8 s |
| Loading | Until the load is in, the pass returns `leader.ErrNoProgress`. The candidate then does not report progress, so a load that never finishes ends the term at the liveness gate (10 s) and its local deadline (about 22 s by default), and a standby leads |
| Drain | Finished rule ticks move to the commit queue |
| Snapshot | A rule that left the cache loses its term state (its rows stay). A rule in the cache without term state (new, or back) is dirty with a new generation. This runs before the commit, so a result whose rule left the cache meanwhile is discarded, never written |
| Commit | Per organisation, in chunks of at most 200 rule ticks or 5,000 instance rows. A rule tick is never split, and no chunk starts later than 4 s into the pass |
| Reloads | Dirty rules go to the reloaders: per organisation, one transaction reads the rules' `last_eval_at` and instances, with a 10 s deadline. A failed reload is logged as `alerting_reload_failed` and retried after 1, 2, 4 and then every 8 s. Only those rules wait |
| Dispatch | Each rule that is not dirty and not running gets its due tick (below). Jobs are queued in tick order, up to [the queue bound](#the-queue-737); a heartbeat tick's result is queued for the next commit at once |
| Idle | A confirmed idle marks the leader's progress ([below](#progress-marks-and-step-737)) |
| Publish (`Work` only) | The frontier ([below](#the-frontier-and-the-floor-694)) |

A rule is dirty when it enters the cache, when it comes back after being left out, and after a
failed commit. So no rule is ever evaluated from empty state while durable state exists.

### Progress marks and `Step` (#737)

The lease's liveness is the evaluator's progress
([ADR-0084](../../designs/adr/0084-leader-liveness-is-scheduler-progress.md),
[alerting leader](alerting-leader.md#liveness-the-evaluators-progress-737)). The evaluator calls
`MarkProgress` on the term's writer once per committed chunk that moved an ordinary rule's mark,
and once at the end of a `Work` or `Step` that confirms idle: the term is loaded; no commit failed
and no queued tick was superseded in that call; every ordinary rule is loaded, not reloading, not
held back by `retryAt` and its last commit not failed; and its due tick, if any, is queued or held
by this term's guard, with no undone tick an interval old or older. A heartbeat commit never marks.

`Step` is a pass without the publish: drain, snapshot, commit, reloads, dispatch and the idle mark,
on the current term once loaded (else nothing). Only `Work` publishes `Progress` (#694): what a
`Step` wrote is published by the next `Work`, and a tick a `Step` queued is after the last publish,
so the frontier holds.

### The queue (#737)

A term queues up to 32 × `Workers` ticks (2,048 at the default 64): dispatched and not yet drained.
The workers run the queue between passes, so throughput is `Workers` / query time (1,280 ticks/s at
64 workers and 50 ms) rather than `Workers` per pass; the ticks over the bound wait for a later
pass, oldest first. A job is bound to its term's token:

| When | What happens |
|---|---|
| A worker takes a job whose tick is an interval old or older (now ≥ tick + interval), or finds it so after the pause read | The job is **superseded**: no query, nothing written; the rule's last tick stays, so the next dispatch runs its newest tick and records this one in the missed range (`notRun`, T16-037) |
| The term ends while a job runs | Its result is cancelled and never written |
| A result of another term's token | Never written |
| The next term starts | `dropTerm` cancels the old term's context (every query context derives from it), closes its call gate (a query goroutine calls the source only through it) and clears its guard entries |

So after a term change an old call that enters the source gets a cancelled context, an old query
goroutine that had not reached the gate never calls the source, old results are discarded, and the
guard's `FOR SHARE` lock serialises any old write against the takeover.

**The heartbeat rule (#645).** Each refresh also reads `heartbeat_org_ids()` (a failed read keeps
the previous snapshot) and adds one synthetic rule per organisation with a live heartbeat contact
point: id `HeartbeatRuleID(org)`, never stored; interval 30 s; offset `HeartbeatOffset(org)`. It
is never dirty (it has no state), so a new term ticks it at once. Its job runs no pause read and no
query. Heartbeat ticks never count as progress, so they leave the commit path (#737): `Work` and
`Step` only hand each due tick, without blocking, to the term's **heartbeat writer**, and never
wait for a heartbeat write. The writer commits each tick in its own fenced transaction under the
term's context, `InsertHeartbeatEvent` then `StampEventsVisible`, with no `WriteEvalBatch`:

- Each organisation has at most one heartbeat waiting, its newest tick: a newer tick replaces an
  older one not yet written (`outcome="superseded"`). One write per organisation at a time, never
  an older tick after a newer one.
- A waiting tick more than 40 s old when its write would start is not written (`outcome="stale"`):
  the dispatcher ignores a tick older than 40 s (T16-018), and the next tick replaces it.
- Up to max(`Workers`, 4) writes run at once, the organisation written longest ago first.
- The writer records each outcome; `Work` and `Step` take them without blocking and apply them (the
  rule's last tick, `OnCommit`), so the rule state stays on the pass goroutine. The writer's lock
  covers in-memory bookkeeping only.
- A write never waits for an observer: it records its outcome and retry state, wakes the writer
  (so a failed write is retried 1 s later whatever the log does), counts its outcome (a Prometheus
  counter, which never blocks) and hands a failure, with its term's token, to the evaluator's single
  failure logger through a 64-entry buffer. That logger is one goroutine for the evaluator's
  lifetime (it ends with `Run`'s context), whatever the terms. When the buffer is full (a stalled
  log handler) the entry is dropped and counted (`Evaluator.hbLogDropped`), never waited for. So a
  stalled handler holds one logger goroutine in all, and the write goroutines stay within
  max(`Workers`, 4) in flight.
- The writer follows the snapshot: a heartbeat rule that leaves it loses its waiting tick, its
  retry and its done state, and one that comes back (a new generation) starts afresh. A write in
  flight for a rule that left may still commit (it was fenced and current when it started), but it
  is not retried and its outcome is not applied; one write per rule at a time, whatever its
  generation.
- `ErrFenced` and `ErrNotLeader` stop the writer and end the term at the next `Work` or `Step`. The
  term's drop cancels the writer's context first and waits for nothing: a write in flight ends with
  its fenced transaction (2 s) and its rollback (bounded to 2 s). Any other error retries the same
  tick after 1 s, unless a newer one arrived; only a commit moves its last tick.

The writer's throughput does not depend on the leader's cycle: heartbeats stay fresh while
organisations × heartbeat transaction latency ÷ max(`Workers`, 4) stays under 30 s (for example
1,000 organisations at 100 ms on 64 workers: about 1.6 s).
Metrics: `dash_alerting_heartbeat_ticks_total{outcome}` (`committed`, `failed`, `fenced`,
`superseded`, `stale`) and `dash_alerting_heartbeat_age_seconds`
([heartbeat](alert-heartbeat.md)).

## Ticks

Each rule runs on a grid: `tick = ⌊(t − offset) / interval⌋ · interval + offset`. The offset is
`xxh3(rule id) mod interval`, in whole milliseconds. `t` is Postgres time (the lease's clock offset
is applied), so every replica computes the same grid and the same keys.

On every pass, only the newest due tick of a rule is evaluated, at its scheduled time. Older due
ticks are never backfilled:

| Last evaluated tick | Due |
|---|---|
| none, or not on this grid (a new rule, or a changed interval) | the newest tick at or before now |
| at or after the newest tick | nothing |
| n intervals before the newest tick | the newest tick; if n > 1, the n − 1 ticks between are missed |

A tick is **late** when it started more than 10 s after its time, or when ticks before it were
missed. Missed ticks get no transition.

**Worked example.** A rule has a 30 s interval and offset 7 s, and its last tick was 10:00:07. The
leader was down until 10:01:42, so the newest due tick is 10:01:37. It is evaluated at its
scheduled time and recorded late. The ticks 10:00:37 and 10:01:07 are recorded as one missed
range: `{"first": <10:00:37 ms>, "last": <10:01:07 ms>, "n": 2, "reason": "notRun"}`. Expand a
range as `first + i · interval` for `i < n`.

`rule_eval_stats` has one row per rule and hour. Each committed tick adds to `evals`, `errors` (the
answer was an error), `late`, `missed` and `dur_sum_ms`, and keeps the largest `dur_max_ms`.
`missed_ranges` gets one range per commit that skipped ticks. It is never truncated, because each
row lives 30 days. The range's `reason` is `queryRunning` when the rule was held back because its
previous query had not returned, and `notRun` otherwise.

### The frontier and the floor (#694)

At the end of every pass of a term the evaluator publishes its **progress** (`Evaluator.Progress`,
safe from any goroutine, absent until the term's rules are loaded): the term token, the pass time
and, per organisation with rules, a **frontier** F and whether the pass committed transition events
of that organisation. F is the earliest of the pass time and, over the organisation's rules (the
heartbeat rule excluded): the tick of a job in flight (dispatched, its result not yet committed or
dropped), the due tick, and the newest grid tick of a rule not yet loaded; floored to the
microsecond. Every transition event timed strictly before F is committed: a rule's ticks before
its job in flight or its due tick are, and a rule not due ticks next after the pass time. The
[incident grouper](incidents.md#the-frontier-694) folds the events before F at once and persists
the frontier it used.

Rules created, resumed, rescheduled, restored or reloaded after a publish could tick below F. So
per organisation the term keeps a **floor**: the highest frontier it published, raised by the
grouper's persisted one (`incident_grouper_state.frontier`, read at the term's load and at every
rule reload). A due tick below the floor runs at the floor's next whole millisecond instead:

| Due tick | Last evaluated tick | Dispatched |
|---|---|---|
| at or after the floor | any | the due tick |
| before the floor | none, or off the grid | the floor rounded up to the millisecond; nothing missed |
| before the floor | on the grid | the same; the grid ticks after the last one up to the due tick are missed (`notRun`) |
| before the floor | at or after the rounded floor | nothing |

A floor after the pass time dispatches nothing until it is reached. The clamped tick is off the
grid, so the next tick realigns (the off-grid rule above). Worked example: interval 1 min, offset
0, the newest grid tick 10:00:00, the floor 10:00:40.500250; a rule last evaluated at 09:59:00 runs
at 10:00:40.501 with 10:00:00 missed, and its next tick is 10:01:00.

## Queries and the deadline

```go
type QuerySource interface {
    Eval(ctx context.Context, r *eval.Rule, at time.Time) (eval.Answer, error)
}
```

`Eval` runs the rule's queries as instant queries at the scheduled tick. An error is a rule-level
error, and an empty answer means no series. The rule passed in never carries links (T16-030). A
source MUST return promptly once `ctx` is cancelled.

Each call runs in its own goroutine under the deadline `min(interval, 30 s, query_timeout)`. The
worker waits for the answer, or for the deadline plus 100 ms. At that point the answer is the
error `eval: query deadline` and the worker takes the next job. If the call still has not
returned, it is **abandoned**:

- The rule stays out of dispatch until the call returns, and its ticks meanwhile are missed with
  reason `queryRunning`. `alerting_query_abandoned` is logged once per rule.
- An abandoned call holds no worker and never delays another rule.
- A guard allows at most one job and one query goroutine per rule and term. It is keyed by the
  term's token and the rule (#737), so a call of an ended term that never returns does not keep its
  rule from the next term; the count of abandoned calls is process-wide.

**Wedged source.** More than 4 × `Workers` abandoned calls, over all rules (deleted and replaced
ones included), wedge the evaluator for good. It logs `alerting_query_source_wedged` (`abandoned`,
`workers`) at error, and every later pass returns `leader.ErrNotLeader`. It also calls `OnWedged`,
which serve wires to `Candidate.Abdicate`. The abdication works like this:

- `Lease.Refuse` ends the term (reason `refused`) and releases the lease by holder through the
  release path. A standby with a warm cache leads within the release handover.
- The process never becomes a candidate again. Its `members.stats` reads
  `{"querySourceWedged": true}`, and `Evaluator.Wedged()` reports it.
- It keeps serving the API, and `/readyz` is unchanged (T16-039).
- Restart the process to clear it.

A source that honours cancellation never reaches this bound.

| Key | Default | Rule |
|---|---|---|
| `alerting.evaluator.query_timeout` | `30s` | `must be between 1s and 30s`; env `PULSUS_DASH_ALERTING_EVALUATOR_QUERY_TIMEOUT` |

## The rule cache

Every candidate, leading or not, keeps the compiled head versions. `Run` refreshes the cache at
start, on `NOTIFY dash_alerting_rules` (every rule save sends it at commit), whenever its `LISTEN`
(re)registers, and every 60 s. NOTIFYs are debounced by 100 ms. `LISTEN` runs on a lease
connection, one of a replica's six ([connections per replica](database.md#connections-per-replica)).

A refresh reads `rules_for_eval(1, 0)`. Then, per organisation, one transaction reads the bindings
and the specs of new or changed versions only. Each new version is compiled once:

- `rulespec.Decode`, with the links removed (T16-030);
- `alertcore.FromSpec`;
- the interval and the offset.

Every rule, compiled or reused, then gets a fresh `Rule` with its current `paused`, owner and team.
Its binding is resolved again: the spec's `tenant`, or else the organisation's first binding by
slug. So a pause, an owner change or a binding change takes effect at the next refresh without a
new version.

A version that does not decode, that is of a newer schema, that the core does not evaluate (kind
or condition), or whose binding is unknown is left out of the cache. It is logged once per (rule,
version) as `alerting_rule_skipped` with `rule`, `version` and `reason` (`decode`,
`schema_too_new`, `unsupported`, `invalid`, `unknown_binding`), and counted by the gauge
`dash_alerting_rules_skipped{reason}` (#888). Every refresh sets the gauge for every reason, zeros
included, so it falls when a rule is fixed or deleted. Every server keeps the cache, so each reports
its own count, leading or not: a server that can't evaluate a rule shows it before it leads. Alert on
the maximum over the servers, not the sum. A failed refresh keeps the previous cache and the gauge,
and logs `alerting_rules_refresh_failed`.

**Spec versions.** This release reads versions 1 and 2. A rule is version 2 only if a query has a
data interval (`scrapeMs`, [rule API](alert-rules-api.md#the-rule-spec)); a server of the release before
skips such a rule as `schema_too_new`.

**Leaving and coming back.** A rule can leave the cache: its binding was deleted, or its head
version does not compile. When it comes back in the same term, it is reloaded from Postgres before
it runs again. Pending timers, Firing state and flags carry on, and the ticks it was out are
missed. A job that was in flight when the rule left is not cancelled. The rule is not dispatched
again until that job's call has returned. Each time a rule re-enters the cache it gets a higher
generation, and the job's result is discarded because it carries the old one.

## From answer to instances

An instance is keyed by its series labels (`labels_hash` = `keyhash.Labels`, 8 bytes big-endian).
The rule's labels are not part of the identity. The stored `labels` are the series labels plus the
rule's `labels`, and the rule's win. A series with no labels is an ordinary instance. The series
labels are stored on their own too (`series_labels`), so when a new rule version adds, changes or
removes a label, every known instance is merged again with the new rule labels at its next tick,
written, and its transitions and events carry the new labels, also after a takeover.

The **placeholder** is the rule-level instance of an error or no-series answer. Its `labels_hash`
is the first 8 bytes of SHA-256(`"placeholder\x00"` ‖ rule id), and it has `is_placeholder =
true`. Its stored labels are the rule's labels only, and its events carry `"placeholder": true`.
No series is ever matched to it.

| Answer | Known series in the answer | Known series absent | New series | Placeholder |
|---|---|---|---|---|
| error | — | `error` | — | if known: `error`; created only when the rule has no instance |
| no series | — | `noSeries` | — | if known: `noSeries`; created only when the rule has no instance |
| series | `value` | `noSeries` | created, then `value` | if known: `value` NaN (condition false); never created |

`Answer.Counts` says that the query counts log lines without which a series is 0, and `Answer.PastOnly` has the series of a change condition that had a value then and have none now. Both only matter for
an alert that fired ([alert core](alert-core.md#an-end-that-nobody-saw)).

A paused rule runs no query: every known instance gets `paused`. Each instance is stepped by
`alertcore.Step` at the tick. Silenced and maintenance inputs are not built yet.

## Pause and resume

`POST …/rules/{uid}/pause` and `…/resume` ([rules API](alert-rules-api.md), #616) set
`alert_rules.paused` and notify `dash_alerting_rules` at commit. The cache refresh gives the rule
a fresh `Rule` with the new flag (no new version, no reload of its state), but a tick does not wait
for it: each tick reads the rule's flag itself as it starts, in its own short organisation-bound
transaction (`RuleTickState`, at most 2 s; with the rule's `eval_epoch`, below), so a pause or resume committed before a due tick is
honoured even while the debounced refresh is still pending, and so is a tick queued with an older
snapshot. A failed read skips the tick: no query runs, nothing is written, the tick stays due and
runs again on a pass at least 1 s later (`alerting_pause_read_failed`). So:

| Tick | What happens |
|---|---|
| first tick after the pause | no query; every known instance gets the `paused` result and moves to Paused (07 Table 3.2): one transition each, its outbox event `to: "paused"`. Timers, the error count and the absence run are cleared; flags are still recomputed |
| later paused ticks | no query; a Paused instance stays Paused and writes no transition. The tick is still committed (`last_eval_at`, `rule_eval_stats`), so a paused rule is never "not evaluating" |
| first tick after the resume | the query runs; each Paused instance starts again from Normal (the core's base state for a Paused instance), so a true condition gives Pending, or Firing with `for` 0, and its event reads `from: "paused"`. A skipped first result (no series under `ignore`, a first error under `alert`) still moves it to Normal, with a transition ([core](alert-core.md#one-tick)). A tick that was due before the resume but reads the rule after it is this tick: it keeps its own time, from which `for` counts, and settles the pause, so what it finds is told without waiting for the next one |

A paused rule with no instance creates none. The [dispatcher](alert-dispatcher.md#paused-rules)
sends nothing while the rule is paused, and a resume into the state the instance had before the
pause is not sent again.

## What a tick writes

One rule tick writes these rows in its chunk's fenced transaction (T16-006, T16-007):

| Row | When |
|---|---|
| `alert_rules.last_eval_at`, `last_eval_status` (`ok`, `error`, `noData`; `noLines` for a count of log lines that found none, unless the rule tells of missing data) | always; it moves forward only, and only while the rule's `eval_epoch` is the one the tick read as it started (#682: a restore moves it); the other rows are written only for the rules whose mark moved, and a rule whose mark did not move (`stale`) has its result dropped and is reloaded before it runs again ([restore](alert-rules-api.md#import-and-restore)). The chunk's rules are locked first, in byte order of their uids, as a dispatch and a folder's move lock them, so the three never deadlock (#883). A tick that ran unpaused and left no instance Paused or awaiting damping confirmation settles the rule's resumed pause spans (`rule_pause_spans.settled_at`, #616) |
| `alert_instances` upsert | the instance has a record or a carry, any state field other than `lastEval` changed, it is new, its `idle_since` moved, or this is its checkpoint tick; with `history_version` and `carry_since` (#666) |
| `alert_transitions` | each record with `History`: kind `state` when from ≠ to, else `flag`; `from_since` is the instance's last transitions row time; `state_since`, `fired_at` and `resolved_at` are the instance's as the same tick upserts them (#666) |
| `alert_transition_carries` | a carry of a live instance, after the upserts ([Carries and replay hours](#carries-and-replay-hours)) |
| `alert_events` | each record with `Outbox`: kind `transition` when from ≠ to, else `flag`; `ON CONFLICT (org_id, idem_key) DO NOTHING` |
| `rule_eval_stats` | one upsert into the row of the tick's hour |
| `alert_replay_hours`, `alert_replay_coverage` | the hour of the tick, once a term per organisation and hour; the coverage start once ever |
| `alert_events.visible_at` | the transaction's **last statement before COMMIT** stamps the events it inserted `clock_timestamp()` (`StampEventsVisible`, ADR-0076): the dispatcher's `GroupWait` runs from it |

The stamp is last so that no work of the tick transaction shortens `GroupWait`; a stall between
the stamp and COMMIT does shorten it by the stall (the [dispatcher](alert-dispatcher.md#ingest-events-into-episodes)
states this contract).

**Checkpoints.** A steady instance is written once in every `k = ⌈5 min / interval⌉` ticks, on the
tick where `(tickIndex + labels_hash mod k) mod k = 0`, with `tickIndex = (tick − offset) /
interval`. The writes spread evenly over the ticks.

The upsert never writes `acked_by`, `acked_at`, `incident_id` or `entity_id`, and it keeps bit 0
(acked) of `flags`. The API owns those (T16 §4.3). `eval_state` is the full `alertcore.InstanceState`
JSON. It is what a new leader restores, including `keepFiringSince`, `absentSince`, the error count
and the damping state. Flag bits: 1 silenced, 2 maintenance, 3 flapping, 4 stale.

**Keys.** Each key is SHA-256 over `prefix ‖ org[16] ‖ rule[16] ‖ labels_hash[8] ‖ len(from) ‖
from ‖ len(to) ‖ to ‖ tick_ms` (int64, big-endian). `from` and `to` are the state names, and both
are the state for a flag-only record.

- The outbox `idem_key` uses the prefix `"t1"` (ADR-0073 §4).
- The transition `id` uses `"h1"`, cut to 16 bytes, as a UUIDv8.

A re-run of the same tick therefore writes nothing new.

`unseen` is in the body of an event to `normal`, `pending` or `resolved` when nobody saw the alert fine that was open (T16-003): `firing`, or `nodata` for one of missing data. When the value comes that
says it is, an event from `normal` to `normal` without it tells the dispatcher, with no row in the history. An instance with such an alert is kept for 7 days after its data went, not for 15 minutes.

**Event body v1** (the input of the [dispatcher](alert-dispatcher.md)):

```json
{"v":1,"rule":"<uid>","ruleId":"<uuid>","version":3,"placeholder":false,"labels":{"job":"a"},
 "from":"normal","to":"firing","flags":[],"data":"ok","t":"2026-12-02T10:00:07.000Z",
 "value":1.5,"severity":"SEV2","notify":true}
```

NaN and ±Inf values are written as `null`. `notify` is the spec's `notify`, which defaults to true
(T16-029). The dispatcher reads `labels`, `to`, `flags` and `t`; it takes `notify` from the rule's
head when it flushes, not from the event.

## Carries and replay hours

The state at a past time (`GET …/alerting/state-at`, #666, see
[Alert state and history API](alert-history-api.md#state-at-a-past-time)) reads an instance's
opening row: its newest transition or carry at or before the time. It reads only the 48 h before
that time. The leader writes what keeps every live instance's opening row and its latest ack
evidence inside that window (T16 §4.3).

**Row timers.** Every transition the leader writes carries `state_since`, `fired_at` and
`resolved_at` as the same tick upserts them on the instance, and the instance's `entity_id`. The opening row therefore holds the
instance's timers, not the next tick's.

**Tracking.** Each instance keeps two values in memory and on its row:

- `history_version`: the rule version of its last History row or carry.
- `carry_since`: the time of its last state change or carry. A flag row does not move it.

A restore reads both. A `NULL` reads as 0 and as no time: a row the previous release wrote.

**When a carry is written.** Only while the instance is not `normal`, and at most one a tick:

| Reason | When |
|---|---|
| `rule` | `history_version` differs from the rule's version and the tick wrote no History row for the instance: a new version (a relabel among them), or a restored row of the previous release |
| `interval` | 24 h or more since `carry_since`, at the instance's checkpoint tick; from 24 h 5 min, at any tick (its checkpoint ticks were missed) |

A carry is the instance as the tick upserts it: state, `state_since`, flags (bits 1–4), data status,
the three timers, the head's severity, labels and binding. Its id is SHA-256 of `"c1" ‖ org ‖ rule
‖ labels_hash ‖ tick_ms`, cut to 16 bytes as a UUIDv8, so a re-run of the tick inserts nothing. The
carry then sets `carry_since` to the tick and `history_version` to the rule's version, and the
instance is upserted. No transition and no outbox event go with a carry: it is not a transition
(T16-007).

**The ack snapshot.** `InsertCarries` runs after `UpsertInstances` and copies `acked_by` and
`acked_at` from the instance row that the upsert locked, only while the ack is effective (bit 0,
the current episode, `firing`, `nodata` or `error`). An ack in flight waits for the tick (the #640
lock order). So a carry holds the episode's ack as of the tick, and a later ack's own row is newer
than the carry.

**Replay hours.** Each commit records the hours of the ticks whose marks moved, once a term per
organisation and hour (an in-memory set), in `alert_replay_hours`. The first recorded hour becomes
the organisation's coverage start in `alert_replay_coverage`, which is never moved afterwards. The
daily prune deletes the hours older than the alert history floor less 3 days. A read refuses a
window with a run over 21 h that no hour covers.

**Bounds.** A carry is due 24 h after the last. It follows within 21 h, plus 1 h of hour rounding,
plus the checkpoint spread of 5 min, plus one interval. So when the leader and a rule were
evaluated with no run over 21 h, an episode that began before a 48 h window has a carry in it.
Rules evaluated less often than every 21 h or so are always refused (`ruleGap`).

**Volume.** One carry per live instance a day and per rule version, spread by the checkpoint. At
most 24 hour rows per organisation a day. On the upgrade, the first tick of this release writes a
`rule` carry for every live instance, because their rows have no `history_version`.

## Instance retention

An instance absent from a non-empty answer is **idle** when all of these hold:

- its state is `normal` and it has no flags;
- its data status is `ok` or `noData`, not `error`;
- `absentSince` and the error count are 0;
- damping holds no change;
- its rule doesn't tell of missing data, or the instance isn't missing any: else it is on its way to NoData.

The placeholder counts as absent from every series answer. While an instance is absent and idle,
`idle_since` is set at its first such tick and kept. Any other outcome clears it. Both changes are
written, so they survive a takeover.

After 15 min idle, the instance is deleted. The delete skips a row that was acked in the meantime
(bit 0 or `acked_by`) and returns the keys it removed. Only those keys leave memory. A skipped
instance stays with `idle_since` reset to that tick. It is written at its next tick and retried only
after another 15 min idle.

Every other absent instance is kept and stepped (`noSeries`) on every tick, so an absence rule's
`absentSince` reaches its duration. The rows of a deleted rule stay. Deleting them is not built yet.

## Failure modes

| Case | Result |
|---|---|
| Leader crash or kill | The new term loads (`last_eval_at`) and evaluates at once: at most one tick is late, and none is missed at the 30 s minimum interval |
| Ambiguous commit (the reply is lost) | The rule is dirty. The reload sees `last_eval_at` = the tick, so the tick is not run again |
| The same batch committed twice | The mark does not move, so nothing more is written. The transition id and `idem_key` conflicts also cover partial re-runs |
| Writes failing for 70 s | Each pass re-runs the newest due tick. At recovery the commit records that tick as late and the older ones as missed |
| Guard fails | `core.ErrFenced`: the term steps down and uncommitted results are dropped |
| Source hangs | The deadline turns it into an error (Error from the second, per policy) and the worker moves on. A call that ignores cancellation keeps only its rule out (missed, `queryRunning`) in its term. Above 4 × `Workers` abandoned calls the process abdicates and a standby leads |
| More due ticks than the queue holds | The rest wait for a later pass; no idle is confirmed meanwhile, so if no chunk commits for 10 s the lease is lost (ADR-0084) |
| A queued tick outlives its interval | Superseded: dropped unqueried, recorded as missed (`notRun`) at the rule's next commit |
| Rule left out of the cache and back in the same term | Reloaded before dispatch: timers, state and flags carry on; the ticks it was out are missed (`notRun`) |
| A deleted rule brought back | Its first tick [starts every instance anew](alert-rules-api.md#import-and-restore) and is never of a time before it was back; with a clock behind the database's, the rule has no due tick until then |
| Missing partition leaf | The insert fails and the tick is retried (never silently lost). Maintenance keeps 3 months and 7 days ahead |
| A version that changes only links, the title or annotations | The instances are kept (keyed by rule id): no transition (T16-030) |

## Logs

| `msg` | Level | Fields |
|---|---|---|
| `alerting_rule_skipped` | warn | `rule`, `version`, `reason`, `error` |
| `alerting_pause_read_failed` | warn | `rule`, `error`; the tick was skipped and runs again |
| `alerting_rules_refresh_failed` | error | `error` (and `org`) |
| `alerting_rules_listen_failed` | error | `error`; the cache still refreshes every 60 s |
| `alerting_load_failed` | warn | `token`, `retry_in`, `error` |
| `alerting_reload_failed` | warn | `org`, `rules`, `error` |
| `alerting_commit_failed` | warn | `token`, `rule_ticks`, `error`; once per streak of failures |
| `alerting_query_abandoned` | warn | `rule`, `tick`; once per rule |
| `alerting_query_source_wedged` | error | `abandoned`, `workers` |
| `alerting_lease_refused` | error | `job`, `reason`, `holder` (the abdication) |
| `alerting_instance_unreadable`, `alerting_tick_failed` | error | `rule`, `error` |

## Limits

- One process evaluates every rule. Sharding is ADR-0073 §12.
- Capacity: 64 workers and the 32-tick-per-worker queue run up to `Workers` / query time ticks per
  second (1,280 at 50 ms), against 33 per second at T16 §7's 2,000 rules on a 1-minute interval.
  `bench:leader-capacity` measures the whole leader ([below](#the-leader-kill-chaos-gate-and-the-capacity-bench-591)).
- Silences and maintenance windows are not built yet. The [pipeline watchdog](alert-watchdog.md)
  (#577) pages `rule_not_evaluating` when a rule's `last_eval_at` (or its creation or last resume)
  is more than 2 intervals old, whatever the cause. The tick
  metrics (`dash_alerting_ticks_total`, `dash_alerting_tick_lag_seconds`) count as ticks commit
  and are served on the [admin listener](alerting-status.md#lease-and-tick-metrics). The [dispatcher](alert-dispatcher.md) runs after the evaluator in the
  same leader pass (#601) and the [delivery engine](alert-delivery.md) sends its jobs (#572).
- The rows of deleted rules are kept.
- `rules_for_eval` lists every live rule of every organisation. It returns ids, versions and
  metadata, never a spec. Every other read and every write is bound to one organisation.

## Code and tests

| Path | Role |
|---|---|
| `internal/alerting/eval` | `Evaluator` (`Run`, `Work`, `Step`, `Wedged`), the cache, the grid, the keys, the queue, the guard and the call gate, the tick, the commit and the progress marks; `Options.TestBeforeCall` and `TestBeforeSource` are test-only hooks (nil in production) |
| `internal/alerting/eval/evaltest` | `FakeSource`: scripted answers, delays, calls that hang with or without honouring the context, call counters, `MaxInFlight` and `CallLog`; a call whose context already ended answers nothing |
| `internal/store/alerteval.go`, `queries/alerteval.sql` | `RuleSpecsAt`, `RuleEvalMarks`, `Instances` (streamed), `WriteEvalBatch` (with `InsertCarries` and `RecordReplayHours`) |
| `cmd/pulsus-dash` (`serve.go`) | builds the evaluator over the [alert query source](alert-query-source.md) on the gateway's PulsusDB client; `runEnv.QuerySource` replaces it in tests, and `runEnv.LeaderWork` replaces the evaluator; `runEnv.EvalOnCommit` and `runEnv.ProbeCall` are the bench's recorders ([below](#the-leader-kill-chaos-gate-and-the-capacity-bench-591)) |

The unit tests run the evaluator over an in-memory fake inside `testing/synctest` bubbles. They
cover the grid and the offset, the key golden values, the result mapping, retention, the query
deadline and abandoned calls, background reloads, chunking, checkpoints, term resets and fenced
writes, the cache (`TestSkippedRules`, `TestTooNewRuleIsCounted`), and the carries, row timers and replay hours (`TestCarryRows`, `TestRowTimers`,
`TestReplayHours`, #666).

The itests (`make itest`, PostgreSQL 15 and 16) are:

- `itest:leader-catchup`: `TestLeaderCatchupKill`, `TestLeaderCatchupWritesPaused`;
- pause and resume through the routes' service on the real evaluator and dispatcher:
  `TestPauseResumeEvaluator` (`internal/alerting/dispatch`, #616), and `itest:resume-told-at-once`: `TestResumeToldAtOnce`, a tick
  that was due just before the resume;
- `itest:outbox-idempotency`: `TestOutboxDoubleCommit`, `TestOutboxAmbiguousCommit`;
- `itest:rule-links-not-evaluated`: `TestRuleLinksNotEvaluated`;
- the state at a past time over the evaluator's rows: `TestCarryAckSnapshot`,
  `TestStateAtIncomplete` and `TestStateAtMatchesReference` (`internal/alerting/history`, #666);
- the rest: snapshot re-entry, the acked-delete race, retention across takeovers, the placeholder,
  long gaps, the wedged-source abdication and the bounded initial load;
- with the production source over a strict fake PulsusDB: `itest:rule-query-exec`,
  `itest:alerting-no-ingest` and `TestPanelRuleEqualsQueryRule`
  ([alert query source](alert-query-source.md#code-and-tests)).

Progress and the queue (#737, `progress_test.go`): `TestProgressMarks`, `TestNoMarkOnCommitFailure`,
`TestNoMarkWhenBlocked`, `TestSlowQueriesIdle`, `TestHeartbeatsDoNotMaskStall`,
`TestStepDoesNotPublish`, `TestDispatchBeyondWorkers`, `TestQueueBound`,
`TestQueuedTickSuperseded`, `TestTermChangeQueuedAndBlocked`, `TestNoCallAfterDropTerm`,
`TestCancelledSourceAfterDropTerm`; the itest `TestCancelledSourceAfterDropTermPulsusDB` runs the
last with the production source over a PulsusDB stand-in (no request).

The frontier (#694): `TestProgressFrontier` and `TestDueTickFloor` (unit); `TestFrontierLifecycle`
in `cmd/pulsus-dash` (a rule created, resumed, rescheduled, restored, or created after a recovery
and a takeover never ticks below the persisted frontier).

### The leader-kill chaos gate and the capacity bench (#591)

Two local gates run the production `serve` as child processes of the itest binary (the
`DASH_ITEST_CHILD` re-exec of `child_itest_test.go`), so a kill is a real SIGKILL and the leader
runs everything a leader runs: the evaluator, the grouper, the dispatcher, RCA stage 1, the prober
and the yield watcher. Neither runs in `make itest`: the tests skip without `DASH_ITEST_CHAOS=1` and
`DASH_BENCH=1`. How to run them, their duration and the miss policy are in
[build and CI](../development/build-and-ci.md#chaos-alerting-and-bench-leader).

**`chaos:leader-kill`** (`TestChaosLeaderKill`, `cmd/pulsus-dash/chaos_leader_itest_test.go`; on
every cluster of `DASH_ITEST_PG_URLS`, in parallel). The lease is `ttl: 6s, renew: 1s, poll: 500ms`
and the seed binding points at `chaosPDB`, an in-test PulsusDB: the instant query
`up{chaos="r<n>"}` answers 100 series `{series="s<i>"}` at the form's `time` with
`chaosValue(n, i, ⌊time / 30⌋, s0)`, which is 0 before the grid index `s0` and then 1 when
`(k + n + i) mod 4 < 2`; every other request is the default fake's. The test

1. starts replica A, creates 50 rules (`chaos r0` … `chaos r49`, 30 s, threshold `> 0.5`, `for: 0`,
   `damping: false`) through its API, then starts B and C;
2. sets `s0` two grid indices after the newest evaluated tick once every rule has evaluated, and
   waits until every rule has evaluated `s0` (the token then is f0);
3. SIGKILLs the leader 20 times, each `2 s + (k mod 5)·5 s` after its term was seen, finding it by
   its `alerting_leadership` line, and starts a replacement at once;
4. waits until every rule has evaluated `e = max(now + 2, s0 + 9)` (grid indices), checks the
   replicas, and SIGTERMs them.

It asserts (a) each takeover in at most 9 s (TTL + 3 s) and a final token of f0 + 20; (b) no missed
tick and no error in `rule_eval_stats`, at most 20 late ticks per rule; (c) at least 10 000 expected
firings, each exactly one `alert_events` row with its `idem_key` (kind `transition`, rule, labels
hash, `body.ruleId`, labels `{"series": "s<i>"}`, from, `to: firing`, and `body.t` parsed as
RFC 3339 equal to the tick) and exactly one `state` row in `alert_transitions` (rule, labels hash,
labels, from, to, and `at` compared as a time, never as text); (d) no other firing (from anything
but `firing`) in either table at or before the rule's `e` tick, and no (rule, labels hash, at)
twice; (e) no `alerting_yield` line, `job_leases.successor` null, and every live replica's
`members.stats.pulsusdb.okAtMs` within 30 s of Postgres now.

The expected set (`expectedFirings`, `chaos_expect_test.go`, unit-tested by
`TestChaosExpectedFirings`) is derived from `chaosValue` and the tick grid alone: a firing at grid
index g in `[s0, e]` where the value is 1 and was 0 at g − 1, at tick `g·30 000 + OffsetOf(rule,
30 s)` ms, from `normal` for the series' first firing and `resolved` after (Resolved is held 15 min,
T16-002; a run is shorter). Its key is built from bytes in the test, not by the evaluator's
helpers: SHA-256 of `"t1" ‖ org ‖ rule ‖ BE64(keyhash.Labels({series="s<i>"})) ‖ len(from) ‖ from ‖
0x06 "firing" ‖ BE64(tick ms)`.

**`bench:leader-capacity`** (`TestLeaderCapacityBench`, `cmd/pulsus-dash/bench_leader_itest_test.go`;
PostgreSQL 16 only, other clusters skip with a log). It fails at once with
`bench:leader-capacity: reference prerequisites not met` under `-race`, with `GOMAXPROCS` other
than 8 or without `DASH_BENCH_PULSUS_URL`. On a delivering database (KEK, loopback egress, delivery
on) with the seed binding and 1,499 more (`b0001` … `b1499`) pointing at `pulsus-fake-bench`, it
starts leader A, creates a default contact point with one webhook to an in-test receiver and 2,000
rules (T16 §7, #744) (`bench r<n>`, 60 s, `up{bench="r<n>"}`), 16 requests at a time. Each rule's query gets the
flip generator's 25 series ([testing against PulsusDB](../development/testing-pulsusdb.md#the-flip-generator-benchleader-capacity)):
50,000 instances, 2 % changing value per tick. After the warm-up (50,000 instances, two commits of
every rule) it measures the window `[W0, W0 + 5 min)` from the next whole minute, then starts B,
waits for its full cache refresh and SIGTERMs A. The checks, each reported as
`bench:leader-capacity MISS: <figure> <value> > <budget>`:

| | Figure | Budget |
|---|---|---|
| (a) | commits in the window | 10,000: each rule once per tick |
| (b) | tick lag, committed − tick, p99 | < 10 s |
| (c) | write transaction (`txDur`) p99 | < 500 ms |
| (d) | `missed`, `errors` in `rule_eval_stats` for the window's hours | 0 |
| (e) | state transitions per tick (workload check) | 1.5–2.5 % of 50,000 |
| (f) | A's token from the warm-up to the takeover; gap between successive `renewed_at`, and the last one's age at the window's end | unchanged; ≤ 7 s |
| (g) | oldest unconsumed `alert_events` row, every 5 s; `outbox_stalled`, `dispatch_stalled` | ≤ 60 s; none |
| (h) | bindings covered: each has a probe start before the window, one after it and at least ⌊300 / 15⌋ − 1 = 19 inside; gap between a binding's starts across the whole window, from the last start before it to the first after it; p99 of \|gap − 15 s\| over those gaps; failed probes in the window | 1,500; ≤ 30 s (2 × 15 s); ≤ 1 s; 0 |
| (i) | `failingSinceMs` in A's `members.stats`, every second; `alerting_probe_over_capacity` | never; none |
| (j) | B's first commit after its acquisition; `alerting_load_failed` on B; missed ticks across the takeover | ≤ 10 s; none; 0 |

It ends with one `bench:leader-capacity` log line holding every figure, the grouping figures
`incidents-open` (open incidents) and `grouper-backlog` (outbox events after the grouper's cursor,
#737; also on a warm-up miss), `GOMAXPROCS`,
`runtime.NumCPU`, `/proc/loadavg` at the start and the end, and A's CPU seconds over the window
(`/proc/<pid>/stat` utime + stime). The window analysis of (f) and (h) is two pure functions,
`renewalGap` and `analyseProbes` (`cmd/pulsus-dash/bench_window_test.go`), unit-tested on
synthetic timelines by `TestBenchRenewalGap` and `TestBenchProbeWindow`: a prober that stops after
one round, starts late or skips two slots in a row fails, and so does a renewal that stalls near the
window's end. After the window the bench keeps reading probe starts until every binding has one past
the window or `w1 + 2 × 15 s` has passed (`probesCollected`, `TestBenchProbesCollected`).

**The `serve-bench` seams.** `DASH_ITEST_CHILD=serve-bench` runs `serve --api-only` as `serve-plain`
does, plus two test-only `runEnv` hooks, nil in production: `EvalOnCommit` (passed to
`eval.Options.OnCommit`) writes `<rule> <tick ms> <started ms> <committed ms> <txDur µs>` per
committed rule tick to `DASH_ITEST_COMMITS_FILE`, and `ProbeCall` (wrapping the prober's
`PulsusDB.RuntimeInfo` call, `pdbsource.ProberOptions.Call`) writes `<binding> <start unix ns>
<end unix ns> <ok 0/1>` per probe to `DASH_ITEST_PROBES_FILE`. Both are buffered and flushed every
second and at exit. Started and committed are on the Postgres clock.
