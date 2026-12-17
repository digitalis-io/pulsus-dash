# ADR-0076: Notifications from durable episodes, deadlines from the visibility stamp, and random-id nflog lineages

| | |
|---|---|
| **Status** | Accepted (2026-12-03) |
| **Amended by** | [ADR-0077](0077-policy-groups-by-receiver-and-label-set.md) (routed groups, the cutover, per-rule notify and holds, catch-up) |
| **Amends** | [ADR-0073](0073-leader-elected-alert-evaluation.md) §4 (the notification decision's durable record and its keys) and §5 (takeover resumes the durable groups); [T16](../technical/T16-alert-evaluator.md) T16-013, T16-029 and §4.8 (the timers, the `GroupWait` contract); [T11](../technical/T11-postgres-schema.md) §4.6 and §4.11 |
| **Applies** | [ADR-0012](0012-derived-state-in-postgres.md) (state in Postgres), [ADR-0074](0074-delivery-claims-marks-and-stored-bodies.md) (delivery, unchanged) |
| **Source** | #601 (the notification producer: nflog, the dispatcher on the leader, the default route and fenced enqueue) and #617 (delivery needs a KEK); its plan reviews r1 to r5 |
| **See** | [07](../product/07-alerting.md) ALR-007, ALR-060; [11](../product/11-enterprise.md) ENT-029 |

## Context

ADR-0073 §4 has the leader decide each notification in one fenced transaction that writes the
`nflog` row, the delivery jobs and the outbox rows' `consumed_at`, and has a new leader *rebuild*
aggregation groups from firing instances, `nflog` and the unconsumed outbox. Building it shows
that a rebuild cannot keep the promise "no duplicate, no lost notification across failover":

- **Instances are overwritten.** `alert_instances` holds the current state only. A series firing at
  a group's deadline W that resolves and fires again before an overdue flush leaves no trace that
  it was firing at W; the successor misses the notification that was due.
- **Deadlines from process time are lost.** A deadline held in memory, or derived from the moment a
  leader first saw an event, moves when the leader crashes before it records the event: a firing
  committed at C and resolved after its deadline is never paged by the successor, which sees both
  events at once.
- **One batch is not the whole truth.** A firing at event 1 and its resolution at event 1001 fall in
  different ingest batches: a decision taken after the first batch pages an alert that had already
  recovered. Waiting for a rule's whole queue to drain never ends for a busy rule.
- **Overwritable sets name the wrong episode.** A resolved notification built from "the latest
  episode of the key" carries a NoData or a later firing that was never sent, instead of the one
  the receiver got.
- **Route and `notify` changes between flushes are invisible.** A default contact point removed and
  restored, or a rule switched `notify: false` and back, between two flushes leaves the same receiver
  and the same flag: the promised fresh `first` never goes, and replicas of the previous release
  (which keep serving during a roll) change both without telling the dispatcher.
- **Deterministic keys collide on reuse.** A key derived from `(receiver, group, window)` repeats
  when a group is deleted and recreated, or when a lineage is resumed.
- **`created_at` is the transaction's start.** `alert_events.created_at` is `now()`, so the time a
  tick spends before COMMIT silently shortens `GroupWait`.

## Decision

### 1. Episodes, never overwritten

The dispatcher folds the outbox into **episodes** (`notify_alerts`): one active run of a
fingerprint (rule id ‖ `labels_hash`) in one state, `firing`, `nodata` or `error`, with its start,
its end once ended, its labels, the last event folded and its **origin** (the opening event's
visibility). An event is active in s when it moves to s without the `silenced` or `maintenance`
flag. A change of state ends the episode and opens a new one at the same tick; an inactive event
ends it; an event no newer than the latest episode's is ignored. An episode is deleted only once
no deadline needs it (§4).

### 2. Deadlines from the visibility stamp

The evaluator stamps its new events `visible_at = clock_timestamp()` as the **last statement of the
tick transaction before COMMIT**. A group created by an episode gets `next_flush_at = max(visible +
GroupWait, enabled_at)`, where `visible = coalesce(visible_at, created_at)` and `enabled_at`
(`dispatch_state`) is the organisation's first ingest. Later deadlines are `W + GroupInterval`,
never clamped to now: an overdue group is replayed deadline by deadline (at most 10 per group per
pass), each decided as of its own W.

**The `GroupWait` contract.** `GroupWait` runs from the stamp. Work in the tick transaction before
the stamp never shortens it; a stall between the stamp and COMMIT shortens it by the stall. A
schema-12 leader during the rollout window leaves `visible_at` NULL and its events count from
`created_at`. `enabled_at` clamps only events older than the first enablement, so the backlog of a
first start is not paged late; turning delivery off and on again replays the missed episodes with
their original deadlines.

**Empty groups restart from the future.** A group with nothing active at W and no retained identity
closes its lineage and is deleted; if episodes starting after W remain (folded ahead of an overdue
replay), a new group is created for them with `next_flush_at = max(min(origin) + GroupWait,
enabled_at)`, so a firing between two deadlines of an emptied group is paged as if the leader had
never stopped.

### 3. Ingestion cutoffs

The first try of a deadline records the rule's newest pending event id (`cutoff_event_id`). The
deadline is decided only once every event of the rule at or below the cutoff is folded; newer
events never hold it. A deferred deadline stays due and is retried in the next pass.

### 4. Sent identities and the decision

A **member** is a sent identity `(key, state, starts_at)`. Each `nflog` row stores its firing and
resolved members. At W, *Active* is the episodes active at W, *New* the active members the
latest row did not send, *Resolved* the episodes of the latest row's firing members that are no
longer active, each with its actual end. The first matching rule decides: no row and nothing
active → nothing; no row → `first`; New → `new_alerts`; nothing active after a firing row →
`all_resolved` (jobs only with `sendResolved`); Resolved with `sendResolved` → `some_resolved`;
RepeatInterval elapsed → `repeat`. Cleanup deletes the episodes that ended by W except the
identities the open lineage's latest row still holds as firing, so a resolved notification always
names the episode the receiver got.

### 5. Random-id lineages

A **lineage** (`nflog_lineages`) is one receiver's run of rows for one group; its id is random and
its rows are numbered from 1. At most one lineage per receiver and group is open. The row key is
`SHA-256("n1" ‖ org ‖ lineage ‖ u64be(seq))` and a job's key `notify.JobKey(row key, integration
index)`: no key is ever reused, and a replayed `(lineage, seq)` inserts nothing and rolls the
transaction back. A lineage is closed (a `reset` row: no firing, no jobs; `closed_at = W`) when its
group empties, or when it is **retired** (§6); the next notification opens a new lineage with a
`first`.

### 6. Revisions written by the database

Two triggers record every writer's changes, replicas of the previous release included:
`alert_rules.notify_revision` is incremented when a rule's new head changes its spec `notify`
(default true), and `notify_route_state.revision` is incremented when a contact point that is or
was the live default is inserted or deleted, or its `is_default`, `deleted_at` or integrations'
`(uid, disabled)` change. Each group records the receiver, the route revision and the rule's
notify revision of its last decision; a difference (or `notify: false`) retires the recorded
receiver's lineage. The route revision, the default contact point and the rule's head (`notify`,
`notify_revision`) are read in **one statement**, so one snapshot: a receiver is never recorded
with another revision, and a rule switched off before a default switch is never seen as still
notifying to the new default.

### 7. One transaction per step

- **Ingest:** per organisation, one fenced transaction folds at most 1,000 events, creates the new
  groups and consumes every event read (heartbeat and meta included).
- **Flush:** per deadline, one fenced transaction writes the retire row, the decision row, its
  jobs, the deleted episodes and the group's next deadline (or its deletion).

The outbox rows are therefore consumed at ingest, not in the decision's transaction: the episodes
are the durable record a decision needs, and the cutoff (§3) ensures it is complete for W.

### 8. The interim route

Until routing (#575): one route, `default`, to the organisation's default contact point; one group
per rule, group key `default:{rule="<uuid>"}`; timings 10 s / 5 min / 4 h. Delivery needs the
secret store, so `alerting.delivery.enabled` (default true) requires a KEK at start-up (T16-040);
with it false there is no dispatcher and no worker, and the outbox is left unconsumed.

## Consequences

- No duplicate and no lost notification across failover hold from durable rows alone: a crash
  before COMMIT rolls back; a lost COMMIT reply makes the retry find the deadline moved; a deposed
  leader is fenced. ENT-029's dispatch part is testable (`itest:alert-ha-failover`).
- NoData and Error notify as their own identities (`pulsus_state`), and a change of kind is a
  `new_alerts` with the old identity resolved (ALR-007).
- Episodes and lineages add rows: episodes live until their group's next deadline past their end;
  `nflog` rows and closed lineages are pruned `RepeatInterval + 24 h` after their last send.
- A stall between the stamp and COMMIT can shorten `GroupWait` (documented, not prevented).
- The dispatcher does one fenced transaction per deadline (about 7 groups per second at 2 000
  groups, T16 §7's 2,000 rules; 70 at 20 000); its capacity is benched with #591.
- With a second outbox writer (#576), event ids assigned before a slower commit could land below a
  recorded cutoff; #576 revisits the cutoff.

## Alternatives considered

| Option | Rejected because |
|---|---|
| Rebuild groups from `alert_instances` on takeover (ADR-0073 §4 as written) | instances are overwritten: a firing at W that resolved and re-fired before the flush is lost |
| Overwritable per-key rows | the resolved notification names an episode that was never sent |
| Go-side revision bumps in the rule and contact-point services | replicas of the previous release, serving during a roll, write without them |
| Clamping late deadlines to now | skips the deadlines in between: a member active only between them is never sent |
| Waiting for a rule's whole queue | a busy rule never flushes |
| `created_at` as the deadline's origin | it is the transaction's start: time spent before COMMIT shortens `GroupWait` |
| Deterministic lineage keys `(receiver, group, window)` | they repeat when a group is recreated or a lineage resumed |
| In-memory groups and timers | each failover loses or duplicates a notification |
| Two migrations (columns first, tables later) | a schema-12 replica must already see the triggers' effects; one transaction is metadata only |
