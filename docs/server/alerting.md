# Alerting in the server: overview

This page is the developer's entry to alerting in the Pulsus Dash server (`pulsus-dash serve`). It
lists the alerting pages in reading order, shows how a rule becomes a notification, and summarises
the data model. It covers alerting as built through the dispatcher and the default route (#601),
the delivery engine (#572), the contact points API (#600), notification templates (#573 part A), the
push body and its compact link (#630 part A), the
alert state and history API (#576 part A) with the state at a past time (#666), the pipeline watchdog with its meta-alerts (#577
part A), notification rate limits and digests (#633), and the backtest routes with the TS core
twin (#578), which the alert window draws on the panel's chart (#673, client only), and incident
grouping with the backtest's incident history (#678). The user's view is
[Alerting](../user/alerting.md); the operator's is [Operating alerting](../operations/alerting.md).

Design: [07](../../designs/product/07-alerting.md),
[T16](../../designs/technical/T16-alert-evaluator.md),
[ADR-0069](../../designs/adr/0069-alert-rules-own-their-queries-and-links.md),
[ADR-0073](../../designs/adr/0073-leader-elected-alert-evaluation.md),
[ADR-0074](../../designs/adr/0074-delivery-claims-marks-and-stored-bodies.md),
[ADR-0076](../../designs/adr/0076-notification-episodes-and-lineages.md),
[ADR-0078](../../designs/adr/0078-pipeline-watchdog-on-every-replica.md),
[T11](../../designs/technical/T11-postgres-schema.md) §4.6, §4.7 and §4.13,
[T18](../../designs/technical/T18-security.md) T18-019 to T18-024 and T18-030.

## Reading order

| # | Page | What it covers | Package |
|---|---|---|---|
| 1 | [Alert rules API](alert-rules-api.md) | the rule spec and its validation, versions, links, the routes (detach included, #530), the preview and the [backtest](alert-rules-api.md#backtest) routes (#578), `NOTIFY dash_alerting_rules`; who may do what is [Authorization](authorization.md) | `internal/alerting/spec`, `internal/alerting/rules`, `internal/alertlinks`, `internal/gateway` |
| 2 | [Alert evaluator core](alert-core.md) | the pure state machine `Step`: states, policies, `for`, keep-firing, flapping, damping; the SLO burn windows (`BurnScores`, T16-041); its TS twin and the transition, random, burn and invalid corpora | `internal/alertcore`, `client/src/alerts/core` |
| 3 | [Alerting leader lease](alerting-leader.md) | the Postgres lease, fenced writes, takeover, shutdown handover, the clock offset, `members` | `internal/lease`, `internal/alerting/leader`, `internal/store` |
| 4 | [Alert evaluator loop](alert-evaluator.md) | the leader's pass, the tick grid, late and missed ticks, the query deadline, the rule cache, what a tick writes, the outbox event, the carries and replay hours | `internal/alerting/eval` |
| 5 | [Alert query source](alert-query-source.md) | what a tick sends to PulsusDB, variables and fan-out, result mapping, the alerting lane, the SLO burn buffer, its budget and slots | `internal/alerting/pdbsource` |
| 6 | [Secret store](secrets.md) | the write-only store of contact point secrets: KEK, DEKs, `ApplyAll`, `GetForUse`, `UseAll`, `SendError` | `internal/secrets` |
| 6a | [Contact points API](contact-points.md) | contact points, write-only secret slots, the six routes, the test send and its deadline | `internal/alerting/contacts`, `internal/gateway` |
| 6a2 | [Incident grouping](incidents.md) | the grouper after the evaluator: the score, the watermark and late events, deletions, the prune's cursor bound and the 14-day cap, the recovery, the backtest's incident history | `internal/alerting/incidents` |
| 6b | [Alert dispatcher](alert-dispatcher.md) | episodes, groups and deadlines, the decision table, nflog lineages, the revision triggers, the interim route, routing: copies, the cutover, the routed flush, the dispatch guard; the payload | `internal/alerting/dispatch` |
| 6c | [Notification templates](templates.md) | the in-house template executor, budgets, the data model, the defaults, the push, rendering and finishing, overrides, the template library and its routes (#628), the preview route | `internal/gotmpl`, `internal/notify/templates`, `internal/alerting/contacts`, `internal/gateway` |
| 6c1 | [Notification preview](alert-preview.md) | what a rule's firing would send, per contact point and integration: backtested firings routed through the routed policy, past jobs re-rendered for their own contact point, digests, statuses, the 16 MiB answer and deferred entries (#709) | `internal/alerting/preview`, `internal/notify`, `internal/gateway` |
| 6c2 | [Push links](alert-links.md) | the push's compact Alert Lens link: format, fixed window, budget, the rule-less pushes, the `/a/` redirect and its permission | `internal/notify/pushlink`, `internal/gateway` |
| 6d | [Alert routing](alert-routing.md) | the notification policy tree: model, limits, ids and keys, the three routes, the simulator, the in-use trigger, the routing fixtures | `internal/alerting/policy`, `internal/gateway` |
| 7 | [Alert delivery](alert-delivery.md) | the delivery engine: claims, send marks, stored bodies, redaction, retries, metrics | `internal/notify`, `internal/redact` |
| 8 | [Generic webhook](webhook.md) | the first integration: settings, request, signature, body | `internal/notify/webhook` |
| 8a | [Slack](slack.md) | the incoming-webhook integration: the URL, the body and its sections, error tokens | `internal/notify/slack` |
| 8b | [Email](email.md) | the email integration: settings and mailboxes, the stored frame and message, threading, the bounded SMTP client | `internal/notify/email` |
| 8c | [Push](push.md) | the Web Push integration: the subscription, the organisation's VAPID key and its route, the `PDP1` envelope, encryption per attempt, the job's topic, gone subscriptions | `internal/notify/push`, `internal/notify/webpush` |
| 8d | [PagerDuty](pagerduty.md) | the Events API v2 integration: the routing key, the event stored without it, the dedup key per integration and lineage, the send order (latest wins), retirement resolves, severity, answers | `internal/notify/pagerduty` |
| 8d1 | [incident.io](incidentio.md) | the HTTP alert source integration (#756): the fixed host, the token bound to its source, the event and its Markdown text, the life of an alert, answers (409 is retried), what is not verified | `internal/notify/incidentio` |
| 8d2 | [Jira](jira.md), [tickets](tickets.md) | the Jira integration (#757): settings, calls and answers, the proof of the sign-in, a ticket's life, what is not verified; the shared part: one ticket per alert group, the stamp before a create, what can still make two | `internal/notify/jira`, `internal/notify/ticket` |
| 8e | [Microsoft Teams](teams.md) | the Workflows webhook integration: the URL as a credential, the Adaptive Card and its size limit, answers | `internal/notify/teams` |
| 9 | [Egress](egress.md) | the outbound client of deliveries (HTTP `Do`, TCP `Dial`) and its address rules | `internal/egress` |
| 10 | [Redaction policy](redaction.md) | the built-in floor, the organisation's document, `Apply`, the version-checked loader, the policy routes and their audit | `internal/redact`, `internal/gateway` |
| 10a | [Alert state and history API](alert-history-api.md) | the instance, history, notification and attempt routes; the state at a past time (`state-at`, its refusals); opaque ids and cursors under the organisation's instance key; display redaction; the ETag; membership at freeze and the outcome trigger; the board overlay read (proven lanes, steps and marks); the Explore overlay read by query hash (#647, ALR-040; `itest:explore-overlays-read`, `unit:rule-query-hash`) | `internal/alerting/history`, `internal/alerting/overlays`, `internal/gateway`, `internal/store`, `internal/notify` |
| 10a2 | [Live alert feed](alert-feed.md) | acknowledging (per episode) and the WebSocket feed: snapshot, deltas, `alerts.ack` frames in commit order, resume, resync, the triggers on `alert_instances`, limits and metrics | `internal/alerting/feed`, `internal/alerting/history`, `internal/gateway`, `internal/store` |
| 10b | [Pipeline watchdog and meta-alerts](alert-watchdog.md) | the lease-free watchdog on every replica: detection, leader vacancy, the dispatcher's progress stamp, integration health and its trigger, lanes to the fallback contact point, meta jobs, bounds | `internal/alerting/watchdog`, `internal/core`, `internal/store` |
| 10c | [Retention classes](retention.md) | per-organisation retention of the history: the policy row, session and policy floors, stamping, the leaf window per class, the hold probe, the converge job, the two routes | `internal/retention`, `internal/store`, `internal/gateway` |
| 11 | [Alerting status and metrics](alerting-status.md) | `GET /api/dash/v1/alerting/status`, the admin listener and its `/metrics`, the lease and tick metrics, the synchronous-standby warning | `internal/gateway`, `internal/alerting/leader`, `internal/telemetry`, `internal/lease` |

Operations: [Operating alerting](../operations/alerting.md), the [KEK runbook](../operations/secrets-kek.md)
and [Deploying Pulsus Dash](../operations/deploy.md#alerting-leader-and-poolers). The tables are in
[Server database](database.md), migrations 7 to 31.

## From a rule to a webhook

```mermaid
sequenceDiagram
  participant API as Rules API (any replica)
  participant PG as Postgres
  participant L as Leader: evaluator
  participant PDB as PulsusDB
  participant D as Leader: dispatcher
  participant W as Delivery worker (any replica)
  participant R as Webhook receiver
  API->>PG: save version, NOTIFY dash_alerting_rules
  PG-->>L: NOTIFY: refresh the rule cache
  L->>PDB: instant query at the tick (alerting lane)
  PDB-->>L: series
  L->>PG: fenced tx: alert_instances, alert_transitions, carries, alert_events, rule_eval_stats, replay hours, last_eval_at
  L->>PG: last statement: visible_at = clock_timestamp()
  D->>PG: fenced tx: fold events into episodes, consumed_at
  D->>PG: fenced tx per deadline: nflog, delivery_jobs, next deadline
  PG-->>W: NOTIFY dash_delivery_jobs
  W->>PG: claim (FOR UPDATE SKIP LOCKED, claim_token + 1)
  W->>W: render the title and text (templates), then the body
  W->>PG: store the redacted body once, then the send mark (in_flight row)
  W->>R: POST through egress (webhook, Slack), or SMTP through egress Dial (email)
  R-->>W: status, or the SMTP reply code
  W->>PG: finalise the attempt row and the job
```

The evaluator and the dispatcher run in one leader pass (`leader.Sequence`). The dispatcher sends
to the organisation's default contact point, one group per rule, with the timings 10 s / 5 min /
4 h ([alert dispatcher](alert-dispatcher.md)). With `alerting.delivery.enabled: false` neither
the dispatcher nor the workers run, and the outbox is left unconsumed.

Beside this path, every replica runs the [pipeline watchdog](alert-watchdog.md) every 30 s,
lease-free. It checks the path itself (rules not evaluating, no leader, a stalled outbox or
dispatcher, failing contact points) and enqueues its own meta notifications to the organisation's
fallback contact point, so they need neither the leader nor the dispatcher; any replica's worker
sends them.

## Data model

Every alerting table but `job_leases` and `members` is organisation-scoped and carries the RLS
template (T11-003): `ENABLE` and `FORCE ROW LEVEL SECURITY` with the policy
`org_isolation USING (org_id = pulsus_org()) WITH CHECK (org_id = pulsus_org())`. A transaction
sees and writes only the organisation it bound with `Db.Tx` (or `Db.FencedTx` for leader writes).
History tables add the session floor and the organisation's policy floor to `USING`; their rows are
stamped with the organisation's [retention class](retention.md) (migration 25).

| Table | Migration | Holds | Written by | RLS |
|---|---|---|---|---|
| `job_leases` | 7, 19 | the `alerting/leader` lease with `vacant_since` (19), and the seeded, unused `alerting/watchdog` | the lease statements; the watchdog stamps a vacancy | none: no organisation data |
| `members` | 7, 22 | one row per live `serve` process; `capabilities` (22): `rate_limits_v1` | the heartbeat | none |
| `delivery_activation` | 22 | the one row of the deployment's rate-limit activation: `pending`, `active` or `deactivated`, since when, the last non-capable heartbeat | the leader activates; a non-capable heartbeat's trigger deactivates (#633) | none: no organisation data |
| `capability_activation` | 40 | one row per capability (`webhook_auth_v1`): its activation, as `delivery_activation` | the leader activates; a heartbeat without the capability deactivates (#602) | none: no organisation data |
| `alert_rules` | 8, 13 | the rule head: uid, title, kind, head version, ETag, `paused`, `shard`, `last_eval_at`, `last_eval_status`, `notify_revision` (13) | rules API; the evaluator writes `last_eval_*`; a trigger bumps `notify_revision` | template |
| `rule_pause_spans` | 14 | one row per pause of a rule: `paused_at`, `resumed_at`, `settled_at` | the pause and resume routes; the evaluator settles; the dispatcher's retention prunes | template |
| `alert_rule_versions` | 8 | every version's canonical spec and hash (immutable) | rules API | template |
| `alert_rule_links` | 8 | the links derived from the head spec | rules API | template |
| `alert_rule_idempotency` | 20 | each create's `Idempotency-Key` for 24 hours: the spec's hash, the rule it made and the create's 201 answer, replayed verbatim (#629) | rules API (claimed in the create's transaction, expired rows pruned by later keyed creates) | template |
| `alert_rule_batch_idempotency` | 26 | each `rules/batch`'s `Idempotency-Key` for 24 hours: the batch hash, the uids of the rules it made and its 201 answer, replayed verbatim (#527) | rules API (`CreateRules`: claimed in the batch's transaction after the key's advisory lock and the cross-check against `alert_rule_idempotency`; expired rows pruned by later keyed creates and batches) | template |
| `alert_instances` | 9, 23, 30 | live state per rule × series label set, with `eval_state` for takeover; `episode` (bumped by a trigger at every state change) and `acked_episode` (23); `history_version` and `carry_since` (30); triggers NOTIFY `dash_alert_feed` on every change | evaluator (fenced; it deletes Normal rows only); the ack columns are the API's (#576, #640), written unfenced by any replica | template |
| `alert_ack_seq`, `alert_ack_log` | 23 | the organisation's commit-ordered ack seq and prune watermark; one row per ack and unack, 7 days, pruned as a prefix | the ack (any replica); the daily prune | template |
| `alert_transitions` | 9, 30 | every state or flag change, monthly partitions per retention class, 13 months by default; the tick's `state_since`, `fired_at`, `resolved_at` (30) | evaluator (fenced); an ack's human flag row (unfenced, `fencing` 0, the actor) | template + `alert_history` floor |
| `alert_transition_carries` | 30 | snapshots of live instances with their episode's ack, on a rule version change and daily, for the state at a past time; partitioned as `alert_transitions` (converge unit `alert_transition_carries`) | evaluator (fenced) | template + `alert_history` floor |
| `alert_replay_coverage`, `alert_replay_hours` | 30 | the organisation's first recorded hour; one row per hour the leader evaluated in, pruned daily below the alert history floor less 3 days | evaluator (fenced); the daily prune | template |
| `alert_events` | 9, 13 | the outbox, unique `idem_key`; `visible_at` (13) | evaluator (fenced); an ack's `flag` event (fencing NULL); consumed by the dispatcher (ack events unfolded); read by the grouper, whose cursor bounds the prune (#678) | template |
| `org_sequences` | 29 | the organisation's `INC-n` counter (`kind` `incident`) | the grouper (fenced) | template |
| `incidents`, `incident_alerts` | 29 | incidents (number, title, severity, status, owner team, start, last onset and activity, end) and their alerts (entity, join, last Enter, active, leave, `sticky`) | the grouper (fenced) | template |
| `incident_grouper_state`, `incident_grouper_pending` | 29 | per organisation the grouper's cursor, watermark, `failed_at` and `gap_until`; the events held until the watermark passes them | the grouper (fenced); the outbox prune sets `failed_at` | template |
| `rule_eval_stats` | 9 | per rule and hour: evals, errors, late, missed, durations, missed ranges; daily partitions per retention class, 30 days | evaluator (fenced) | template + `eval_health` floor |
| `data_keys` | 10 | per-organisation data keys wrapped by the KEK | secret store | template |
| `secrets` | 10, 11 | sealed values owned by a contact point or an organisation | secret store | template |
| `contact_points` | 11, 15 | name, integrations (`webhook`, `slack`, `email`, `push`, `teams`, `pagerduty`, `incidentio`, `jira`; a uid keeps its kind), delivery settings, `templates` (15), `is_fallback` (one live per organisation, #577) | contact points API (#600) | template |
| `delivery_jobs` | 11, 15, 16, 22, 40 | one job per notification and integration: key, body, claim, status, `template_fallback` (15), `integration_kind` (16); a digest job's `digest_due_at` and `digest_lifetime` (22); `needs_webhook_auth`, the failed token requests, `not_sent_attempts`, `receiver_unknown` (40, #602) | dispatcher enqueues; workers claim and finish | template, plus `needs_webhook_auth` rows only with `pulsus.caps` (40) |
| `notify_rate_buckets` | 22 | each limit's admission (`a:…`) and send (`s:…`) token logs | dispatcher (fenced); workers under their claim; pruned after 24 h unwritten | template |
| `notify_integration_hosts` | 22 | each integration's destination host at a contact point version | contact points API; workers repair | template |
| `notify_digests`, `notify_digest_members` | 22 | open and sending digests of an integration and their members (full payloads, delivery keys) | dispatcher (fenced); workers freeze and split | template |
| `notification_deliveries` | 11, 14, 15, 31 | one row per attempt or decision, monthly partitions per retention class, 13 months by default; `reason` holds a refusal reason (14 grants its update); `template_fallback` (15); a push attempt's `send_seq` (31) | delivery workers | template + `alert_history` floor |
| `notify_tickets` | 45 | each alert group's ticket at a receiver that makes the id: its id and key, the stamp of a create without a certain answer ([tickets](tickets.md)) | delivery workers, in the mark and the finalise | template |
| `push_subscription_state` | 31 | each push integration's last outcome (`ok` or `gone`) for its endpoint version, with the send sequence that orders it | delivery workers, in the finalise | template |
| `notification_templates` | 32 | the organisation's template library: named Go template sources (`name`, `id`, `body`, `version`), a mutable, audited row each (#628) | template library API; contact point saves read it under a shared lock; delivery workers read it with the contact point | template |
| `notify_route_state` | 13 | the organisation's default-route revision | the `contact_points` trigger | template |
| `dispatch_state` | 13, 17, 19 | the organisation's first ingest (`enabled_at`); the policy switch (17); the progress stamp and its capability (19) | dispatcher (fenced) | template |
| `notify_groups` | 13 | one aggregation group per rule: next deadline, cutoff, receiver and revisions | dispatcher (fenced) | template |
| `notify_alerts` | 13 | episodes: one run of a fingerprint in one state | dispatcher (fenced) | template |
| `nflog_lineages`, `nflog` | 13, 16 | each receiver's lineage per group (`msgid_domain`, 16: its emails' Message-ID domain) and its numbered rows | dispatcher (fenced); retention on every replica | template |
| `notification_job_log` | 17 | one row per frozen notification job: integration, route, reason, alerts, `truncated`, `outcome`, `attempts`, `finished_at`; monthly partitions per retention class, 13 months by default | delivery workers, in the freeze transaction; the `delivery_jobs_job_log` trigger keeps the outcome | template + `alert_history` floor |
| `alert_notifications` | 17 | one row per alert a frozen body carries: rule, `labels_hash`, `starts_at`, `sent_as`, `alert_state`; monthly partitions per retention class, 13 months by default | delivery workers, in the freeze transaction | template + `alert_history` floor |
| `retention_policies`, `retention_progress` | 25 | each organisation's retention class per domain (`floor_min`, `converged_at`, counts); the converge job's rotation per (policy, unit) | retention API; the converge function | template |
| `pipeline_alerts`, `pipeline_notify_state` | 19 | the pipeline alerts; each organisation's last watchdog visit, fallback and block | the watchdog | template |
| `pipeline_lanes`, `pipeline_member_sent` | 19 | one lane per fallback integration (lineage, seq, outstanding job, its outcome); what each lane's receiver holds | the watchdog; the outcome trigger copies a job's outcome | template |
| `pipeline_integration_health`, `pipeline_integration_outcomes` | 19, 43 | each integration's run of failures, its latest failure and whether its last message failed; 16 minutes of outcomes | the outcome trigger on `delivery_jobs`; the watchdog prunes | template |
| `notification_hour_counts` | 43 | per integration and hour: messages sent and failed, kept 8 days | the outcome trigger on `delivery_jobs`; the daily job prune | template |

**Cross-organisation reads.** Two `SECURITY DEFINER` functions, executable by `pulsus_app` only,
return ids and metadata and never tenant content: `rules_for_eval(n, k)` (the live rules of every
organisation, for the rule cache) and `alerting_org_ids()` (the organisations, for the delivery
workers). `pulsus_retention_pending()` (#641) lists the retention converge job's (organisation,
domain, unit) pairs with their times. Every spec, instance and job is then read in an
organisation-bound transaction.

**Fencing.** Every leader write runs in `Db.FencedTx`: its first statement checks the holder, the
token and the expiry of the lease row and takes a share lock on it, so a takeover waits for writes
in flight and a deposed leader's next write fails (`core.ErrFenced`). Delivery writes are fenced by
the job's `claim_token` instead.

**Channels.** `dash_alerting_lease` (lease release), `dash_alerting_rules` (rule saves),
`dash_delivery_jobs` (enqueues) and `dash_alert_feed` (instance changes, #640; LISTENed with
`dash_alerting_rules` on the feed's own connection), each `LISTEN`ed on a lease connection.

Grants, indexes, partitions and the definer functions are described per migration in
[Server database](database.md#schema-migration-7).

## Configuration

The alerting keys (`alerting.*`, `egress.*`, `kek.*`, `pulsusdb.alerting_concurrency`) are listed
with their defaults and meaning in [Operating alerting](../operations/alerting.md#configuration)
and with their exact rules in the [server configuration table](README.md#configuration).

## Not built yet

| Part | Issue |
|---|---|
| Template library and the rule preview | [#628](https://github.com/digitalis-io/pulsus-dash/issues/628) |
| Push notifications: the service worker, the subscription UI, `push_detail`, ack tokens and the card (Web Push delivery is built: [push](push.md)) | epic [#16](https://github.com/digitalis-io/pulsus-dash/issues/16) |
| The Slack app (buttons, threads) and the Teams app (buttons) | ALR-057 |
| Routing, grouping and per-route timings | [#575](https://github.com/digitalis-io/pulsus-dash/issues/575) |
| Acks, the live feed, MTTA and replay (`state-at`) | [#640](https://github.com/digitalis-io/pulsus-dash/issues/640) (#576 part B) |
| The alert pack (self-alerts on leader and clock problems) | [#659](https://github.com/digitalis-io/pulsus-dash/issues/659) |
| The incident origin term, merges, roles and topology hops; routing by incident (one page per incident); the incident list, detail, feed rows, human merge and split, and `INV-n` (follow-ups of [#678](https://github.com/digitalis-io/pulsus-dash/issues/678); [incident grouping](incidents.md#not-built-yet)) | epic [#12](https://github.com/digitalis-io/pulsus-dash/issues/12) |
| Link states, drift and re-sync | [#579](https://github.com/digitalis-io/pulsus-dash/issues/579) |
| Leader yield on a PulsusDB partition | [#593](https://github.com/digitalis-io/pulsus-dash/issues/593) |
| A webhook proxy with destination pinning | [#750](https://github.com/digitalis-io/pulsus-dash/issues/750) (#602 part B) |
| KEK rotation and recovery tooling | [#603](https://github.com/digitalis-io/pulsus-dash/issues/603) |
| Alerting screens | [#526](https://github.com/digitalis-io/pulsus-dash/issues/526) to [#530](https://github.com/digitalis-io/pulsus-dash/issues/530) |
