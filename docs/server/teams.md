# Microsoft Teams integration

The Microsoft Teams integration (kind `teams`, `server/internal/notify/teams`, #755, ALR-055) posts
each notification as an **Adaptive Card** to the URL of a Teams **Workflows** webhook. It is a
[delivery](alert-delivery.md) integration like the [generic webhook](webhook.md): the card is
rendered once per job, stored, and sent byte-identical on every retry; the request goes out through
the [egress client](egress.md).

It is **one-way**. The webhook returns no message id, so each notification is a new card: nothing is
threaded or updated in place, and a resolved notification posts a new, green card. The Teams app with
buttons that act (acknowledge, silence; ALR-057) is not built.

Design: T16 §4.9, §4.10 and T16-014, T16-019, T16-022 in
[T16](../../designs/technical/T16-alert-evaluator.md); ALR-055, ALR-061 and ALR-062 in
[07](../../designs/product/07-alerting.md); T18-020, T18-021 and T18-030 in
[T18](../../designs/technical/T18-security.md);
[ADR-0074](../../designs/adr/0074-delivery-claims-marks-and-stored-bodies.md). The body's contract is
[`wire/schemas/teams-card-v1.schema.json`](../../wire/schemas/teams-card-v1.schema.json)
(`contract:endpoints-v1`).

## Settings

```json
{"uid": "team", "kind": "teams", "settings": {"url": {"value": "https://flows.example.test/workflows/0123/triggers/manual/paths/invoke?api-version=1&sig=x"}}}
```

| Setting | Rule | Secret key |
|---|---|---|
| `url` | always a secret: absolute, `https`, no user info, at most 2048 bytes, no whitespace, any host | `url` |

There is no other setting: the flow decides the channel or chat and the name the card is posted
under. A bad or missing URL is `contact.url.invalid` at `/url`; unknown members and case variants
are `contact.settings.unknown`; `null` settings are refused.

**The URL is a credential**: its query carries the signature that authorises a post. So:

- It must be `https`, **also when `egress.allow_http` is on**.
- It is sealed in the [secret store](secrets.md) and opened only inside the send's `UseAll`. It is in
  no job, attempt row, log or error text; every error is a fixed text.
- It keeps **no `last4`** (`notify.SecretSlot.NoLast4`): the URL ends in the signature, so its last
  characters would be part of it. The API reads it as `{"set": true, "rotated_at": "…"}`.
- Its **host** alone is recorded, as for every integration, for [host rate
  limits](contact-points.md#rate-limits-and-digests).

## The card

One line of JSON, without HTML escaping: a `message` with one Adaptive Card, version 1.2, full
width. From top to bottom:

- **Header.** The rendered title ([templates](templates.md), or `Alert notification` when it is
  blank) and a line with the state in words, the number of firing and resolved alerts, and the
  incident's number if there is one: `Firing · 2 firing, 1 resolved · INC-42`. Its style is the
  colour:

  | Notification | Style |
  |---|---|
  | resolved | `good` |
  | an alert fires; the most severe is SEV1, SEV2, `critical`, `error`, or has another or no severity | `attention` |
  | …is SEV3 or `warning` | `warning` |
  | …is SEV4 or `info` | `accent` |
  | …is `none` (the heartbeat) | `emphasis` |
  | the status is firing but no alert in it fires (a pipeline alert that resolved and fired again: its earlier end is sent first) | `attention` |
  | none fires, one is in state Error | `warning` |
  | every firing alert is NoData | `emphasis` |

  In a [digest](alert-delivery.md#the-send-log-and-digests) that carries an alert more than once, the
  colour, state and counts take it once, as last sent: one that fired and then resolved is resolved.
  The severity is read after redaction, so a protected `severity` shows `attention`.

- **Text.** The rendered text, a block per line; a blank line starts a paragraph. The default is
  `pulsus.teams`: the plain default without its links, which are buttons here.
- **Labels.** The group labels, then the other common labels, each sorted, as `key: value`. At most
  ten, then `+ N more labels`. A key is cut at 64 characters and a value at 256. The internal labels
  `alertstate`, `pulsus_state`, `pulsus_rule_uid`, `pulsus_system` and `pulsus_meta` are neither shown nor counted.
- **Buttons.** `Rule: <name>` and `Chart: <name>` (the Alert Lens link of the rule's first alert in
  the notification) for at most three rules, since Teams shows at most six buttons. They need
  `server.public_url`. A URL that is not absolute `http(s)`, is over 2048 bytes, or that the
  redaction policy would change has no button.

All text is in `TextRun` elements, which show Markdown, HTML and mentions as they are written: a
label value cannot add a link or notify anyone. The title and text are the template engine's
outputs, already redacted; labels, names, URLs and the incident number pass the policy here, a label's
value under its own key also in a button, so a protected `alertname` is masked there too (T16-019).

The golden cards are `server/internal/notify/teams/testdata/firing.json` and `resolved.json`.

## Size limit

Teams refuses a message over 28 KB. The whole body is at most **24 000 bytes**, which leaves room for
the envelope the flow adds. Labels (4000 bytes) and buttons (6000 bytes) have their own bounds; the
text takes the rest.

When the text does not fit, the notification is rendered again over the longest prefix of its alerts
whose text fits, and the card says `+ N more alerts not shown`. The title and the state line
still speak for every alert. The alerts left out count as truncated in the alert history (`Kept`, #576). The search is the
[Slack integration's](slack.md#the-body), except that the first alert is always carried: if it does
not fit alone, its text is cut and ends in `…`. A [digest](alert-delivery.md#the-send-log-and-digests)
that would be cut is sent with fewer members instead.

## The request

| Header | Value |
|---|---|
| `Content-Type` | `application/json` |
| `User-Agent` | `pulsus-dash/<version>` |
| `Idempotency-Key` | `"<64 hex of the job key>"`, as the webhook (Workflows ignores it) |

The stored body is POSTed once per attempt; redirects are never followed.

**Order.** The cards of one alert group are posted to the flow in order: a request starts only after the one before
it was answered. The flow may still post them in another order. A card can also list an alert that ended earlier,
when it passed a message that had to wait: [order](alert-delivery.md#order).

## Answers and errors

| Answer | Outcome |
|---|---|
| 2xx (Workflows answers 202) | `delivered` |
| 429 | `rate_limited`, retried no earlier than its `Retry-After` |
| 408, 425, 5xx | retried (T16-014 backoff) |
| 3xx | `failed`, refused as `redirect` |
| any other 4xx | `failed`, permanent |

Nothing of the answer's text is kept: the error is, for example, `send failed: receiver answered
HTTP 401`.

**202 means the flow accepted the card, not that Teams shows it.** The flow posts afterwards, and
Dash is not told if that fails (the channel was deleted, or the flow's owner lost access). Look at
the flow's run history in Workflows.

**A duplicate card is possible** when the flow took a card but the attempt did not end in a 2xx: a
timeout or a reset connection after the request left, a 408 or 5xx answered after the flow accepted
it, or a server that stopped before recording the answer. The retry posts a second card, since
Workflows has no deduplication key.

**Troubleshooting.**

| Symptom | Cause and fix |
|---|---|
| 400 | the flow does not take a Teams webhook request, or its trigger was changed: use the template that posts to a channel when a webhook request is received |
| 401, 403 | the URL is incomplete (its signature was cut off when copied), or the flow was changed to accept only signed-in callers, which this integration cannot do: copy the URL again and replace it |
| 404 | the flow was deleted or turned off: create one and replace the URL |
| `delivered`, but no card | the flow failed after accepting it: see its run history |
| no buttons | `server.public_url` is not set |

## Limits

- The older connector ("Incoming Webhook") URLs are retired by Microsoft and not supported.
- The request deadline is the contact point's timeout (at most 30 s).
- **Rolling upgrade.** There is no migration. A server of an earlier release does not know the kind:
  a Teams job it claims fails `integration kind not supported`. Add the integration after every
  replica is upgraded, and remove it before a rollback.

## Tests

`TestTeamsCardGolden`, `TestTeamsCardColour`, `TestTeamsLabelsTruncated`, `TestTeamsButtons`,
`TestTeamsSizeLimit`, `TestTeamsRerenderErrors`, `TestTeamsProtectedLabels`, `TestTeamsFieldsClosed`, `TestTeamsSettings`,
`TestTeamsSend` (`server/internal/notify/teams`); `TestTeamsDefaultText` (the default text); `TestPackTeamsDigestState` (digests);
`TestRefireTeams` (the pipeline watchdog's refire, on PostgreSQL 15 and 16);
`TestTeamsDelivery` (`itest:teams-delivery`) and `TestTeamsContactPoint`
(`itest:teams-contact-point`), on PostgreSQL 15 and 16.
