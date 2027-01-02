# Pipeline watchdog and meta-alerts

The pipeline watchdog checks that alerting itself works: that rules are evaluated, that a leader
exists, that the outbox and the dispatcher move, and that contact points deliver. What it finds it
records as pipeline alerts and sends, as meta-alerts, to the organisation's **fallback contact
point**. This page covers part A of #577: the watchdog, the meta-alerts, integration health,
leader vacancy and the status route's `pipeline` member. The heartbeat (a dead-man's switch to an
external receiver) is part B, [#645](https://github.com/digitalis-io/pulsus-dash/issues/645): see
[heartbeat](alert-heartbeat.md); the alert pack is [#659](https://github.com/digitalis-io/pulsus-dash/issues/659).

Design: [ADR-0078](../../designs/adr/0078-pipeline-watchdog-on-every-replica.md),
[T16](../../designs/technical/T16-alert-evaluator.md) T16-011, T16-017 and T16-039,
[T11](../../designs/technical/T11-postgres-schema.md) §4.6,
[T19](../../designs/technical/T19-deployment.md) §4.10. Requirements: ALR-047, ALR-069, ENT-029.

Package: `internal/alerting/watchdog`; the integration verdict is `core.IntegrationVerdict`; the
statements are `queries/pipeline.sql` (`internal/store/pipeline.go`).

## Where it runs

Every `serve` replica runs the watchdog every 30 s, on the Postgres clock, leader or not. It takes
no lease. Each pass:

1. stamps the leader lease's vacancy (`MarkLeaderVacancy`, one autocommit statement);
2. lists the organisations, the one attempted longest ago first, never-attempted ones before all
   (`pipeline_org_ids()`, a definer that returns ids only, ordered by `attempted_at`);
3. for each organisation, commits a visit attempt (`attempted_at = now()`, skipped with the visit
   when another replica holds the row), then visits it in one organisation-bound transaction of at
   most 10 s (`VisitTimeout`). The whole pass takes at most 25 s: a visit starts only while 10 s of
   it remain, so no visit is cut short by the ones before it. A pass that runs out of time stops;
   the next one starts with the organisations it left, since they are now the ones attempted
   longest ago. An organisation whose visit fails or times out is still attempted, so it goes
   behind the others on the next pass and is retried there: it cannot starve them.

A visit starts by locking the organisation's `pipeline_notify_state` row `FOR UPDATE SKIP
LOCKED`. A row another replica holds, or one checked less than 25 s ago (`checked_at`), is
skipped. So one replica at a time works on an organisation, and a replica that dies leaves its
organisations to the next replica's pass. The visit then:

| Step | What it does |
|---|---|
| Lock the fallback | the fallback contact point, `FOR SHARE`, when a lane has a pending job (#817) |
| Lock the lanes' jobs | the pending delivery jobs of the lanes, `FOR UPDATE SKIP LOCKED` (a worker finishing one is skipped) |
| Expire overdue jobs | `ExpireOverdue`: an unclaimed job past its `expires_at` is recovered exactly as a worker recovers it: taken as a claim (`claim_token + 1`), a send mark a dead worker left `in_flight` becomes `unknown` (class `lost`) with a lost resend counted, and the job ends `expired` with the worker's attempt-0 decision row, "retry-after beyond delivery lifetime" after a possible send, else "not sent within delivery lifetime"; a live claim is left alone |
| Settle | each lane whose job has an outcome (`job_outcome`) is settled ([lanes](#lanes)) |
| Detect | the input is read and `Detect` finds the conditions ([detection](#detection)) |
| Record | `Reconcile` fires, keeps, holds or resolves `pipeline_alerts` rows |
| Decide and enqueue | each lane of the live fallback decides (`DecideLane`) and may enqueue one job |
| Clean up | resolved rows no receiver is owed are deleted 24 h after they resolved; outcomes older than 16 min are pruned |
| Finish | `checked_at = now()`, the fallback uid and `blocked` are written |

The lock order is: the organisation row, the fallback contact point `FOR SHARE`, the lanes' pending
jobs, then the lanes. A worker finishing a job takes the job row and then, through the outcome
trigger, its lane. A save of a contact point with OAuth2 or a client certificate takes the contact
point and then its waiting jobs ([contact points](contact-points.md)). All three take their rows in
the same order, so they never deadlock (#817).

- A visit that begins during a save waits for it and then uses the saved settings. A save that begins
  during a visit waits for the visit.
- Without a pending job in a lane the visit holds no job, so it locks the fallback only at the enqueue.
- When the fallback changes just as a visit begins, the visit may hold jobs without having locked the
  new fallback. It then rolls back and starts again at once, at most 3 times, so the new fallback does
  not wait for the next pass.

## Detection

`Detect` is pure. It reads, at the snapshot's `now()`:

| Kind | Fires when | Subject | Clears |
|---|---|---|---|
| `rule_not_evaluating` | a live, unpaused rule whose reference time is more than 2 intervals old. The reference is the newest of `last_eval_at`, the creation of its first version, its last resume and its last restore after a deletion. Not raised while `evaluation_stalled` fires | the rule id | the reference is fresh, or the rule is paused or deleted |
| `evaluation_stalled` | at least 10 rules lag; or at least 4 live rules with half or more lagging; or no leader (gap above 30 s) in an organisation with rules | `org` | no rule lags and the leader is live |
| `no_leader` | the bootstrap organisation only: the leader gap is above 30 s | `deployment` | the leader is live |
| `outbox_stalled` | delivery enabled, leader live, the oldest pending outbox event became visible more than 60 s ago | `org` | 60 s or less |
| `dispatch_stalled` | delivery enabled, leader live, the outbox healthy, `flush_stamp_capable` true, `flush_progress_token` the current leader's token, and the stamp more than 120 s old | `org` | a fresh stamp |
| `integration_failing` | `IntegrationVerdict` on an enabled integration of a live contact point | `<contact point uid>/<integration uid>` | the verdict stayed false for 10 min (`clear_since`) |
| `rate_limits_inactive` (#633) | the organisation has a contact point with `delivery.rateLimit` or an enabled email integration with `digest` (the bootstrap organisation also when `alerting.delivery.host_limits` is set), and `delivery_activation` reads `deactivated`, or `pending` for 10 minutes or more. Detail `state`, `nonCapableMembers` | `deployment` | the limits are `active` |
| `audit_copy_behind` (ENT-019) | the bootstrap organisation, with `audit_copy.enabled` on this server: the [copy of the audit log](audit-log.md#the-copy) has waited for more than an hour (`AuditCopyState.BehindSince`), and this server has seen its mark stand with entries waiting for 20 minutes (`Watchdog.copyInput`, kept in memory). A server that hasn't looked for so long begins no warning and leaves one that is there; after 5 minutes without a look it forgets what it saw. Detail `since`, and `reason`, the word of `GET /audit/copy` or `unknown`. Give every server the same setting: one without it, or of the release before, ends the warning that another raised, and a fallback integration is told at most every 5 minutes, 12 times an hour, for as long as that lasts | `org` | nothing has waited that long, or the mark moves |

A rule whose ticks are late is not missed: `rule_not_evaluating` needs 2 whole intervals with no
completed tick, so a handover (at most 20 s) never pages it.

**Integration verdict** (T16-017, ALR-069). `consecutive` when the integration's run of
consecutive failed notifications is 3 or more; else `ratio` when the outcomes strictly inside the
last 15 minutes (`at > now − 15 min`) number at least one and fewer than half were delivered. There
is no minimum number of outcomes. Test sends never count.

**Leader gap.** 0 while `alerting/leader` is held. Otherwise `now − vacant_since`, always finite:

| Vacancy | `vacant_since` |
|---|---|
| graceful release (this release) | the release's own `now()` |
| natural expiry | `expires_at`, stamped by the first pass that sees it |
| never held, or released by an older release (no stamp) | the first pass that sees it |

A stamp older than `acquired_at` belongs to an earlier vacancy; the next vacancy replaces it.

**Dispatcher progress.** The dispatcher writes `flush_stamp_capable = true` with its term's token
in its first fenced write per organisation in a term (the ingest transaction), and stamps
`flush_progress_at` at the end of each completed flush pass (no healthy due group left and
nothing failed), at most every 10 s. An older leader never writes the capability, so its rows are
never judged; a stamp of another term's token is not judged either.

## Integration health

The trigger `delivery_jobs_integration_outcome` (`pulsus_integration_outcome()`, as the invoker)
fires when a notification job leaves `pending`:

| New status | Outcome logged | Run of failures |
|---|---|---|
| `delivered` | `delivered` | reset to 0 |
| `failed` (any attempt count) | `failed` | + 1 |
| `expired` after a send (`attempt >= 1`) | `failed` | + 1 |
| `expired`, never sent | nothing | unchanged |

The outcome goes to `pipeline_integration_outcomes` once per job (`ON CONFLICT DO NOTHING`); only
a new row moves the run in `pipeline_integration_health`, and concurrent completions serialise on
the health row. Pruned jobs lose neither. For every terminal status the job's lane, if any, gets a
copy of the outcome (`job_outcome`, `job_done_at`). The trigger fires for workers of every
release. Both tables start empty at the upgrade.

Since migration 43 (#765) the same trigger keeps the [delivery record](contact-points.md#health) of
each integration:

- It adds 1 to `sent` or `failed` of `notification_hour_counts` in the hour of `done_at` (UTC). A
  delivered or failed outcome counts as itself, and an unsent expiry as failed. A superseded job
  without a failed attempt counts nothing, nor does a job that expired as `not sent within delivery
  lifetime` while its `last_error` was `rule paused`.
- For a failed one it writes `last_failed_at`, `_kind`, `_class`, `_status` and `_reason` on
  `pipeline_integration_health`, unless a later failure is there. The cause is the first of: the
  token request that failed; what the job was waiting out (the secret store, the redaction policy, or
  preparing it); an unknown outcome; the last attempt's answer (of a superseded job, the last that was
  not refused before the wire); else `not_sent` and the job's `last_error`.
- It sets `last_failed`, only when it changes, except for a job that an edit of the contact point
  ended: that one leaves the mark, or clears it when it is older than 7 days or was another kind's.

`last_failed` is what the screens show. `consecutive_failures` stays the watchdog's own and follows
the table above. The health row is locked before the hour's row on every path. The trigger compares
the worker's fixed texts (`TestOutcomeTriggerTexts` pins them). `notify.PruneJobs` (daily) deletes
hours older than 8 days.

## Lanes

The organisation's fallback is the live contact point with `is_fallback`. Each time a contact
point becomes the fallback its `fallback_generation` moves on (a trigger, so every writer's change
counts). Each enabled integration of the current selection is a **lane** (`pipeline_lanes`, key
`(org, fallback uid, generation, integration uid)`): a lineage, a sequence, the last successful
delivery and at most one outstanding job, which carries the lane's full state.
`pipeline_member_sent` holds what the lane's receiver holds of each alert episode: `firing` or
`resolved` from a delivered job, or `maybe_firing` when a job carrying the firing ended with an
unknown outcome (a send mark was written, so the receiver may have it).

**Episodes.** A finding that fires again after its alert resolved is a new episode (a new
`pipeline_alerts` row, `episode + 1`); the earlier episode's row stays while a receiver is owed its
resolution.

**Pending change.** A firing episode the receiver does not hold firing, or a resolved episode it
holds `firing` or `maybe_firing` (an owed resolution).

**Eligible.** No outstanding job, and either a pending change (at once while the lineage has no
successful delivery, else from `last_sent_at + 5 min`), or no change, something held firing and
`last_sent_at + 4 h` (`repeat`).

**Members.** The firing episodes and the resolved episodes owed a resolution; the
never-delivered first (`maybe_firing` counts as not delivered), then the oldest delivered, then by
subject, kind and episode. An episode that fired again waits while the earlier episode's resolution
is owed, so the receiver gets the resolution first. The first 50 go, or fewer when the integration
sends fewer: a webhook's `maxAlerts` caps a job at that many members, read again under the
contact point's share lock at enqueue, so the job records exactly what the receiver gets (the
webhook never truncates a meta notification further). A worker of the previous release still
applies the live `maxAlerts` when it renders; if it was lowered after the enqueue, the body
carries fewer alerts than the job, and the trigger marks the job's outcome unknown (below).
`commonAnnotations.truncated` carries the number left.

**Reason**, first match: no successful delivery yet → `first`; a member firing that the receiver
does not hold firing → `new_alerts`; nothing active after this job → `all_resolved`; resolved
members → `some_resolved`; else `repeat`. **Status** is `firing` while anything stays active after
delivery (a firing row, or a hold this job does not resolve), else `resolved`.

**Settlement.** A delivered job writes its members' states to `pipeline_member_sent` with the
job's `done_at` and sets `last_sent_at`; when nothing is held firing afterwards the lineage closes
(`lineage_id`, `first_key`, `last_sent_at` NULL, `seq` 0). A failed or expired job leaves every
member pending: the next job carries them again. A job whose outcome is unknown (the trigger's
`job_unknown`: not delivered, and a lost resend was counted or it expired after a send; or a
delivered webhook body with fewer alerts than the job, or one that cannot be read) leaves its
firing members `maybe_firing` and every member pending: the next job carries them again, and if
the finding clears, the receiver still gets the resolution. The
outcome comes from the lane's copy, so a job pruned before settlement still settles.

**Fallback change.** Lanes of another fallback, or of an integration the fallback no longer has,
are retired: deleted at once with their sent rows when nothing is outstanding, else after their
job settles. A retired lane never enqueues. The new fallback's lanes start empty, so its first job
is `first` with every active finding. A job already enqueued for the old fallback may still be
delivered there; nothing new goes to it once the change commits, because the enqueue re-reads the
contact point `FOR SHARE` (and checks its generation) and a contact-point save updates that row.
Reselecting a fallback (A → B → A, even between two visits) is a new generation and so a new lane
with a fresh `first` and thread; while an earlier generation's job to the same destination and
integration is outstanding, the new lane waits, so one destination never has two outstanding jobs.

**Self.** An `integration_failing` alert of the fallback itself is never a member: a dead fallback
is the heartbeat's to report (part B, T19-013).

**Blocked.** No live fallback: `blocked = no_fallback`. None of its integrations enabled:
`no_destination`. The status route derives both, and the receiver state it shows, from the
fallback in its own snapshot, not from the last visit. Nothing is enqueued; the findings wait. With `alerting.delivery.enabled: false`
the watchdog detects and records, and enqueues nothing.

**Cleanup.** A resolved row is kept while any lane (retired ones included) holds it firing, or an
outstanding job carries it: there is no age limit on an owed resolution. A resolution no receiver
is owed is kept for 24 hours after it resolved, so the status route can list it, and then deleted.

## Meta jobs

A meta job is an ordinary notification job (`kind = notification`, fencing 0, `expires_at = now()
+ 10 min`) on the fallback's integration, so every worker, of this release or the previous one,
claims and sends it. Its payload is Notification v1:

| Field | Value |
|---|---|
| `groupKey`, `routeId`, `routePath` | `@meta` |
| `status`, `reason` | as above |
| `thread` | hex of the lane's `first_key` (`MetaKey` of seq 1) |
| `msgDomain` | the Message-ID domain of `server.public_url` |
| alert `labels` | `alertname=PipelineHealth`, `pulsus_system=meta`, `pulsus_meta=<kind>`, the subject's labels (`rule_uid`; `contact_point` and `integration`; or `scope`), `severity` (`critical` for `no_leader`, `evaluation_stalled`, `dispatch_stalled`, else `warning`), `alertstate` and `pulsus_state` `firing` |
| alert `annotations` | the finding's details (for example `why`, `lastEvalAt`, `gapSeconds`) and a `summary` |
| alert `status`, `endsAt` | `firing`; or `resolved` with `endsAt` the resolution time |
| `startsAt`, `fingerprint`, `ruleId` | the alert's `since`; 16 hex of SHA-256("pm1" ‖ kind ‖ subject); the nil uuid |

No `ruleId` means no pause check. The job key is `notify.JobKey(MetaKey(org, lineage, integration
uid, seq), index)` with `MetaKey = SHA-256("pm1" ‖ org ‖ lineage ‖ integration uid ‖ u64be(seq))`.

## Bounds

G is the largest gap between two visits of the organisation (successive `checked_at`; metric
`dash_alerting_watchdog_visit_gap_seconds`). With every organisation fitting in one 25 s pass
(its visits starting within the first 15 s), G ≤ 30 + 2·5 + 25 = 65 s.

| Step | Bound |
|---|---|
| Detection | a condition "age > T" that starts at C is true from C + T and seen by C + T + G |
| Enqueue | on the first visit where the lane is eligible; after an outstanding job ends, within its 10 min lifetime plus G (the watchdog expires it), even with no worker |
| Receipt | enqueue + `alerting.delivery.poll` + the contact point's timeout, with a worker free |

## Metrics

| Metric | Type | Meaning |
|---|---|---|
| `dash_alerting_watchdog_passes_total{outcome}` | counter | passes, `ok` or `error` |
| `dash_alerting_watchdog_last_pass_timestamp_seconds` | gauge | this replica's last completed pass |
| `dash_alerting_leader_gap_seconds` | gauge | the leader gap the last visit saw |
| `dash_alerting_watchdog_visit_gap_seconds` | histogram | time between two visits of an organisation |
| `dash_alerting_pipeline_notifications_total{outcome}` | counter | `enqueued`, `delivered`, `failed` (settled), `no_fallback`, `no_destination` (visits blocked), `self` |

Logs: `alerting_meta_enqueued` (organisation, integration, reason, status, members, seq),
`alerting_watchdog_fallback_changed`, `alerting_watchdog_org_failed`, `alerting_watchdog_failed`.

## Tables

Migration 19 (`00019_pipeline_health.sql`): `job_leases.vacant_since`; `dispatch_state`
`flush_stamp_capable`, `flush_progress_at`, `flush_progress_token`; `contact_points.fallback_generation`
and its trigger; six tables with the RLS template (`pipeline_alerts`, `pipeline_notify_state`,
`pipeline_lanes`, `pipeline_member_sent`, `pipeline_integration_health`,
`pipeline_integration_outcomes`); the outcome trigger; the definer `pipeline_org_ids()`. migrate's follow-up
step builds `contact_points_fallback` (unique, one live fallback per organisation) concurrently.
See [Server database](database.md#schema-migration-19).

## Tests

| Test | What it shows |
|---|---|
| `TestDetectRuleLag`, `TestDetectCollapse`, `TestDetectDispatchStalled` | detection and its collapse |
| `TestIntegrationRatio` (`internal/core`) | the exact 15-minute cutoff, no floor, 0.5 is not below 0.5 |
| `TestDecideLane`, `TestDecideLaneOutstanding`, `TestDecideTruncation`, `TestDecideRefire`, `TestDecideMaxMembers`, `TestSettleUnknown`, `TestSettleShortBody` | cadence, reasons, outstanding jobs, truncation, refires, integration caps, unknown outcomes, a short delivered body |
| `TestIntegrationHealthTrigger` (`internal/store`) | the trigger's counts and log, across pruning |
| `TestMetaAlertFallback` (`itest:meta-alert-fallback`) | a failing contact point pages the fallback once |
| `TestMetaBackoffOrder`, `TestMetaWorkerStopped`, `TestLaneFirstFails`, `TestResolvedOwed`, `TestLaneOutcomePruned`, `TestLaneCloseReopen`, `TestFallbackABA`, `TestOverdueExpiry`, `TestMetaFallbackReplaced`, `TestMetaNoDestination`, `TestWatchdogAndSave`, `TestWatchdogFallbackMoved` | the lane rules under backoff, stopped workers, failures, pruning, fallback changes, disabled destinations and a save at the same time |
| `TestMetaMaxAlerts`, `TestRefireOwed`, `TestOverdueExpiryAfterMark`, `TestUnknownOutcomeOwed`, `TestFallbackABABetweenVisits`, `TestWatchdogVisitOrder`, `TestStatusFallbackReplaced`, `TestMetaShortBody`, `TestWatchdogVisitOrderStuckFirst`, `TestMetaUnreadableBody` | maxAlerts 1, a refire inside one window, expiry after a send mark equal to the worker's recovery, an accepted firing with its outcome lost, reselection between visits, visit order under overrun, the status after a replacement, a short body from an older worker marked unknown, a first organisation that times out every pass, malformed or alert-less bodies marked unknown |
| `TestLeaderVacancy` | the vacancy stamps |
| `TestContactFallbackFlag` (`internal/alerting/contacts`) | the flag on the API |
| `TestStatusPipeline`, `TestDispatchStalledItest`, `TestDispatchCapability` (`cmd/pulsus-dash`) | the status member and the dispatcher's stamp end to end |
| `TestPipelineOldBinary` | the previous release on this schema |
| `TestChaosRuleNotEvaluating` (`chaos:rule-not-evaluating`), `TestChaosLeaderPaging` (`chaos:leader-paging`) | the bounds with real replicas; run with `DASH_ITEST_CHAOS=1` |
