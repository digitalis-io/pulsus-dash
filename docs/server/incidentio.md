# incident.io integration (HTTP alert source)

The incident.io integration (kind `incidentio`, `server/internal/notify/incidentio`, #756, ALR-055) posts
one event per notification to an incident.io **HTTP alert source**. An alert group opens one alert there,
and its end resolves it. incident.io's own alert routes decide whether that alert pages somebody. It is
one-way: an acknowledgement or a resolve made in incident.io does not come back (two-way sync is a later
step, ALR-058).

It behaves as [PagerDuty](pagerduty.md) does: the same key per integration and lineage, the same order (the
latest notification wins), and the same refusals. This page says what is its own.

Design: T16 §4.9 (*incident.io, as built*), T16-014, T16-015, T16-019 and T16-022 in
[T16](../../designs/technical/T16-alert-evaluator.md); ALR-055, ALR-060, ALR-061, ALR-062, ALR-067 and
ALR-068 in [07](../../designs/product/07-alerting.md); T18-021 in
[T18](../../designs/technical/T18-security.md);
[ADR-0074](../../designs/adr/0074-delivery-claims-marks-and-stored-bodies.md) and
[ADR-0086](../../designs/adr/0086-messages-of-a-group-are-claimed-in-order.md). The wire contract is
[`wire/schemas/incidentio-alert-event-v2.schema.json`](../../wire/schemas/incidentio-alert-event-v2.schema.json).

## Settings

```json
{"uid": "oncall", "kind": "incidentio", "settings": {
  "url": "https://api.incident.io/v2/alert_events/http/01J8Z3K4M5N6P7Q8R9S0T1V2W3",
  "token": {"value": "<the token of the source>"}}}
```

| Pointer | Rule | Error key |
|---|---|---|
| `/url` | required; exactly `https://api.incident.io/v2/alert_events/http/` and the source's ID (1 to 64 letters, digits, `_` or `-`). No query, so no `?token=`; no other host, port, user or path | `contact.url.invalid` |
| `/token` | required; a secret (secret key `token`): 1 to 512 visible ASCII characters, without `Bearer` | `contact.token.invalid` |

The URL is not a secret: it is read back as it was saved. The token is write-only
([secrets](secrets.md)): it reads as `{set, last4, rotated_at}`.

**The host is fixed**, whatever `egress.allow_http` says, so that a changed URL cannot send the token to
another host. incident.io is not known to serve other API hosts; if it does, their URLs are refused at the save.

**A token belongs to one source.** A save that keeps the token while the URL changes is refused with
`contact.secret.rebind_required` at `/token` (`BindSecrets` compares the new URL with the stored one). Send
the new source's token with it.

## The event

Each job renders one event into the stored body. The token is not in it.

```json
{"title": "● Firing (2): API errors + 1 more · SEV2",
 "status": "firing",
 "deduplication_key": "<64 hex digits>",
 "description": "<the text, as Markdown>",
 "source_url": "https://dash.example.test/alerting/rules/api-errors?fp=…&from=…&to=…",
 "metadata": {"severity": "error", "firing": 2, "resolved": 0, "incident": "INC-42",
              "labels": {"alertname": "API errors", "team": "payments"}}}
```

| Member | Value |
|---|---|
| `title` | the [notification title](templates.md), at most 250 characters (blank: `Alert notification`). By default it names the rules that fire ([the name](templates.md#the-name-in-the-title)) |
| `status` | `resolved` for a resolved notification, else `firing` |
| `deduplication_key` | one per integration and lineage: PagerDuty's [dedup key](pagerduty.md#dedup-key) with the prefix `incidentio` |
| `description` | the notification text: up to ten alerts, each with its summary, start and chart link. Omitted when empty |
| `source_url` | the [Alert Lens link](alert-links.md) of the first alert that has a rule: the rule at the alert's time range. Omitted when no alert has one, or when the redaction policy changed the link: it would open nothing |
| `metadata.severity` | `critical`, `error`, `warning` or `info`, by the rules of PagerDuty's [`auto`](pagerduty.md#severity); a test send is `info` |
| `metadata.firing`, `metadata.resolved` | the counts of the alerts in the notification |
| `metadata.incident` | `INC-n`, on an incident group's notification only |
| `metadata.labels` | the group's common labels, always an object |

A resolve has the same members, because incident.io requires `title` and `status` on it. The resolve of a
retired lineage ([when an alert group moves](pagerduty.md#when-an-alert-group-moves-retirement-resolves)) lists
no alerts, so it has no `source_url` and no labels.

**Markdown.** incident.io renders `description` as Markdown, so the text is rendered in the
[Markdown mode](templates.md#the-markdown-mode): a label or an annotation cannot make a link, an image or a tag.

**Redaction** (T16-019). `title` and `description` are the template engine's finished, redacted outputs. The
labels pass the organisation's policy under their own keys, the severity under `severity`, and `source_url`
with no key. A policy failure fails the job as for every kind.

**Size.** An event over 64,000 bytes cuts `description` at a character boundary and ends it with `…`. One that
does not fit even then fails `notification could not be rendered`. incident.io publishes no limit: this one is
ours.

The goldens are `server/internal/notify/incidentio/testdata/` `firing.json`, `resolved.json` and
`retired.json`.

## The life of an alert

| What happens | incident.io gets | What a person sees |
|---|---|---|
| A group starts to fire | `firing`, a new key | one alert; whether it pages is decided by their routes |
| Another alert joins, one of several ends, or a repeat | `firing`, the same key | still one alert. **No new page is promised**, not even for a more severe alert. It may keep its first title and text |
| The last alert ends | `resolved`, the same key | the alert resolves |
| The group fires again later | `firing`, a new key | a new alert, which can page |
| Somebody resolves it there while it still fires here | `firing`, the same key, at the next change or repeat | a new alert |
| A [silence](silences.md) on an alert that still fires is over | `firing`, the same key | the alert goes on; a new one if somebody resolved it there. That is by the published API and was never tried on the real service |
| The alerts are re-routed, or the group empties | `resolved` | the old alert closes |
| The URL is changed, or the integration disabled, removed or deleted | nothing at the old source | the alert stays open there: resolve it by hand. The form says so |

**Order.** The latest notification wins, exactly as for PagerDuty
([order](pagerduty.md#order-the-latest-notification-wins)): a resolve does not wait for the retries of an
older page, and an older one is skipped (`superseded: newer notification`). A request that is held on the
network beyond our timeout can still reopen an alert.

**No digests.** Over a rate limit, each group's latest notification waits for its token.

**Refusals.** A contact point with this integration, enabled or not, refuses `sendResolved: false`
(`contact.delivery.sendResolved.incidentio`) and being the heartbeat (`contact.isHeartbeat.incidentio`), on
create, on save and when a role is moved. On a contact point with PagerDuty too, the key names the first of
the two.

## The request

`POST` to the URL with `Authorization: Bearer <token>`, `Content-Type: application/json`, `User-Agent:
pulsus-dash/<version>` and the job's `Idempotency-Key`. The body is the stored event. Redirects are not
followed, and nothing of the answer's body is kept.

| Answer | What it means there | Outcome (T16-014) |
|---|---|---|
| 202 (any 2xx) | accepted for processing. Not: somebody was paged | delivered |
| 429 | over the source's limit; the event was dropped | `rate_limited`, retried after `Retry-After` when sent, else the backoff |
| 409 | "likely a concurrent update" | `retrying`, with the reason `conflict`. For this kind only: any other receiver's 409 is permanent |
| 408, 425, 5xx, a timeout, a connection error | temporary | `retrying`; a repeat of an event changes nothing while the alert is open |
| 400, 413, 422 | the event was refused | failed at once |
| 401, 403 | wrong token | failed at once |
| 402 | the account has no credits left for this | failed at once |
| 404 | the source was deleted | failed at once |
| 3xx | | refused `redirect` |

## Test send

A test is a real alert: it pages if their routes page. It is marked `[TEST]`, has severity `info`, and stays
open until somebody resolves it in incident.io. Repeated tests of one integration belong to the same alert.

## Troubleshooting

| Symptom | Cause and fix |
|---|---|
| The test was accepted, and nobody was paged | No alert route in incident.io takes this source, or its conditions leave out severity `info`. Look at the alert on the source's page |
| The test fails with 401 | The token is another source's, or was replaced. Copy both the URL and the token again |
| The test fails with 402 | The incident.io account has no credits left. Nobody is paged until that is fixed |
| An alert stayed open | The URL was changed, or the integration disabled, removed or deleted, while it was open. Or a delayed request reopened it. Resolve it there |
| A more severe alert joined, and nobody was paged again | One alert per group: group by more labels ([user guide](../user/alerting.md#incidentio)) |
| Many `rate_limited` attempts | A source takes 120 requests a minute with a burst of 60: set a rate limit ([operating incident.io](../operations/alerting.md#incidentio)) |
| A job fails `integration kind not supported` | A replica of an earlier release claimed it during a roll ([operating incident.io](../operations/alerting.md#incidentio)) |

## Limits, and what is not verified

- One-way. One alert per alert group: there is no setting for one alert per alert.
- No settings for the severity or for more metadata.
- Tests run against a stand-in (`notifytest.IncidentSources`), written after incident.io's published API. **No
  real account was used.** Not verified against the service:
  - whether a later event changes the title and the text of an open alert;
  - how it answers a resolve for a key that it does not know (the stand-in answers 202);
  - whether its 429 has a `Retry-After`;
  - its size limits;
  - whether its Markdown honours a backslash escape. If not, a `\` shows before a character such as `[` or `*` that a
    label or a summary holds;
  - whether its Markdown keeps single line breaks. The default text puts each alert, its start and its link on lines of
    their own; if single breaks become spaces, they run together into one paragraph;
  - whether there are API hosts other than `api.incident.io`.
