# Alerting status and metrics

How an operator sees the state of alerting: `GET /api/dash/v1/alerting/status` on the public
listener, the admin listener that serves `/metrics`, and the synchronous-standby warning (#580).
What to alert on and the runbooks are in [Operating alerting](../operations/alerting.md#metrics).

Design: [T16](../../designs/technical/T16-alert-evaluator.md) T16-039 and §5.1,
[ADR-0073](../../designs/adr/0073-leader-elected-alert-evaluation.md) §11,
[T19](../../designs/technical/T19-deployment.md) T19-018 and T19-019,
[T06](../../designs/technical/T06-bff-architecture.md) §4.9 (`server.admin_listen`).

## The status route

`GET /api/dash/v1/alerting/status` (operation `getAlertingStatus`, `x-permission:
alert.rule.read`). Any replica answers it, leader or not, from one `READ ONLY` snapshot of
Postgres bound to the requesting organisation. It writes nothing, and `/readyz` does not depend
on leadership.

```json
{
  "mode": "leader", "shards": 1,
  "self": "0193…0b", "clockOffsetMs": 0.4,
  "leader": { "instance": "0193…0a", "name": "dash-0", "version": "1.4.0",
              "since": 1800000000000, "token": 12, "leaseExpiresAt": 1800000015000 },
  "members": [
    { "instance": "0193…0a", "name": "dash-0", "roles": ["all"], "version": "1.4.0",
      "startedAt": 1799990000000, "heartbeatAt": 1800000003000, "isLeader": true },
    { "instance": "0193…0b", "name": "dash-1", "roles": ["all"], "version": "1.4.0",
      "startedAt": 1799990100000, "heartbeatAt": 1800000001000, "isLeader": false }
  ],
  "postgres": { "synchronousStandby": false },
  "evaluation": { "rules": 40, "paused": 2, "neverEvaluated": 0, "instances": 310,
                  "lastEvalAt": 1800000004000, "oldestEvalAgeMs": 61000, "since": 1799992800000,
                  "evals": 4710, "errors": 3, "late": 1, "missed": 0 },
  "outbox": { "pending": 0, "oldestAgeMs": null },
  "delivery": { "pending": 2, "oldestAgeMs": 800 },
  "contactPoints": [
    { "uid": "ops", "name": "Ops", "isDefault": true, "health": "healthy", "successRatio": 1, "pending": 2,
      "delivered1h": 14, "failed1h": 0, "unsent1h": 0, "lastDeliveredAt": 1799999990000, "lastFailedAt": null }
  ],
  "contactPointsTruncated": false,
  "pipeline": {
    "lastPassAt": 1800000002000, "leaderGapMs": 0,
    "fallback": { "uid": "pager", "usable": true }, "blocked": null,
    "alerts": [
      { "kind": "integration_failing", "subject": "ops/hook", "state": "firing", "since": 1799999700000,
        "resolvedAt": null, "delivered": { "page": "firing" },
        "detail": { "why": "consecutive", "contactPoint": "Ops", "consecutiveFailures": "3",
                    "delivered15m": "1", "outcomes15m": "4" } }
    ],
    "alertsTruncated": false
  }
}
```

| Member | Meaning |
|---|---|
| `mode`, `shards` | always `leader` and `1`: one fenced leader evaluates every rule. Sharding (ADR-0073 §12) is not built |
| `self` | the answering replica's instance id (also its lease holder id) |
| `clockOffsetMs` | the answering replica's offset of the Postgres clock from its own wall clock |
| `leader` | the `alerting/leader` lease while it is live on the Postgres clock, else `null`. `since` is the term's acquisition, `token` its fencing token. `name` and `version` are `null` when the holder has no live members row |
| `members` | the serve processes whose heartbeat is younger than 15 s (three heartbeats), oldest first. `isLeader` is true only on the holder of a live lease; `capabilities` lists the features the member's binary obeys (`rate_limits_v1`, #633; `[]` for an older release) |
| `rateLimits` | the deployment's rate-limit activation (#633): `state` (`pending_upgrade`, `active`, `deactivated`), `since` (ms), `nonCapableMembers`, and the deployment-wide `openDigests` and `pendingDigestJobs` (the rollback waits for both to be 0) ([operating](../operations/alerting.md#rate-limits-and-digests)) |
| `postgres.synchronousStandby` | `synchronous_standby_names` is set ([below](#the-synchronous-standby-warning)) |
| `evaluation` | the organisation's live rules not paused (`rules`), paused ones, those never evaluated, the alert instances, the newest `last_eval_at`, the age of the least recently evaluated rule not paused, and the `rule_eval_stats` counters of the current and the previous hour (`since` is the start of the previous hour) |
| `outbox` | events the dispatcher has not ingested, and the age of the oldest since it became visible |
| `delivery` | unfinished delivery jobs, and how long the oldest due one has waited (`0` while none is due yet, for example in a retry backoff) |
| `contactPoints` | each live contact point, by name then uid, at most 1,000 (`contactPointsTruncated` beyond): its unfinished notification jobs (`pending`) and its [delivery health](#contact-point-health) over the last hour |
| `pipeline` | the organisation's pipeline health (#577, [pipeline watchdog](alert-watchdog.md)): `lastPassAt`, the watchdog's last visit by any replica (`null`: never); `leaderGapMs`, 0 while the leader lease is held, else the time since it became vacant; `fallback`, the live fallback contact point and whether one of its integrations is enabled (`null`: none); `blocked`, `no_fallback` or `no_destination` while meta-alerts cannot be sent, else `null`, derived like `fallback` from this snapshot's live fallback contact point; `alerts`, the firing pipeline alerts then those resolved in the last 24 hours (at most 100, `alertsTruncated` beyond), each with what every lane of the fallback shown holds (`delivered`, by integration uid: `firing`, `maybe_firing` or `resolved`; empty for a fallback that has received nothing yet) and its `detail`; `heartbeat` (#645, [heartbeat](alert-heartbeat.md#status)): `null` without a live heartbeat contact point, else `contactPoint`, `usable` (an integration is enabled), `lastTickAt` (the last tick the dispatcher routed), `lastEnqueuedAt`, `nextSendAt` (the earliest pending heartbeat send) and `blocked` (`no_destination`, `stale`, or `null`); `deploymentHeartbeat`: in the bootstrap organisation, the leader's last report from `deployment_heartbeat` (`state`, `reason`, `reportedAt`) with the live managed point's uid (`contactPoint`, `null` without one), `null` without a report and in every other organisation; never the answering replica's own configuration |

Times are ms since the epoch, ages ms on the Postgres clock, never negative.

### Contact-point health

Health follows T16-016: the contact point's `notification_deliveries` rows of the last hour,
delivered against failures. `failed`, `expired`, `retrying`, `rate_limited` and `unknown` rows are
failures; a policy-read failure is one `retrying` row per job whose time is refreshed on every
retry (`redaction_unavailable`, T16-019), so an ongoing one stays the newest row. `in_flight` rows,
decisions that are not sends (`coalesced`, `muted`, `silenced`, `inhibited`) and every row of a
test send are not counted: a `test` row, and any row of a `kind=test` job, such as the `expired`
row of a test that was never sent. A row whose job was already pruned counts as a notification
unless its status is `test`. A row that says the receiver was never contacted (`expired`, `failed` or
`retrying` before an attempt, class `not_sent`) counts once per message, and only while the message had
no try. A message held for a paused rule until its lifetime ended is not counted (#765).

| `health` | When |
|---|---|
| `unknown` | no counted row in the hour |
| `failing` | the newest counted row is a failure (sends are failing now, even after earlier successes), or `successRatio` is below 0.5 |
| `degraded` | the newest counted row was delivered, but `successRatio` is below 1 |
| `healthy` | every counted row was delivered |

`successRatio` is delivered ÷ (delivered + failures), `delivered1h` and `failed1h` the counts, `unsent1h`
how many of the failures are messages that never contacted the receiver (the others are failed tries), and
`lastDeliveredAt` and `lastFailedAt` the newest of each in the hour (`null` without one).
`pending` counts the unfinished notification jobs and does not affect health. The counts come
from the one outcome query the store shares with every surface that shows contact-point health
(`OrgTx.DeliveryOutcomes`, `core.DeliveryHealth`).

**Tenancy.** `job_leases` and `members` hold no organisation's data: every organisation sees the
same lease and members. Every other count runs under row-level security in a transaction bound to
the requesting organisation (T11-003): one organisation never sees another's rules, events, jobs or
contact points.

**Errors.** `503 unavailable` ("configuration store unavailable") when Postgres cannot be read,
and for the moment between the listener opening and the alerting candidate starting. A failed read
is logged as `alerting status` with the error and the request id.

## The admin listener

`server.admin_listen` (default `127.0.0.1:9090`, the IPv4 loopback) opens a second HTTP listener
that serves one thing: `GET /metrics` in the Prometheus text exposition format, or the format the
scraper negotiates. `HEAD /metrics` answers the same headers with no body. Any other path is 404;
another method on `/metrics` is 405 with `Allow: GET, HEAD`. The public listener never serves
`/metrics` (T19-018).

| Value | Effect |
|---|---|
| `127.0.0.1:9090` (default) | scrapable from the same host or pod only |
| `0.0.0.0:9090` or a pod IP | scrapable from the network; keep it off the ingress and behind a network policy |
| `""` | no admin listener; start-up logs `admin listener disabled` |

Start-up logs `admin listening` with the bound address. A bind failure stops `serve` with
`pulsus-dash: admin listen: …` (exit 1), as for `server.listen`. The listener stays up through the
shutdown drain and closes last, within 2 s. Its server has a 5 s header timeout, 10 s read and
30 s write timeouts.

The registry carries the Go runtime (`go_*`) and process (`process_*`) collectors and every
`dash_*` and `pulsus_*` metric the process registers:

| Metrics | Registered by | Page |
|---|---|---|
| `dash_big_reads_taken{kind}`, `dash_big_reads_waiting{kind}`, `dash_big_reads_refused_total{kind}` | the places for large traces, on every process | [the routes of traces](traces-api.md#places-for-large-reads) |
| `dash_alerting_leader`, `dash_alerting_lease_fencing`, `dash_alerting_leader_changes_total{reason}`, `dash_alerting_lease_renew_seconds`, `dash_alerting_fenced_writes_rejected_total`, `dash_alerting_clock_offset_seconds` | the lease, on every process | [below](#lease-and-tick-metrics) |
| `dash_alerting_ticks_total{outcome}`, `dash_alerting_tick_lag_seconds` | the evaluator, counted while the process leads | [below](#lease-and-tick-metrics) |
| `dash_alerting_rules_skipped{reason}` | the evaluator's rule cache, on every process | [below](#lease-and-tick-metrics) |
| `dash_alerting_burn_buffer_bytes`, `dash_alerting_burn_refused_total{reason}`, `dash_alerting_burn_evicted_total` | the query source's SLO burn buffers (#684), on the process evaluating | [alert query source](alert-query-source.md#slo-burn-rules) |
| `dash_alerting_outbox_pending`, `dash_alerting_outbox_oldest_pending_seconds`, `dash_alerting_delivery_jobs_pending`, `dash_alerting_delivery_oldest_due_seconds`, and both with `delivery_after_mute` | the backlog refresher, on every process | [below](#the-backlog-gauges) |
| `dash_alerting_dispatch_*`, `dash_alerting_notifications_total` | the dispatcher, with delivery enabled | [alert dispatcher](alert-dispatcher.md#metrics) |
| `dash_alerting_delivery_attempts_total`, `…_duration_seconds`, `…_in_flight`, `…_claims_expired_total`, `dash_egress_denied_total`, `pulsus_redaction_policy_failures_total` | the delivery worker, with delivery enabled | [alert delivery](alert-delivery.md#metrics) |

### Lease and tick metrics

| Metric | Type and labels | Meaning |
|---|---|---|
| `dash_alerting_leader` | gauge | 1 while this process leads, else 0. Summed over replicas it is 1 in steady state |
| `dash_alerting_lease_fencing` | gauge | the term's fencing token while leading, else 0 |
| `dash_alerting_leader_changes_total` | counter; `reason` (`acquired`, `lost`, `released`, `fenced`, `yielded`, `refused`) | a term began (`acquired`, adoptions included) or ended with that reason, as logged by `alerting_leadership`. Every reason is exported from 0 |
| `dash_alerting_lease_renew_seconds` | histogram, 5 ms to 5 s | duration of each renewal, failed ones included |
| `dash_alerting_fenced_writes_rejected_total` | counter | leader writes whose guard found another holder or a newer token (the term then steps down `fenced`) |
| `dash_alerting_clock_offset_seconds` | gauge | Postgres clock minus this process's wall clock, from the lowest-latency recent sample |
| `dash_alerting_ticks_total` | counter; `outcome` (`on_time`, `late`, `missed`) | committed rule ticks, `late` when started more than 10 s after the tick or after missed ticks (as `rule_eval_stats` counts them), and the ticks skipped as `missed` |
| `dash_alerting_tick_lag_seconds` | histogram, 0.1 s to 120 s | from a rule tick to the start of its evaluation, on the Postgres clock |
| `dash_alerting_rules_skipped` | gauge; `reason` (`decode`, `schema_too_new`, `unsupported`, `invalid`, `unknown_binding`) | live rules this process can't evaluate, at its last refresh of the rules, leading or not (#888). Every reason is exported from 0. Take the maximum over replicas, not the sum |

`yielded` stays at 0 until the PulsusDB-partition yield
([#593](https://github.com/digitalis-io/pulsus-dash/issues/593)). The tick counter and
histogram count only on the leader, so sum them over replicas.

### The backlog gauges

`internal/alerting/backlog` refreshes four gauges at start-up and every 15 s on every process,
whether delivery and dispatch are enabled or not and whether the process leads or not. The ages
are computed by Postgres (`now()` minus `visible_at` or `due_at`), never from the replica's own
clock, so every replica reports the same values for the same rows. It reads
each organisation (`alerting_org_ids()`) in its own organisation-bound transaction, within 10 s
for the whole pass; a failed pass keeps the previous values and logs `alerting_backlog_failed`
once per failing streak.

| Metric | Meaning |
|---|---|
| `dash_alerting_outbox_pending` | outbox events not yet ingested by the dispatcher |
| `dash_alerting_outbox_oldest_pending_seconds` | age of the oldest of them since it became visible |
| `dash_alerting_delivery_jobs_pending` | unfinished delivery jobs, but those after a silence |
| `dash_alerting_delivery_oldest_due_seconds` | how long the oldest due one of these has waited (0 while none is due) |
| `dash_alerting_delivery_after_mute_jobs_pending`, `dash_alerting_delivery_after_mute_oldest_due_seconds` | the same of the jobs that only tell alerts at the end of a [silence](silences.md), which [wait behind the others](alert-delivery.md#messages-after-a-mute), for hours at a receiver with a low limit |

## The synchronous-standby warning

The no-duplicate guarantee across a Postgres failover holds only if the failover loses no
committed transaction (ADR-0073 §8, T19-019). After each successful members heartbeat (every 5 s)
a process reads the live members and `synchronous_standby_names`. When more than one candidate is
live and the setting is empty, it logs once, at warn:

```json
{"level":"WARN","msg":"alerting_sync_standby_missing","live_candidates":2,"hint":"run Postgres with a synchronous standby …"}
```

and stops checking. A single replica never warns (there is no failover between candidates to
protect); each replica of a pair warns once, the first when the second joins. The status route
reports the setting on every answer as `postgres.synchronousStandby`. A failed read is not logged;
the next heartbeat retries it.

## Code and tests

| Path | Role |
|---|---|
| `server/internal/gateway/alertingstatus.go` | the route and its JSON |
| `server/internal/alerting/leader/status.go` | `Candidate.Status` (adds `self` and the clock offset), the T19-019 check |
| `server/internal/store/alertstatus.go`, `server/queries/alertstatus.sql` | the snapshot; `Db.SyncStandby` in `db.go` |
| `server/internal/telemetry/admin.go` | the registry and the admin handler |
| `server/internal/lease/metrics.go`, `server/internal/alerting/eval/metrics.go` | the lease and tick metrics |
| `server/internal/alerting/backlog` | the backlog gauges |
| `server/cmd/pulsus-dash/serve.go` | the admin listener and the wiring |

Unit: `TestAlertingStatusRoute`, `TestAlertingStatusPermissionDeclared` (gateway),
`TestCandidateStatus`, `TestSyncStandbyWarning` (leader), `TestLeaseMetrics`, `TestTickMetrics`,
`TestAdminServesMetricsOnly` (GET, HEAD, `Allow`), `TestAdminListen` (config), `TestContactPointHealth`,
`TestLeaseMetricsAcquireRefuseOverlap`, `TestAlertingStatusTimeout`. Itests:
`itest:alerting-status` (`TestAlertingStatus`: one replica is the only member and the leader; two
answer one leader and each logs the warning once; a replica that cannot reach the lease sees
`leader: null`), `TestAdminListener` (the six lease metrics on `/metrics`, nothing on the public
listener, `""` disables, the backlog of a replica with delivery disabled), `TestAlertingStatusSnapshot`
(the snapshot under RLS across two organisations), `TestAlertingStatusUTCHours` (the window under
a half-hour-offset session time zone), `TestBacklogGauges`.
