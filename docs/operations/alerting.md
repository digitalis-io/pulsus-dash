# Operating alerting

This page is for operators who run PulsusIX alerting: how the parts fit together, how failover
behaves, what to configure, how to size it, what to watch and what to do when something breaks. It
covers alerting as built through the dispatcher and the default route (#601), the delivery
engine (#572) with the webhook, Slack and email integrations (#574) and Microsoft Teams (#755), the status route, admin
metrics listener and synchronous-standby warning (#580), the alert state and history API
(#576 part A), and notification rate limits and digests (#633). The user's view is
[Alerting](../user/alerting.md); the developer's is the
[alerting server overview](../server/alerting.md). Deployment in general is
[Deploying Pulsus Dash](deploy.md).

Design: [ADR-0073](../../designs/adr/0073-leader-elected-alert-evaluation.md),
[ADR-0074](../../designs/adr/0074-delivery-claims-marks-and-stored-bodies.md),
[ADR-0076](../../designs/adr/0076-notification-episodes-and-lineages.md),
[T16](../../designs/technical/T16-alert-evaluator.md) §4.2, §4.8 and §4.9 (T16-039, T16-040),
[T19](../../designs/technical/T19-deployment.md) T19-008, T19-010, T19-018 and T19-019,
[T18](../../designs/technical/T18-security.md) T18-019 to T18-021.

## What runs where

Alerting has no process of its own. Every `pulsus-dash serve` replica runs all of it, and
Postgres coordinates them:

```mermaid
flowchart LR
  users[Browsers] --> proxy[Reverse proxy, for example nginx]
  proxy --> r1
  proxy --> r2
  subgraph r1 [Pulsus Dash replica A: leader]
    cand1[Lease candidate: holds the lease] --> eval1[Evaluator: rule ticks]
    eval1 --> disp1[Dispatcher: groups and deadlines]
    cache1[Rule cache] --> eval1
    work1[Delivery workers]
  end
  subgraph r2 [Pulsus Dash replica B: hot standby]
    cand2[Lease candidate: waiting]
    cache2[Rule cache, kept warm]
    work2[Delivery workers]
  end
  eval1 -- "instant queries, alerting lane" --> pdb[(PulsusDB)]
  subgraph pg [Postgres]
    lease[(job_leases: alerting/leader)]
    state[(alert_instances, alert_transitions, rule_eval_stats)]
    outbox[(alert_events: the outbox)]
    groups[(notify_groups, notify_alerts, nflog)]
    jobs[(delivery_jobs, notification_deliveries)]
    sec[(secrets, data_keys)]
  end
  cand1 -- "acquire, renew every 5 s" --> lease
  cand2 -- "poll every 2 s, LISTEN" --> lease
  eval1 -- "fenced transactions" --> state
  eval1 -- "fenced transactions" --> outbox
  disp1 -- "fenced: consume" --> outbox
  disp1 -- "fenced: decide" --> groups
  disp1 -- "fenced: enqueue" --> jobs
  work1 -- "claim per organisation" --> jobs
  work2 -- "claim per organisation" --> jobs
  work1 --> egress1[Egress client]
  work2 --> egress2[Egress client]
  egress1 --> recv[Webhook receivers]
  egress2 --> recv
  work1 -- "unseal at send time" --> sec
```

| Part | Runs on | What it does |
|---|---|---|
| Lease candidate | every replica | competes for one Postgres row, `job_leases('alerting/leader')`. The holder is the **leader**; the others are hot standbys ([alerting leader](../server/alerting-leader.md)) |
| Rule cache | every replica | keeps the compiled head version of every rule, refreshed on `NOTIFY dash_alerting_rules` and every 60 s, so a standby can lead at once ([rule cache](../server/alert-evaluator.md#the-rule-cache)) |
| Evaluator | the leader only | runs each rule's newest due tick, asks PulsusDB, steps every alert instance and commits state, transitions and outbox events in **fenced** transactions ([evaluator](../server/alert-evaluator.md)) |
| Query source | the leader only | plans each rule like a board panel and sends instant queries to PulsusDB in the alerting lane ([query source](../server/alert-query-source.md)). Read-only: PulsusDB needs no write access for alerting |
| Outbox | Postgres | `alert_events`: one row per notifiable change, written in the same transaction as the state |
| Incident grouper | the leader only, after the evaluator in the same pass, delivery enabled or not | groups alerts on the same `entity_id` whose onsets chain within 10 minutes into incidents (`INC-n`), about 2 minutes after onset, in fenced transactions; feeds the backtest's recall and lead time ([incident grouping](../server/incidents.md)) |
| Dispatcher | the leader only, after the evaluator in the same pass | folds outbox events into episodes, keeps one group per rule, decides each group's deadline (10 s after the first firing became visible, then every 5 min, a repeat after 4 h) and records each notification in `nflog` with its delivery jobs, all in fenced transactions; sends to the organisation's **default contact point** ([alert dispatcher](../server/alert-dispatcher.md)). Off with `alerting.delivery.enabled: false` |
| Delivery workers | every replica | claim jobs from `delivery_jobs` per organisation, render and store the body once, send it, record every attempt ([alert delivery](../server/alert-delivery.md)) |
| Egress client | every replica | the only way out for deliveries: refuses private, loopback, link-local and cluster addresses, follows no redirect, uses no proxy ([egress](../server/egress.md)) |
| Secret store | every replica | decrypts contact point secrets only inside the send, under the key-encryption key (KEK) you mount ([KEK runbook](secrets-kek.md)) |
| Pipeline watchdog | every replica, every 30 s, no lease | checks alerting itself per organisation (one replica at a time, by a row lock): rules not evaluating, no leader, a stalled outbox or dispatcher, failing contact points; records them as pipeline alerts and sends meta-alerts to the organisation's **fallback contact point** itself, so they need neither the leader nor the dispatcher ([pipeline watchdog](../server/alert-watchdog.md)) |

A **fenced** transaction first checks, under a share lock on the lease row, that this process
still holds the lease with its token. A leader that was paused or cut off and replaced therefore
writes nothing more: Postgres refuses it. Two leaders can never both write.

## High availability and failover

Run at least two replicas for alerting HA. Nothing needs configuring for one replica or many.

| Event | What happens | Bound at the defaults |
|---|---|---|
| Rolling restart (SIGTERM to the leader) | the leader cancels its pass, releases the lease and sends `NOTIFY`; a standby acquires | a standby leads within 2 s |
| Leader crash or kill | the lease expires on the Postgres clock; a standby's expiry-timed attempt takes it | about `ttl` (15 s) after the last renewal, plus one round trip; then the instance load (design: ≤ 3 s for 50 000 instances) |
| Single replica crash and restart | the restarted process is a new holder and waits for the old lease to expire | within `ttl` + 1 s (16 s) |
| Leader paused (GC, VM freeze) beyond `ttl` | a standby takes the lease with the next token; the old leader's next write fails its guard and it steps down | as a crash |
| Leader cut off from Postgres | it cannot renew; it stops leading at its local deadline (`ttl` − 3 s after its last renewal started) | as a crash |
| Leader's evaluator makes no progress for 10 s: no chunk of ordinary rule ticks committed and no confirmed idle (for example its instance load keeps failing, every commit fails, or due ticks pile up past its queue) | it stops renewing (`alerting_renew_withheld`), and its term ends at its local deadline. The other leader steps (grouper, dispatcher) and heartbeat commits never count as progress ([ADR-0084](../../designs/adr/0084-leader-liveness-is-scheduler-progress.md)) | at most 22 s after the last progress |
| Leader's PulsusDB calls hang and ignore cancellation | after more than 4 × 64 abandoned calls, the process gives up the lease for its lifetime (`members.stats.querySourceWedged`); a standby leads | the release handover |
| Leader alone cut off from PulsusDB, a standby reaches it | the leader yields the lease (`alerting_yield`, `reason=yielded`) and makes no attempt for one `ttl`; the standby leads on the `NOTIFY` | about 60 to 70 s after PulsusDB was lost, then the release handover |
| Every replica cut off from PulsusDB, or a single replica | no yield: the leader keeps leading and its ticks go to Error under their policy | — |
| Postgres failover | the leader misses renewals and steps down; after failover a candidate acquires, reloads and carries on | as a crash, after Postgres is back |

**What a failover costs.** A new leader carries on from what is in Postgres: it evaluates each
rule's newest due tick at once. With the 30 s minimum rule interval, a failover makes at most one
tick **late** (started more than 10 s after its time) and none **missed**. Older due ticks are
never backfilled: they are recorded as missed in `rule_eval_stats`. Transitions are written once
per tick and key, so a re-run writes nothing twice.

**Deliveries do not need the leader.** Workers on every replica claim jobs. A job whose worker
dies is taken over when its claim expires, `3 × timeout + 10 s` after the claim (40 s with the
default 10 s contact point timeout). If the send had started, the outcome is unknown and the job is
resent with the same `Idempotency-Key` and the same body bytes.

**Leader yield on a PulsusDB partition** (#593, ADR-0073 §8). Every replica probes each PulsusDB
binding of every organisation with a rule every 15 s and writes its latest answer into its
`members` row (`stats.pulsusdb.okAtMs`, Postgres time). A leader whose PulsusDB calls got no
response headers for 60 s (with at least one call in that time) yields to a replica whose heartbeat
is at most 15 s old, that is not wedged, and whose `okAtMs` is at most 30 s old: the one with the
freshest answer is named the successor, and only it may take the lease for one `ttl` (a
`job_leases` trigger enforces it, also against replicas of the previous release during a roll).
Any response headers, even of a 401 or a 503, are an answer. So a PulsusDB that returns HTTP errors
still gives every replica fresh answers and nobody yields for it; the yield happens only when the
leader receives no response headers at all while another replica does (a network path to PulsusDB
that is cut, or a PulsusDB that answers nobody, gives no replica an answer). The hand-over takes
about 60 to 70 s; a successor that dies before taking the lease adds one `ttl`, after which every
standby competes. The yielding replica makes no attempt for 2 × `ttl`, and a leader yields at most
once every 5 minutes. A single replica, or one whose standbys are cut off too, never yields
(`alerting_yield_skipped reason=no_peer`, once) and its rules go to Error under their policy.
Nothing is configured. The partition is judged per replica, not per binding: a leader that reaches
one PulsusDB cluster but not another does not yield ([details](../server/alerting-leader.md#pulsusdb-partition-yield)).

Reading the members rows:

```sql
SELECT instance, name, heartbeat, stats->'pulsusdb'->>'okAtMs' AS ok_at_ms,
       stats->'pulsusdb'->>'failingSinceMs' AS failing_since_ms, stats->>'querySourceWedged' AS wedged,
       (extract(epoch FROM now()) * 1000 - (stats->'pulsusdb'->>'okAtMs')::numeric) / 1000 AS answer_age_s
  FROM members ORDER BY heartbeat DESC;
```

A replica with `answer_age_s` above 30, or no `ok_at_ms`, cannot take a yield. `failing_since_ms`
is set while that replica's PulsusDB calls get no response. During a handoff the lease row names
the successor:

```sql
SELECT holder, fencing, expires_at, successor, handoff_until FROM job_leases WHERE job_key = 'alerting/leader';
```

**Synchronous standby.** The no-duplicate guarantee across a Postgres failover assumes a
synchronous standby: an asynchronous replica promoted after losing writes may re-derive and re-send
transitions from the lost window (ADR-0073 §8). With more than one live replica and an empty
`synchronous_standby_names`, each replica logs `alerting_sync_standby_missing` once, and
`GET /api/dash/v1/alerting/status` reports `postgres.synchronousStandby: false`
([details](../server/alerting-status.md#the-synchronous-standby-warning)).

## Requirements

- **Postgres 15 or 16**, schema 15 or newer ([upgrade](#upgrading-to-schema-15)). With more than
  one replica (the M and L profiles), a **synchronous standby** (T19-019): see above.
- **NTP on the Postgres hosts.** Lease expiry uses the Postgres clock only, and every replica
  schedules ticks in Postgres time. A clock jumping forward expires the lease early (one extra,
  safe failover); a jump back delays a crash takeover by the jump.
- **Session-capable lease connections.** Each replica keeps five long-lived connections on the
  lease URL: the lease loop, the reserved release connection, and three `LISTEN` connections
  (`dash_alerting_lease`, `dash_alerting_rules`, `dash_delivery_jobs`). `LISTEN` and terminating
  its own backend on shutdown are session state, so these must reach Postgres **directly or
  through a session-mode pooler**. If `postgres.app_url_ref` points at a transaction-mode pooler,
  set `alerting.lease.dsn_ref` to a direct or session-mode URL for the same role, `pulsus_app`. A
  replica that fails the check logs `alerting_lease_needs_session_connection` once, keeps serving
  HTTP, and is never the leader. Fenced writes, the heartbeat and every other statement use the
  main pool and work through any pooler.
- **A KEK** while delivery is enabled (`alerting.delivery.enabled`, the default; #617): the webhook
  URL is always a secret, and each organisation's group key is sealed in the secret store.
  Without `kek.provider`, `serve` and `config check --for serve` exit 2 with `config: kek.provider:
  is required when alerting.delivery.enabled is true (configure a KEK, or set
  alerting.delivery.enabled: false)` ([KEK runbook](secrets-kek.md)).
- **A default contact point** per organisation: until routing (#575) every notification goes to
  it. Without one, firing groups are skipped (`alerting_dispatch_no_receiver`).
- **`server.public_url`** set to the address users open, **at most 40 characters**: notifications
  carry it as `externalURL`, and it is the base of a push's compact link
  ([below](#serverpublic_url-and-push-links)).

## Configuration

Every key can also be set as an environment variable: `PULSUS_DASH_` and the key in capitals with
`.` as `_`, for example `alerting.lease.ttl` is `PULSUS_DASH_ALERTING_LEASE_TTL`. A list is
comma-separated. Errors read `config: <key>: <message>`; `pulsus-dash config check --for serve`
checks them without connecting to anything.

### `alerting.*`

| Key | Default | Rule | Meaning |
|---|---|---|---|
| `alerting.lease.renew` | `5s` | 1 s to 10 s | how often the leader renews the lease |
| `alerting.lease.poll` | `2s` | 500 ms to 10 s | how often a standby tries to acquire (±25 % jitter); a `NOTIFY` or the expiry timer also wakes it |
| `alerting.lease.dsn_ref` | `""` (= `postgres.app_url_ref`) | a secret reference (`env:NAME`, `file:/path`) | the URL of the lease connections, direct or session-mode, as `pulsus_app` |
| `alerting.lease.ttl` | `15s` | at least 3 × `renew` and `renew` + 5 s; `ttl` + `poll` + 3 s at most 30 s | how long a lease lives without renewal: the crash takeover time |
| `alerting.evaluator.query_timeout` | `30s` | 1 s to 30 s | a rule's query deadline is the least of this, the rule's interval and 30 s |
| `alerting.evaluator.burn_buffer_bytes` | `536870912` (512 MiB) | 64 MiB to 8 GiB, in bytes | the memory the [SLO burn buffers](#slo-burn-buffers) and their reads may hold on a replica |
| `alerting.evaluator.burn_max_series` | `1000` | 1 to 10 000 | the most series one SLO burn rule holds (fewer for long windows) |
| `alerting.delivery.enabled` | `true` | `true`, `false` | `true` runs the delivery workers and the dispatcher and needs a KEK. `false`: no worker and no dispatcher, nothing is enqueued or sent, the outbox is left unconsumed (`dash_alerting_outbox_pending` grows), start-up logs `alerting delivery disabled: no notification is enqueued or sent`, and a test send answers `409 delivery_disabled` |
| `alerting.delivery.workers` | `16` | 1 to 256 | sends in flight per replica |
| `alerting.delivery.poll` | `1s` | 200 ms to 10 s | how often an idle worker looks for due jobs (±20 %); an enqueue's `NOTIFY` wakes it at once |
| `alerting.delivery.keep_done` | `24h` | 1 h to 168 h | keep it at least as long as `job_lifetime` ([why](../server/alert-delivery.md#order)); finished jobs older than this are deleted by the 24 h maintenance run (attempt rows stay 13 months); a past notification can be previewed while its job is kept, after that the preview answers "no longer kept" ([notification preview](../server/alert-preview.md)) |
| `alerting.delivery.job_lifetime` | `24h` | 1 h to 168 h | a notification not sent within this ends `expired`. The dispatcher sets it at enqueue |
| `alerting.delivery.egress.cluster_cidrs` | `[]` | CIDRs | your cluster's pod, service and node ranges: always denied to deliveries, never excepted |
| `alerting.heartbeat.receiver_url_ref` | `""` | a secret reference (`env:NAME`, `file:/path`; inline only with `allow_inline_secrets`); needs `alerting.delivery.enabled` | the [deployment heartbeat](#the-deployment-heartbeat)'s receiver URL. Set the same value on every evaluator replica. `""`: this replica provisions nothing |
| `alerting.heartbeat.receiver_token_ref` | `""` | a secret reference; needs `receiver_url_ref` | an optional bearer token sent with each heartbeat |
| `alerting.delivery.host_limits` | `{}` | at most 256 hosts; each a lowercase host name (no port, no trailing dot) or an IP address, `count` 1 to 1000, `interval` 1 s to 1 h | per organisation and destination host, at most `count` notifications per `interval` ([rate limits](#rate-limits-and-digests)). Empty until you have measured your providers' limits. As an environment variable: `host=count/interval`, comma-separated. **Every replica must set the same map** |

Related keys outside `alerting.*`:

| Key | Default | Rule | Meaning |
|---|---|---|---|
| `pulsusdb.alerting_concurrency` | `32` | 1 to 1024 | rule queries in flight per tenant binding, in a lane separate from board queries ([sizing](#capacity)) |
| `server.public_url` | `""` | an absolute `http` or `https` URL without a path, a query or a fragment, of at most 40 characters (after its trailing `/` is trimmed) | `externalURL` in notifications, each alert's `generatorURL` (`<public_url>/alerting/rules/<uid>`), and the base of push links ([below](#serverpublic_url-and-push-links)) |
| `server.shutdown_grace` | `15s` | 1 s to 30 s | how long sends in flight may finish on SIGTERM; a send cut short is retried at once with the same key |
| `server.roles` | `[all]` | only `all` in this release | every replica is a candidate and runs delivery workers |
| `server.admin_listen` | `127.0.0.1:9090` | `host:port`, or `""` to disable | the admin listener: `GET` and `HEAD /metrics` only, never the public listener ([scraping](#scraping)) |

### `egress.*`

| Key | Default | Rule | Meaning |
|---|---|---|---|
| `egress.mode` | `open` | `open`, `allowlist`, `deny` | `open`: any public address; `allowlist`: only `allow_hosts`; `deny`: nothing is sent |
| `egress.allow_hosts` | `[]` | host names, or `*.domain` (subdomains of `domain`) | the hosts mode `allowlist` permits |
| `egress.allow_http` | `false` | `true`, `false` | also accept `http://` receivers (webhook and Slack URLs, push endpoints; never a Microsoft Teams URL, which is always `https`) |
| `egress.allow_plain_smtp` | `false` | `true`, `false`; env `PULSUS_DASH_EGRESS_ALLOW_PLAIN_SMTP` | also accept email integrations with `security: none`: SMTP without TLS, so mail and its envelope cross the network in clear and no `auth` is allowed. Leave it off unless the relay is on a trusted local network |
| `egress.exceptions` | `[]` | `[{org, cidr}]`; env `PULSUS_DASH_EGRESS_EXCEPTIONS=<org>=<cidr>,…` | opens one private range to one organisation (for example a relay on that customer's network). The range must lie inside `10.0.0.0/8`, `172.16.0.0/12`, `192.168.0.0/16`, `100.64.0.0/10`, `fc00::/7` or `127.0.0.0/8` and must not overlap a cluster CIDR |

The fixed deny list (loopback, private, CGNAT, link-local including the cloud metadata address,
multicast, unique-local and the rest) applies in every mode ([the rules](../server/egress.md#the-rules)),
to HTTP receivers and SMTP relays alike. **A private relay** (the usual corporate mail server on
`10.x` or `192.168.x`) needs an `egress.exceptions` entry for the organisation that uses it; without
one its email jobs fail at once with reason `denied_cidr` ([how to allow it](#allowing-a-blocked-address)).
The organisation's id is printed by every `pulsus-dash migrate` (`organisation id <uuid>`; not by
`--dry-run`), so running it again on an up-to-date database shows it. Proxy variables (`HTTPS_PROXY` and so on)
are ignored.

### `kek.*`

| Key | Default | Rule | Meaning |
|---|---|---|---|
| `kek.provider` | `""` | `""` or `file` | `""` disables the secret store |
| `kek.key_ref` | `""` | a secret reference to the base64 of 32 bytes; required with `file` | the primary key: wraps new data keys and unwraps |
| `kek.extra_key_refs` | `[]` | at most 4 references | older keys that only unwrap |

Every replica must have the same primary. Start-up logs `kek primary=file#<16 hex>`: compare it
across replicas. Generating, mounting, backing up and [rotating](secrets-kek.md#rotating-the-kek)
the key are in the [KEK runbook](secrets-kek.md).

A minimal production block:

```yaml
alerting:
  lease:
    dsn_ref: env:PULSUS_DASH_LEASE_URL     # only behind a transaction-mode pooler
  delivery:
    egress:
      cluster_cidrs: [10.96.0.0/12, 10.244.0.0/16]
egress:
  mode: open
kek:
  provider: file
  key_ref: file:/var/run/secrets/kek/key
server:
  public_url: https://dash.example.test
```

### `server.public_url` and push links

A push notification ends with a compact link into the Alert Lens,
`<public_url>/a/<rule uid>/<fingerprint>/<from>.<to>` ([push links](../server/alert-links.md)). A
push is at most 178 characters and the link is never cut, so the longest link must leave room for
the message: the URL is at most **40 characters**. The check runs at start-up and in
`pulsus-dash config check`, whether or not delivery is enabled, and a longer URL stops `serve`:

```text
config: server.public_url: too long for push links (at most 40 characters); use a shorter URL that reaches this server
```

The message never repeats the URL. To fix it, use a shorter name that reaches the same server, for
example a host alias such as `https://dash.example.test` instead of a long internal host name; the scheme counts (`https://` is 8 of the 40). An empty `public_url` stays
valid, but push integrations cannot be saved without it ([push notifications](#push-notifications)).

**No path.** The URL must be the address that the app is served from, without a path:
`https://dash.example.test`, not `https://example.test/dash`. The app has no base path, so with one every
link in every message opens "Page not found", also behind a proxy that strips the prefix. `serve`,
`migrate`, `config check` and the `secrets` commands refuse one (#797); a trailing `/` alone is trimmed:

```text
config: server.public_url: must not contain a path: the app is served only at the root of its address, so the links in messages would not open
```

**Route `/a/` to the server.** The link's path `/a/…` must reach `pulsus-dash serve` through your
proxy or ingress, like `/api/` and the client's paths. The server answers it with a relative
`302` to the Alert Lens (`Cache-Control: no-store`, `Referrer-Policy: no-referrer`), or a 404, 403
or 503 (the app's document for a browser, which explains it; JSON for any other client); it reads only the rule, in the caller's organisation, so the link keeps working
after the notification state is cleaned up. The other links in messages, `/alerting/rules/…` and
`/alerts/rules`, are pages of the app, so they need the client's paths routed to the server too.

**Upgrading.** A deployment whose `server.public_url` is longer than 40 characters, or
has a path, fails to start after this upgrade with one of the errors above. Check it before you roll: `pulsus-dash config check --for
serve` with the new binary reports it without connecting to anything.

### Push notifications

The push integration ([push](../server/push.md), #662) sends Web Push messages to the browsers
that subscribed. It needs:

- **`server.public_url`.** It is the base of the push's link and the VAPID `sub` claim (the
  contact push services may use). A push integration cannot be saved without it
  (`contact.push.public_url_required`). Use `https`: push services may refuse an `http` subject.
- **A KEK.** Each organisation's VAPID key is a secret, created on first use. Without a KEK, push
  jobs fail `secret not usable`, and `GET /api/dash/v1/alerting/push/vapid-key` answers 503
  `unavailable`. The key is not rotated in v1, so keep the KEK (and its backups) as for every
  secret: a lost key means every browser must subscribe again.
- **Egress to the push services.** The endpoints are the browsers' push services: public `https`
  hosts chosen by the browser vendor, not by you. With `egress.mode: allowlist`, add their hosts
  to `egress.allow_hosts` (for example `*.push.example.net`, using the hosts your users' browsers
  subscribe with; the integration's host is in its endpoint, and a refused send logs
  `alerting_delivery_refused` with reason `host`). With `egress.mode: deny`, or in an air-gapped
  deployment with no route to them, push cannot work: use email or a webhook to an internal
  receiver instead.

**A gone subscription.** A push service answers 404 or 410 when the browser unsubscribed or the
app was removed. That job fails (no retry), and the endpoint is recorded gone: later notifications
to the integration fail at once with `push subscription gone`, and they count toward its health
and the `integration_failing` meta-alert. A test send is still sent, so it shows whether the
subscription is back. To fix it, the user subscribes again and the integration is saved with the
new subscription (a new endpoint value). To see the state:

```sql
SELECT c.uid, s.integration_uid, s.state, s.status, s.job_id
FROM push_subscription_state s JOIN contact_points c ON c.org_id = s.org_id AND c.id = s.contact_point_id;
```

**Rolling back.** The previous release (schema 30) does not know the push kind: it fails push jobs
`integration kind not supported` and shows the integration as unsupported. Remove push
integrations before a rollback if that matters.

### PagerDuty

The PagerDuty integration ([PagerDuty](../server/pagerduty.md), #754) posts Events API v2 events
to PagerDuty's fixed endpoint for the integration's region. It needs:

- **Egress to PagerDuty.** Each region has one fixed `https` host, PagerDuty's published Events
  API v2 host for that region. With `egress.mode: allowlist`, add the ones you use to
  `egress.allow_hosts`; the integration's host is recorded as its destination host, and a refused
  send logs `alerting_delivery_refused` with reason `host`. With `egress.mode: deny` or no route to the internet, use a webhook to an
  internal receiver instead.
- **A KEK.** The routing key is a secret: without a usable KEK it cannot be sealed or opened, and
  the integration's jobs fail `secret not usable`.

PagerDuty's answers follow the usual rows: 429 is `rate_limited` and 5xx `retrying`; 400 (an
invalid event or routing key) and other 4xx fail at once. A routing key that fails repeatedly
shows in the contact point's health and raises `integration_failing`. The routing key is in no
log, job, attempt row or answer.

**Incidents left open by edits.** Changing a PagerDuty integration's routing key or region, or
disabling, removing or deleting it, while an incident is open leaves that incident open in
PagerDuty (by design): resolve it there. A pipeline-health incident opened through a fallback
contact point that is no longer the fallback also stays open; resolve it in PagerDuty too.
Re-routing and other automatic changes
resolve the incident themselves (delivery history reason `retired` or `emptied`); a rule that
stops notifying does so at once only on the default route without a policy, otherwise when the
alert ends. Jobs ending `superseded: newer notification` are normal: a newer event of the same
incident replaced them (one that had already failed an attempt counts that failure in health,
unless a newer event of the same incident was delivered).

**Upgrading to schema 41.** Migration 41 adds `delivery_jobs.order_key` and `order_seq`, the
`delivery_order_seq` sequence and an index on the new columns. It is metadata only plus an index
over no rows, and the outcome function is replaced; a schema-40 replica serves it. A replica of an
earlier release does not know the kind: a PagerDuty job it claims fails `integration kind not
supported`, and it neither writes nor honours the send order. **Create PagerDuty integrations only
after every replica runs this release, and remove them before a rollback.**

### incident.io

The incident.io integration ([incident.io](../server/incidentio.md), #756) posts events to one fixed host. It
needs:

- **Egress to `api.incident.io`** (`https`). With `egress.mode: allowlist`, add it to `egress.allow_hosts`; a refused send
  logs `alerting_delivery_refused` with reason `host`.
- **A KEK**, for the token: without one the integration's jobs fail `secret not usable`.

**Answers.** 429 is `rate_limited`; 5xx and 409 are `retrying` (a 409 is incident.io's "concurrent update", in
the error text as `(conflict)`); every other 4xx fails at once: 401 for a wrong token, 404 for a deleted source, 402 when
the account has no credits left. A 202 says that the event was accepted, not that somebody was paged.

**Rate.** incident.io takes 120 requests a minute for each source, with a burst of 60, and drops what is over it. If
many groups can fire at once, set the contact point's rate limit to **50 notifications per 30 seconds**. If several contact points use
one source, divide the 50 among them. Each group's latest notification then waits its turn; there are no digests. In
a storm that outlasts the retries, a page ends `failed` and comes again with the group's repeat.

**Alerts left open.** Changing the URL, or disabling, removing or deleting the integration, leaves its open alerts in
incident.io: resolve them there. The same holds for a pipeline-health alert opened through a contact point that is no longer the
fallback. `superseded: newer notification` is normal, as for [PagerDuty](#pagerduty).

**Rolling out.** There is no migration. A replica of an earlier release fails such a job with `integration kind not supported`.
**Add incident.io integrations only after every replica runs this release, and remove them before a rollback.**

### Jira

The [Jira integration](../server/jira.md) (#757) keeps one ticket per alert group at the site in its settings. It needs:

- **Egress to the site** (`https`). With `egress.mode: allowlist`, add its host to `egress.allow_hosts`: `*.atlassian.net` for
  Jira Cloud, and `api.atlassian.com` too for tokens with scopes. A Data Center site at a private address needs an
  [`egress.exceptions`](#allowing-a-blocked-address) entry.
- **Its certificate trusted by the server.** There is no CA setting for each integration: put a private CA in the server's
  trust store (`SSL_CERT_FILE`).
- **A KEK**, for the token.

**Held messages.** `waiting to see whether the ticket exists` is normal after a create whose answer was lost: for 5
minutes nothing is sent for that ticket, then it is searched for ([why](../server/tickets.md#the-stamp)).

**Tickets left open.** Changing the URL, or disabling, removing or deleting the integration, leaves its open tickets in
Jira. So does `(ticket_not_closed)`: the workflow or the account's rights did not let us move the ticket.

**Rolling out.** Migration 45 adds the table `notify_tickets`. A replica of an earlier release fails such a job with
`integration kind not supported`. **Add Jira integrations only after every replica runs this release, and remove them before
a rollback.**

### Microsoft Teams

The Microsoft Teams integration ([Teams](../server/teams.md), #755) posts cards to the webhook URL of
a Workflows flow. It needs:

- **Egress to the flow's host.** The URL's host is chosen by Microsoft and depends on the region and
  the environment. With `egress.mode: allowlist`, add the host of the URLs your users create, or a
  `*.domain` that covers them, to `egress.allow_hosts`; a refused send logs
  `alerting_delivery_refused` with reason `host`. With `egress.mode: deny` it cannot work. The URL is
  always `https`, whatever `egress.allow_http` says.
- **A KEK.** The URL is a secret and a credential: anyone who has it can post to the channel. It is in
  no log, job, attempt row or answer, and it is shown without its last four characters. If it leaks,
  create a new webhook in Workflows, replace the URL, and delete the old flow.

**`delivered` means the flow accepted the card.** Dash cannot see a flow that fails afterwards (its
channel was deleted, or its owner left the organisation). Make sure the flow has a co-owner, and check
its run history when cards are missing. For a page that must arrive, use a paging integration too.

**Rolling upgrade.** There is no migration. A replica of an earlier release does not know the kind: a
Teams job it claims fails `integration kind not supported`. Add Teams integrations only after every
replica runs this release, and remove them before a rollback.

### The order of a group's messages

Each integration gets the messages of one alert group in order (#772,
[how it works](../server/alert-delivery.md#order)). There is nothing to configure and no migration.

- **Waiting messages count as due.** A message that waits for an earlier one of its group counts in
  `dash_alerting_delivery_jobs_pending` and `dash_alerting_delivery_oldest_due_seconds`. When a receiver is down,
  both grow with the messages behind the one being retried, up to some minutes by default, although the workers
  are idle. Look at the contact point's health before you raise `alerting.delivery.workers`.
- **`superseded: newer notification`** is normal for every kind: a newer message of the group was delivered while
  this one had to wait. `dash_alerting_delivery_superseded_total{kind="newer"}` counts them.
- **`alerting_delivery_sent_again`** (info; `job`, `new_job`): a receiver refused a message for its content or size
  (HTTP 400, 413 or 422; SMTP 552 or 554) that also told the news of an older, waiting one. The older one and
  the message's own part are sent one by one (#790). `job` stays `failed`. If it is frequent, the receiver's size limit
  is low for these groups: set `maxAlerts`, or group by more labels.
  It is logged too when a part of a waiting message had become [old](../server/alert-delivery.md#nothing-older-than-what-was-sent): what is left goes on as `new_job`, and `job` ends
  `superseded: newer notification`. That is normal after a backlog.
- **`waiting for another notification of the group in flight`** and **`newer messages could not be read`** on a pending job: it asks again after a second at most; and after 30 s, with the cause in
  `alerting_delivery_order_failed`.
- **`notification could not be prepared`** on a pending job is not: its body or its send mark could not be stored
  in several tries. It is tried every 30 s, and newer messages pass it. The cause is in
  `alerting_delivery_load_failed` or `alerting_delivery_mark_failed`.
- **A rolling upgrade can lose alert ends.** While replicas of the release before still run, one that becomes the
  leader queues messages without an order, as before. An old worker drops a message that has an order as soon as a
  newer one of its group is queued. If an old worker also prepares the newer one, the ends that only the dropped
  message had are lost; if the newer one then fails, the whole message is. The same holds after a rollback until the
  queue is empty. An old worker also does not send a refused message again (#790), as before. Keep the roll short, and avoid it during an outage of a receiver.

## Capacity

**Evaluation.** One leader evaluates every rule with 64 query workers (fixed). The design target
for one leader is 2 000 enabled rules and 50 000 instances at a 1-minute interval, with at most
2 vCPU per 5 000 rules excluding query time, and a tick lag p99 under 10 s (T16 §7). Sharding the
evaluator is the later step if it is exceeded (ADR-0073 §12). Give the replicas equal resources: any
of them may lead.

**Measured: one budget misses at the target size.** `bench:leader-capacity`
([build and CI](../development/build-and-ci.md#chaos-alerting-and-bench-leader)) runs one leader at
`GOMAXPROCS=8` over 2 000 rules and 50 000 instances with delivery on and 1 500 bindings. One run on
a 16-CPU host (2026-12-17, PostgreSQL 16, PulsusDB answering in 50 ms, load average 3.4 to 4.4, no
other heavy work) meets every budget but the leader's write transaction:

| Figure | Run (2 000 rules) | Budget |
|---|---|---|
| Commits in the 5-minute window | 10 000 | 10 000 |
| Tick lag p99 | 2.29 s | < 10 s |
| Leader write transaction p99 | 783 ms | < 500 ms |
| Missed ticks, errors | 0, 0 | 0 |
| Transitions per tick | 2.00 % | 1.5–2.5 % |
| Token, largest renewal gap | 1, 6.4 s | unchanged, ≤ 7 s |
| Oldest unconsumed outbox event | 3.4 s | ≤ 60 s |
| Bindings probed, largest probe gap, jitter p99, failed probes | 1 500, 15.03 s, 11 ms, 0 | 1 500, ≤ 30 s, ≤ 1 s, 0 |
| `grouper-backlog` at the end (outbox events after the grouper's cursor) | 13 | — |
| `incidents-open` | 24 942 | — |
| Successor's first commit after a takeover | 0.58 s | ≤ 10 s |
| Leader CPU over the window | 0.40 cores | — |

The miss is followed up in [#747](https://github.com/digitalis-io/pulsus-dash/issues/747). Ticks are on time and the grouper and the dispatcher keep up,
but the evaluator's fenced commits are slower than budgeted; watch `dash_alerting_tick_lag_seconds`
and `dash_alerting_outbox_pending`. At the earlier 20 000-rule size (2026-12-16) the same leader
missed tick lag, the write transaction, the outbox age and the takeover, so do not plan one leader
for that many rules. The same leader holds its lease under `chaos:leader-kill`'s 50 rules × 100
series: 20 SIGKILLs, each takeover in 5.0 to 6.0 s with a 6 s TTL, no missed tick and every firing
written once.

**The alerting lane.** Rule queries use their own `pulsusdb.alerting_concurrency` slots per tenant
binding and never wait behind board queries. Slots needed ≈ queries per second × median query
latency in seconds, where a `change` rule counts twice: `(rules + change rules) ÷ 60 × p50` for
1-minute rules. Keep about twice that. At the default 32 and a 50 ms median, the lane serves about
640 queries per second, about 19 times the 33 per second of 2 000 rules per minute. A shortfall shows
as late ticks, not errors.

**PulsusDB probes.** Every replica, leading or not, sends one `runtimeinfo` probe per PulsusDB
binding of every organisation with a rule every 15 s (timeout 5 s), in the binding's reserved
probe slot beside the alerting lane. One replica supports **1,500 bindings**: 100 probes per second.
Above it the probes still run, `alerting_probe_over_capacity` is logged once and
`dash_alerting_probe_over_capacity` is 1; alert on it (below). Spreading the probes over replicas
is a later step.

**Delivery.** Each replica sends at most `alerting.delivery.workers` requests at once. Throughput
per replica ≈ workers ÷ median send latency: 16 workers at 0.5 s is about 32 sends per second, and
all replicas share the queue. A worker claims at most 32 jobs per organisation per pass. A slow or
dead receiver holds a worker for up to its timeout (at most 30 s) per attempt, so raise `workers`
if `dash_alerting_delivery_oldest_due_seconds` grows while receivers are slow. A backlog [after a broad silence](#after-a-broad-silence) isn't in that gauge and needs no more workers.

**Dispatch.** The dispatcher runs on the leader after the evaluator, within 1.5 s per pass: it
ingests at most 1,000 outbox events per organisation and pass, then flushes due groups in one
fenced transaction per deadline (about 7 groups per second at 2 000 groups). A backlog shows as
`dash_alerting_outbox_pending` and `dash_alerting_dispatch_flush_lag_seconds`. Its full-scale
figures are the bench's above: at 2 000 rules the oldest unconsumed outbox event stays under 4 s
(at 20 000 it fell about 9 minutes behind).

**Backtests.** A backtest reads its window once through the backtest routes (at most 3 chunks in
flight per backtest, on the interactive lane, never the alerting lane); dragging the threshold, or
changing For, severity, routing or notifications, is simulated in the browser and reads nothing.
Above 500 000 series × steps the browser simulates in up to four background workers. They share the
data only on a cross-origin-isolated page: keep the server's `Cross-Origin-Opener-Policy` and
`Cross-Origin-Embedder-Policy` headers through any proxy, or each worker holds a copy (about twice
the browser memory, near 350 MB for 500 series over 30 days at 1 minute)
([client alerts](../client/alerts.md#the-shard-pool-673)).

**Postgres.** Per replica, up to `postgres.pool_max` (default 32) connections on the main URL and
six on the lease URL (five with delivery disabled): 38 at the defaults, so three replicas need a
smaller `pool_max` on a default PostgreSQL ([connections per replica](../server/database.md#connections-per-replica)).

**Storage.** `alert_transitions`, `notification_deliveries`, `notification_job_log` and
`alert_notifications` are kept 13 months in monthly partitions, and `rule_eval_stats` 30 days in
daily partitions; `serve`'s 24 h maintenance run
creates the leaves ahead and drops old ones. The same run prunes finished delivery jobs and the
dispatcher's state, also with `alerting.delivery.enabled: false`: consumed outbox events after 7
days, and `nflog` rows and closed lineages 28 hours (the repeat interval plus 24 h) after their
last send, at most 10,000 rows of each per organisation and run
([retention](../server/alert-dispatcher.md#retention)). Unconsumed events are kept. Steady instances are written about once every 5
minutes each, plus every change.

**Replay history.** For the state at a past time (#666) the leader also writes, per live
(non-normal) instance, about one carry a day and one at the first tick of each rule version, spread
by the instance's checkpoint: about 0.5 KB each, in `alert_transition_carries`, kept and dropped
like `alert_transitions`. It records at most 24 `alert_replay_hours` rows per organisation a day,
pruned daily below the alert history floor less 3 days. On the upgrade the first tick of every
rule writes a carry for each of its live instances at once (a burst of one carry per live instance:
50 000 live instances are about 25 MB).

### SLO burn buffers

An SLO burn rule ([user guide](../user/alerting.md#slo-burn-conditions)) needs its ratio over its
longest window, up to 10 000 ticks. The leader keeps each burn rule's series in memory and reads
only the recent ticks each tick:

| Read | When | Range |
|---|---|---|
| Cold | the rule's first tick on this leader; a new rule version, query, step, binding or scope; reads failed for longer than the window | the longest window, L ticks |
| Incremental | every other tick | the last Lb ticks, Lb = 5 minutes of ticks and at least 2: a sample up to 5 minutes late is read |
| Reconcile | every 15 minutes per rule, at a phase spread over rules | the longest window again: a sample later than 5 minutes counts from here |
| Catch-up | a tick older than the buffer (a rerun of a missed tick) | the longest window, kept for that tick only |

All are range queries (`/api/v1/query_range`, `/api/logs/v1/query_range`) in the alerting lane.
After a failover the new leader reads every burn rule cold once; the reads queue behind 2 large
and 4 small slots (below), so a large estate settles over a few ticks.

**Memory.** Before any byte is read, a read reserves its worst case from
`burn_buffer_bytes`: per series of the rule's cap Se 5.5 KiB (labels up to 4 KiB and 32 labels),
48 B per sample read, the rings of the series an incremental read may add, and 1 MiB of decode
buffers, plus the scoring scratch (32 B per tick of the window, 64 B per series). The reservation
stays counted until the answer is made; a rerun of a tick reserves its scoring too. Se is `burn_max_series` (S), and at most 1 000 000 ÷ L, so a rule holds at most
1 000 000 samples (8 MB). A held buffer costs `series × (5.5 KiB + 8 B × L)`; a rule of 1 000
series over a 1-hour window at 1 minute holds about 6 MB. Size the budget as the sum of your
burn rules' held buffers plus about 210 MB for the reads in flight at S 1 000.

**Slots.** A read that reserves at most 24 MiB takes one of 4 small slots, a larger one one of 2
large slots; at most 6 reads run at once per replica. A read waits for its slot within the tick's
query deadline.

**Refusals.** A read whose reservation does not fit first evicts other rules' idle buffers, least
recently used first; if it still does not fit nothing is sent and the tick fails with kind
`burn_budget`. A response with more series than Se, a series over 4 KiB of labels or 32 labels, or
a body over its cap (64 B per sample, 25 KiB per series, 64 KiB), or any string over 4 KiB in the
answer stops decoding as soon as the decoder reads past it; the tick fails with
kind `burn_too_large` and the rule's buffer is dropped. Both are rule-level query errors under
the rule's `error` policy, logged as `alerting_query_failed` at most once per rule every 5
minutes. A buffer unused for an hour is dropped.

| Metric | Type and labels | Meaning |
|---|---|---|
| `dash_alerting_burn_buffer_bytes` | gauge | bytes held by burn buffers and reserved by their reads, against `burn_buffer_bytes` |
| `dash_alerting_burn_refused_total` | counter; `reason` (`rule_cap`, `budget`) | reads refused by a rule cap or by the budget |
| `dash_alerting_burn_evicted_total` | counter | buffers evicted to fit another rule's read |

| Finding | Action |
|---|---|
| `burn_budget` errors, `dash_alerting_burn_buffer_bytes` near the budget | raise `burn_buffer_bytes` (and the replicas' memory limit with it) |
| `burn_too_large` on a rule | aggregate its ratio (`sum by (service) (…)`), or shorten its longest window; raise `burn_max_series` only with the budget |
| evictions every tick | the budget is too small for the burn rules: raise it; evicted rules read cold on their next tick |

## Metrics

Every replica serves its metrics on the **admin listener**, `GET /metrics` (`HEAD` answers the headers only) on
`server.admin_listen`, in the Prometheus text format. The public listener never serves them
(T19-018). The full list, with the Go and process collectors, is in
[Alerting status and metrics](../server/alerting-status.md#the-admin-listener).

### Scraping

The default `127.0.0.1:9090` is reachable from the same host or pod only: run the scraper as a
sidecar, or set `server.admin_listen: 0.0.0.0:9090` (or the pod IP) and restrict the port with a
network policy. Never route it through the ingress. Scrape every replica, not the service: the
leader metrics are per process. `""` disables the listener.

```yaml
server:
  admin_listen: 0.0.0.0:9090        # PULSUS_DASH_SERVER_ADMIN_LISTEN
```

### The leader, the lease and the ticks

| Metric | Type and labels | Meaning |
|---|---|---|
| `dash_alerting_leader` | gauge | 1 while this replica leads, else 0 |
| `dash_alerting_lease_fencing` | gauge | the term's token while leading, else 0 |
| `dash_alerting_leader_changes_total` | counter; `reason` (`acquired`, `lost`, `released`, `fenced`, `yielded`, `refused`) | terms begun and ended, by reason |
| `dash_alerting_lease_renew_seconds` | histogram, 5 ms to 5 s | lease renewal latency |
| `dash_alerting_fenced_writes_rejected_total` | counter | leader writes refused by the lease guard |
| `dash_alerting_clock_offset_seconds` | gauge | Postgres clock minus this replica's clock |
| `dash_alerting_probe_over_capacity` | gauge | 1 while this replica has more than 1,500 PulsusDB bindings to probe, else 0 |
| `dash_alerting_ticks_total` | counter; `outcome` (`on_time`, `late`, `missed`) | rule ticks on the leader |
| `dash_alerting_tick_lag_seconds` | histogram, 0.1 s to 120 s | from a tick to its evaluation's start |
| `dash_alerting_rules_skipped` | gauge; `reason` (`decode`, `schema_too_new`, `unsupported`, `invalid`, `unknown_binding`) | live rules this replica can't evaluate, at its last refresh of the rules (on every save, else every 60 s). Every replica reports its own count, leading or not: use the maximum over replicas, not the sum |

### The backlog

Every replica measures the backlog every 15 s, over every organisation, whether delivery and
dispatch are enabled or not and whether it leads or not: a backlog that nothing consumes (for
example with `alerting.delivery.enabled: false`) still shows. The ages are computed by Postgres, so
every replica reports the same values whatever its own clock; alert on `max`.

| Metric | Type | Meaning |
|---|---|---|
| `dash_alerting_outbox_pending` | gauge | outbox events the dispatcher has not ingested |
| `dash_alerting_outbox_oldest_pending_seconds` | gauge | age of the oldest of them since it became visible |
| `dash_alerting_delivery_jobs_pending` | gauge | unfinished delivery jobs, but those after a silence |
| `dash_alerting_delivery_oldest_due_seconds` | gauge | how long the oldest due one of these has waited (0 while none is due) |
| `dash_alerting_delivery_after_mute_jobs_pending` | gauge | unfinished delivery jobs that only tell alerts at the [end of a silence](#after-a-broad-silence) |
| `dash_alerting_delivery_after_mute_oldest_due_seconds` | gauge | how long the oldest due one of these has waited. Hours are normal after a broad silence, where a receiver has a low limit |
| `dash_alerting_incident_grouper_lag_seconds` | gauge | age of the oldest transition event the incident grouper has not read (above its cursor), over every organisation; 0 or a few seconds when healthy (an event read but held for the watermark is no longer counted) ([incident grouping](#incident-grouping)) |

The incident grouper registers two counters on every replica (only the leader's move):
`dash_alerting_incidents_opened_total` (incidents opened) and
`dash_alerting_incident_grouper_failed_total{reason}` (`decode`: an outbox event body skipped;
`tx`: an organisation visit rolled back and retried next pass; `overrun`: a visit the pass left
behind after 2.1 s, or a pass that skipped its organisation while that visit ran, #737), and
`dash_alerting_incident_origin_obsolete_total` (stage-1 results discarded at fold, #706).

RCA stage 1 ([RCA stage 1](../server/rca-stage1.md), #706) registers on every replica (only the
leader's move): `dash_rca_stage1_runs_total{outcome}` (`written`, `cleared`, `no_candidate`,
`unchanged`, `stale`, `not_open`, `timeout`, `fenced`, `ambiguous`, `error`),
`dash_rca_stage1_duration_seconds` (histogram, 0.01 s to 8 s), `dash_rca_stage1_dropped_total`
(jobs not queued, the queue full) and `dash_rca_stage1_graph_unavailable_total` (runs whose graph
failed; none until a graph is wired, #720) and `dash_rca_stage1_sweep_cut_total` (sweeps stopped by
their 2 s budget per pass and resumed on the next one). `dash_job_lag_seconds{job="rca1"}`
(histogram, 5 ms to 30 s, #721) is each run's wait from entering the queue to its start (T06
§4.8).

### Delivery and dispatch

The delivery engine and the dispatcher register these while delivery is enabled.

| Metric | Type and labels | Meaning |
|---|---|---|
| `dash_alerting_delivery_attempts_total` | counter; `integration`, `outcome` (`delivered`, `retrying`, `rate_limited`, `failed`, `unknown`, `expired`, `test`, `not_sent`) | every attempt and decision; `unknown` has an empty `integration`; `not_sent` is an attempt refused before the wire because the webhook's OAuth2 token was about to expire (#602) |
| `dash_alerting_oauth2_token_requests_total` | counter; `outcome` (`ok`, `token_expired`, `refused`, `failed`) | webhook OAuth2 token requests (#602); `refused` is an egress refusal of the token URL |
| `dash_alerting_oauth2_token_cache_hits_total` | counter | webhook sends that reused a cached access token |
| `dash_alerting_delivery_duration_seconds` | histogram, 0.05 s to 30 s; `integration` | send latency |
| `dash_alerting_delivery_in_flight` | gauge | sends in flight in this process |
| `dash_alerting_delivery_claims_expired_total` | counter; `marked` (`true`, `false`) | claims taken over after they expired; `true` means a send had started (outcome unknown) |
| `dash_alerting_delivery_finalise_extended_total` | counter | finalises that took more than 5 s after a send but still decided the job within its claim: each one a duplicate notification avoided. A steady rate means Postgres commits are slow; see below |
| `dash_egress_denied_total` | counter; `reason` (`mode`, `scheme`, `host`, `denied_cidr`, `cluster_cidr`) | outbound requests and relay connections the egress policy refused |
| `dash_alerting_email_thread_invalid_total` | counter | email notifications whose payload thread was malformed (sent unthreaded); should stay 0 |
| `pulsus_redaction_policy_failures_total` | counter; `stage` (`read`, `compile`, `apply`) | redaction policy failures: a failed version read (the job is retried), an unusable stored document, a failed `Apply` (the job fails) |
| `dash_alerting_dispatch_groups` | gauge | aggregation groups |
| `dash_alerting_notifications_total` | counter; `reason` (`first`, `new_alerts`, `some_resolved`, `all_resolved`, `repeat`, `unmuted`, `reset`) | `nflog` rows written; `unmuted`: an alert is told again after a silence |
| `dash_alerting_dispatch_jobs_total` | counter | delivery jobs enqueued |
| `dash_alerting_dispatch_skipped_total` | counter; `reason` (`no_receiver`, `no_integration`) | deadlines that would have notified but had no default contact point (each deadline while a notifying rule's group has something active) or no enabled integration |
| `dash_alerting_dispatch_deferred_total` | counter | deadlines waiting for their rule's events up to the cutoff to be ingested |
| `dash_alerting_dispatch_failed_total` | counter; `stage` | failed dispatcher steps (`alerting_dispatch_failed`) |
| `dash_alerting_dispatch_flush_lag_seconds` | histogram | time from a group's deadline to its decision |
| `dash_alerting_policy_pending_seconds` | gauge | how long the oldest saved notification policy not yet applied has been waiting (this leader term) |
| `dash_alerting_policy_cutover_deferred_total` | counter | policy switches put off because a group due before the boundary failed or was not reached |
| `dash_alerting_dispatch_cutover_total` | counter; `outcome` (`switched`, `waiting`, `deferred`, `failed`) | policy switch attempts (`waiting`: events before the boundary still to fold) |
| `dash_alerting_coalesced_total` | counter; `cause` (`rate_limit`, `after_mute`: the same for alerts that come out of a [silence](../server/silences.md), `schedule`) | notifications coalesced into a digest instead of sent ([rate limits](#rate-limits-and-digests)) |
| `dash_alerting_digest_jobs_total` | counter; `cause` | digest jobs enqueued |
| `dash_alerting_host_unknown_total` | counter | notifications coalesced because their integration's destination host was not recorded (sent at once as a digest; the digest job records the host) |
| `dash_alerting_send_held_total` | counter; `kind` | attempts held for the send log's next token |
| `dash_alerting_rate_limits_active` | gauge | 1 while rate limits are enforced, else 0 (on the leader) |
| `dash_alerting_owner_receiver_total` | counter; `source` (`origin`, `alert_entity`, `frozen`, `route`, `kept`) | owner-of-origin deadlines by where their receiver came from ([owner-of-origin routing](#owner-of-origin-routing)) |
| `dash_alerting_owner_view_unavailable_total` | counter; `reason` (`error`, `timeout`, `busy`) | ownership views not available to a dispatch pass |
| `dash_alerting_silences_active` | gauge | [silences](../server/silences.md) in effect, without those that can't be read |
| `dash_alerting_muted_alerts` | gauge; `by` (`silence`) | alerts that nobody is told of now because a silence covers them, each once |
| `dash_alerting_unmuted_total` | counter | alerts told after a silence held them back. After the end of a silence it rises by those that still fire |
| `dash_alerting_silence_read_failed_total` | counter | decisions put off because the silences could not be read. The group is stalled and tried again; nothing is sent unasked |
| `dash_alerting_silence_marks_failed_total` | counter | failed attempts to write which alerts are silenced, as people see it. No message depends on it |
| `dash_alerting_silences_unreadable` | gauge | active [silences](../server/silences.md) that this release can't read: they mute nothing, their alerts are sent. The log line `alerting_silence_unreadable` names them |
| `dash_alerting_look_overdue_seconds` | gauge | how late the oldest look at a group with a silenced alert is, else 0. Up to some minutes after the end of a broad silence; over 5 minutes `dispatch_stalled` follows |
| `dash_alerting_new_lookup_failed_total` | counter | messages sent without saying which of their alerts are new, because the lookup failed or took over 1 s ([new alerts](../server/alert-delivery.md#new-alerts)) |
| `dash_alerting_delivery_superseded_total` | counter; `kind` (`job`, `digest_member`, `newer`) | owner-of-origin work refused at the send gate after an owner change; `newer`: messages that a newer one of their group overtook |

### The pipeline watchdog

| Metric | Type and labels | Meaning |
|---|---|---|
| `dash_alerting_watchdog_passes_total` | counter; `outcome` (`ok`, `error`) | this replica's watchdog passes |
| `dash_alerting_watchdog_last_pass_timestamp_seconds` | gauge | when this replica last completed a pass |
| `dash_alerting_leader_gap_seconds` | gauge | how long the leader lease has been vacant, as this replica's last visit saw it (0 while held) |
| `dash_alerting_watchdog_visit_gap_seconds` | histogram | time between two watchdog visits of one organisation, by any replica (G in the bounds) |
| `dash_alerting_pipeline_notifications_total` | counter; `outcome` (`enqueued`, `delivered`, `failed`, `no_fallback`, `no_destination`, `self`) | meta notifications enqueued and settled; visits that could not send (no fallback, no enabled fallback integration); visits where the fallback itself was failing |

### The heartbeat

| Metric | Type and labels | Meaning |
|---|---|---|
| `dash_alerting_heartbeat_ticks_total` | counter; `outcome` (`committed`, `failed`, `fenced`, `superseded`, `stale`) | heartbeat ticks on the leader; a failed one is retried after 1 s; `superseded` and `stale` ticks were not written (replaced by a newer tick, or older than 40 s): growing, they mean heartbeat writes fall behind (organisations × transaction latency ÷ max(workers, 4) ≥ 30 s) |
| `dash_alerting_heartbeat_enqueued_total` | counter; `outcome` (`enqueued`, `ahead`, `stale`, `restarted`, `no_destination`) | the dispatcher's schedule steps: jobs enqueued, nothing new needed, a tick too old to schedule, the schedule begun again, no enabled heartbeat integration |
| `dash_alerting_heartbeat_age_seconds` | gauge | on the leader, the largest time since an organisation's last committed tick (0 elsewhere) |
| `dash_alerting_heartbeat_deployment` | gauge; `state` (`unconfigured`, `pending`, `conflict`, `provisioned`) | on the leader, 1 on the deployment heartbeat's last reported state |

The heartbeat's real alarm is the external receiver's: these metrics explain it.

### The alert feed

| Metric | Type and labels | Meaning |
|---|---|---|
| `dash_alert_feed_sockets` | gauge | open feed sockets on this replica (at most 1 000) |
| `dash_alert_feed_delta_seconds` | histogram, 5 ms to 5 s | from an instance change's notice to its delta queued on the sockets |
| `dash_alert_feed_resyncs_total` | counter; `reason` (`listen`, `pruned`, `rule`, `overflow`) | subscriptions sent a fresh snapshot: the LISTEN connection reopened or dropped a notice, the ack log was pruned past a cursor, a rule changed, too many buffered keys |
| `dash_alert_feed_closed_total` | counter; `code` | sockets closed, by WebSocket close code (`4001` a slow consumer, `1008` silent or a bad message, `1009` a message over 4 KiB, `1001` shutdown) |

### What to alert on

Alert on the metrics; the logs and tables in the third column find the cause
([runbooks](#runbooks)). The expressions sum over every replica's series.

| Signal | Alert | Cause in the logs and tables |
|---|---|---|
| No leader | `sum(dash_alerting_leader) == 0 or absent(dash_alerting_leader)` for 30 s | [no leader](#no-leader-or-leadership-flapping); `GET /api/dash/v1/alerting/status` shows `leader: null` |
| More than one leader | `sum(dash_alerting_leader) > 1` for 20 s | Postgres refuses the old leader's writes; a defect if it persists |
| Leadership flapping | `sum(increase(dash_alerting_leader_changes_total{reason!="acquired"}[1h])) > 3` | `alerting_leadership` lines with their `reason` |
| Lease renewals slow | `histogram_quantile(0.99, sum by (le) (rate(dash_alerting_lease_renew_seconds_bucket[5m]))) > 1` | Postgres latency, replica CPU starvation |
| Writes fenced | `sum(increase(dash_alerting_fenced_writes_rejected_total[15m])) > 0` | `alerting_leadership reason=fenced`: a paused leader; harmless once |
| Clock offset | `max(abs(dash_alerting_clock_offset_seconds)) > 2` for 5 min | `alerting_clock_offset`; NTP |
| Leader yields | `sum(increase(dash_alerting_leader_changes_total{reason="yielded"}[1h])) > 0` | `alerting_yield` with `failing_since` and `peer`: the leader's network path to PulsusDB ([no leader](#no-leader-or-leadership-flapping)) |
| Probes over capacity | `max(dash_alerting_probe_over_capacity) == 1` | `alerting_probe_over_capacity` with `bindings` ([capacity](#capacity)) |
| Evaluation behind | `histogram_quantile(0.99, sum by (le) (rate(dash_alerting_tick_lag_seconds_bucket[10m]))) > 10` for 10 min | `late` and `missed` in `rule_eval_stats`; `alerting_query_abandoned`, `alerting_query_source_wedged` |
| Ticks missed | `sum(increase(dash_alerting_ticks_total{outcome="missed"}[15m])) > 0` | `missed_ranges` in `rule_eval_stats` ([evaluation behind](#evaluation-falling-behind)) |
| Rules not evaluated | the watchdog's `rule_not_evaluating` and `evaluation_stalled` meta-alerts reach the fallback contact point ([pipeline alerts](#pipeline-meta-alerts)) | `evaluation.neverEvaluated` and `oldestEvalAgeMs`, and `pipeline.alerts` in the status; `alerting_rule_skipped`, `alerting_rule_plan_refused` |
| Rules a replica can't evaluate | `max by (reason) (dash_alerting_rules_skipped) > 0` for 5 min | `alerting_rule_skipped` with `rule`, `version` and `reason` on that replica ([evaluation behind](#evaluation-falling-behind)). It fires before that replica leads. `schema_too_new` during an upgrade: finish the roll |
| Watchdog not running | `max(time() - dash_alerting_watchdog_last_pass_timestamp_seconds) > 120`, or `sum(increase(dash_alerting_watchdog_passes_total{outcome="error"}[15m])) > 3` | `alerting_watchdog_org_failed`, `alerting_watchdog_failed` |
| Meta-alerts cannot be sent | `sum(increase(dash_alerting_pipeline_notifications_total{outcome=~"no_fallback\|no_destination"}[15m])) > 0` | `pipeline.blocked` in the status: set a fallback contact point, or enable one of its integrations |
| Heartbeat (the external receiver) | the receiver's own alarm: no Watchdog notification for its period (60 s) plus its grace (2 min) | [heartbeat runbook](#heartbeat-runbook) |
| Heartbeat ticks stale | `sum(increase(dash_alerting_heartbeat_enqueued_total{outcome=~"stale\|no_destination"}[15m])) > 0`, or `max(dash_alerting_heartbeat_age_seconds) > 60` | `alerting_heartbeat_stale`, `alerting_heartbeat_commit_failed`; `pipeline.heartbeat.blocked` in the status |
| Deployment heartbeat not provisioned | `max(dash_alerting_heartbeat_deployment{state=~"pending\|conflict"}) > 0` for 10 min | `pipeline.deploymentHeartbeat` in the status; `alerting_deployment_heartbeat_failed` (reason `egress`, `kek` or `db`), `alerting_deployment_heartbeat_conflict` |
| Incident grouping behind | `max(dash_alerting_incident_grouper_lag_seconds) > 600` for 10 min, or `sum(increase(dash_alerting_incident_grouper_failed_total{reason="tx"}[15m])) > 3` | `alerting_incident_grouper_failed`; [incident grouping](#incident-grouping). Left for days, the outbox prune passes the grouper's cursor at 14 days |
| Incident history lost | any `alerting_incident_grouper_pruned` log line (error) | [incident grouping](#incident-grouping): the grouper recovers on its next visit |
| Dispatch behind | `max(dash_alerting_outbox_oldest_pending_seconds) > 60` | unconsumed `alert_events` ([nothing is sent](#nothing-is-sent)) |
| Notifications with nowhere to go | `sum(increase(dash_alerting_dispatch_skipped_total[15m])) > 0` | `alerting_dispatch_no_receiver` (hourly per organisation) |
| A broad silence is left on | `max(dash_alerting_muted_alerts) > 50` for a day | the list of silences: who, why, until when |
| Silences not read | `sum(increase(dash_alerting_silence_read_failed_total[15m])) > 0`, or `max(dash_alerting_silences_unreadable) > 0` | `alerting_dispatch_failed` with `stage` `flush` or `look`; `alerting_silence_unreadable`. Messages wait in the first case, and are sent in the second |
| Silenced alerts shown wrongly | `sum(increase(dash_alerting_silence_marks_failed_total[15m])) > 3` | `alerting_dispatch_failed` with `stage` `marks`. Messages aren't affected; the times are put right once it works |
| Dispatcher failing | `sum(increase(dash_alerting_dispatch_failed_total[15m])) > 0` | `alerting_dispatch_failed` with `stage` |
| Deliveries backing up | `max(dash_alerting_delivery_oldest_due_seconds) > 60` | `delivery_jobs` pending count and oldest `due_at`. The messages [after a broad silence](#after-a-broad-silence) aren't counted: they may wait for hours, behind these |
| Deliveries failing or expiring | `sum(increase(dash_alerting_delivery_attempts_total{outcome=~"failed\|expired"}[15m])) > 0` | `alerting_delivery_failed`, `alerting_delivery_expired`; `contactPoints[].health` in the status |
| Egress denials | `sum by (reason) (increase(dash_egress_denied_total[15m])) > 0` | `alerting_delivery_refused` with its `reason`; [egress denied](#egress-denied) |
| Redaction policy | `sum by (stage) (increase(pulsus_redaction_policy_failures_total[15m])) > 0` | `alerting_delivery_failed class=redaction`, `alerting_delivery_deferred class=redaction_unavailable`, `redaction_policy_unusable` |
| Metrics not scraped | `up{job="pulsus-dash-admin"} == 0` (your scrape job) | the admin listener: `admin listening` at start-up |
| No synchronous standby | — (a setting, checked at start) | `alerting_sync_standby_missing`; `postgres.synchronousStandby` in the status |
| Secret store | — | `secret not usable` warnings; `secret store disabled` at start-up |
| Partitions | — | `alerting_partitions_failed` |
| Retention held | `max(dash_retention_held_leaves) > 0 and max(dash_retention_pending_age_seconds) > 7 * 86400` | `retention_drop_held`; [retention](#retention) |
| Retention converge failing | — | `retention_converge_failed` with `org`, `domain` and `unit` |
| SLO burn reads refused | `sum by (reason) (increase(dash_alerting_burn_refused_total[15m])) > 0` | `alerting_query_failed kind=burn_budget` or `kind=burn_too_large` ([SLO burn buffers](#slo-burn-buffers)) |

**Alert history (#576).** Each notification job adds one `notification_job_log` row (about 0.3 KB)
when its body is frozen, and one `alert_notifications` row (about 0.1 KB) per alert the body
carries: a 4-alert notification to two integrations is two log rows and eight members. Over 13
months, budget the history at about (notifications × integrations × (0.3 KB + 0.1 KB × alerts per
notification)). The reads are bounded: every page statement reaches these tables and
`alert_transitions` by index and stays under the 5 s statement timeout; a slow one answers `503`
`query_timeout`, never a partial page. The history reads need the KEK: without it every
id-bearing route answers `503 secret_store_unconfigured` (the rule list keeps working).

## Looking at the tables

The runbooks read Postgres as `pulsus_app`. Row-level security hides every tenant row until the
transaction names an organisation, and the history tables also need their retention floor set
(the organisation's [retention policy](#retention) still applies on top of it: rows older than its
class stay hidden):

```sql
-- the organisation ids (ids only)
SELECT * FROM alerting_org_ids();

BEGIN;
SELECT set_config('pulsus.org_id', '<org uuid>', true),
       set_config('pulsus.floor.eval_health', '-infinity', true),
       set_config('pulsus.floor.alert_history', '-infinity', true),
       set_config('pulsus.caps', 'webhook_auth_v1', true);
-- … the queries …
COMMIT;
```

`pulsus.caps` (#602) lets the transaction lock and change the delivery jobs of webhooks with
client certificates or OAuth2 (`needs_webhook_auth`); without it they can be read but are skipped
by `FOR UPDATE`, `UPDATE` and `DELETE`, as for a replica of an earlier release.

`job_leases` and `members` have no organisation and need none of this.

## Runbooks

### No leader, or leadership flapping

Ask any replica for the status (it answers from Postgres, leader or not):

```sh
curl -s http://<replica>:8080/api/dash/v1/alerting/status | jq '{leader, members, postgres}'
```

`leader: null` means no live lease; `members` lists the replicas that heartbeat, and `isLeader`
the holder. `dash_alerting_leader_changes_total` by `reason` shows how terms end. Or look at the
lease and the members in Postgres:

```sql
SELECT holder, fencing, expires_at, expires_at > now() AS live FROM job_leases WHERE job_key = 'alerting/leader';
SELECT instance, name, version, heartbeat, stats FROM members ORDER BY heartbeat DESC;
```

The holder is a `members.instance`. Then find the cause in the replicas' logs:

| Log | Cause | Action |
|---|---|---|
| `alerting_lease_needs_session_connection` | the lease connections go through a transaction-mode pooler | set `alerting.lease.dsn_ref` to a direct or session-mode URL ([requirements](#requirements)) |
| `alerting_lease_unavailable` | Postgres is unreachable from that replica | fix connectivity; nothing leads while no replica reaches Postgres |
| `alerting_renew_withheld`, then `alerting_leadership reason=lost` | the leader's evaluator committed no chunk of ordinary rule ticks and confirmed no idle for 10 s ([leader liveness](../server/alerting-leader.md#liveness-the-evaluators-progress-737)): usually `alerting_load_failed` (its instance load keeps failing or exceeds 10 s), `alerting_commit_failed` (every commit fails), or more due ticks than its queue holds (32 per worker) with nothing committing | read the `alerting_load_failed` or `alerting_commit_failed` error; check Postgres load and locks, and PulsusDB latency. A standby takes over meanwhile |
| `alerting_leadership reason=lost` alone, repeatedly | renewals (2 s statement limit) do not finish in time: Postgres is slow or the process is starved of CPU (long GC pauses) | check Postgres latency and the replica's CPU limits. `ttl` may be raised within its bounds (`ttl` + `poll` + 3 s ≤ 30 s) |
| `alerting_leadership reason=fenced` | a write found the lease taken: the process was paused past `ttl` | as above; harmless once |
| `alerting_query_source_wedged`, `alerting_lease_refused` | PulsusDB calls ignored cancellation; this replica gave up the lease for its lifetime (`members.stats` has `querySourceWedged`) | restart that replica. If every replica is wedged, nothing leads: check PulsusDB and the network to it |
| `alerting_clock_offset` | the replica's clock is more than 1 s from Postgres | fix NTP on the replica and the Postgres hosts; the offset is corrected, not refused |
| `alerting_yield`, then `alerting_leadership reason=yielded` | the leader got no PulsusDB response for 60 s while another replica did | check the network from that replica to PulsusDB (`alerting_probe_failed` names the binding). It yields at most once every 5 min |
| `alerting_yield_skipped reason=no_peer` | the leader is cut off from PulsusDB and no replica has a fresh answer | check PulsusDB itself, or the path from every replica; with one replica, add another |

A single replica restarted after a crash leads again within `ttl` + 1 s; that is not an outage.

### Evaluation falling behind

Symptoms: rules evaluated late, missed ticks, alerts that fire late. `dash_alerting_tick_lag_seconds`
and `dash_alerting_ticks_total{outcome}` show it on the leader; the status's `evaluation` block
gives the organisation's `late` and `missed` of the last two hours and `oldestEvalAgeMs`. Per rule:

```sql
SELECT rule_id, sum(evals) AS evals, sum(late) AS late, sum(missed) AS missed,
       sum(errors) AS errors, max(dur_max_ms) AS slowest_ms
FROM rule_eval_stats WHERE hour >= now() - interval '6 hours'
GROUP BY rule_id ORDER BY missed DESC, late DESC LIMIT 20;
SELECT rule_id, hour, missed_ranges FROM rule_eval_stats
WHERE hour >= now() - interval '6 hours' AND missed > 0;
```

| Finding | Cause | Action |
|---|---|---|
| many rules `late`, `slowest_ms` high | PulsusDB is slow, or the alerting lane has too few slots | check PulsusDB; raise `pulsusdb.alerting_concurrency` ([capacity](#capacity)) |
| `missed_ranges` with `reason: queryRunning` on a few rules | those rules' queries outlive their deadline and ignore cancellation (`alerting_query_abandoned`) | fix the query or PulsusDB; past 4 × 64 abandoned calls the replica abdicates |
| `missed_ranges` with `reason: notRun` across all rules at one time | no leader, or the leader's commits failed (`alerting_commit_failed`) | see the runbook above; check Postgres |
| a rule never evaluates (`last_eval_at` old in `alert_rules`) | `alerting_rule_skipped` (`decode`, `schema_too_new`, `unsupported`, `invalid`, `unknown_binding`) or `alerting_rule_plan_refused` | `max by (reason) (dash_alerting_rules_skipped)` counts them; fix the rule; `schema_too_new` means a replica runs an older binary than the one that saved it |
| `errors` high | queries fail at PulsusDB (`alerting_query_failed` with `kind` and `status`) | check PulsusDB and the tenant binding |
| `errors` on SLO burn rules with `kind` `burn_budget` or `burn_too_large` | a burn read was refused | see [SLO burn buffers](#slo-burn-buffers) |

The [pipeline watchdog](#pipeline-meta-alerts) pages `rule_not_evaluating` to the fallback contact
point once a rule has gone 2 intervals without a completed tick, and `evaluation_stalled` when many
do.

### Nothing is sent

A rule fires but no notification arrives. The status's `outbox`, `delivery` and `contactPoints`
blocks show where it stops; then follow the path from the outbox to the receiver:

```sql
-- 1. Is the outbox consumed? Unconsumed events and the oldest one's age.
SELECT count(*), now() - min(coalesce(visible_at, created_at)) AS oldest
FROM alert_events WHERE consumed_at IS NULL;
-- 2. Is there a default contact point, and which route revision?
SELECT uid, name, integrations FROM contact_points WHERE is_default AND deleted_at IS NULL;
SELECT revision FROM notify_route_state;
-- 3. The rule's group: its next deadline and its receiver.
SELECT rule_id, next_flush_at, cutoff_event_id, receiver FROM notify_groups ORDER BY next_flush_at;
-- 4. What was decided and sent.
SELECT n.window_start, n.reason, n.jobs, jsonb_array_length(n.firing) AS firing, l.closed_at
FROM nflog n JOIN nflog_lineages l ON l.org_id = n.org_id AND l.id = n.lineage_id
ORDER BY n.window_start DESC LIMIT 20;
```

| Finding | Cause | Action |
|---|---|---|
| start-up logged `alerting delivery disabled: no notification is enqueued or sent`; events pile up unconsumed | `alerting.delivery.enabled: false` | configure a KEK and set it to `true`; the backlog is then replayed with its original deadlines |
| events unconsumed while delivery is on | no leader, or the dispatcher fails (`alerting_dispatch_failed stage=ingest`) | see [no leader](#no-leader-or-leadership-flapping); read the logged error |
| no default contact point; `alerting_dispatch_no_receiver` | nothing to send to | make one contact point the default (`isDefault: true`) |
| a group whose `next_flush_at` is in the past and does not move; `dash_alerting_dispatch_deferred_total` grows | the rule's events up to the cutoff are not ingested yet: the dispatcher is behind | check `alerting_dispatch_failed` and the outbox backlog; the group flushes once they are ingested |
| no group for the rule | the rule has `notify: false`, or its firing resolved within the first 10 s (`GroupWait`), or the dispatcher never saw an event | check the rule; an episode born and ended inside `GroupWait` is never sent |
| the group's deadlines pass with no `nflog` row; the rule's instances are `paused` | the rule is paused (`SELECT uid, paused FROM alert_rules`), or was resumed and its first resumed evaluation is not folded yet: nothing is decided until then | resume it (`POST …/rules/{uid}/resume`) if that was not intended; after a resume, check that the rule is evaluated (no leader, evaluation behind) |
| jobs pending with `last_error` `rule paused`; `alerting_delivery_held` | the notification's rule is paused: the worker holds it, rechecking every 30 s (or at its expiry, if sooner) | expected; the resume makes it due at once, or it expires at its `expires_at` |
| `nflog` rows with `jobs` 0 | the decision was `all_resolved` with `sendResolved: false`, or a `reset` | expected |
| no `nflog` row while firing, `dash_alerting_dispatch_skipped_total{reason="no_integration"}` | every integration of the default is disabled | enable one |
| `nflog` rows with jobs, nothing received | the delivery side | see [deliveries expiring](#deliveries-expiring) and [receiver unhealthy](#receiver-unhealthy) |

### A policy edit is not applied

The Routing page keeps saying "v9 is taking effect…", and after 30 s "Alerts still follow v8"; the
API's `routedVersion` stays below `version` after a save, or
`dash_alerting_policy_pending_seconds` keeps growing. The leader applies a save at its next pass
once every outbox event up to the boundary is folded and no group due before it is left.

- `dash_alerting_dispatch_cutover_total{outcome="deferred"}` and
  `dash_alerting_policy_cutover_deferred_total` rising: a group due before the boundary keeps
  failing. Find it in the leader's log (`alerting_dispatch_failed` with `stage=flush` and the
  organisation; `alerting_policy_cutover_deferred`), fix its cause (a database error or timeout,
  usually), and the next pass switches. Notifications keep flowing under the routed version
  meanwhile.
- `outcome="waiting"` rising: the outbox backlog up to the boundary is not yet folded; see
  [evaluation falling behind](#evaluation-falling-behind) and the backlog gauges.
- `outcome="failed"`: the switch transaction itself fails (`stage=cutover`); the log says why.
- `alerting.delivery.enabled: false` on the leader: nothing dispatches, so no saved version is taken
  into use until delivery is on.
- No leader, or a schema-16 leader during a roll: see
  [upgrading to schema 17](#upgrading-to-schema-17).

### A policy switch is frozen

Over 2 000 open alerts a policy switch runs as a **chunked cut** (#635): the organisation's
notifications pause while it runs (its events wait in the outbox, nothing is decided; its
heartbeat still runs), normally for seconds (`bench:policy-cutover`: 100 000 open alerts in under
20 s). The switch is planned first, from one snapshot, into `cut_plan`; the chunks apply the plan.

- `dash_alerting_policy_cut_frozen_seconds` above a minute, or
  `dash_alerting_policy_cutover_chunks_total` not rising, or `dispatch_stalled` firing (a frozen
  organisation stamps no flush progress): a chunk keeps failing. The leader logs
  `alerting_dispatch_failed` with `stage=cutover`; fix the cause (a database error or timeout,
  usually) and the next pass resumes from the last committed chunk.
- The cut is durable: `SELECT cut_target, cut_b, cut_eb, cut_cursor, cut_planned FROM
  dispatch_state WHERE org_id = …` shows it (the target version, its boundary, the last event
  folded before it, the last alert key placed, whether its plan is written whole). A new leader
  replans a cut not yet planned and resumes a planned one at its cursor, with the same boundary
  and plan; never clear it by hand while a leader runs. Each flush reads the row, so the freeze
  holds whatever a leader remembers.
- A previous-release leader (during a roll) cannot write an organisation in a cut (its writes fail
  with P0001 `…in a chunked policy switch`): finish the roll and the upgraded leader completes it.
- Events folded late by the freeze are decided as of their deadlines, so nothing is lost; the
  notifications go out when the cut completes.

### Inhibition

Inhibition rules (#635) are part of the policy. A muted target shows in the delivery log as an
`inhibited` decision row (`notification_deliveries`, attempt 0) naming the rule. Its sources are
read from `inhibit_sources`, which the leader keeps per episode; the daily retention deletes
versions that ended before the oldest deadline still to decide. A database restored from an older
backup or a schema-38 leader that ran in between may leave sources missing: the upgraded leader
backfills them once per organisation (`alerting_inhibit_sources_backfilled` in its log).

### The `GroupWait` contract

A group's first notification waits `GroupWait` (10 s) from the moment its first firing became
visible: the evaluator stamps `alert_events.visible_at = clock_timestamp()` as the last statement
of the tick transaction. Time the transaction spends before the stamp never shortens the wait. A
stall **between the stamp and COMMIT** (for example a paused leader whose COMMIT is delayed)
shortens it by the stall: the alert may then page that much sooner after it became readable. A
schema-12 leader during a rolling upgrade writes no stamp; its events count from the transaction's
start.

### Deliveries expiring

```sql
SELECT status, count(*), min(due_at) FILTER (WHERE done_at IS NULL) AS oldest_due
FROM delivery_jobs GROUP BY status;
SELECT last_error, count(*) FROM delivery_jobs
WHERE status IN ('failed', 'expired') AND done_at >= now() - interval '1 day' GROUP BY 1;
```

| `last_error` or log | Cause | Action |
|---|---|---|
| `not sent within delivery lifetime` | the receiver was failing, or the workers were saturated, for longer than `alerting.delivery.job_lifetime` | fix the receiver; if `oldest_due` grows while receivers are healthy, raise `alerting.delivery.workers` or add replicas |
| `retry-after beyond delivery lifetime` | the receiver asked to wait past the lifetime | the receiver's limit; nothing to tune here |
| repeated `alerting_delivery_claim_expired` | a worker died or stalled mid-job, or its finalise failed (`alerting_delivery_finalise_failed`) | check the replica's restarts and Postgres; each takeover with `marked=true` resends with the same key |
| `alerting_delivery_finalise_slow`, a rising `dash_alerting_delivery_finalise_extended_total` | recording a send's outcome took more than 5 s (a loaded database, lock waits, a slow disk); the worker waits until shortly before its claim ends (`3 × timeout + 8 s` from the claim), so nothing was resent | check Postgres latency and locks; if a finalise passes that deadline too, it fails (`alerting_delivery_finalise_failed`), the claim expires and the notification is resent with the same key |

### Receiver unhealthy

```sql
SELECT contact_point_id, integration_kind, status, error_class, response_code, count(*)
FROM notification_deliveries WHERE at >= now() - interval '1 hour'
GROUP BY 1, 2, 3, 4, 5 ORDER BY 6 DESC;
```

`alerting_delivery_failed` logs the contact point uid, the attempt, the HTTP or SMTP `code`, the
`class` and a fixed error text; the receiver's answer is never logged or stored. A Slack error
token (`channel_not_found`, `invalid_token`, …, else `other`) and an SMTP client's local reason are
part of that fixed text.

| Class or code | Meaning | Retried |
|---|---|---|
| 429 | rate limited; `Retry-After` honoured | yes |
| 408, 425, 5xx | receiver error | yes |
| 3xx | a redirect, never followed (the row's `reason` is `redirect`): point the URL at the final address | no |
| other 4xx | the receiver refused the request: check its URL, authentication and signature settings | no |
| `timeout`, `dns`, `connect_refused`, `connection_reset` | network | yes |
| `tls` | certificate not trusted, or wrong server name: add the CA or set the server name on the integration | no |
| `body_too_large` | the answer exceeded 10 MiB | no |
| `internal` | an egress refusal (the row's `reason` names it: [egress denied](#egress-denied)), a URL that fails the checks at send time, or a fault | no |
| Slack `(channel_not_found)`, `(channel_is_archived)`, `(no_service)`, `(invalid_token)` | the incoming webhook was removed, its channel archived, or it was revoked: create a new one and replace the URL ([Slack](../server/slack.md#answers-and-errors)) | no |
| Teams 401, 403, 404 | the Workflows URL is incomplete, its flow wants signed-in callers, or the flow was deleted: copy the URL again or create a new one, and replace it ([Teams](../server/teams.md#answers-and-errors)) | no |
| incident.io 409 `(conflict)` | a concurrent update of the same alert there | yes |
| incident.io 401, 402, 404 | the token is wrong, the account has no credits left, or the source was deleted ([incident.io](../server/incidentio.md#the-request)) | no |
| Jira 401 | the token expired or was revoked, or the email is another account's: create a new token and replace it. Tickets of groups that still fire are closed later as usual. **The end of a group that ended meanwhile failed for good: its ticket stays open. Close those by hand** | no |
| Jira `(ticket_field:<field>)` | the project requires this field, or does not take it: correct it, or add it under Extra fields ([Jira](../server/jira.md#the-requests)) | no |
| Jira `(ticket_not_closed)` | no transition leads to the resolved status from where the ticket is, or it needs fields, or the account may not move tickets. The ticket is still open | no |
| Jira 409 `(conflict)` | an edit at the same moment | yes |
| push 404, 410 | the browser unsubscribed or the app was removed: the endpoint is recorded gone ([push notifications](#push-notifications)) | no |
| `push subscription gone` (no attempt row) | an earlier 404 or 410 for the same endpoint: nothing was sent; the user must subscribe again | no |
| push 413 | the push service refused the payload size (it is at most 4096 bytes): a misbehaving service | no |
| `smtp_reply` 4xx (421, 450, 451, 452, 454) | the relay is busy, greylisting, or cannot start TLS now | yes |
| `smtp_reply` 5xx (535, 550, 554) | the relay refused the credentials, a recipient or the sender | no |
| `smtp_reply`, `SMTP send stopped (starttls_unavailable)`, `(auth_unavailable)`, `(size_exceeded)`, `(reply_too_large)` | the relay offers no STARTTLS or no usable AUTH mechanism, the message is over its `SIZE`, or it answered more than 4 KiB ([email](../server/email.md#troubleshooting)) | no |

Each contact point's `health` (`healthy`, `degraded`, `failing`, `unknown`), success ratio,
deliveries and failures in the last hour, and pending jobs are in the status's `contactPoints`.
`failing` means its newest attempt in the hour failed (sends are failing now, whatever succeeded
earlier) or fewer than half succeeded; an ongoing redaction policy-read failure counts as a
failing attempt ([details](../server/alerting-status.md#contact-point-health)). A contact point
whose integration fails 3 notifications in a row, or delivers fewer than half of its notifications
in 15 minutes, raises `integration_failing` to the fallback contact point
([pipeline meta-alerts](#pipeline-meta-alerts)).

`failed1h` counts failed tries and messages that did not contact the receiver, and `unsent1h` how many
are such messages: the redaction policy failed or cannot be read, the access token expired just before the
request, or the message expired. A message that waits for an unreadable secret or a failed token request
has no attempt row: it is in neither number until it expires, and one that ends `failed` for it is only in
the last 7 days. The contact point's page also shows the
[last 7 days](../server/contact-points.md#health): the messages sent and failed, the latest failure
and why, and "Last message failed" while the last message to finish failed. The same from the
database:

```sql
SELECT integration_uid, sum(sent) AS sent, sum(failed) AS failed FROM notification_hour_counts
WHERE contact_point_id = '…' AND hour >= now() - interval '7 days' GROUP BY 1;
SELECT integration_uid, last_failed, last_failed_at, last_failed_class, last_failed_status, last_failed_reason
FROM pipeline_integration_health WHERE contact_point_id = '…';
```

A message held for a paused rule until its lifetime ended is no failure: its decision row reads
`rule paused`, and nothing counts it. A message whose rule was resumed, but which no worker sent
before its lifetime ended, still counts as held for the pause. That takes a resume in the last
moments of `alerting.delivery.job_lifetime`, or delivery that stood still from the resume to the
expiry.

**Upgrading to schema 43.** Migration 43 adds `notification_hour_counts`, columns with defaults on
`pipeline_integration_health` and `contact_points`, and replaces the outcome function. It is metadata
only. It gives up after 5 s when a table is locked: run `pulsus-dash migrate` again. A schema-42
replica serves it and its messages are counted. Until 7 days after it, the page reads "Since ‹the
upgrade›" instead of "Last 7 d".

**Upgrading to schema 44.** Migration 44 (#771) adds three functions and replaces the check that keeps a
contact point in use from being deleted. It is metadata only and touches no table. A schema-43 replica
serves it: its deletes pass the same check, but it does not put the newest policy version in use first.
Delete contact points only after every replica runs the new release: a schema-43 leader whose first pass
failed may still switch to an older policy version that names the deleted one, and alerts of the next
seconds could then go unsent.

**Test sends.** `POST /api/dash/v1/alerting/contact-points/{uid}/integrations/{integration}/test`
enqueues a test job and answers by the contact point's timeout
([contact points API](../server/contact-points.md#test-send)). It needs a running delivery worker
(every replica runs one) to send; with the workers saturated it answers `pending` and the job
expires unsent. A `503 test_timeout` means nothing was enqueued in time: Postgres was slow, its
pool exhausted, or the contact point's row locked by another write. With
`alerting.delivery.enabled: false` a test answers `409 delivery_disabled`. The test job's
`expires_at` is set from the server's clock and checked on the workers' and Postgres's, so keep
the clocks NTP-synchronised. Logs: `contact point test` (`contact_point`, `integration`, `job`,
`outcome`, `elapsed_ms`).

### Pipeline meta-alerts

The [pipeline watchdog](../server/alert-watchdog.md) sends these to the organisation's fallback
contact point (the one with `isFallback`, set through the contact points API). Each is also in the
status's `pipeline.alerts`, with what each fallback integration has received (`delivered`).

| `pulsus_meta` | Meaning | Look at |
|---|---|---|
| `rule_not_evaluating` (label `rule_uid`) | the rule has had no completed tick for 2 intervals | [evaluation falling behind](#evaluation-falling-behind); `alerting_rule_skipped`, `alerting_query_abandoned` |
| `evaluation_stalled` (critical) | 10 or more rules lag, half of 4 or more, or there is no leader | [no leader](#no-leader-or-leadership-flapping), [evaluation falling behind](#evaluation-falling-behind) |
| `no_leader` (critical, bootstrap organisation only) | no replica has held the leader lease for more than 30 s | [no leader](#no-leader-or-leadership-flapping); `pipeline.leaderGapMs` |
| `outbox_stalled` | the oldest pending outbox event became visible more than 60 s ago, with a live leader | [nothing is sent](#nothing-is-sent); `alerting_dispatch_failed stage=ingest` |
| `dispatch_stalled` (critical) | the dispatcher has completed no flush pass for 120 s while the outbox drains | `alerting_dispatch_failed stage=flush`; locks on `notify_groups` (`pg_locks`) |
| `integration_failing` (labels `contact_point`, `integration`; annotation `why`) | `consecutive`: 3 failed notifications in a row; `ratio`: fewer than half delivered in 15 min | [receiver unhealthy](#receiver-unhealthy); it resolves after 10 min healthy |
| `rate_limits_inactive` (label `scope` `deployment`; annotations `state`, `nonCapableMembers`) | the organisation configures a rate limit or email digest (or, for the bootstrap organisation, `host_limits` is set) and the limits are `deactivated`, or `pending` for 10 minutes | [rate limits](#rate-limits-and-digests): a replica runs an older release |
| `audit_copy_behind` (label `scope` `org`; annotations `since`, `reason`) | the copy of the audit log has waited for more than an hour and stands still | [when it doesn't arrive](audit-copy.md#when-it-doesnt-arrive) |

**Cadence.** A fallback integration gets one notification at once, then at most one per 5 minutes
while something changes, and a repeat every 4 hours while anything fires. Each carries the full
current state, at most 50 alerts (`commonAnnotations.truncated` counts the rest), and a resolution
with its end. A notification that fails or expires (10 minutes) is followed by one carrying the same
state: nothing is lost, and nothing is sent out of order.

**No fallback.** Without one, or with all its integrations disabled, `pipeline.blocked` is
`no_fallback` or `no_destination` and nothing is sent; the alerts wait and go out once a fallback can
receive them. Choose a fallback that does not share the failure modes of your default contact point
(another channel, another provider). A failing fallback is never reported to itself: that is the
[heartbeat](#the-deployment-heartbeat)'s job.

**Changing the fallback.** The new fallback receives a `first` notification with every active
alert; a notification already queued for the old one may still arrive there.

### The deployment heartbeat

The deployment heartbeat is a dead-man's switch for the whole installation: while alerting works
end to end, an external receiver gets a Watchdog notification at most every 60 s (about every 52 s
with the default poll); when any stage stops, it stops, and the receiver alarms
([heartbeat](../server/alert-heartbeat.md)). Organisations can run their own the same way (a
contact point with `isHeartbeat`); this one is the operator's.

1. Create a check in an external dead-man's-switch service with a **period of 60 s and a grace of
   2 minutes**. Keep its URL (and a bearer token, if it wants one) in a secret.
2. Give **every evaluator replica** the same `alerting.heartbeat.receiver_url_ref` (and
   `receiver_token_ref`): with Helm, `heartbeat.receiverSecret` names a secret with keys `url` and
   `token`, mounted on the evaluator pods ([deploying](deploy.md#the-deployment-heartbeat)). It
   needs `alerting.delivery.enabled` (and so a KEK).
3. Roll. The **alerting leader, and only it**, creates the contact point `dash-deployment-heartbeat`
   in the bootstrap organisation (`Deployment heartbeat`, `managed_by provisioning:heartbeat`, one
   webhook with the URL and bearer token, sealed in the secret store) on its first pass, then
   checks it every 5 minutes. API replicas, standbys and workers never write it; a leader whose
   references differ applies its own once per term. A `PUT` of the point is refused
   (`409 contact_point_managed`). In the app it is marked **Managed**, and its page is read-only
   with **Send test** and **Delete**.

The leader reports the outcome in `pipeline.deploymentHeartbeat` of `GET …/alerting/status`, read
from Postgres by any replica:

| `state` | `reason` | Meaning and action |
|---|---|---|
| `provisioned` | — | the point matches the leader's references |
| `unconfigured` | — | the leader has no references; a point already there keeps beating (`contactPoint` set). Logged once per term: `alerting_deployment_heartbeat_unconfigured` |
| `pending` | `egress` | the webhook refused the URL or token (an `http://` URL without `egress.allow_http`, whitespace in the URL, an unusable token): fix the secret ([whitespace](#upgrading-whitespace-in-receiver-urls)) |
| `pending` | `kek` | the secret store could not seal or read (no KEK, a lost key): [KEK runbook](secrets-kek.md) |
| `pending` | `db` | a Postgres error; retried after 5 s, doubling to 60 s |
| `conflict` | `uid_taken` | another contact point holds the uid `dash-deployment-heartbeat` (a deleted one keeps it reserved): it is never touched. Use that point as the bootstrap organisation's heartbeat instead (`isHeartbeat`), or have the database administrator free the uid |
| `conflict` | `heartbeat_taken` | the bootstrap organisation already has a heartbeat contact point: clear its `isHeartbeat`, or use it instead of the deployment heartbeat |

**Removing it.** Nothing removes the point automatically. Unset the references on every evaluator,
roll, then delete the contact point in the app, or with
`DELETE /api/dash/v1/alerting/contact-points/dash-deployment-heartbeat` (with `If-Match`);
the heartbeat stops within about a minute and the receiver alarms, so pause the check first. A
leader that still has the references restores a deleted point (the same id, new secrets, audited
`contact_point.restore`) on its next pass.

### Heartbeat runbook

The receiver alarmed: no Watchdog notification for more than its grace. Find the stage that stopped:

| Check | Points at |
|---|---|
| `GET …/alerting/status`: `leader` is `null` | no leader: [no leader](#no-leader-or-leadership-flapping). The last notification came about a minute after the leader stopped |
| `pipeline.heartbeat.blocked` is `no_destination` | the heartbeat contact point has no enabled integration |
| `pipeline.heartbeat.blocked` is `stale`, or `dash_alerting_heartbeat_enqueued_total{outcome="stale"}` grows | ticks reach the dispatcher more than 40 s late: the dispatcher's ingest is blocked or slow (`alerting_dispatch_failed stage=ingest`; locks on `heartbeat_state` or `contact_points` in `pg_locks`) |
| `dash_alerting_heartbeat_ticks_total{outcome="failed"}` grows | the leader cannot commit its ticks (`alerting_heartbeat_commit_failed`): Postgres errors or locks on `alert_events` |
| `pipeline.heartbeat.nextSendAt` is in the past and `delivery` pending grows | the workers are not claiming: [nothing is sent](#nothing-is-sent), [deliveries expiring](#deliveries-expiring) |
| `GET …/contact-points/<uid>` health is failing | the receiver refuses: [receiver unhealthy](#receiver-unhealthy); the fallback also gets `integration_failing` |
| only previous-release workers are running (a roll) | they never send a heartbeat: finish the roll |

```sql
-- The schedule and the pending sends (as the organisation, RLS).
SELECT routed_tick_at, sched_at, enqueued_at, jobs, stale_at, blocked, fencing FROM heartbeat_state;
SELECT send_at, expires_at, status, attempt, last_error FROM delivery_jobs
WHERE send_at IS NOT NULL ORDER BY send_at DESC LIMIT 10;
```

After the repair the heartbeat resumes within about 40 s (a tick, the dispatch and the send); work
that went stale during the outage is never sent late.

### Rate limits and digests

Notification rate limits (#633, T16-015) have two parts: a contact point's `delivery.rateLimit`
(set by its users) and `alerting.delivery.host_limits` (yours). Each limit keeps two token logs
per organisation in `notify_rate_buckets`: the **admission** log (`a:…`), which the leader's
dispatcher reads when it decides a notification (a job, or coalesced into the integration's
digest in `notify_digests`), and the **send** log (`s:…`), which every attempt takes a token from
in its mark transaction (held as `waiting for a send token` otherwise). Digests are sent as
ordinary jobs, invisible to older replicas (their `due_at` is `infinity`; the real due time is
`digest_due_at`). Nothing is dropped: a held notification waits in a digest or in the queue, and
ends `expired` only past `job_lifetime` like any job.

**A refused digest.** A receiver that refuses a digest for its content or size gets one short message instead (one more send
token). If a contact point often fails with 413, set its webhook's `maxAlerts` or raise the receiver's limit. The
short form needs 64 KiB for a webhook at most, with a public URL of usual length.

**Activation.** Limits, host limits and email digest mode are enforced only while **every** live
replica advertises the capability `rate_limits_v1` (the members' `capabilities` in the status) and
the last replica without it was last seen more than 115 s ago (the 15 s heartbeat TTL plus the
longest claim, 100 s). The leader activates them at the start of a pass
(`alerting_rate_limits_state`, gauge `dash_alerting_rate_limits_active`). Until then they are
stored but not enforced: the status's `rateLimits.state` is `pending_upgrade`. A replica of an
older release that heartbeats afterwards **deactivates** them in its own heartbeat's transaction
(`deactivated`): from then on notifications are unlimited, digests are flushed without tokens by
the next new leader and sent by new workers (never by the older one), and `rate_limits_inactive`
pages the fallback. Running an older binary while limits are configured is unsupported; see the
rollback below.

```sh
curl -s http://<replica>:8080/api/dash/v1/alerting/status | jq '.rateLimits, [.members[] | {name, version, capabilities}]'
```

**Host limits.** A host is the destination's host name, lowercase and without the port (of
a webhook, Slack or Teams URL, or an email relay's `host`). Each save of a contact point records its
integrations' hosts (`notify_integration_hosts`, at the contact point's version); a notification
whose integration has no current row while `host_limits` is set is coalesced (`host_unknown`,
`alerting_host_unknown` logs the contact point and integration) and its digest job, sent at once,
records the host from the URL before its send. Set the same `host_limits` on every replica: each
dispatcher and worker applies its own map.

**Logs.** `alerting_digest_flushed` (org, contact point, integration, cause, members),
`alerting_digest_told_failed` (warn: org, digest, error; the alert history could not be read in a second, so the digest goes out
whole and can repeat what a later message told, #789),
`alerting_digest_split` (a digest that did not fit whole), `alerting_delivery_sent_again` (also for a digest that was refused for its
content or size and is sent once more in a short form, #806: org, job, new job), `alerting_delivery_order_failed` (warn: org, job, error; what the receiver was
sent since could not be read in 5 s, so the message is looked at again after 30 s), `alerting_delivery_index_missing` (error, at the server's start: index, help;
the [index of that read](#reads-and-follow-up-indexes) is missing), `alerting_delivery_send_held`,
`alerting_host_repaired`, `alerting_host_unknown`, `alerting_rate_limits_state`.

**Prune.** The daily retention run deletes logs not written for 24 hours and digests already sent
(`dispatch state pruned` counts `rate_buckets` and `digests`); an open digest is never pruned.

To see an organisation's pending digests (after binding it as in
[looking at the tables](#looking-at-the-tables)):

```sql
SELECT d.integration_uid, d.cause, d.state, d.members, d.due_at, d.host, j.status, j.last_error
FROM notify_digests d LEFT JOIN delivery_jobs j ON j.org_id = d.org_id AND j.id = d.job_id ORDER BY d.due_at;
SELECT bucket, cardinality(sent_at), updated_at FROM notify_rate_buckets ORDER BY bucket;
```

### After a broad silence

The messages about alerts that come out of a broad [silence](../server/silences.md) wait behind those of new alerts and use at most half of each limit and of each worker's slots
([how](../server/alert-delivery.md#messages-after-a-mute)). That can take long: 2,000 groups at 30 messages a minute take over two hours. New pages aren't held up, and more workers don't help. These messages have gauges of
their own, `dash_alerting_delivery_after_mute_jobs_pending` and `dash_alerting_delivery_after_mute_oldest_due_seconds`; the two without `after_mute` go on showing whether other messages back up. In the database (bind the organisation first, as for the [limits](#rate-limits-and-digests)) they are `SELECT count(*) FROM delivery_jobs WHERE done_at IS NULL AND after_mute`, and those still in a digest `SELECT sum(members) FROM notify_digests WHERE cause = 'after_mute' AND state = 'open'`.

### Webhook client certificates and OAuth2

Webhooks may present a TLS client certificate and obtain OAuth2 access tokens (#602,
[webhook](../server/webhook.md#client-certificates)). Tokens are requested by each replica's
delivery worker through the egress policy (the token URL must be reachable and allowed like a
receiver: add an `egress.allow_hosts` entry or an exception for an internal identity provider),
kept in memory per replica (at most 1,024) and never stored.

**Activation.** Such settings are saved only while the capability `webhook_auth_v1` is active,
on the rate limits' rule: every live replica advertises it (`capabilities` in the status) and the
last replica without it was seen more than 115 s ago. The leader activates it at the start of a
pass (`alerting_capability_state` with `capability` `webhook_auth_v1`). Until then, and at once
when a replica of an earlier release heartbeats, a save answers `contact.webhook.rollout_pending`.

```sh
curl -s http://<replica>:8080/api/dash/v1/alerting/status | jq '[.members[] | {name, version, capabilities}]'
psql "$PULSUS_APP_URL" -c "SELECT cap, state, since, last_noncapable_at FROM capability_activation"
```

**Runbook: token requests failing.** `alerting_delivery_token_failed` logs each failed token
request with `class` `oauth2_token`, the endpoint's `code` and the `reason`; the job keeps
`token_attempts`, `token_status`, `token_class` and `token_reason`, and there is no attempt row.
`invalid_client` and the other RFC 6749 errors are the provider refusing the credentials (the
contact point's owners must fix them); `token_dns`, `token_connect_refused`, `token_timeout` and
`token_unreachable` are the network or the egress policy (check `dash_egress_denied_total` and
`dash_alerting_oauth2_token_requests_total{outcome="refused"}`); `token_tls` is an untrusted
certificate (add the CA to the webhook's `tls.caCertPem`). Retryable failures are retried under
their own budget (the contact point's attempts), and without it while an earlier send's outcome is
unknown, never past `job_lifetime`.

```sql
SELECT status, token_attempts, token_status, token_class, token_reason, not_sent_attempts, receiver_unknown, last_error
FROM delivery_jobs WHERE token_class IS NOT NULL OR not_sent_attempts > 0 ORDER BY created_at DESC LIMIT 20;
```

**Runbook: `not_sent` attempts.** An attempt whose token had less than 10 s left when it would
have been written is closed `not_sent` (`alerting_delivery_not_sent`) and retried with a new token;
it never uses up an attempt. A steady rate means tokens live too short for the send path (under
about a minute), or a stalled database between the token and the send.

**Client certificates** are checked when saved; an expired one later fails the handshake (class
`tls`). Each send makes a full TLS handshake (no connection reuse), so expect one handshake per
attempt to such receivers.

**Rollback.** A replica of an earlier release never claims, locks, updates or fails the delivery
jobs of these webhooks: row-level security on `needs_webhook_auth` and `pulsus.caps` skips them in
its claim and its writes, without an error. It can still enqueue them (verified by
`TestRollbackHeartbeatEnqueue`): an earlier release's leader keeps ingesting and consuming events,
and its heartbeat schedule for a heartbeat contact point using OAuth2 or a client certificate is
inserted (flagged by the insert trigger) and committed with the rest of its ingest. Such jobs, and
every other job of these webhooks, wait for an upgraded worker or expire after `job_lifetime`
(a heartbeat job after its own short lifetime, so the heartbeat receiver alarms if no upgraded
worker runs). New saves of such settings are refused while an earlier release's replica is live.
Upgrade again, or remove the client certificates and OAuth2 from the affected contact points
before rolling back for longer than `job_lifetime`.

### Egress denied

A refusal is a failed attempt with class `internal` and error `send failed: egress policy refused
the receiver` (or, for a redirect, class `http_status` with the 3xx code). The attempt row's
`reason` names the rule that refused, the worker logs one `alerting_delivery_refused` line per
refused attempt, and the contact point's `GET` shows the newest one as `health.reason`
([contact points API](../server/contact-points.md#health)). The reason is a fixed token: the URL,
its host and the address it resolved to are never logged or stored, so match the reason against
the receiver's URL yourself.

```text
{"level":"WARN","msg":"alerting_delivery_refused","org":"…","contact_point":"sre-pager",
 "integration":"hook","job":"…","attempt":1,"reason":"denied_cidr"}
```

```sql
-- The refused attempts of the last day, by contact point and reason (as the organisation, RLS).
SELECT p.uid, d.integration_idx, d.reason, count(*), max(d.at)
FROM notification_deliveries d JOIN contact_points p ON p.org_id = d.org_id AND p.id = d.contact_point_id
WHERE d.at > now() - interval '1 day'
  AND d.reason IN ('mode', 'scheme', 'host', 'denied_cidr', 'cluster_cidr', 'redirect')
GROUP BY 1, 2, 3 ORDER BY 5 DESC;
```

`dash_egress_denied_total{reason}` on the admin listener counts the same refusals per replica.

| Reason | Cause | Fix |
|---|---|---|
| `mode` | `egress.mode: deny` | change the mode |
| `scheme` | an `http://` URL without `egress.allow_http`, for example one saved before the key was turned off | use `https`, or set `egress.allow_http: true`. That key does not help a webhook with OAuth2 or a Microsoft Teams URL: they are always `https` |
| `host` | mode `allowlist` and the host is not in `egress.allow_hosts` | add it |
| `denied_cidr` | the host resolves to an address in the fixed deny list (private, loopback, link-local, CGNAT, multicast, unique-local) and no exception of that organisation covers it | for a legitimate private receiver, add an `egress.exceptions` entry for that organisation; link-local (the metadata service) and multicast can never be opened. If the host should be public, check its DNS answer from the server's network |
| `cluster_cidr` | the host resolves to an address in `alerting.delivery.egress.cluster_cidrs` | the receiver is inside the cluster and can never be reached: put it outside, or behind a public address |
| `redirect` | the receiver answered 3xx; redirects are never followed | point the URL at the final address |

A refusal is permanent: the job ends `failed` at its first attempt, with no retry. After the fix, **Send test** on the contact point's page
(`POST …/integrations/{integration}/test`) confirms it; the health reason clears with
the next delivery.

**What your users see.** A refused test send answers class `internal` with a `reason` (#767):
`egress_mode`, `egress_scheme`, `egress_host`, or `egress_address` for both `denied_cidr` and
`cluster_cidr`. The health reason and the attempts history read `denied_cidr` for both. No answer
names the destination, an address, a range or which of the two address rules refused it, so a
tenant cannot tell your cluster's ranges from the other blocked private ranges: only the log line, the
rows and the metric do. Cluster ranges outside the fixed deny list (public addresses, or
`198.18.0.0/15`) are different: a refusal there can only mean the cluster, whatever the reason says.
In the app a refused test says what was blocked and, where an operator can help, names the setting.

A webhook refused at its **OAuth2 token URL** has no attempt row and no health reason; the job keeps
it in `token_reason`, and `alerting_delivery_token_failed` logs it with class `internal`.

#### Allowing a blocked address

A user reports that a test to `https://hooks.example.test/alerts` is blocked (`egress_address`), and
the receiver is a legitimate one on your private network:

1. Find the organisation and the rule: the worker's `alerting_delivery_refused` line has `org`,
   `contact_point` and `reason` (`alerting_delivery_token_failed` for a token URL). With
   `cluster_cidr` stop here: a cluster address can never be allowed.
2. Resolve the host from the server's network (`getent hosts hooks.example.test`), say to
   `10.20.4.17`.
3. Add the smallest range that covers it, for that organisation only, on **every** replica:

   ```yaml
   egress:
     exceptions:
       - org: 0190a5c0-0000-7000-8000-000000000001
         cidr: 10.20.4.17/32
   ```

   or `PULSUS_DASH_EGRESS_EXCEPTIONS=0190a5c0-0000-7000-8000-000000000001=10.20.4.17/32`. If the
   address can change, use the receiver's subnet: a host that moves out of the range is refused again.
4. Run `pulsus-dash config check`, then restart the replicas (the keys are read at start-up).
5. Ask the user to send the test again.

An exception opens the range to every contact point of that organisation, on any port, so anyone who
may edit its contact points can send requests there. Keep it narrow. Link-local addresses (the cloud
metadata service) and cluster ranges cannot be excepted. For `egress_host`, add the host to
`egress.allow_hosts` instead; an allowed host on a private address needs both.

### KEK missing or lost

| Symptom | Cause | Action |
|---|---|---|
| start-up exits 2 with `config: kek.provider: is required when alerting.delivery.enabled is true …` | no `kek` block while delivery is enabled (#617) | configure the KEK on every replica ([KEK runbook](secrets-kek.md)), or set `alerting.delivery.enabled: false` where no notification is wanted |
| start-up exits 2 with `config: kek.key_ref: …` | the file is missing, unreadable or not 32 base64 bytes | fix the mount |
| `secret not usable` warnings with `ErrKEKUnavailable`, on one replica only | that replica has a different primary or lacks an extra key | compare the `kek primary=` lines; give every replica the same keys |
| `secret not usable` on every replica after a key change | the key that wrapped the data keys is gone | restore it as an extra key; if it is truly lost, no notification is sent until you finish [losing the KEK](secrets-kek.md#losing-the-kek), which also replaces the server-made keys |

### Redaction failures

Redaction fails closed; the cause decides what happens to the job
([redaction policy](../server/redaction.md#failures)):

| Symptom | Cause | Action |
|---|---|---|
| jobs end `failed` with `redaction policy failed`; `alerting_delivery_failed class=redaction`; `redaction_policy_unusable` with the organisation and version; a `failed` row with `error_class` `redaction` | the organisation's stored policy cannot be used (a document from a newer server, or edited by hand), or `Apply` failed | `GET /api/dash/v1/redaction-policy` shows the stored document and its version; `PUT` a valid one with `If-Match` set to that version. Failed jobs are not retried; later notifications render under the new policy |
| jobs stay pending with `redaction policy unavailable`; `alerting_delivery_deferred class=redaction_unavailable`; one `retrying` row per job with `error_class` `redaction_unavailable` | the policy's version read failed (Postgres trouble) | fix Postgres; the jobs are retried with the backoff and delivered once the read succeeds (their row then says `redaction policy recovered`), or expire at the end of their lifetime |

`pulsus_redaction_policy_failures_total{stage}` (`read`, `compile`, `apply`) counts both. To see
the rows of a contact point:

```sql
SELECT at, job_id, status, error_class, error FROM notification_deliveries
WHERE contact_point_id = '<id>' AND error_class IN ('redaction', 'redaction_unavailable') ORDER BY at DESC LIMIT 20;
```

### Template library

The template library (#628, [templates](../server/templates.md#the-template-library)) holds an
organisation's named Go template sources that contact point overrides call. Its limits are fixed:
100 entries, 65 536 bytes each and 512 KiB per organisation; a write past them is refused at save
(`template.limit.count`, `template.limit.size`). Each replica caches the compiled libraries it
renders with, at most 512 libraries or 32 MiB of their source; a save is a new version and a new
cache key, so nothing needs flushing.

| Symptom | Cause | Action |
|---|---|---|
| a library write answers 409 `template_in_use` with `hint.refs` | a saved contact point override or another entry calls what the write would remove or collide with | change or remove the referrers listed (contact point uids, entry names) first, then write again |
| `alerting_template_library_unusable` with the organisation and a code; overrides that call library templates send the default with `template_fallback` `exec` | the organisation's stored entries do not compile together: written by a newer or older release, or edited in the database by hand | `GET /api/dash/v1/alerting/notification-templates` lists them; save a valid body over the offending entry (`PUT` with its ETag), or delete it once nothing calls it |
| notifications fall back with `template_fallback` `exec` during a roll | a replica of the previous release (schema 31) rendered the job: it never reads the library, so every library call there is a missing template | finish the roll; jobs whose body was already stored are sent as stored |
| `alerting_delivery_load_raced` with a job and contact point | the contact point was saved twice between the job's secrets read and its render, so the claim was released with no attempt counted | none: the job is claimed again and rendered from the new settings; repeated lines for one contact point mean it is saved in a tight loop |

Library writes are audited `notification_template.create`, `.update` and `.delete`:

```sql
SELECT at, action, resource_id, request_id FROM audit_events
WHERE resource_kind = 'notification_template' ORDER BY at DESC LIMIT 50;
```

### Incident grouping

The [grouper](../server/incidents.md) runs on the leader after the evaluator, delivery enabled or
not. With the evaluator's frontier (#694) it folds a transition event in the pass that commits it;
a rule tick still running holds it for at most 30 s, and right after a takeover it waits for the
lateness bound L (2 minutes). `dash_alerting_incident_grouper_lag_seconds` (the oldest event it has
not read yet) is 0 or a few seconds while healthy and grows only when no leader runs or a visit keeps
failing.

- **Lag growing.** Check that a leader exists ([no leader](#no-leader-or-leadership-flapping)) and
  look for `alerting_incident_grouper_failed` (`stage`, `org`, `batch`, `error`): a visit that
  rolls back is retried every pass; `dash_alerting_incident_grouper_failed_total{reason="tx"}`
  counts them. A visit that times out (its 2 s deadline, or a statement timeout) halves its
  organisation's batch (down to 16 events; three commits in a row double it again). A fenced visit
  (a takeover) is not a failure.
- **Overruns.** `alerting_incident_grouper_overrun` (`org`, `waited`, `batch`) and
  `{reason="overrun"}`: a visit did not return within 2.1 s, so the pass left it behind; that
  organisation is skipped (counted again each pass) until it returns, and it commits nothing late.
  The leader keeps its lease meanwhile (the grouper's time never counts against it). Many open
  incidents in one organisation make every visit slow (the visit loads them all): check
  `SELECT count(*) FROM incidents WHERE status = 'open'` per organisation.
- **Decode failures.** `alerting_incident_grouper_decode` and `{reason="decode"}` name an outbox
  event whose body could not be read; it is skipped, the cursor passes it, and grouping goes on.
- **The outbox prune.** The daily prune keeps every consumed transition event the grouper has not
  read. If one is older than 14 days (the 7-day keep plus 7 days), the prune logs
  `alerting_incident_grouper_pruned` at error, marks the grouper failed (`failed_at` in
  `incident_grouper_state`) and deletes past the cursor. While it is marked, the backtest shows no
  incident history.
- **A previous release's prune.** A schema-28 leader running for more than 6 days may prune events
  the grouper never read. The grouper notices on its next visit (the same log line, from the
  grouper) and recovers the same way.
- **Recovery.** The grouper's next visit recovers by itself (`alerting_incident_grouper_recovered`,
  warn): open incidents end at `failed_at`, every alert still firing starts a new incident at its
  current episode, nothing older is replayed, and `gap_until` is set to the recovery time. The
  backtest then answers `available: false` for windows starting before `gap_until` and normally
  after it. Nothing needs doing; find out why the grouper stopped (no leader for days, a visit
  failing every pass).
- **Origins and merges (#693, #706).** [RCA stage 1](../server/rca-stage1.md) runs on the leader
  for every new incident, on new evidence and on a 30 s sweep of the open ones, and writes origin
  results; no topology or graph is wired yet (#720), so origins and merges are by the same entity's
  current episode. Each result is stamped at its first read and folded about one evaluator pass
  later; the folded ones are deleted, so `incident_origin_results` stays small. A result outside its
  bounds is deleted with `alerting_incident_grouper_decode` (`origin_result`) and
  `{reason="decode"}`; one whose origin episode ended before the fold is deleted as obsolete
  (`dash_alerting_incident_origin_obsolete_total`; a few are normal when alerts flap). A merge
  resolves the merged incident (`merged_into` names its survivor), pages nobody and never re-places
  a group. A recovery deletes every result and every run record.
- **Stage 1 runs.** `dash_rca_stage1_runs_total{outcome}`: `unchanged` dominates while nothing
  changes; `written` and `cleared` follow new incidents and ended episodes. Look into a sustained
  rate of `timeout` (the database is slow or a run record is locked; `rca_stage1_failed` names the
  incident), `error` (`rca_stage1_failed` with the error), `ambiguous` (a commit whose answer was
  lost; the next run reconciles it) or `dash_rca_stage1_dropped_total` (more than 4 096 incidents
  queued; the sweep queues them again). A steady rise of `dash_rca_stage1_sweep_cut_total` means the
  sweep's reads are slow (look at the database); the leader pass is not held. `fenced` and `stale` are expected around a takeover and
  busy incidents. Nothing needs restarting: every incident is run again by the next touch or sweep.
  Scheduling lag (PRF-013) is
  `histogram_quantile(0.99, sum by (le) (rate(dash_job_lag_seconds_bucket{job="rca1"}[5m])))`;
  healthy is well under 1 s. A sustained p99 above 1 s means the queue is backed up: look at
  `dash_rca_stage1_duration_seconds`, the number of open incidents the sweep queues (up to 200 per
  organisation every 30 s) and the database. A suggested alert is p99 above 1 s for 10 minutes. The
  histogram counts a job only when its run starts, so a stalled queue is invisible in it (as are
  jobs dropped by a full queue, `dash_rca_stage1_dropped_total`, and the wait behind a sweep's
  burst until those runs start): a stage-1 run rate of zero while incidents open is the signal.
- **Topology unavailable.** Once a topology is wired,
  `dash_alerting_incident_topology_unavailable_total` counts the visits whose organisation graph
  failed, with `alerting_incident_topology_unavailable` (warn: `org`, `error`): those visits score
  hops as the same entity only and commit; nothing needs doing on the grouper's side.

To look at it, as in [looking at the tables](#looking-at-the-tables):

```sql
SELECT after_id, watermark, frontier, failed_at, gap_until, updated_at FROM incident_grouper_state;
SELECT i.number, r.unit, r.degraded, r.engine_version, r.fencing, r.ran_at FROM incident_origin_runs r
  JOIN incidents i ON i.org_id = r.org_id AND i.id = r.incident_id ORDER BY r.ran_at DESC LIMIT 20;
SELECT count(*) FROM incident_grouper_pending;
SELECT number, status, severity, opened_at, resolved_at FROM incidents ORDER BY number DESC LIMIT 20;
SELECT number, status, merged_into, origin_unit, origin_at FROM incidents WHERE origin_unit IS NOT NULL
  ORDER BY number DESC LIMIT 20;
SELECT count(*), min(created_at), count(*) FILTER (WHERE at IS NULL) AS unstamped FROM incident_origin_results;
```

### Incident acks and resolves

Since #695 incidents are acknowledged, unacknowledged and resolved through the
[incident API](../server/incidents.md#the-incident-api) from any replica; each write is one short
transaction with an audit event (`incident.ack`, `incident.unack`, `incident.resolve`) and an info
log `incident write` (`op`, `incident`, `request_id`). The live feed's incident subscriptions get
the change within a second.

- **A resolve answers 503 `query_timeout`.** It waits at most 1 s for the grouper's visit in flight
  (the state row); a longer visit (a large backlog, a slow disk) refuses it and writes nothing.
  Retry; if it keeps happening, look at the grouper's lag and visit failures
  ([incident grouping](#incident-grouping)).
- **A resolved incident stays resolved.** A human resolve (`incidents.resolved_by` set) is never
  re-entered: the database's resolve guard keeps its status, its resolve time and its members as
  the resolve left them, whoever writes. An alert of it that fires again starts or joins another
  incident.
- **The roll (schema 33 leader on schema 34).** A previous release's grouper does not know the
  human resolve: it may "reopen" such an incident within 15 minutes of the resolve. The guard drops
  every write of that reopen to the incident and its members, so the incident stays resolved. The
  residual: in that same visit the previous release may map the alert's instance
  (`alert_instances.incident_id`) to the resolved incident and believe the alert joined it, and it
  may try to join another alert to it (the guard skips the insert). Such an alert is in no incident
  until its next onset; it still notifies by its rule (an `@incident` route places it in its rule's
  fallback group). And a previous release's reopen of a grouper-resolved, acked incident keeps the
  ack. Both end when the roll ends.
- **The roll (schema 34 leader on schema 35, #693).** A previous release's grouper does not know
  merges: it may "reopen" a merged incident when one of its alerts fires again within 15 minutes.
  The guard (extended by migration 35) keeps the merged incident resolved and merged and its
  members as the merge left them, and keeps its ack (the previous release's reopen and ack
  clearing do not clear it); the residual is as above (the alert is in no incident until its
  next onset). It never reads `incident_origin_results`: results written meanwhile wait for this
  release's grouper.

```sql
SELECT number, status, acked_at, acked_by, unacked_at, resolved_at, resolved_by FROM incidents
  ORDER BY number DESC LIMIT 20;
SELECT at, action, resource_id, diff FROM audit_events WHERE resource_kind = 'incident' ORDER BY at DESC LIMIT 20;
```

### Incident routing

A policy node with `groupBy: ["@incident"]` pages once per incident and receiver (#694,
[routing by incident](../server/alert-routing.md#routing-by-incident)); routes added to a policy
through the API get it by default. The dispatcher's ingest of an organisation with such a node waits
for the grouper, at most 150 s.

- **Pages late.** `dash_alerting_incident_route_hold_seconds` is how long each wait lasted:
  normally under a second; up to 30 s while a rule's query runs long; up to 2 minutes after a
  takeover. Longer means the grouper is behind: see [incident grouping](#incident-grouping).
- **Pages per rule instead of per incident.** `dash_alerting_incident_route_fallback_total` counts
  the episodes placed in their rule's fallback group (`r1|<ref>|@rule=<rule id>`).
  `reason="hold_expired"` is a **stall signal**: the grouper did not group an alert within 150 s,
  so it paged on its own; look at the grouper's lag and failures. `reason="no_incident"` is normal
  for NoData and Error alerts (never grouped) and for deleted rules. Once the grouper catches up,
  the incident adopts the earliest fallback group at each receiver, so later alerts of that
  incident join it (no second page).
- **The roll.** A schema-32 leader cannot load a policy with `@incident`: it routes nothing for
  that organisation (its flushes fail with the policy unreadable) until a schema-33 replica leads.
  Save `@incident` trees, or add routes, only once every replica runs schema 33.

```sql
SELECT incident_id, ref, group_key, created_at FROM incident_routes ORDER BY created_at DESC LIMIT 20;
SELECT rule_id, starts_at, ref, group_key FROM incident_route_fallbacks ORDER BY created_at DESC LIMIT 20;
```

### Owner-of-origin routing

A policy node with `ownerOfOrigin: true` (#703 part 1,
[routing](../server/alert-routing.md#routing-to-the-owner-of-the-origin)) pages the owner of the
incident's origin entity. Until #723 wires the ownership seam in `serve`, such groups page their
route's receiver (`dash_alerting_owner_receiver_total{source="route"}`).

- **Ownership unavailable.** `dash_alerting_owner_view_unavailable_total` counts passes that could
  not read the ownership view: `error`, `timeout` (250 ms), `busy` (the previous call has not
  returned). Each such deadline keeps the receiver it paged last (`source="kept"`), or uses the
  route's receiver before the first page. A steady rate means the ownership source is slow or
  failing; pages still go out.
- **An owner change** pages the new owner with `first` and refuses the old owner's queued work
  (`dash_alerting_delivery_superseded_total`): such jobs end `expired` with `last_error`
  `superseded: receiver changed`, with no health outcome for the contact point.
- **The roll.** Owner work (gated rows) waits for a schema-37 worker: a schema-36 worker never
  claims it. Roll every replica within the delivery lifetime (`alerting.delivery.job_lifetime`,
  24 h): a gated job still unclaimed at `gate_expires_at` (its enqueue + lifetime, the roll's time
  included) ends `expired`, unsent. A schema-36 leader cannot load a tree with `ownerOfOrigin` and
  routes nothing for that organisation: save such trees once every replica runs schema 37.

```sql
SELECT id, contact_point_id, gate_due_at, gate_expires_at, last_error FROM delivery_jobs
WHERE done_at IS NULL AND gate_due_at IS NOT NULL ORDER BY gate_due_at LIMIT 20;
SELECT id, receiver, closed_at, superseded_at FROM nflog_lineages WHERE superseded_at IS NOT NULL
ORDER BY superseded_at DESC LIMIT 20;
```

### Retention

An organisation's alert history is kept 13 months unless it chooses 3, 6, 25 or 37
([retention classes](../server/retention.md)). Change it with
`PUT /api/dash/v1/retention/alert_history` and `{"class": 6}`, and read every domain with
`GET /api/dash/v1/retention` (permission `retention.write`). Evaluation health (`eval_health`,
the hourly rule evaluation stats behind the alerting status) is kept 30 days unless the
organisation chooses 90: `PUT /api/dash/v1/retention/eval_health` and `{"class": 90}`. A rolling
upgrade from a release that has the retention classes (#641) may change it mid-roll: that
release's alerting status counts every class, so both releases answer the same evaluation, error,
late and missed counts. Do not choose 90 days while a release older than #641 still serves.

- **It works mid-roll.** From the change's commit every replica hides the rows older than the new
  retention, including a replica of the previous release, which reads the policy floor through
  row-level security. Its class-13 writes are moved by the next converge run.
- **Shorter (13 → 6).** Older rows are hidden at once. The daily converge job deletes them and
  moves the rest to the new class.
- **Longer (6 → 25).** Rows already expired under 6 months stay hidden; they may already be
  dropped. History grows from then on.
- **Converging.** `GET` shows `converging: true` until every row of the earlier class is moved or
  purged; the audit log then has `retention_policy.converge` with the counts. The job runs on every
  replica after the daily maintenance, at most 30 minutes, fairly across organisations and tables.
- **A change answers 503.** The change creates the new class's partitions in its own transaction
  with a 5 s lock timeout; under heavy writes it can time out. Retry.

**Held leaves.** The maintenance keeps (holds) an expired leaf while an organisation of another
class still needs rows in it that the converge job has not moved yet. `dash_retention_held_leaves`
counts them; `dash_retention_busy_leaves` counts expired leaves that could not be locked within 5 s
(normal under load, retried on the next run). A held leaf costs only disk: its rows are already
hidden. When leaves stay held while a change has been converging for more than 7 days
(`dash_retention_pending_age_seconds`), the maintenance logs `retention_drop_held`. Look for:

1. `retention_converge_failed` records: fix the cause (often Postgres trouble), the next run
   retries.
2. A delivery job that never finishes: its rows are not moved while it is live
   (`delivery_jobs` with `done_at IS NULL` and an old `created_at`). It expires on its lifetime.
3. The progress of the change, as `pulsus_app`:

```sql
BEGIN;
SELECT set_config('pulsus.org_id', '<org uuid>', true);
SELECT domain, rclass, changed_at, converged_at, purged_rows, moved_rows FROM retention_policies;
SELECT domain, tbl, last_worked_at, clean, changed_at FROM retention_progress;
COMMIT;
```

### Replay refused

`GET …/alerting/state-at` ([state at a past time](../server/alert-history-api.md#state-at-a-past-time))
answers `422` rather than a state it cannot prove. Each read logs `alert state-at` with `t`,
`rules`, `window_rows`, `records`, `outcome` and `duration_ms`.

| Answer | Cause | Action |
|---|---|---|
| `outOfRetention` | `t − 48 h` is before the alert history or evaluation health floor | ask for a later time (`hint.oldest`); evaluation health is kept 30 days unless the organisation chooses 90, and replay reaches no further back |
| `incomplete` `beforeCoverage` | the first 48 h after the upgrade, or a new organisation | wait: replay answers from 48 h after this release first evaluated |
| `incomplete` `evaluatorGap` | no leader evaluated for over 21 h in the window (an outage, or the previous release leading during a long roll or rollback) | none: that window stays refused |
| `incomplete` `ruleGap` | a named rule was not evaluated for over 21 h (deleted and restored, a rule that errors before its stats are written, or an interval over about 21 h) | leave the rule out with `rule=` |
| `incomplete` `olderRelease` | an instance's state at `t` was written by the previous release | none: each instance is written again within a day of the upgrade |
| `tooBroad` | the readable rules have over 1 000 000 rows in the window | name fewer rules |
| `503 query_timeout` | a statement ran past 10 s | check the follow-up indexes (below) and `alert_transition_carries_rule` |

To see an organisation's replay coverage (bound as in [looking at the tables](#looking-at-the-tables)):

```sql
SELECT since FROM alert_replay_coverage;
SELECT hour FROM alert_replay_hours WHERE hour > now() - interval '48 hours' ORDER BY hour;
```

### Alert history reads failing

The state and history routes ([alert state and history API](../server/alert-history-api.md))
answer `503` with a `hint.reason` and log `alert history unavailable` with it; the board overlay
read logs `board overlays unavailable` and answers `redaction_policy_failed`, `query_timeout` or
`store_unavailable` alike. While it fails, boards hide their alert badges and lists and say
**Alerts could not be loaded.** (they fail closed); each open board polls it every 15 s, one
request per board, with a 5 s statement timeout. The query pages' overlay read
(`GET /api/dash/v1/alerting/explore/overlays`, #647) logs `explore overlays unavailable` with the
same reasons; while it fails, the page hides every alert band, line and badge and shows the
**Alerts unavailable** chip. It is polled every 15 s by each PromQL or LogQL page showing a line chart of a
query, and each read scans every live rule head of the organisation (about 40 ms at the 2,000-rule
capacity, about 100 ms when all 2,000 rules match; no index or migration of its own). A
`query_timeout` there with few matches points at a busy Postgres:

| `hint.reason` | Cause | Action |
|---|---|---|
| `secret_store_unconfigured` | no KEK, or the organisation's instance key (`orgs/<org>/alerting.instance-key`) cannot be opened | configure the KEK as for delivery ([KEK runbook](secrets-kek.md)); a lost KEK loses the key too: `secrets recover --replace-server-keys` ([losing the KEK](secrets-kek.md#losing-the-kek)) lets the server make a new one, and new ids and cursors start then |
| `redaction_policy_failed` | the organisation's redaction policy is unusable | as for [redaction failures](#redaction-failures): `PUT` a valid policy |
| `query_timeout` | a statement ran past 5 s | check that the follow-up indexes are built and valid (below); look for a very large window or a busy Postgres |
| `store_unavailable` | Postgres trouble | fix Postgres; the reads are retried by the client |

<a id="reads-and-follow-up-indexes"></a>**Follow-up indexes.** `pulsus-dash migrate` builds these indexes after the migrations, concurrently
(writers wait for a lock on the parent table, about 1.5 s at most): `alert_instances_active` (the default
instance list), `alert_transitions_rule` (a rule's history) and `alert_transitions_open` (the alert
history page, #792), the last two built on each monthly leaf and attached, and in the same way
`notification_deliveries_group` (which alerts are new to a [ticket](../server/tickets.md#news), #851); and `delivery_jobs_digests` (what a
receiver was sent in digests, read [before each send](../server/alert-delivery.md#nothing-older-than-what-was-sent)). A run that
was interrupted leaves an `INVALID` index; the next `migrate` drops and builds it again, and
`migrate` fails until every one is valid. Until they are built the routes are correct, only
slower. To check:

```sql
SELECT c.relname, i.indisvalid FROM pg_index i JOIN pg_class c ON c.oid = i.indexrelid
WHERE c.relname IN ('alert_instances_active', 'alert_transitions_rule', 'alert_transitions_r13_rule', 'alert_transitions_open',
  'notification_deliveries_group', 'delivery_jobs_digests');
```

`notification_deliveries_group` and `delivery_jobs_digests` belong to no migration, so the schema version doesn't change with them: **run
`migrate` with the new binary also when the schema is up to date**. Until the first is built, a ticket contact point that
has sent several million messages can get a comment at every repeat, with `alerting_new_lookup_failed` in the log; without the second each send reads all of the organisation's kept jobs.
A server that starts without `delivery_jobs_digests`, or with one whose build broke off, logs the error `alerting_delivery_index_missing`. Alerts still go out, each slower: by 0.1 s with 100,000 kept
messages and 0.5 s with 400,000. **On a very large table, or one on a slow disk, the read can take more than its 5 s: then no message is sent at all**, pages too. Each is put off by 30 s again and again (`newer messages could not be read`,
`alerting_delivery_order_failed`) until it expires. Run `migrate`; the server needs no restart.
Measured on PostgreSQL 15 and 16, in memory, with one attempt recorded every 20 ms meanwhile: 3 million attempts
took 4 to 9 s to build and 8 million 11 s, the longest of these inserts 6 to 12 ms. It takes about 100 MB for each million
attempts, and recording an attempt takes about 10 µs longer. 
**A long transaction that has written to `notification_deliveries` or `alert_transitions` keeps `migrate` waiting.** It tries
for its lock for 1.5 s every 3.5 s, so what the others write there, the results of sent messages included, waits for about
1.5 s at most. After 5 minutes for one index it fails with `gave up after 5m0s of tries`. Nothing is broken then: find the transaction
(`SELECT pid, xact_start, query FROM pg_stat_activity ORDER BY xact_start`), let it end and run `migrate` again.

**The History page** (`GET /api/dash/v1/alerting/events`, #792) is read every 5 s by each open tab
whose range ends now, mostly answered `304`. It says **Alerting has not run since …** when every
rule that should run is overdue: look at the alerting status first, as nothing new can appear there. **1 rule is overdue for a check** means
that the others run: look at that rule's own page and the evaluator's log. During a rolling upgrade a replica of the previous
release answers `404` to it, and the page shows **Retry**.

**The page of one alert** reads the event and its messages every 5 s while the alert runs, and its series
from PulsusDB every 30 s, in the interactive class, as the rule preview does. The messages count as read for
10 minutes after the end. During a rolling upgrade a replica of the previous release answers `404`, and the
page says that the alert doesn't exist, with **Retry**. It also ignores `event`, which the page notices and says
that the notifications could not be read, and `since`: it acknowledges what runs now. All three end with the
upgrade.

**Masking is display-only.** The history routes mask labels, annotations, titles, contact point
names and attempt reasons with the organisation's redaction policy before showing them. A user who
can read a rule can still infer a masked value (from the row order, or by trying values against
the label filter); grant `alert.rule.read` accordingly.

## The live alert feed

Every replica serves the [live alert feed](../server/alert-feed.md), a WebSocket at
`/api/dash/v1/alerting/feed`, and runs its hub.

- **Proxies.** The reverse proxy or ingress must pass the HTTP/1.1 `Upgrade` and `Connection`
  headers on that path (nginx: `proxy_http_version 1.1`, `proxy_set_header Upgrade
  $http_upgrade`, `proxy_set_header Connection "upgrade"`) and keep idle sockets at least 60 s
  (clients ping every 25 s). The feed is same-origin only: the proxy must keep the browser's
  `Origin` and pass the original `Host`, or every upgrade is `403 feed.origin`.
- **Connections.** Each replica holds one more lease connection, LISTENing on `dash_alert_feed`
  and `dash_alerting_rules` (the lease pool's maximum is 6); like the others it must reach
  Postgres directly or through a session-mode pooler.
- **Limits.** 1 000 sockets per replica (then `503 feed.full`), 16 subscriptions per socket, 4
  snapshots at once, 32 MiB queued per socket (then close 4001). A 100 000-instance snapshot
  streams in frames of 500 rows.
- **Writes.** Every instance write NOTIFYs (about 90 bytes per changed row, a trigger); a 5 000-row
  leader chunk stays well within its 2 s fenced budget. Acks serialise per organisation on one row
  (milliseconds each). The ack log keeps 7 days, pruned in the daily maintenance run.
- **Metrics.** [The alert feed](#the-alert-feed) above; a rising
  `dash_alert_feed_resyncs_total{reason="listen"}` means the LISTEN connection drops (look at the
  pooler), `{reason="pruned"}` clients reconnecting after more than 7 days.

## Permissions

There is nothing to configure but the [role of each user](sign-in.md#roles). Every alert rule, history, board overlay and query page overlay route
checks the permissions of T16-036 and product 07 Table 4.4 (who may read, write, link and detach a
rule) at one seam, by the user's role ([Authorization](../server/authorization.md)). While sign-in is off everybody is an
administrator: nothing is refused and no row is hidden. An authoriser failure answers `503 unavailable`, never an allow. The panel list's **Detach** uses `DELETE …/rules/{uid}/links/{board}/{panel}`
(`alert_rule.detach` in the audit log). To see who wrote a rule's versions (after binding the
organisation as in [looking at the tables](#looking-at-the-tables)):

```sql
SELECT version, author_kind, author_id, coalesce(author_name, '(default)') AS author_name, created_at
FROM alert_rule_versions v JOIN alert_rules r ON r.id = v.rule_id
WHERE r.uid = 'k3v9q2x7m1p0ab' ORDER BY version DESC;
```

## Exporting rules and managed rules

**Export.** `GET /api/dash/v1/alerting/rules/export` (the Rules list's **Export**) writes the rules
a caller can read as canonical YAML ([export](../server/alert-rules-api.md#export-and-the-managed-lock),
#672). Its limits are fixed: at most 500 rules and a 16 MiB body (else `422 too_broad` with the
count, nothing sent; narrow the filters), read in one `READ ONLY` snapshot with a 5 s statement
timeout and a 20 s deadline for the whole export (else `503`). It holds no lock and writes nothing,
not even an audit event; each export logs one `alert rules exported` line with `count` and
`request_id`. At 500 rules it reads 3 list pages and one head query; expect well under a second.

**Managed rules.** `alert_rules.managed_by` marks a rule managed from its source: `git:<repo>` (Git
sync) or `terraform` (the Terraform provider). Only those writers set it, and they arrive with
M-UI6; this release adds no way to set it, and no rule is managed until then. A managed rule refuses
save, delete, pause, resume, pin, detach and re-sync from the API and the app (`409 conflict`,
`hint.reason` `managed`, T11-019). To see which rules are managed (after binding the organisation
as in [looking at the tables](#looking-at-the-tables)):

```sql
SELECT uid, title, managed_by FROM alert_rules WHERE managed_by IS NOT NULL AND deleted_at IS NULL ORDER BY uid;
```

There is no migration: a previous release's binary reads the same schema and ignores the new
columns of its answers; it would permit writes to a managed rule, which cannot exist before M-UI6.

## Importing rules

**Import.** `POST /api/dash/v1/alerting/rules/import` (the Rules list's **Import**) reads the
export's YAML back ([import](../server/alert-rules-api.md#import-and-restore), #682): a dry run
writes nothing and answers a report and its digest; a commit sends the digest back and writes every
document, all or none. Its limits are fixed: at most 500 documents (else `422 too_broad`) and a
16 MiB body (else `413`; this route's own limit, the other routes keep 2 MiB), each statement 5 s
and the whole import 60 s (else `503`). A commit holds one advisory lock per document uid, the
target rows (`SKIP LOCKED`: it never waits on a row, it answers `409 importChanged` instead) and the
link locks of the boards involved, all for its one transaction; at 500 documents expect a few
thousand statements and a few seconds. Each import logs one `alert rules imported` line with
`dry_run`, the counts and `request_id`.

**What it writes.** New and restored rules start **paused**, each with an open pause span; turn
them on from the Rules list or the editor once checked. Versions carry `source = 'import'`; the
audit events are `alert_rule.import.create`, `alert_rule.import.update` and
`alert_rule.import.restore`:

```sql
SELECT at, action, resource_id, request_id FROM audit_events
WHERE action LIKE 'alert_rule.import.%' ORDER BY at DESC LIMIT 50;
```

**Restore.** A document whose uid names a deleted rule brings it back under the same id, with its
instance rows; the rule's `eval_epoch` moves, so a tick the evaluator had in flight across the
restore writes nothing and the rule is reloaded. A refused document (a managed rule, a folder move,
a forbidden or invalid one) refuses the whole commit (`422`, with the report).

**Runbook: `409 importChanged` keeps coming back.** Something changes the same rules between the
dry run and the commit (another editor, an import of the same uids, a long-running transaction
holding a rule row). The dialog previews again; if it keeps failing, look for a transaction that
stays open:

```sql
SELECT pid, state, xact_start, left(query, 120) AS query FROM pg_stat_activity
WHERE datname = current_database() AND xact_start < now() - interval '10 seconds' ORDER BY xact_start;
```

## Upgrading: whitespace in receiver URLs

Since #755 a receiver URL with whitespace in it is refused when a contact point is saved. A webhook,
Slack or push URL stored before that is still sent as it was. Two existing setups need a check, best
before the upgrade:

- **A webhook's OAuth2 token URL.** It is checked again for every job. If the stored `tokenUrl`
  contains whitespace, the webhook's jobs fail at once with `invalid integration settings`: nothing
  is sent and nothing is retried. This lists such webhooks (as the organisation, RLS):

  ```sql
  SELECT c.uid, i ->> 'uid' AS integration FROM contact_points c, jsonb_array_elements(c.integrations) i
  WHERE c.deleted_at IS NULL AND i #>> '{settings,auth,tokenUrl}' ~ '[[:space:]]';
  ```

  To fix one, save the contact point with the corrected `tokenUrl` (a space that belongs in the path
  is written `%20`) and send the client secret again: a changed token URL needs it
  (`contact.secret.rebind_required`). Then send a test. Failed notifications are not sent again.
- **The deployment heartbeat's URL.** If the value behind `alerting.heartbeat.receiver_url_ref`
  contains whitespace, the leader no longer provisions the heartbeat:
  `pipeline.deploymentHeartbeat` reports `pending` with reason `egress`. A contact point it created
  earlier keeps beating with the values stored then, but a new URL or token is not applied. On a new
  deployment there is no heartbeat at all. To fix it, correct the secret on every evaluator replica
  and roll them; the state returns to `provisioned` on the leader's first pass.

## Upgrading: rules with a data interval

Since #888 a query of an alert rule can have a data interval (`scrapeMs`): how often its data arrives, which sets
the rule's rate windows. A rule with one is stored at rule spec version 2. Every other rule stays at version 1,
so during the roll replicas of both releases read, save and evaluate it.

A replica of the release before can't read version 2. It still lists such a rule, but answers a read or write
of the rule (all but its list of versions), and an export that holds it, with 503 "alert rule saved by a newer server version". If it leads, it
doesn't evaluate the rule and only logs `alerting_rule_skipped reason=schema_too_new`. Therefore:

- **Roll every replica to this release before any rule gets a data interval.** The app of this release writes none
  by itself; before the end of the roll, set none through the API or an import.
- **Then have open pages reloaded.** A tab opened before the upgrade doesn't know the field: when someone saves a
  rule in it, the interval is dropped without a word, and the rule is back at version 1. Its history shows the change.
- **Roll back past this release only when no live rule has version 2.** This counts and names them (as the
  organisation, [looking at the tables](#looking-at-the-tables)):

  ```sql
  SELECT count(*) OVER () AS rules, r.uid, r.title FROM alert_rules r
  JOIN alert_rule_versions v ON v.org_id = r.org_id AND v.rule_id = r.id AND v.version = r.head_version
  WHERE r.deleted_at IS NULL AND v.schema_version > 1;
  ```

  To bring one back to version 1, open it in the rule editor, choose **Remove** beside each **Data interval** and
  save. Its rate windows are then those of data that arrives every 15 s, so check its preview.

## Upgrading to schema 40

Migration 40 (#602) adds constant-default and nullable columns to `delivery_jobs`
(`needs_webhook_auth`, `token_attempts`, `token_status`, `token_class`, `token_reason`,
`not_sent_attempts`, `receiver_unknown`), replaces its row-level security policy, adds the insert
trigger `delivery_jobs_flag_auth`, the table `capability_activation` (seeded `webhook_auth_v1`
`pending`) and the members trigger `members_noncapable_cap`, under a 5 s lock timeout; nothing is
rewritten. Run `pulsus-dash migrate` with the new binary, then roll the replicas.

- A schema-39 replica serves normally: it never declares `pulsus.caps`, so it never claims,
  locks, updates or fails a job of a webhook with client certificates or OAuth2 (it may read
  one); its own enqueues of them, a heartbeat schedule's `INSERT … RETURNING` inside its ingest
  included, succeed and are flagged, and its heartbeat keeps `webhook_auth_v1` from activating
  ([rollback](#webhook-client-certificates-and-oauth2)).
- Client certificates and OAuth2 can be saved once every replica runs schema 40 and 115 s have
  passed (`contact.webhook.rollout_pending` until then;
  [webhook client certificates and OAuth2](#webhook-client-certificates-and-oauth2)).
- Ordinary webhooks, Slack, email and push are unchanged.

## Upgrading to schema 39

Migration 39 (#635) adds three tables (`rule_routes`, `inhibit_sources`, `cut_plan`),
nullable or constant-default columns, three stamp triggers and the sources guard, and replaces the
dispatch guard,
under a 5 s lock timeout; nothing is rewritten. **Upgrade to schema 38 everywhere first**: a
schema-37 binary refuses a schema-39 database. Run `pulsus-dash migrate` with the new binary, then
roll the replicas.

- A schema-38 replica serves normally (`TestInhibitSourcesUpgradeOldBinary`,
  `TestChunkedSwitchOldLeaderOldBinary`, `make itest-old-binary`). Its leader keeps dispatching,
  except for an organisation in the middle of a chunked switch (its writes are refused until the
  upgraded leader completes the switch).
- **Save inhibition rules only once every replica runs schema 39**: a schema-38 leader cannot load
  a policy with `inhibitRules` and stops dispatching that organisation until an upgraded leader
  takes over.
- The upgraded leader's first ingest per organisation backfills the inhibition sources of the
  episodes the previous release folded (once; logged as `alerting_inhibit_sources_backfilled`).
  From then on a schema-38 leader cannot fold that organisation's events or end or clean its
  episodes (P0001 `…inhibition sources are tracked`, logged as a failed ingest or flush; its
  transaction rolls back and nothing is lost): its notifications wait for an upgraded leader, so
  finish the roll promptly once an upgraded leader has run. Organisations the upgraded leader
  never routed run normally under the schema-38 leader (`TestSourcesGuardOldLeaderOldBinary`).
- The row triggers stamp a rule version's `effective_at` and a deletion's time after the rule
  row's lock, whichever binary writes, so a previous-release API replica's rule saves are ordered
  correctly too.

## Upgrading to schema 38

Migration 38 (#593) adds the nullable columns `job_leases.successor` and `handoff_until` and the
trigger `job_leases_handoff_bar`, under a 5 s lock timeout; nothing is rewritten. Run
`pulsus-dash migrate` with the new binary, then roll the replicas. A schema-37 replica serves
normally: it writes no PulsusDB answer, so it is never named a successor, and the trigger bars its
acquire during a handoff (it reads as not acquired, without an error, and the replica polls on).

## Upgrading to schema 37

Migration 37 (#703) adds nullable columns, the trigger `delivery_jobs_gate_owner` and replaces two
functions, under a 5 s lock timeout; `migrate` then builds three indexes concurrently. **Upgrade
to schema 36 everywhere first**: a schema-35 binary refuses a schema-37 database. Run
`pulsus-dash migrate` with the new binary, then roll the replicas. A schema-36 replica serves
normally (`TestOwnerMixedVersion`, `make itest-old-binary`) and never sends owner-of-origin work;
none exists until a policy sets `ownerOfOrigin`, which a schema-36 leader cannot load: save it only
once every replica runs schema 37 ([owner-of-origin routing](#owner-of-origin-routing)).

## Upgrading to schema 36

Migration 36 (#706) adds one new, empty table (`incident_origin_runs`), the nullable column
`incident_origin_results.onset` and a `NOT VALID` CHECK replacing the results' unit CHECK, under a
5 s lock timeout. Run `pulsus-dash migrate` with the new binary, then roll the replicas. A
schema-35 replica serves normally (`TestStage1ClearOldBinary`, `make itest-old-binary`). While a
schema-35 replica leads, stage 1 does not run; it deletes a clear written by this release as
undecodable (`dash_alerting_incident_grouper_failed_total{reason="decode"}` moves once) and folds a
result without checking its onset. Once a new replica leads, the next run of each incident repairs
it (the clear is written again). Nothing needs doing.

## Upgrading to schema 33

Migration 33 (#694) adds `incident_grouper_state.frontier`, two new, empty tables
(`incident_routes`, `incident_route_fallbacks`) and the app role's `UPDATE (incident_id)` on
`alert_transitions`, under a 5 s lock timeout. Run
`pulsus-dash migrate` with the new binary, then roll the replicas. A schema-32 replica reads and
writes none of it and serves normally (`TestIncidentRoutingOldBinary`, `make itest-old-binary`);
while it leads, transitions are not stamped and nothing routes by incident. Existing policies are
unchanged: only routes added after the upgrade group by incident. Do not save
`@incident` trees before the roll completes ([incident routing](#incident-routing)). A rollback is
safe once no policy version in use has `@incident`.

## Upgrading to schema 32

Migration 32 adds the template library (#628): one new, empty table, `notification_templates`,
under a 5 s lock timeout; no table is rewritten. Run `pulsus-dash migrate` with the new binary,
then roll the replicas. A schema-31 replica serves schema 32: it never reads the table, and a
notification it renders for an override that calls a library entry sends the default for that
part, flagged `template_fallback` `exec`. So **finish the roll before saving overrides that call
library entries**. Rolling back to schema 31 drops nothing; the reverse of the migration drops the
table.

## Upgrading to schema 30

Migration 30 adds what the state at a past time reads (#666): three nullable timer columns on
`alert_transitions`, two on `alert_instances`, and three new tables (`alert_transition_carries`,
`alert_replay_coverage`, `alert_replay_hours`). No table is rewritten; the migration runs under a 5
s lock timeout, and `migrate`'s maintenance then creates the carries' partitions. Run
`pulsus-dash migrate` with the new binary, then roll the replicas.

- **Mixed versions.** A schema-29 replica never reads or writes the new tables and columns, and
  its retention status may list the carries' converge unit as pending until it is replaced. Its
  answers are unchanged by the carries (`TestStateAtOldBinary`, `make itest-old-binary`).
- **Replay starts 48 h after the upgrade.** The coverage starts at the first hour this release
  leads. Until 48 h later, `state-at` answers `incomplete` `beforeCoverage`. While the previous
  release leads it records no replay hour, so a long roll or a rollback longer than 21 h leaves
  that window refused (`evaluatorGap`), and an instance whose state the previous release wrote is
  refused (`olderRelease`) until this release writes it again, within a day.
- **The upgrade burst.** The first tick of each rule on this release writes one carry per live
  instance (their rows have no `history_version`): about 0.5 KB each, in the same fenced
  transactions as the ticks.
- **Rollback.** The previous release ignores the new tables and columns, so a rollback needs no
  step; replay refuses the time it led, as above. Leave the schema at 30 (T11-012).

## Upgrading to schema 29

Migration 29 adds the incident tables (#678): `org_sequences`, `incidents`, `incident_alerts`,
`incident_grouper_state` and `incident_grouper_pending`, new and empty, under a 5 s lock timeout.
Run `pulsus-dash migrate` with the new binary, then roll the replicas. A schema-28 replica never
reads or writes them; while it leads, nothing groups, and the first new leader groups the retained
outbox (about 7 days) from the start. A schema-28 replica's daily prune ignores the grouper's
cursor, which only deletes events past the 7-day keep. If a schema-28 leader runs for longer than
that (a long roll or a rollback), the grouper finds the lost events on its next visit
(`alerting_incident_grouper_pruned`), recovers, and the backtest shows no incident history for the
gap rather than an incomplete one. A rollback is safe.
`TestIncidentsOldBinary` (`make itest-old-binary`) holds the previous release's readiness and
evaluation on schema 29.

## Upgrading to schema 28

Migration 28 adds `alert_rules.eval_epoch` (#682): one `bigint NOT NULL DEFAULT 0` column, added
without a table rewrite under a 5 s lock timeout. Run `pulsus-dash migrate` with the new binary,
then roll the replicas. A schema-27 replica neither reads nor writes the column (its inserts take
the default) and never restores a rule, so the two serve side by side; during the roll an old
leader's ticks are not epoch-checked, which only matters for a restore, a new-binary route. A
rollback is safe. `TestRuleEpochOldBinary` (`make itest-old-binary`) holds the previous release's
rule create, pause, delete, read and list against schema 28 and a restore by this one.

## Upgrading to schema 26

Migration 26 adds `alert_rule_batch_idempotency` (#527): the keys of the new `POST
…/alerting/rules/batch` (the app's **Promote thresholds to alerts**), one new, empty table and its
index under a 5 s lock timeout. Run `pulsus-dash migrate` with the new binary, then roll the
replicas. A schema-25 replica never reads the table and serves its single creates as before; the
batch route answers only on new replicas (an old one answers 404 or 405, and the app's **Retry**
sends the same key again). Keys are random per submission, so an old replica's create never meets a
batch's key. Rolling back needs no step: the table is left unused and its rows expire.

Each created rule writes its own `alert_rule.create` audit event, and the server logs one line per
batch, `alert rules created` with `op=batch`, `count` and `keyed` (a replay logs `alert rule batch
replayed`). A replayed create or batch whose rule the caller can no longer read now answers `403`
with `hint.reason` `idempotency_replay_forbidden` (it was a `422`); the app says the alert was
saved but cannot be shown. To see the live batch keys of an organisation (bound as in
[looking at the tables](#looking-at-the-tables)):

```sql
SELECT idem_key, created_at, rule_uids FROM alert_rule_batch_idempotency
WHERE created_at > now() - interval '24 hours' ORDER BY created_at DESC;
```

## Upgrading to schema 25

Migration 25 adds the retention classes (#641): two new, empty tables, policies and functions
(metadata only, under a 5 s lock timeout). Run `pulsus-dash migrate` with the new binary, then roll
the replicas. The first maintenance creates the default classes' past leaves (13 months and
30 days back). A change of retention works during the roll ([retention](#retention)); the previous
release reads the policy floor too. **Rollback.** Before rolling back, set every organisation back
to the default class (`PUT … {"class": 13}`) and wait for `converging: false`: the previous
release's maintenance knows only the default classes' partitions.

## Upgrading to schema 24

Migration 24 adds `alert_rule_versions.author_name` (#530): the display name of each rule version's
author as it was then, `NULL` for the local principal and for every older row. It is one nullable
column and a `NOT VALID` length `CHECK` (1 to 200 characters) under a 5 s lock timeout; `pulsus-dash
migrate` then validates the `CHECK` in its own transaction. Run the migration with the new binary,
then roll the replicas. A schema-23 replica ignores the column, so it keeps serving during the roll
and a rollback needs nothing. The new detach route is answered only by new replicas: during the
roll, a **Detach** that reaches an old replica gets a 404 and can be repeated.

## Upgrading to schema 23

Migration 23 adds acknowledgement and the live feed (#640): two columns on `alert_instances`
(`episode`, a constant default, and `acked_episode`), the episode and feed triggers, and two new,
empty tables (`alert_ack_seq`, `alert_ack_log`). Metadata only, under a 5 s lock timeout. Run
`pulsus-dash migrate` with the new binary, then roll the replicas. During the roll a replica of
the previous release keeps leading safely: its upserts fire the triggers (episodes move, feeds see
its writes), it shows an ack as acked until the next ack or unack even after the alert changed
state, and its dispatcher reads ack events as harmless updates. The leader now deletes idle
instances even when a stale ack bit is set. Rolling back needs no step; the ack log and episodes
are left unused.
## Upgrading to schema 22

Migration 22 adds notification rate limits and digests (#633): `members.capabilities`, the
`delivery_activation` row and its trigger, two nullable columns and a partial index on
`delivery_jobs` (the index on a new, empty column), the `rate_limits_inactive` kind (a `NOT VALID`
check), and four new, empty tables (`notify_rate_buckets`, `notify_integration_hosts`,
`notify_digests`, `notify_digest_members`). Metadata only, under a 5 s lock timeout. Run
`pulsus-dash migrate` with the new binary, then roll the replicas.

The limits activate on their own once every replica runs this release and 115 s have passed
([rate limits](#rate-limits-and-digests)); until then the status shows `pending_upgrade` and
nothing is limited. **Rollback.** An older binary does not obey limits it does not know, so
before rolling back:

1. Remove every contact point's `delivery.rateLimit`, every email integration's `digest`, and
   `alerting.delivery.host_limits` (a restart of each replica).
2. Wait until the status shows `"openDigests": 0` and `"pendingDigestJobs": 0`: the next passes
   flush the open digests at once and the workers send them.
3. Roll back.

A replica of the older release that starts while limits are configured deactivates them (its
digests wait for a new leader and are delivered by new workers, late but not lost) and pages
`rate_limits_inactive`.
## Upgrading to schema 21

Migration 21 brings the heartbeat (#645). It adds `contact_points.is_heartbeat` (constant default)
and `delivery_jobs.send_at` (nullable), three `NOT VALID` CHECKs (a heartbeat point is never the
fallback; a parked job is due only after it expired; no group uses the `@heartbeat` route), the new
tables `heartbeat_state` and `deployment_heartbeat`, and the definer `heartbeat_org_ids()`: metadata
only, under a 5 s lock timeout. `pulsus-dash migrate` then builds `contact_points_heartbeat` (one
live heartbeat point per organisation) and `delivery_jobs_ready` (the claim order) concurrently and
validates the three CHECKs. Run the migration with the new binary, then roll the replicas.

During the roll:

- While a schema-20 replica leads, the heartbeat pauses (it writes no heartbeat tick). The jobs
  already scheduled (up to about a minute ahead) are still sent by new workers; a lead longer than
  about 2 minutes makes the receiver alarm. When a new replica leads again, the schedule restarts
  at its first tick, and no notification is sent twice.
- A schema-20 worker never sends a heartbeat: it reaches a heartbeat job only after the job
  expired. With only old workers, nothing is sent and the receiver alarms: roll the workers within
  2 minutes, or pause the receiver's check for the roll.
- A schema-20 API keeps `isHeartbeat` on a PUT that does not know it. It can edit the deployment
  heartbeat's point; the next leader pass (at most 5 minutes) puts it back. Making the heartbeat
  point the fallback through an old API fails with a 500 (the CHECK).

Then configure the [deployment heartbeat](#the-deployment-heartbeat), and tell organisations they
can mark a heartbeat contact point.

## Upgrading to schema 20

Migration 20 adds `alert_rule_idempotency` (#629): the `Idempotency-Key`s of rule creates, kept 24
hours, so a create retried after a lost answer makes one rule
([alert rules API](../server/alert-rules-api.md#idempotent-create)). It is one new, empty table and
its index under a 5 s lock timeout. Run `pulsus-dash migrate` with the new binary, then roll the
replicas. A schema-19 replica keeps serving but ignores the header: during the roll, a retry that
reaches an old replica can still make a second rule. The table needs no maintenance: each keyed
create deletes up to 100 of its organisation's expired keys. To see an organisation's live keys
(after binding it as in [looking at the tables](#looking-at-the-tables)):

```sql
SELECT idem_key, rule_uid, etag, octet_length(response) AS answer_bytes, created_at
FROM alert_rule_idempotency
WHERE created_at > now() - interval '24 hours' ORDER BY created_at DESC;
```

## Upgrading to schema 19

Migration 19 brings the pipeline watchdog (#577 part A). It adds the nullable
`job_leases.vacant_since` and three nullable columns of `dispatch_state`, six new tables and a
trigger on `delivery_jobs`, all metadata only under a 5 s lock timeout; `pulsus-dash migrate` then
builds the unique index `contact_points_fallback` concurrently (no writer waits). Run the migration
with the new binary, then roll the replicas. A schema-18 replica keeps serving: its workers deliver
the watchdog's meta notifications and its contact-point PUT keeps the fallback flag. Integration
health starts empty at the upgrade: `integration_failing` counts only notifications finished after
it. Mark one contact point as the fallback (`"isFallback": true`) once the roll is done, or the
status shows `pipeline.blocked: no_fallback`. The heartbeat follows in schema 21; the alert pack in
[#659](https://github.com/digitalis-io/pulsus-dash/issues/659).

## Upgrading to schema 18

Migration 17 brings the alert history tables (#576 part A): `notification_job_log` and
`alert_notifications` (new, empty, partitioned monthly), the `delivery_jobs_job_log` trigger, and
the alerting maintenance functions replaced with the same signatures to keep their leaves. It is
metadata only, under a 5 s lock timeout; the two follow-up indexes are built by `migrate`
afterwards, concurrently. Run `pulsus-dash migrate` with the new binary; replicas on schema 17 keep
serving and delivering: they never read the new tables, and their job updates fire the trigger, so
a notification a schema-18 worker froze stays correct (outcome, attempts, finish time) whichever
replica retries, finishes or prunes it. During the roll, jobs frozen by a schema-17 worker, and
payloads built by a schema-17 dispatcher, have no history rows. Roll the replicas.

## Upgrading to schema 17

Migration 17 brings notification policies (#575): the new table `notification_policies`, new
nullable or constant-default columns on `dispatch_state` (`policy_version`, `switched_at`),
`notify_groups` (`receiver_ref`, `group_labels`, `receiver_revision`, `cutoff_holds`, `decided`;
`rule_id` becomes nullable), `notify_alerts` (`route_ids`) and `contact_points`
(`receiver_revision`), and three triggers. One transaction under a 5 s lock timeout, no backfill.
Run `pulsus-dash migrate` with the new binary, then roll the replicas. After the migrations,
`migrate` builds the index `notify_alerts_key` with `CREATE INDEX CONCURRENTLY` and validates the
`route_ids` CHECK the migration added `NOT VALID` (writers keep going); if that build is interrupted, the next `migrate` drops the invalid leftover and builds it
again. Routing works without it, only slower. To roll back, see
[rolling back migration 17](../server/database.md#rolling-back-migration-17): before the first
policy save it is a plain binary rollback; after it, it costs the routed organisations' history.

During the roll, replicas on schema 16 keep serving. Until an organisation saves a policy nothing
changes for it, whichever binary leads. Once one is saved:

- a schema-16 **leader** cannot write that organisation's dispatcher state (the guard trigger
  refuses it, `alerting_dispatch_failed` in its log): its notifications wait for the upgraded
  leader, which sends them once, late. Finish the roll promptly after a first save;
- a schema-16 replica's **contact point delete** of a contact point a policy names is refused
  (its API answers an error), as on this release.

Saving a policy before every replica runs the new binary is safe but delays notifications; the
safe order is migrate, roll, then save.

## Upgrading to schema 16

Migration 16 brings the Slack and email integrations (#574). It adds
`delivery_jobs.integration_kind` (`NOT NULL DEFAULT 'webhook'`, a constant default: metadata only,
no rewrite) and the nullable `nflog_lineages.msgid_domain`, and makes the route revision trigger
compare each integration's kind, all under a 5 s lock timeout. Run `pulsus-dash migrate` with the
new binary, then **roll every replica before adding a Slack or email integration**: a schema-15
replica still serves and delivers webhooks, but it cannot send the new kinds (its worker fails
such a job `integration kind not supported`), and its contact-point API refuses them. Existing
jobs read `integration_kind` `webhook`. From schema 16 on, an integration's kind cannot change
under the same uid (`contact.integrations.kind.immutable`): remove it and add a new one.
## Upgrading to schema 15
Migration 15 brings notification templates (#573). It only adds three nullable columns without a
default (metadata only, under a 5 s lock timeout): `contact_points.templates`,
`delivery_jobs.template_fallback` and `notification_deliveries.template_fallback`. Run
`pulsus-dash migrate` with the new binary; replicas on schema 14 keep serving and delivering, they
never read the new columns, and their notifications have no `title` or `message` in the webhook
body (the defaults start with the first job a schema-15 worker renders). A job whose body a
schema-14 worker stored is sent as stored. Roll the replicas.


## Upgrading to schema 14

Migration 14 grants `UPDATE (reason)` on `notification_deliveries` to the application, so the
delivery worker can record a refusal reason on an attempt row (#615), and adds the new, empty
table `rule_pause_spans` for pausing rules (#616). No backfill and no lock on an existing table's
data. Run `pulsus-dash migrate` with the new
binary, then roll the replicas; replicas on schema 13 keep serving and never use the new columns.

## Upgrading to schema 13

Migration 13 brings the dispatcher. It only adds: `alert_rules.notify_revision` (a constant default:
metadata only), `alert_events.visible_at` (nullable), two triggers, six new empty tables and the
partial index `alert_events_pending`, built plainly under a 5 s lock timeout on the small outbox
(an evaluator commit it blocks is retried).

1. **Configure a KEK** on every replica first (`alerting.delivery.enabled` defaults to `true` and
   the new binary refuses to start without one), or set `alerting.delivery.enabled: false` where no
   notification is wanted.
2. Make one contact point per organisation the default, or notifications are skipped.
3. Run `pulsus-dash migrate` with the new binary. Replicas on schema 12 keep serving: they never
   read the new columns, and the triggers record their rule and contact point saves, so a notify or
   default change they make still starts a fresh notification. A schema-12 leader does not
   dispatch; its events carry no `visible_at` and count from their `created_at`.
4. Roll the replicas. The first new leader's first ingest records the organisation's enablement:
   the outbox backlog of alerts that already ended is not paged, and what is still firing is paged
   once.

## Upgrading to schema 12

Migration 12 adds `redaction_policies`, a new empty table (no lock on an existing table), and lets
the application move a delivery row's time (`UPDATE (at)` on `notification_deliveries`). Without
a saved policy every organisation keeps the built-in default, so nothing changes until an
administrator saves one. Run `pulsus-dash migrate` as for schema 11 below.

## Upgrading to schema 11

The alerting tables arrive in migrations 7 to 11; schema 11 is the delivery engine. Every
migration only adds: new empty tables, new functions, and two alerting partition functions
replaced with the same signatures. Migration 11 also widens the `secrets.owner_table` check to
accept `orgs`, added `NOT VALID` (no scan) and validated in a later release.

1. Back up the database and, separately, the KEK.
2. Configure the KEK on every replica if it is not already set.
3. Run `pulsus-dash migrate` with the new binary and the owner's URL. Replicas on the previous
   release keep serving: each binary accepts its own schema or one newer.
4. Roll the replicas. Each SIGTERM hands the leader lease over within 2 s, and each replica drains
   its sends in flight within `server.shutdown_grace`.

Upgrade one release at a time ([upgrading](deploy.md#upgrading)). A replica that reads a rule saved
in a newer spec schema skips it (`alerting_rule_skipped reason=schema_too_new`) until it is
upgraded, so finish the roll promptly.

## Related pages

- [Alerting leader lease](../server/alerting-leader.md): statements, states, shutdown, logs
- [Alerting status and metrics](../server/alerting-status.md): the status route, the admin
  listener, every lease and tick metric, the synchronous-standby warning
- [Alert evaluator](../server/alert-evaluator.md): ticks, deadlines, failure modes, logs
- [Alert dispatcher](../server/alert-dispatcher.md): episodes, deadlines, the decision table,
  nflog lineages, the triggers, retention
- [Alert delivery](../server/alert-delivery.md): claims, retries, logs
- [Egress](../server/egress.md), [secret store](../server/secrets.md), [KEK runbook](secrets-kek.md)
- [Server database](../server/database.md): migrations 7 to 13
