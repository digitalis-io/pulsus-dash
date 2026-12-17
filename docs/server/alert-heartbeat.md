# Heartbeat (dead-man's switch)

The heartbeat proves that alerting works end to end. While the whole pipeline runs (the leader's
evaluator, the outbox, the dispatcher, Postgres and the delivery workers), an external receiver gets
one **Watchdog** notification at most every 60 s. When any stage stops, the notifications stop and
the receiver's own alarm fires. There is no side channel: nothing pings the receiver except a
delivery job that went through every stage. This page covers #645 (part B of #577). The alert pack's
install path is decided here (§3.7 of the plan) and built in
[#659](https://github.com/digitalis-io/pulsus-dash/issues/659).

Design: [ADR-0079](../../designs/adr/0079-heartbeat-synthetic-tick-outside-the-groups.md),
[T16](../../designs/technical/T16-alert-evaluator.md) T16-018, T16-006 and T16-039,
[T11](../../designs/technical/T11-postgres-schema.md) §4.6,
[T19](../../designs/technical/T19-deployment.md) §4.4, §4.6 and §4.10,
[T06](../../designs/technical/T06-bff-api.md) §4.9. Requirement: ALR-070.

Code: `internal/core/heartbeat.go` (the budget, keys and status types),
`internal/alerting/eval` (the tick), `internal/alerting/dispatch/heartbeat.go` (the schedule),
`internal/notify/run.go` (strict expiry), `internal/alerting/contacts/provision.go` and
`internal/alerting/provision` (the deployment heartbeat), `queries/heartbeat.sql`
(`internal/store/heartbeat.go`), migration `00021_heartbeat.sql`.

## The pipeline

| Stage | What happens | Where |
|---|---|---|
| Discovery | Each rule-cache refresh (every 60 s, and on `NOTIFY dash_alerting_rules`) reads `heartbeat_org_ids()`: the organisations with a live contact point flagged `isHeartbeat`. Each gets a synthetic rule: id `HeartbeatRuleID(org)` (never stored), interval 30 s, offset `HeartbeatOffset(org)`. A failed read keeps the previous snapshot. A save, delete or restore that changes a flagged point notifies the channel, so a new heartbeat organisation ticks within one tick | evaluator |
| Tick | The leader dispatches the synthetic rule like any rule, on the same grid. A new term ticks at once (the rule has no state to reload). The tick runs no pause read and no query | evaluator |
| Commit | Each heartbeat tick commits in its own fenced transaction: `InsertHeartbeatEvent` (kind `heartbeat`, no rule, key `HeartbeatEventKey(org, tick)`, body `{"v":1,"t":"<tick>"}`), then `StampEventsVisible`. A replayed tick inserts nothing. `ErrFenced` or `ErrNotLeader` end the term; any other error retries the same tick after 1 s; only a commit moves the rule's last tick | evaluator |
| Schedule | In the ingest transaction that consumes the event, before `ConsumeEvents` (see below) | dispatcher |
| Send | A worker claims each job at its `send_at` and sends it with strict expiry (see below) | workers |

The heartbeat never creates a `notify_groups` row, an episode, an nflog row or a lineage; no policy,
silence or pause applies to it. `notify_groups` refuses a `@heartbeat` route (CHECK
`notify_groups_no_heartbeat`).

## The budget

With the delivery poll `poll` (`alerting.delivery.poll`):

| Name | Value | Meaning |
|---|---|---|
| E | 1.2 · poll + 1 s, rounded up to 100 ms | how long after its target a send may still start |
| W | E + 5 s | how long after its target a send arrives (5 s is the heartbeat's send timeout) |
| P | 60 s − W | the distance between two targets |

| poll | E | W | P |
|---|---|---|---|
| 200 ms | 1.3 s | 6.3 s | 53.7 s |
| 1 s (default) | 2.2 s | 7.2 s | 52.8 s |
| 2 s | 3.4 s | 8.4 s | 51.6 s |
| 10 s (max) | 13 s | 18 s | 42 s |

Two arrivals are therefore at most P + W = 60 s apart.

## The schedule step

The dispatcher runs it inside the organisation's ingest transaction, before the batch is consumed:

1. `h` is the newest heartbeat event of the batch (an unreadable body is consumed and counted as
   `dash_alerting_dispatch_failed_total{stage="heartbeat_decode"}`). None: nothing to do.
2. `HeartbeatStateForUpdate` creates and locks the organisation's `heartbeat_state` row. A tick no
   newer than `routed_tick_at` is a replay: nothing to do. Otherwise it becomes the routed tick.
3. `HeartbeatContactForShare` reads the live heartbeat point `FOR SHARE`. None, or no enabled
   integration: `blocked = no_destination`, saved.
4. `HeartbeatClock` (`clock_timestamp()`, read after both locks): a tick more than 40 s old is
   stale: `stale_at` set, the schedule unchanged.
5. The next target is `sched_at + P` when that is not in the past, else now (the schedule
   **restarts**). Targets follow P apart up to the tick + 65 s. None: `ahead`.
6. `EnqueueHeartbeatJobs` inserts one job per target and enabled integration, all or none: the
   statement first evaluates `clock_timestamp() <= tick + 40 s` and inserts nothing when that is
   false (the tick is then recorded stale and `sched_at` stays). So the freshness decision is the
   enqueue statement's own clock, after every wait.
7. On success `sched_at` is the last target, `sched_tick_at` the tick, `enqueued_at` the clock;
   `NOTIFY dash_delivery_jobs`; the state is saved with the term's token.

Every target is keyed (`HeartbeatJobKey(org, contact point, integration, target)`), and targets
strictly increase, so no replay, late leader or second leader enqueues one twice. Two ticks fall in
`[target − 65 s, target − 5 s]`: one lost tick, or one 25 s late, still covers every target.

### A heartbeat job

| Column | Value |
|---|---|
| `kind` | `notification` |
| `send_at` | the target |
| `expires_at` | target + E |
| `due_at` | `expires_at` + 1 s (so `delivery_jobs_parked` holds: `send_at IS NULL OR due_at > expires_at`) |
| `timeout_ms` | min(the point's timeout, 5000) |
| `max_attempts` | the point's retries + 1 |
| `fencing` | the leader's token |
| `payload` | Notification v1: `groupKey`, `routeId` and `routePath` `@heartbeat`, `status firing`, `reason heartbeat`, `groupLabels {alertname: Watchdog}`; one alert with labels `alertname=Watchdog`, `pulsus_system=heartbeat`, `severity=none`, `pulsus_state=firing`, annotations `summary`, `tick` and `target`, `startsAt` the target, `fingerprint` 16 hex of SHA-256("hb1" ‖ org); no `pauseCheckRules`, alert `key` or `thread` |

## Strict expiry

A heartbeat job is **parked** (`send_at` set): a worker claims it at `coalesce(send_at, due_at) <=
now()`, ordered the same way, and never starts its send at or after `expires_at`:

| Point | Heartbeat job |
|---|---|
| Claim | at or past `expires_at` (Postgres's claim clock, or the local deadline): expired before the load or the mark, unsent |
| Mark | `BumpAttempt` refuses a parked or test job at or past `expires_at` (`clock_timestamp()`); the mark's context and `lock_timeout` end at the local deadline |
| After the mark | no send starts at or after the local deadline (`expireMarked`) |
| At the notifier | checked once more inside the secrets' `UseAll`, immediately before the notifier is called: past the local deadline the send does not start and the job ends expired |
| Send | its own deadline: start + T (T ≤ 5 s), the start taken at the notifier boundary, even past the expiry: only the start is bounded |
| Retry | a wait past the local deadline expires the job; otherwise `send_at = now() + wait` (`due_at` stays) |
| Lost claim | 3T + 10 s ≥ 13 s ≥ E: the re-claim is at or past `expires_at` and expires it |

**The local deadline** is `Local + (expires_at − db_now)`. `Local` is taken inside the claim
transaction just before the claim statement is sent; `db_now` is the claim statement's
`clock_timestamp()`. So the connection wait and `BEGIN` cost nothing, and every other delay (the
request in transit, a lock, the statement, the reply in transit) only makes the deadline earlier.
It never needs Postgres again: a worker cut off from Postgres after the claim still refuses a late
send. The host clock does not matter (both instants are Postgres's). Test jobs use the same
deadline.

A previous release's worker (schema 20) claims by `due_at` only, so it reaches a heartbeat job only
once it is past `expires_at`, and expires it before the load. No write may un-park a job
(`delivery_jobs_parked`).

**Health**: a failed send, or an expiry after a send (`attempt ≥ 1`), counts as a failure of the
heartbeat point's integration (the outcome trigger, `pipeline_integration_outcome`), so the fallback
gets `integration_failing`. An unsent expiry (`attempt = 0`) counts nothing: unsent heartbeats show
only as the receiver's alarm.

## The deployment heartbeat

Every evaluator replica gets the same receiver through `alerting.heartbeat.receiver_url_ref` and
`receiver_token_ref` ([configuration](../operations/alerting.md#the-deployment-heartbeat)). The
references are resolved when `serve` starts; a missing variable or file refuses to start. Only the
**leader** acts on them, as the last step of its pass (`leader.Sequence(evaluator, dispatcher,
heartbeat)`, delivery enabled only): on a term's first pass, then every 5 min (after a failure 5 s,
doubling to 60 s). API replicas, standbys and workers never provision, and a term that has ended
writes nothing.

One fenced transaction of the bootstrap organisation takes the contact-point flag lock, reads the
row with uid `dash-deployment-heartbeat` (live or deleted) `FOR UPDATE`, applies the first matching
row below, and writes `deployment_heartbeat` with the term's token:

| Leader's refs | Row with the uid | Action | Audit | State |
|---|---|---|---|---|
| none | any | nothing; `alerting_deployment_heartbeat_unconfigured` (with `point_live`) once per term | — | `unconfigured` |
| set | not `managed_by = provisioning:heartbeat` (live or deleted), else another live heartbeat point | nothing | — | `conflict` (`uid_taken`, `heartbeat_taken`) |
| set | absent | create | `contact_point.create` | `provisioned` |
| set | managed, deleted | restore (same id, flagged) with new secrets | `contact_point.restore` | `provisioned` |
| set | managed, live, flagged, secrets equal | nothing | — | `provisioned` |
| set | managed, live, different | update at version + 1 | `contact_point.update` | `provisioned` |
| set | the webhook refuses the URL or token, the KEK fails, or Postgres fails | rolled back; a second fenced transaction writes the state | — | `pending` (`egress`, `kek`, `db`) |

The point is named `Deployment heartbeat`, flagged `isHeartbeat`, `managed_by =
provisioning:heartbeat`, with one webhook integration `deployment-heartbeat`: `{url, auth: {kind:
bearer, token}}` (no `auth` without a token). Secrets go through `secrets.ApplyAll` as the system
actor; the equality check decrypts the stored values only to compare them in constant time.

Nothing is deleted automatically. Removal is the operator's: unset the refs on every evaluator,
roll, then `DELETE` the point (allowed for `provisioning:heartbeat`; any other `provisioning:`
owner is `409 contact_point_managed`). A configured leader restores a deleted managed point on its
next pass. A `PUT` of a managed point is `409 contact_point_managed`.

## Roll with the previous release

| Actor | What it does |
|---|---|
| This release's leader | writes heartbeat events, `heartbeat_state`, the jobs, the managed point and `deployment_heartbeat`, all fenced |
| Its workers | send the jobs (strict expiry) |
| The previous release's leader | writes no heartbeat event; its dispatcher consumes rule-less events unrouted; it provisions nothing |
| The previous release's workers | never start a heartbeat send (they reach a job only once it expired) |
| The previous release's API | may `PUT` the managed point (it keeps `is_heartbeat`); the next leader pass restores it |

While the previous release leads, the heartbeat pauses: the pending jobs (targets up to the last tick
+ 65 s) are sent by this release's workers, and the receiver alarms if the roll takes longer than
its grace. When this release leads again, `sched_at + P` is in the past: the schedule restarts at
the first fresh tick, and no target is sent twice. With only previous-release workers, nothing is
sent and the receiver alarms: roll the workers within 2 minutes.

## Bounds

Receiver time, poll 2 s (E 3.4 s, W 8.4 s, P 51.6 s):

| Case | Bound |
|---|---|
| Send start / arrival | in [target, target + E] / [target, target + W] |
| Healthy gap | P − W ≤ gap ≤ P + W = 60 s, one arrival per target; also with one lost or late tick |
| Fault at F in the leader, evaluation or routing | the last arrival by F + 65 s + W (73.4 s; 83 s at poll 10 s) |
| Fault at F: workers stopped or held after the mark, Postgres stopped, only previous-release workers | no mark after F; a job marked before F starts by its expiry (≤ F + E); the last arrival by F + W |
| Receiver alarm | the last arrival + the period (60 s) + its grace (2 min) |
| First arrival | the first committed tick + routing (≤ 2 s) + W; a held tick shifts it by the hold |
| Recovery | the repair + 30 s + 2 s + W; stale work never sends |

## Status

`GET …/alerting/status` gains, under `pipeline` ([status](alerting-status.md)):

- `heartbeat`: `null` without a live heartbeat point, else `{contactPoint, usable, lastTickAt,
  lastEnqueuedAt, nextSendAt, blocked}`. `lastTickAt` is the last routed tick, `nextSendAt` the
  earliest pending heartbeat send; `blocked` is `no_destination` (no enabled integration), `stale`
  (the last routed tick was too old to schedule) or `null`.
- `deploymentHeartbeat` (bootstrap organisation only, else `null`): `{state, reason, reportedAt,
  contactPoint}` from the `deployment_heartbeat` row the leader wrote, `null` without one, and the
  live managed point's uid (`null` when there is none). Never the answering process's own config.

## Metrics

| Metric | Where | Meaning |
|---|---|---|
| `dash_alerting_heartbeat_ticks_total{outcome}` | leader | `committed`, `failed` (retried after 1 s), `fenced`, `superseded` (a newer tick replaced it before its write, #737) or `stale` (older than 40 s when its write would start: not written) |
| `dash_alerting_heartbeat_enqueued_total{outcome}` | leader | schedule steps: `enqueued`, `ahead`, `stale`, `restarted`, `no_destination` |
| `dash_alerting_heartbeat_age_seconds` | leader | the largest time since an organisation's last committed tick (0 elsewhere) |
| `dash_alerting_heartbeat_deployment{state}` | leader | 1 on the deployment heartbeat state it last reported |

Logs: `alerting_heartbeat_commit_failed`, `alerting_heartbeat_stale`,
`alerting_deployment_heartbeat_unconfigured`, `alerting_deployment_heartbeat_conflict`,
`alerting_deployment_heartbeat_failed`. No URL, token or other secret value is logged.

## Data

| Object | Contents |
|---|---|
| `contact_points.is_heartbeat` | the organisation's heartbeat point; unique among live points (`contact_points_heartbeat`, built by migrate's follow-up); never also the fallback (`contact_points_heartbeat_not_fallback`) |
| `delivery_jobs.send_at` | a parked heartbeat job's target; `delivery_jobs_parked`; the claim index `delivery_jobs_ready (org_id, coalesce(send_at, due_at)) WHERE done_at IS NULL` |
| `heartbeat_state` | per organisation: the routed tick and event, `sched_at`, `sched_tick_at`, `enqueued_at`, `jobs`, `stale_at`, `blocked`, `fencing` |
| `deployment_heartbeat` | per organisation (the bootstrap one): `state`, `reason`, `reported_at`, `fencing` |
| `heartbeat_org_ids()` | a definer: per organisation under its own `pulsus.org_id`, the ones with a live heartbeat point; ids only |

## Tests

| Test | Covers |
|---|---|
| `core.TestHeartbeatBudget` | the budget per poll, offsets, keys, the payload |
| `config.TestHeartbeatConfig` | `alerting.heartbeat`'s keys and refusals |
| `eval.TestEvalHeartbeatTicks` | a tick per 30 s, no query, its own Write, the 1 s retry, the fenced end |
| `eval.TestHeartbeatFencedEvent`, `TestHeartbeatOrgDiscovery` | fencing and replay of the event; discovery per organisation (T16-006, tenancy) |
| `dispatch.TestHeartbeatSchedule`, `TestHeartbeatFreshAtEnqueue`, `TestHeartbeatBypassesRouting` | the schedule, freshness at the enqueue statement, no groups |
| `notify.TestStrictExpiryDelayedClaim`, `TestOldClaimSkipsHeartbeat` | strict expiry at every step; the schema-20 claim |
| `contacts.TestProvisionHeartbeat`, `TestContactHeartbeatFlag` | §3.8's table; the flag on the API |
| `TestHeartbeatHealth`, `TestHeartbeatHealthyGaps`, `TestHeartbeatOnlyOrgTakeover` | health, 15-minute gaps, a heartbeat-only organisation's takeover |
| `TestDeploymentHeartbeatLifecycle`, `TestDeploymentHeartbeatSplitConfig` | the deployment heartbeat's lifecycle; one authority with differing configs |
| `TestStatusHeartbeat` | the status fields |
| `TestHeartbeatOldBinaryRoll`, `TestHeartbeatOldWorker`, `TestContactOldBinaryPut` | the mixed-version roll (`make itest-old-binary`) |
| `TestChaosHeartbeatStops` | `chaos:heartbeat-stops` (`DASH_ITEST_CHAOS=1`): seven faults, their bounds, the alarm and the recovery |
