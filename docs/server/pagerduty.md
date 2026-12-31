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
| `dedup_key` | one key per integration and lineage ([dedup key](#dedup-key)) |
| `payload.summary` | the [notification title](templates.md), at most 1024 characters (blank: `Alert notification`). By default it names the rules that fire ([the name](templates.md#the-name-in-the-title)): between the triggers of one incident the name changes when the leading rule stops firing, restarts in another state or is renamed, or another rule joins or leaves ([below](#the-summary-of-an-open-incident)) |
| `payload.source` | the first non-blank common label of `instance`, `host`, `service`, `job`; else the contact point's name; at most 255 characters |
| `payload.severity` | [severity](#severity) |
| `payload.timestamp` | the earliest `startsAt` of the firing alerts (of all alerts when none fires), RFC 3339 UTC |
| `payload.custom_details` | `text` (the notification text), `firing` and `resolved` (alert counts), `labels` (the group's common labels), `reason` (the notification reason), `incident` (`INC-n`, on an incident group's notification), and each configured custom detail |
| `client`, `client_url` | `Pulsus Dash` and `server.public_url` (omitted when unset) |
| `links` | for the first five alerts with a rule link, the one the default title names first: the rule (`Rule: <alertname>`, once per rule) and its Alert Lens chart (`Chart: <alertname>`) |

Redaction (T16-019): the summary and the text are the template engine's finished, redacted
outputs. Every other tenant value (the source, the labels' keys and values, the reason, the
custom details' keys and values, `client_url` and the links) passes the organisation's policy; a
policy failure fails the job as for every kind. A label value passes it **under its own label
key**, so `protectedKeys` and key rules cover it: the source's `instance`, `host`, `service` or
`job`, and the `alertname` in the link names (`Rule: `, `Chart: ` are added after). The severity
is read from the `severity` label as the policy shows it, so a protected severity gives `error`.
The fixed values (`event_action`, `dedup_key`, `severity`, `timestamp`, the counts, the incident
number and `client`) do not pass it.

**Size.** An event over 500,000 bytes cuts `custom_details.text` at a character boundary and
ends it with `…`. One that does not fit even with an empty text fails `notification could not be
rendered`.

The goldens are `server/internal/notify/pagerduty/testdata/trigger.json` and `resolve.json`.

### The summary of an open incident

When a rule joins a group that already fires, the trigger's summary names that rule:
`● Firing (2): API errors (new) + 1 more` (#783); the next repeat names the one that started first again.
Both have the incident's `dedup_key`. The summary is not kept steady for one reason: Pulsus Dash does not
hear of an incident that somebody resolved in PagerDuty. When a rule then joins, the same key opens a
**new** incident, and that page must name the rule it is for, not the one that was just closed.

So an event rule must not match on a name in the summary. Match on labels in `custom_details`, for
example `custom_details.labels.team` or a configured custom detail, which do not depend on which rule
leads. Whether PagerDuty shows a later trigger's summary on an incident that is already open is not
verified.

## Dedup key

`dedup_key` is one incident per **integration and lineage**. It is the lowercase hex HMAC-SHA256,
under the organisation's group key, of `pagerduty`, the alert group's key, the integration's uid
and the lineage's thread. A lineage is the run of one group's notifications to one receiver; the
dispatcher keeps it in Postgres. The key never carries the group's label names or values, and
it stays the same across repeats, restarts and leader failover. So:

- the group's first notification opens an incident;
- a repeat (the repeat interval, a new alert joining, one resolving while others fire) is a
  trigger under the same key and **updates** it;
- the group's resolved notification **resolves** it;
- when the group fires again after it resolved, or its lineage was retired, PagerDuty opens a new
  incident under a new key;
- two PagerDuty integrations (even with one routing key) open two incidents, and each closes its
  own.

A contact point with a PagerDuty integration always sends resolved notifications: the API refuses
`sendResolved: false` on it (`contact.delivery.sendResolved.pagerduty` at
`/delivery/sendResolved`). A test send has no lineage, so repeated tests of one integration
update one incident.

**Digests.** A PagerDuty notification is never coalesced into a digest (T16-015): one event carries
one incident's state. A send held by a rate limit waits for its token instead.

## Order: the latest notification wins

This order is PagerDuty's alone; every other integration gets each message of a group in turn
([order](alert-delivery.md#order)). A PagerDuty job never waits for an earlier one's retry.

Every PagerDuty event carries the group's current state, so only the latest one matters. Each job
has an **order lane** (its contact point, integration and lineage) and a place in it. The place is
taken while the dispatcher holds the group's lock, so it follows the order of the notifications.
When a job is about to be sent, under the lane's lock:

- **A newer job of its lane exists:** this one is **superseded** and never sent. Delivery
  history shows it `expired`, `superseded: newer notification`. It counts nothing against the
  integration's health unless it had already failed an attempt and no newer event of its incident
  was delivered; then that failure counts. Every attempt before the supersede shows in the contact
  point's health either way. For example, a
  trigger that is retrying after a 503, or waiting for a rate-limit token, when the resolve is
  queued: the resolve goes, the trigger never does. A newer job wins even if a paused rule then
  holds it: a member that only the older job carried waits for the resume or the repeat.
- **An earlier job of its lane is in flight:** this one waits (`waiting for an earlier
  notification of the group`) up to 5 s, or until the earlier claim expires, and looks again. A
  resolve never overtakes its trigger on the wire.
- **Otherwise** it is sent.

**Muted members keep the incident open.** When some alerts of a group resolve while the
others are muted (still firing, but covered by a [silence](silences.md) or an inhibition rule), PagerDuty gets nothing: the
incident stays open until no alert of the group fires or is muted, and then one resolve closes
it. A silence never ends an alert. When it is over and the alert still fires, a trigger with the same dedup key
updates the incident, or opens a new one if a person closed it.

A send starts only if it can end inside its claim. A worker that stalls after marking a send leaves
it to the claim's expiry, and the job is resent as an unknown outcome; another worker never sends
while the first one's request could still be running.

**Residual.** Delivery is at least once. A request held on the network beyond the send timeout (a
proxy, a stalled connection) can still reach PagerDuty after a later resolve and re-open the
incident. If that happens, resolve the incident in PagerDuty; the alert's next notification
carries its true state.

## When an alert group moves (retirement resolves)

The dispatcher **retires** a group's lineage when its receiver or route changes (re-route, an
integration added, removed or disabled; on the default route without a policy, also a rule that
stops notifying), or when the group empties (its alerts moved to another group). If the lineage still held an open incident, each enabled
PagerDuty integration of that contact point gets a resolve of it. It has the old lineage's key
and its lane, and reason `retired` or `emptied` in delivery history. A still-firing alert then
opens a new incident wherever it goes now. As long as a told alert is muted and no other fires, the incident
stays open ([the retirement of a lineage](alert-dispatcher.md#the-retirement-of-a-lineage)).

In an organisation with a notification policy, a rule that stops notifying retires no lineage:
nothing more is sent, and its open incident stays open until the alert itself ends, which resolves
it (reason `emptied`).

A resolve for an incident PagerDuty never opened (the trigger was refused or superseded) is
answered 202 and shows as delivered: it is not a failure.

**Deliberate edits do not chase old incidents:**

- **Routing key or region change.** It does not retire the lineage. The next notification
  (repeat, new alerts, resolve) goes to the new key with the same dedup key; the old service's
  open incident stays open.
- **Disabling, removing or deleting the integration** retires the lineage without a resolve to
  that integration; its open incident stays open.
- **Another contact point becomes the fallback.** A pipeline-health (meta) incident opened through
  the old fallback's PagerDuty integration stays open.
- In these cases, **resolve the incident in PagerDuty**. A still-firing group reaches the new key
  at its next repeat.
- Any change to a contact point's list of integrations (adding one, for example) retires its
  lineages. A still-firing alert's PagerDuty incident is then resolved and a new one opened (a
  new page), the same way every other integration gets a new `first` message.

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
| An incident stayed open | The routing key or region was changed, or the integration disabled, removed or deleted, while it was open (by design: resolve it in PagerDuty). Or a delayed request re-opened it (the residual above). |
| A job shows `superseded: newer notification` | A newer notification of the same incident was queued; it carries the current state. Not a failure. |
| A job waits with `waiting for an earlier notification of the group` | The previous event of that incident is still in flight; it follows it. |
| A send is refused `host` or `scheme` | The egress policy does not allow PagerDuty's host ([operating PagerDuty](../operations/alerting.md#pagerduty)). |
| A job fails `integration kind not supported` | A replica of an earlier release claimed it during a roll ([operating PagerDuty](../operations/alerting.md#pagerduty)). |

## Limits

- One-way: no acknowledgement or resolve from PagerDuty reaches Dash.
- Not a heartbeat receiver: the heartbeat (T16-018) is a firing `Watchdog` alert about once a
  minute under one group, so the API refuses a heartbeat contact point with a PagerDuty
  integration (`contact.isHeartbeat.pagerduty` at `/isHeartbeat`).
- `change` events, images and per-alert events are not sent; one event per notification.
- The routing key format is checked locally (32 letters and digits); whether PagerDuty accepts
  it is known only from a send (use the test send).
