# Generic webhook

The generic webhook is the first [delivery](alert-delivery.md) integration (kind `webhook`,
`server/internal/notify/webhook`, ALR-055). It POSTs (or PUTs) a JSON body to a URL with optional
custom headers, basic or bearer authentication, and an HMAC-SHA256 signature. Its requests go out
through the [egress client](egress.md).

Design: T16 §4.9 in [T16](../../designs/technical/T16-alert-evaluator.md); ALR-055 and ALR-062 in
[07](../../designs/product/07-alerting.md); T16-022 and T16-038;
[ADR-0074](../../designs/adr/0074-delivery-claims-marks-and-stored-bodies.md). The body's
contract is [`wire/schemas/webhook-v4.schema.json`](../../wire/schemas/webhook-v4.schema.json)
(`contract:endpoints-v1`).

## Settings

An integration in `contact_points.integrations` is `{"uid", "kind": "webhook", "disabled",
"settings"}`. A secret setting is stored as `{"ref": "<uuid>"}` of a
[secret store](secrets.md) row owned by `"<integration uid>.<key>"`. Unknown settings are refused.

Through the [contact points API](contact-points.md) a secret setting is written as a
`SecretInput` (`{"value": "…"}` sets it, `null` clears it, absent, `{"keep": true}` or an echoed
status keeps it) and read as a `SecretStatus` (`{"set", "last4", "rotated_at"}`). `Validate`
sees a set slot as `{"value": "…"}` and checks that value too; a kept slot is `{"ref"}`.
`SecretSlots` (`notify.SecretLayout`) names the slots from the settings' shape without reading
them: `/url` always, `/headers/<i>/secretValue` for a header without a plain `value`,
`/auth/password` for basic, `/auth/token` for bearer, and `/signing/secret` when `signing` is an
object. A secret form anywhere else is refused with `secret.inactive`.

`CheckShape` (`notify.ShapeChecker`), run by the API before any slot is discovered and first in
`Validate`, checks the exact structure: a case variant (`Auth`, `URL`, `Value`) or an unknown
member is `contact.settings.unknown` at its pointer and is not descended into; an explicit `null`
where none is allowed (`method`, `maxAlerts`, `auth`, `headers` and every string; `signing`,
`tls` and secret slots may be `null`) or a wrong type is `contact.<path>.invalid`; a present
`auth` needs `kind` and a header needs `name`; `method` must be `POST` or `PUT` and `auth.kind`
`none`, `basic` or `bearer` when present (an empty string is refused); a secret member the other
members leave unused (`auth.password` unless `basic`, `auth.token` unless `bearer`, a header's
`secretValue` beside a plain `value`) is `secret.inactive` even when `null`; more than 20 headers is
`contact.headers.invalid`; a secret form where no secret belongs is `secret.inactive`. Omitted
optional members are fine. Go's decoder matches names case-insensitively and turns `null` into a
zero value, so without this a variant could shadow the checked member, or a `null` be stored.

| Setting | Rule | Secret key |
|---|---|---|
| `url` | always a secret (ALR-062): absolute, `https` (or `http` with `egress.allow_http`), no user info, at most 2048 bytes | `url` |
| `method` | `POST` (default) or `PUT` | — |
| `maxAlerts` | 0 to 1000; 0 sends every alert | — |
| `headers` | at most 20 `{name, value}` or `{name, secretValue}`, exactly one of the two | `header.<lower-case name>` |
| `auth` | `{kind: none \| basic \| bearer}`: basic has `username` (no `:`) and `password`; bearer has `token`. A `password` or `token` the kind does not use is refused (it would be neither sealed nor sent) | `auth.password`, `auth.token` |
| `signing` | null, or `{secret, header, timestampHeader}`: the secret at least 16 bytes; the headers default to `X-Pulsus-Signature` and `X-Pulsus-Timestamp`. The two names must differ, and neither may be (ignoring case) `Idempotency-Key`, `Authorization`, `Content-Type`, `User-Agent`, another header the custom headers may not set, or a custom header's name | `signing.secret` |
| `tls` | null, or `{caCertPem, serverName}`: the PEM at most 64 KiB, all certificates parsing; extra trusted CAs | — |

**Header rules.**

- A name matches `^[A-Za-z0-9-]{1,64}$` and is unique ignoring case.
- A value is at most 4 KiB, with no CR, LF or NUL.
- These names are refused: `Host`, `Content-Length`, `Content-Type`, `Transfer-Encoding`,
  `Connection`, `Upgrade`, `TE`, `Trailer`, any `Proxy-*`, `Idempotency-Key`, the two signing
  headers, and `Authorization` when `auth` is set.

The secret field, the field validator, the URL and PEM checks and the shape checker are in
`server/internal/notify/form`, shared with the [Slack](slack.md) and [email](email.md)
integrations (#574). A uid keeps its kind: a save that turns this webhook's uid into another kind
is refused ([contact points](contact-points.md#kinds)).

`Validate` returns every invalid setting as a `notify.ConfigError` field. The pointer is a JSON
pointer into the settings, for example `/headers/1/name`. The message key is
`contact.<path without indices>.invalid`, for example `contact.headers.name.invalid`.

## The request

| Header | Value |
|---|---|
| `Content-Type` | `application/json` |
| `User-Agent` | `pulsus-dash/<version>` |
| `Idempotency-Key` | `"<64 hex of the job key>"`, a quoted structured-field string; the same on every retry and resend |
| custom headers, `Authorization` | as configured (`Basic base64(user:password)` or `Bearer <token>`) |
| `X-Pulsus-Timestamp`, `X-Pulsus-Signature` | with `signing`: the Unix time in seconds, and `sha256=<hex HMAC-SHA256(secret, timestamp + "." + body)>` |

The body is the job's stored bytes, sent verbatim. Redirects are never followed: a 3xx is a
permanent failure, and its `Location` is never read. Only the status, the content type class and
the drained length of the answer are kept. A non-2xx answer becomes `*secrets.HTTPStatus` with the
parsed `Retry-After`.

**Verifying a signature.** The receiver recomputes `HMAC-SHA256(secret, ts + "." + raw body)`
over the exact bytes it received, then compares it in constant time with the hex after `sha256=`.
It should reject timestamps too far from its own clock (for example 5 minutes) to stop replays,
and drop duplicates by `Idempotency-Key`:

```go
mac := hmac.New(sha256.New, secret)
mac.Write([]byte(r.Header.Get("X-Pulsus-Timestamp") + "."))
mac.Write(body)
ok := hmac.Equal([]byte("sha256="+hex.EncodeToString(mac.Sum(nil))), []byte(r.Header.Get("X-Pulsus-Signature")))
```

## The body

Rendered once per job by `Render` and stored; v4-compatible. Fields are in this order, and maps are
sorted by key:

```json
{"version":"4","groupKey":"d4061866bc333de2…","truncatedAlerts":1,"status":"firing",
 "receiver":"SRE pager","groupLabels":{"alertname":"HighLatency"},
 "commonLabels":{"alertname":"HighLatency","team":"sre"},
 "commonAnnotations":{"summary":"p99 latency above 500 ms"},"externalURL":"https://dash.example.test",
 "alerts":[{"status":"firing","labels":{"alertname":"HighLatency","instance":"a","team":"sre"},
   "annotations":{"summary":"p99 latency above 500 ms"},"startsAt":"2026-12-03T12:00:00Z",
   "endsAt":"0001-01-01T00:00:00Z","generatorURL":"https://dash.example.test/alerting/rules/high-latency",
   "fingerprint":"00000000000000a1"}],
 "idempotencyKey":"0102…1f20","notificationReason":"first",
 "title":"● Firing (1): HighLatency · SEV2","message":"● Firing HighLatency: p99 latency above 500 ms\n  since …"}
```

(Wrapped here; the body itself is one line, without HTML escaping.)

- `receiver` is the contact point's name, and `externalURL` is `server.public_url`.
- `fingerprint` is 16 hex of the instance's `labels_hash`. `endsAt` is `0001-01-01T00:00:00Z`
  while the alert fires.
- Alerts are ordered firing first, then by `startsAt`, then by fingerprint (`SelectAlerts`, before
  the templates render, so the message describes exactly the alerts sent).
- `maxAlerts` keeps the first N. A body over 4 MiB drops alerts from the end, renders `title` and
  `message` again over the alerts kept, and re-encodes, for up to seven rounds; the eighth takes
  the longest prefix that fits with the worst-case title (6 000 bytes escaped) and message
  (1 572 864 bytes escaped) and renders once more. All drops are counted in `truncatedAlerts`.
- `title` and `message` (#573) are the rendered title and text: the contact point's overrides, else
  the defaults ([templates](templates.md)), already finished and redacted by the template engine;
  the body copies them unchanged. They are always written (empty strings at worst), and are
  optional in the schema because a body stored by a schema-14 binary has neither and is still sent
  as stored.
- `groupKey` is the lowercase hex HMAC-SHA256 of the internal group key under the organisation's group key: stable per aggregation group, so a receiver can still group by
  it, but it never carries the group's label names or values (a policy over the whole internal
  key could not mask them per key), and a keyed hash cannot be guessed from low-entropy label
  values. The group key is 32 random bytes per organisation, created on first use under an
  organisation lock (concurrent first uses agree on one key) and sealed in the
  [secret store](secrets.md) as an organisation-owned secret (owner `orgs`, field
  `notify.group-key`, written by the `system` actor). It is read only inside `Use`; if the store
  cannot unseal it, the job fails like any secret error (`secret not usable`). It is not rotated
  yet ([#603](https://github.com/digitalis-io/pulsus-dash/issues/603)).
- Every string taken from the notification, the contact point or the configuration (label and
  annotation keys and values, `receiver`, `externalURL`, `notificationReason`, and each alert's
  `generatorURL`) passes the [redaction policy](alert-delivery.md#one-job) first. The
  fixed-format, service-generated values are exempt, so a tenant rule cannot break the wire
  format: the constant `version`, `status` and each alert's `status` (`firing` or `resolved`),
  `fingerprint` (16 hex), the times, the counts, `idempotencyKey` and the keyed `groupKey`.
- The closed lists of `TestRenderFieldsClosed` classify every field: applied here, rendered
  (`title`, `message`: the engine's outputs) or exempt.
- Label and annotation keys pass the policy too (fail closed like values). Keys are taken in
  sorted original order; a redacted key equal to one already kept gets the first free suffix `#2`,
  `#3`, …, so both are kept and the rendering is deterministic.

The golden bodies are `server/internal/notify/webhook/testdata/firing.json` and `resolved.json`.

## Limits and errors

- The request deadline is the contact point's timeout (at most 30 s). Connecting and the TLS
  handshake take at most 5 s each.
- The response body is drained and counted up to 10 MiB, then dropped.
- A stored URL that fails the checks at send time, or a missing secret, is class `internal`
  (`send failed: internal error during send`).
- For transport failures, see the [classification table](alert-delivery.md#classification-and-retries).
- mTLS client certificates, OAuth2 client credentials and a proxy are
  [#602](https://github.com/digitalis-io/pulsus-dash/issues/602).
