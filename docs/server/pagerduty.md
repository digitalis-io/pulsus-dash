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

This needs **send resolved** on (the default): without it the incident stays open until someone
resolves it in PagerDuty. A test send uses the group key `test:<contact point uid>`, so repeated
tests of one contact point update one incident.

**Digests.** A rate limit coalesces held notifications into a digest (T16-015). A PagerDuty event
has one dedup key, so a digest is never composed into one event: each member is sent as its own
event under its own group's id, exactly as its single send would be.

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
| Incidents never resolve | The contact point has `sendResolved` off, or the route sends to another contact point on resolve. |
| A send is refused `host` or `scheme` | The egress policy does not allow PagerDuty's host ([operating PagerDuty](../operations/alerting.md#pagerduty)). |
| A job fails `integration kind not supported` | A replica of an earlier release claimed it during a roll ([operating PagerDuty](../operations/alerting.md#pagerduty)). |

## Limits

- One-way: no acknowledgement or resolve from PagerDuty reaches Dash.
- Not a heartbeat receiver: the heartbeat (T16-018) is a firing `Watchdog` alert about once a
  minute under one group, so a PagerDuty heartbeat contact point keeps one incident open.
- `change` events, images and per-alert events are not sent; one event per notification.
- The routing key format is checked locally (32 letters and digits); whether PagerDuty accepts
  it is known only from a send (use the test send).
