# Incident grouping

The **grouper** (`internal/alerting/incidents`, #678) groups alerts into **incidents** and keeps them
in Postgres. It runs on the alerting leader in every pass, after the evaluator and before the
dispatcher, whether `alerting.delivery.enabled` is true or not. Today the only reader is the
backtest: its recall and lead time come from these incidents
([alert rules API](alert-rules-api.md#backtest)). Nothing pages per incident yet.

This page is for developers and operators. The user's view is
[Alerting](../user/alerting.md#incidents); the operator's runbook is
[Operating alerting](../operations/alerting.md#incident-grouping).

Design: [T16](../../designs/technical/T16-alert-evaluator.md) §4.6 and §4.6.1 (grouping as built),
§4.5.1 (the backtest's history), T16-006 (fenced leader writes), T16-012 (sticky, reserved);
[T11](../../designs/technical/T11-postgres-schema.md) §4.5 (the tables) and §4.13.1 (the prune
bound); [ADR-0073](../../designs/adr/0073-leader-elected-alert-evaluation.md),
[ADR-0012](../../designs/adr/0012-derived-state-in-postgres.md); requirements AI-039 (the grouping
store and fold), ALR-011 (recall and lead time) and IA-009 (`INC-n`).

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
number). Otherwise the alert opens a new incident. In this release `origin` is always false (T15
is not built) and `hops` is 0 for the same entity and "no path" otherwise (the T12 topology seam).
So an alert joins only an incident on **the same entity** whose onsets chain within 10 minutes. An
alert without an entity always opens its own incident (its score is at most 0.2). One topology hop
would score at most 0.31, so plugging in the T12 graph alone changes no decision.

| Event | Effect |
|---|---|
| Enter, the alert active in an incident | its last Enter moves; the incident's activity and severity follow |
| Enter, the alert left an incident after this time | an interval already closed: only the incident's start may move earlier |
| Enter, the alert left an incident before this time | it re-enters the latest such incident that is open, or resolved within the last 15 minutes (reopened) |
| Enter, otherwise | the candidates above: join, or open a new incident |
| Leave, after the alert's last Enter | the alert leaves; the incident resolves when no alert is active, at the latest leave |
| Leave, otherwise | ignored: it closes an interval already folded |
| Rule deleted at D | every active alert of the rule leaves at D; its Enters at or after D are dropped |

An incident's severity is the highest of its alerts' and never lowers. Its title and owner team are
those of the rule of the alert that opened it. Incidents are numbered per organisation from 1
(`INC-n`) in the order they are opened, through `org_sequences`; numbers are never reused.

## Order: the watermark and late events

Transition events can commit out of event-time order (ticks of different rules, retries). The
grouper folds in **event-time order** with a bounded wait:

1. Per organisation it keeps a cursor (`after_id`, the last outbox id read) and a **watermark** `w`.
2. Each visit reads up to 1 000 transition events after the cursor. An event at or before `w` is
   **late**; the others are **held** in `incident_grouper_pending`.
3. The watermark moves to `now − L` (L = 2 minutes, the lateness bound) when the read was not full,
   or to `newest event time − L` when it was. It never moves back.
4. The held events at or before the new watermark are folded in event-time order (time, then
   Cut, Delete, Leave, Enter, then rule, labels hash, id). The others stay held.

So the result does not depend on arrival order or batch splits as long as an event arrives within
L of its time (`prop:incident-fold-batching`). Incidents appear about **L after onset**.

A **late** event (for example catch-up ticks after an outage) is folded on its own, first, in the
same visit: it may join or open an open incident (moving its start earlier), but it never touches
a resolved one. Only the open incidents decide it (a late Enter inside a closed interval of a
resolved incident is decided afresh), so the result does not depend on which resolved incidents
the visit's other events happened to load.

## One visit

Every visit is one fenced, organisation-bound transaction (`leader.Writer.Write`): the state row is
read `FOR UPDATE`, then the events, the held events, the deletions (`alert_rules.deleted_at` of the
rules of the folded events and of the rules with active alerts), the incidents the fold may touch
(open ones, and those resolved at or after the earliest folded time − 15 minutes, with their
alerts), the fold, the new numbers, the changed rows, the held rows, and the cursor and watermark.
A deposed leader's visit fails on the fence and writes nothing; the next term resumes from the
committed state. A visit is written even when it reads nothing, so the watermark moves and a
deleted rule's alerts leave once the watermark passes the deletion.

Organisations are visited round-robin; no new organisation is started after 300 ms of a pass. An
organisation whose last visit read nothing and held nothing is visited every 5 s, not every pass.
The organisation list is cached for 10 s.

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
  the organisation's highest outbox id and the watermark to `now − L`;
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

## Metrics and logs

| Metric | Type | Meaning |
|---|---|---|
| `dash_alerting_incidents_opened_total` | counter | incidents opened (leader only) |
| `dash_alerting_incident_grouper_failed_total{reason}` | counter | `decode`: an event body skipped; `tx`: an organisation visit rolled back (retried next pass) |
| `dash_alerting_incident_grouper_lag_seconds` | gauge | age of the oldest transition event above any organisation's cursor (every replica, with the [backlog gauges](../operations/alerting.md#the-backlog)) |

Logs: `alerting_incident_grouper_failed` (warn: `stage`, `org`, `error`),
`alerting_incident_grouper_decode` (warn: `org`, `event`), `alerting_incident_grouper_recovered`
(warn: `org`, `failed_at`, `gap_until`, `live`, `opened`), `alerting_incident_grouper_visit` (debug)
and `alerting_incident_grouper_pruned` (error), from the prune at the hard cap or from the grouper
when a previous release's prune deleted events it never read.

## Limits

- Grouping is by the same entity only, until the T15 origin term and the T12 hops land.
- Incidents appear about 2 minutes after onset (L); nothing pages per incident yet.
- 1 000 events per organisation visit; 300 ms per pass before no new organisation starts.
- The history read returns at most 1 000 incidents (`truncated` beyond).
- The history is unavailable while the grouper is failed, and for windows starting before its gap.

## Not built yet

These follow #678 (T16 §4.6, §4.8, §4.15):

- the T15 origin term, merges of incidents that share an origin, alert roles, and the T12 hops;
- routing by incident (`group_by: Incident`, one page per incident) and `incident_id` on
  instances and transitions;
- the incident list and detail, the feed's incident rows, human merge and split (`sticky`), and
  `INV-n`.

## Tests

`TestScore`, `TestClassify`, `TestFold*` (with `TestFoldLateEnterLoadIndependent`), `TestSettle`, `TestApplyDeletions` and
`prop:incident-fold-batching` (`TestFoldBatching`: 300 seeded random histories, any arrival order
within L and any batch split, the state reloaded between passes, equal to one fold); the
`itest:incident-grouping` itests `TestGrouper*` (numbers, fencing, deletions, the reap, bad bodies, `TestGrouperN1PruneGap`, `TestGrouperN1PruneGapNoCursor`, `TestGrouperN1PruneGapEarlyTransition`),
`TestIncidentSourceHistory`, `TestIncidentSourceRLS` and `TestIncidentSourceScope`; the prune's `TestPruneHonoursCursor`,
`TestPruneHardCapAndRecovery`, `TestRecoveryLostReentry`, `TestRecoveryDropsPending`,
`TestRecoveryLongGap`, `TestProlongedFailure` and `TestRecoverySkewedClock` (`internal/alerting/dispatch`); the real-source
case of `itest:backtest-route` (`TestBacktestContextPostgres`, which writes
`wire/fixtures/backtest-context/history.json` with `-update`, read by the client's figures test);
`TestServeGroupsWithoutDelivery`; and `TestIncidentsOldBinary` (`make itest-old-binary`).
