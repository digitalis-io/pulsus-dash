# Slack integration

The Slack integration (kind `slack`, `server/internal/notify/slack`, #574, ALR-055) posts each
notification to a Slack **incoming-webhook URL**. It is a [delivery](alert-delivery.md)
integration like the [generic webhook](webhook.md): the body is rendered once per job, stored, and
sent byte-identical on every retry; the request goes out through the [egress client](egress.md).
Each notification is a new message: an incoming webhook returns no message id, so nothing is
threaded or updated in place. The Slack app (buttons, threads, ALR-057) is a later issue.

Design: T16 §4.9 and T16-014, T16-019, T16-022 in
[T16](../../designs/technical/T16-alert-evaluator.md); ALR-055, ALR-061, ALR-062 and ALR-068 in
[07](../../designs/product/07-alerting.md); T18-021 and T18-030 in
[T18](../../designs/technical/T18-security.md);
[ADR-0074](../../designs/adr/0074-delivery-claims-marks-and-stored-bodies.md). The body's
contract is [`wire/schemas/slack-webhook-v1.schema.json`](../../wire/schemas/slack-webhook-v1.schema.json)
(`contract:endpoints-v1`).

## Settings

```json
{"uid": "chat", "kind": "slack", "settings": {"url": {"value": "https://hooks.example.test/services/T000/B000/x"}}}
```

| Setting | Rule | Secret key |
|---|---|---|
| `url` | always a secret: absolute, `https` (or `http` with `egress.allow_http`), no user info, at most 2048 bytes, no whitespace, any host | `url` |

There is no other setting: the channel, name and icon are those of the incoming webhook. Unknown
members and case variants (`URL`, `channel`) are `contact.settings.unknown`; a bad or missing URL
is `contact.url.invalid` at `/url`; `null` settings are refused. The URL is sealed in the
[secret store](secrets.md) like the webhook's (`SecretSlots`: `/url` always) and read only inside
the send's `UseAll`. A uid keeps its kind: see [contact points](contact-points.md#kinds).

## The body

Rendered once per job by `Render` and stored. One line, without HTML escaping, fields in this
order:

```json
{"text":"● Firing (2): HighLatency · critical &amp; &lt;ops&gt;","attachments":[{"color":"#D0342C",
 "blocks":[{"type":"section","text":{"type":"mrkdwn","text":"*HighLatency* · critical\n● p99 …"}}]}]}
```

(Wrapped here.)

- **`text`** is the rendered title ([templates](templates.md), kind `slack`: finished and redacted)
  with `&`, `<` and `>` escaped, or `Alert notification` when it is blank. It is the
  notification's fallback text (push notifications, screen readers).
- **`color`**: resolved `#2EB67D`; else `#D0342C` when any alert still firing has `pulsus_state`
  `firing` (or none); else `#E8912D` when any is `error`; else `#8C8C8C` (NoData).
- **`blocks`** are the rendered mrkdwn text (`slack.text`: names in bold, `<url|Open in Alert
  Lens>` links) as one to ten `section` blocks of at most 3000 characters:
  - The text is split into **atoms** that are never cut: a link `<…>` (to the next `>` on the
    line), an entity (`&amp;`, `&lt;`, `&gt;`), a code span `` `…` `` within a line, else one
    character. An atom over 2999 characters degrades: a link to its label after `|` (or `[link]`
    without one), a code span to its inner text.
  - Lines are packed greedily into sections, joined by `\n`. A line that does not fit alone is cut
    at its last atom boundary within 2999 characters and `…` is added; its rest starts the next
    section.
  - At most ten sections: text left over cuts the tenth the same way (it ends in `…`), and
    nothing after it is read. An empty text is one section, `_No details_`. When text is left
    over, the message is rendered again (title and text) over the longest prefix of the alerts
    whose text fits in ten sections, so the message names no alert it does not carry; the
    render's `Kept` is that prefix and the rest count as truncated in the alert history (#576,
    `TestSlackMembershipKept`). The prefixes are tried downward from all but one alert and the
    first that fits is taken, so a template that depends on the number of alerts (`len .Alerts`)
    is honoured (`TestSlackMembershipCountTemplate`); after 64 renders the rest is searched by
    bisection, which is best-effort for such a template over more than 64 alerts. If not even the
    empty render fits, it is cut as above.
  - The text is tokenised in one linear pass (an unmatched `<` or backtick never rescans the
    line), atoms are produced only as the packing needs them, and the render's context ends the
    work (`TestSlackSectionsLinear`).
- Every field is on a closed list (`TestSlackFieldsClosed`): `text` and the section texts are the
  template engine's outputs; `color` and the two `type` members are fixed values. Nothing else of
  the notification reaches the body, so nothing passes the policy again here.

The golden bodies are `server/internal/notify/slack/testdata/firing.json`, `resolved.json`,
`nodata.json` and `error.json` (`TestSlackBodyGolden`); `TestSlackChunksExact` pins the cuts.

## The request

| Header | Value |
|---|---|
| `Content-Type` | `application/json` |
| `User-Agent` | `pulsus-dash/<version>` |
| `Idempotency-Key` | `"<64 hex of the job key>"`, as the webhook (Slack ignores it) |

The stored body is POSTed once per attempt; redirects are never followed (a 3xx is refused as
`redirect`).

**Order.** The messages of one alert group are posted in order: a request starts only after the one before it was
answered. A message can also list an alert that ended earlier, when it passed a message that had to wait:
[order](alert-delivery.md#order).

## Answers and errors

| Answer | Outcome |
|---|---|
| 2xx | `delivered` |
| 429 | `rate_limited`, retried no earlier than its `Retry-After` |
| 408, 425, 5xx | retried (T16-014 backoff) |
| any other | `failed`, permanent |

Slack answers an error with a short plain-text token. The client keeps the first 64 bytes of the
answer (`egress.Request.Peek`) and, **only when that is the whole body**, matches it (trimmed)
exactly against Slack's tokens: `invalid_payload`, `invalid_blocks`, `invalid_attachments`,
`no_text`, `too_many_attachments`, `invalid_token`, `action_prohibited`,
`posting_to_general_channel_denied`, `channel_not_found`, `channel_is_archived`, `no_service`,
`no_team`, `team_disabled`, `user_not_found`, `rollup_error`. Anything else is `other`. The peek is
cleared at once; no other byte of the answer is kept. The reason is part of the fixed error text,
so rows and logs show for example:

```
send failed: receiver answered HTTP 404 (channel_not_found)
send failed: receiver answered HTTP 400 (other)
```

A test send ([contact points](contact-points.md#test-send)) answers `failed`, `status` 403, class
`http_status` for a revoked webhook (`invalid_token`).

**Troubleshooting.** `channel_not_found`, `channel_is_archived` and `no_service` mean the webhook
was removed or its channel archived: create a new incoming webhook and replace the URL.
`invalid_token` means it was revoked. `invalid_blocks` or `invalid_payload` should not happen
(the body is checked against the contract); report it with the job id.

## Limits

- The request deadline is the contact point's timeout (at most 30 s); connecting and the TLS
  handshake take at most 5 s each (T18-021).
- A body is at most ten sections of 3000 characters and a 1500-character title: far under the
  4 MiB stored-body limit.

## Tests

`TestSlackBodyGolden`, `TestSlackChunksExact`, `TestSlackFieldsClosed`, `TestSlackSettings`,
`TestSlackReason`, `TestSlackSectionsLinear` (`server/internal/notify/slack`); `TestSlackDelivery` (`itest:slack-delivery`)
and `TestTestSendSlackAndEmail` (`contract:test-notification`).
