# PagerDuty integration (Events API v2)

The PagerDuty integration (kind `pagerduty`, `server/internal/notify/pagerduty`, #754, ALR-055)
pages through a PagerDuty service's **Events API v2** integration. It is one-way: alerts open,
update and resolve PagerDuty incidents, and PagerDuty groups, routes, escalates and closes them.
Acknowledging or resolving in PagerDuty does not come back to Dash (two-way sync is a later
integration step, ALR-058).

It is a [delivery](alert-delivery.md) integration like [Slack](slack.md): the event is rendered
once per job, stored, and posted through the [egress client](egress.md) on every attempt.

Design: T16 §4.9 (*PagerDuty, as built*), §4.10, T16-014, T16-015, T16-019, T16-022 in
[T16](../../designs/technical/T16-alert-evaluator.md); ALR-055, ALR-060, ALR-061 and ALR-062 in
[07](../../designs/product/07-alerting.md);
[ADR-0074](../../designs/adr/0074-delivery-claims-marks-and-stored-bodies.md). The wire contract is
[`wire/schemas/pagerduty-events-v2.schema.json`](../../wire/schemas/pagerduty-events-v2.schema.json).

## Settings

```json
{"uid": "oncall", "kind": "pagerduty", "settings": {
  "routingKey": {"value": "R0123456789abcdefABCDEF012345678"},
  "region": "us", "severity": "auto",
  "customDetails": [{"key": "team", "value": "sre"}, {"key": "runbook", "value": "https://wiki.example.test/rb/latency"}]}}
```

| Pointer | Rule | Default | Error key |
|---|---|---|---|
| `/routingKey` | required; a secret (secret key `routing_key`): the integration key of an Events API v2 integration on the PagerDuty service, 32 ASCII letters and digits | | `contact.routingKey.invalid` |
| `/region` | `us` or `eu`: the service region whose Events API v2 endpoint receives the events | `us` | `contact.settings.invalid` (shape) |
| `/severity` | `auto`, `critical`, `error`, `warning` or `info` ([severity](#severity)) | `auto` | `contact.settings.invalid` (shape) |
| `/customDetails` | at most 20 `{key, value}` pairs | none | `contact.settings.invalid` (shape) |
| `/customDetails/<i>/key` | 1 to 64 bytes of UTF-8, unique, not `text`, `firing`, `resolved`, `labels`, `reason` or `incident` | | `contact.customDetails.key.invalid` |
| `/customDetails/<i>/value` | at most 1024 bytes of UTF-8 | | `contact.customDetails.value.invalid` |

The routing key is write-only ([secrets](secrets.md)): it is sealed in the secret store, read back
only as `{set, last4, rotated_at}`, and an update that omits it keeps the stored one. No endpoint
URL is configurable: the region picks PagerDuty's fixed Events API v2 host, which is also the
integration's destination host for host limits (T16-015).

## The event

Each job renders one event into the stored body, **without** `routing_key`:

- A **resolved** notification is `{"event_action": "resolve", "dedup_key": …}`.
- Any other notification is a **trigger**:

| Member | Value |
|---|---|
| `event_action` | `trigger` |
| `dedup_key` | the alert group's id ([dedup key](#dedup-key)) |
| `payload.summary` | the [notification title](templates.md), at most 1024 characters (blank: `Alert notification`) |
| `payload.source` | the first non-blank common label of `instance`, `host`, `service`, `job`; else the contact point's name; at most 255 characters |
| `payload.severity` | [severity](#severity) |
| `payload.timestamp` | the earliest `startsAt` of the firing alerts (of all alerts when none fires), RFC 3339 UTC |
| `payload.custom_details` | `text` (the notification text), `firing` and `resolved` (alert counts), `labels` (the group's common labels), `reason` (the notification reason), `incident` (`INC-n`, on an incident group's notification), and each configured custom detail |
| `client`, `client_url` | `Pulsus Dash` and `server.public_url` (omitted when unset) |
| `links` | for the first five alerts with a rule link: the rule (`Rule: <alertname>`, once per rule) and its Alert Lens chart (`Chart: <alertname>`) |

Redaction (T16-019): the summary and the text are the template engine's finished, redacted
outputs. Every other tenant value (the source, the labels' keys and values, the reason, the
custom details' keys and values, `client_url` and the links) passes the organisation's policy; a
policy failure fails the job as for every kind. The fixed values (`event_action`, `dedup_key`,
`severity`, `timestamp`, the counts, the incident number and `client`) do not.

**Size.** An event over 500,000 bytes cuts `custom_details.text` at a character boundary and
ends it with `…`. One that does not fit even with an empty text fails `notification could not be
rendered`.

The goldens are `server/internal/notify/pagerduty/testdata/trigger.json` and `resolve.json`.

## Dedup key

`dedup_key` is the notification's **group id**: the lowercase hex HMAC-SHA256 of its group key
under the organisation's group key, the same value the webhook sends as `groupKey`. It never
carries the group's label names or values. It is the same for every notification of one alert
group, so:

- the first firing notification opens an incident;
- a repeat (the repeat interval, a new alert joining, one resolving while others fire) is a
  trigger under the same key and **updates** that incident;
- the group's resolved notification **resolves** it;
- if the group fires again after it resolved, PagerDuty opens a new incident.

A contact point with a PagerDuty integration always sends resolved notifications: the API refuses
`sendResolved: false` on it (`contact.delivery.sendResolved.pagerduty` at
`/delivery/sendResolved`). A test send uses the group key `test:<contact point uid>`, so repeated
tests of one contact point update one incident.

**Digests.** A rate limit coalesces held notifications into a digest (T16-015). A PagerDuty event
has one dedup key, so a PagerDuty notification is never coalesced: the dispatcher queues it as its
own job, and a held send waits for its token instead (the render also refuses a composed digest).

## Resolve handoff

An incident this server opened is always resolved at the service that received its trigger, even
when the alert group moves. The worker records every trigger, in the transaction that marks it, in
`pagerduty_incidents` ([database](database.md#schema-migration-41)) with its **destination**: the
routing-key secret's version (ref, owner, `rotated_at`) and the region. Then:

| Event | What happens |
|---|---|
| The group's resolved notification is delivered to that destination | the row is deleted |
| A resolve's destination has no row of the group (the key changed, or nothing was triggered there) | the resolve is superseded, unsent: a service never gets a resolve for an incident it does not hold |
| The group's lineage is retired: re-routed, its receiver's integrations changed, or the group emptied | the row is orphaned with a **bound resolve** due after 5 minutes (the dispatcher's `IncidentGrace`) |
| A save removes or disables the integration, gives it another routing key, or deletes the contact point | the row is orphaned with a bound resolve due at once |
| A trigger to the same destination arrives while the row is orphaned | the row is adopted back: the incident stays open and the owed resolve is superseded |
| A trigger to the same destination arrives while its bound resolve is sending | the trigger waits (2 s at a time, `waiting for the previous incident's resolve`), then opens a new incident |

A bound resolve is a delivery job whose stored body is the resolve event and whose payload names
the row (`bound`, reason `receiver_changed`). It is sent whatever the integration's settings are
now, with the routing key the row recorded: the contact point may be deleted and the integration
removed or disabled. If that key no longer exists at the recorded version, the job fails
`incident destination no longer available`, visible in the delivery history; it never drops
silently.

**Routing keys stay usable.** When a save replaces or clears a routing key that rows still send
with, the secret store first copies the value into an organisation-owned secret
(`retained.pagerduty.<row id>`, [secrets](secrets.md)) that the row then owns, in the same
transaction and audit batch (`secret.set`). The copy is deleted with the row (`secret.delete`),
when its resolve is delivered or fails. A save that gives a kept, enabled integration another key
also retires the contact point's lineages, so the next notification of a still-firing group
triggers at the new service at once.

## Severity

A fixed `severity` setting is sent as it is. `auto`:

- a test send is `info`;
- otherwise the most severe `severity` label of the firing alerts (of all alerts when none fires):
  `SEV1` or `critical` → `critical`, `SEV2` or `error` → `error`, `SEV3` or `warning` →
  `warning`, `SEV4` or `info` → `info`, in any case;
- no such label: `error`.

## The request

`POST` to the region's endpoint with `Content-Type: application/json`, `User-Agent:
pulsus-dash/<version>` and the job's `Idempotency-Key`. The body is the stored event with
`"routing_key":"<key>"` added as its first member, inside the send's secret use; those bytes are
cleared after the request. The attempt's `payload_hash` is the stored event's hash, so no stored
or hashed byte holds the key. Redirects are never followed.

| Answer | Outcome (T16-014) |
|---|---|
| 202 (any 2xx) | delivered |
| 429 | `rate_limited`, retried after `Retry-After` when sent, else the backoff |
| 408, 425, 5xx | `retrying` with the backoff |
| 400 (invalid event or routing key), any other 4xx | failed at once, no retry |
| 3xx | refused `redirect` |

Nothing of the answer's body is kept, and no receiver reason is recorded: the attempt row has the
status, the content class and the length.

## Troubleshooting

| Symptom | Cause and fix |
|---|---|
| Test send fails `http_status` 400 | The routing key is not an Events API v2 key of an enabled integration on the service. Copy the integration key again and save it. |
| Test send fails `http_status` 429 | PagerDuty throttles the routing key. A test send is one attempt; notifications retry. If it persists, set a rate limit on the contact point. |
| An incident was not resolved | Look in the delivery history for a `receiver_changed` job that failed: `incident destination no longer available` means the routing key was gone at the recorded version (a replica of an earlier release changed it); a `http_status` failure is PagerDuty's answer. Resolve the incident in PagerDuty. |
| A trigger shows `waiting for the previous incident's resolve` | A bound resolve to the same service is sending; the trigger follows it. |
| A send is refused `host` or `scheme` | The egress policy does not allow PagerDuty's host ([operating PagerDuty](../operations/alerting.md#pagerduty)). |
| A job fails `integration kind not supported` | A replica of an earlier release claimed it during a roll ([operating PagerDuty](../operations/alerting.md#pagerduty)). |

## Limits

- One-way: no acknowledgement or resolve from PagerDuty reaches Dash.
- Not a heartbeat receiver: the heartbeat (T16-018) is a firing `Watchdog` alert about once a
  minute under one group, so the API refuses a heartbeat contact point with a PagerDuty
  integration (`contact.isHeartbeat.pagerduty` at `/isHeartbeat`, on create and on save).
- A group that moves to the same service within the 5-minute grace keeps its incident; one whose
  next trigger comes later sees the incident resolved and a new one opened.
- `change` events, images and per-alert events are not sent; one event per notification.
- The routing key format is checked locally (32 letters and digits); whether PagerDuty accepts
  it is known only from a send (use the test send).
