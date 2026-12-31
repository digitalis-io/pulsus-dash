# Generic webhook

The generic webhook is the first [delivery](alert-delivery.md) integration (kind `webhook`,
`server/internal/notify/webhook`, ALR-055). It POSTs (or PUTs) a JSON body to a URL with optional
custom headers, basic, bearer or OAuth2 client-credentials authentication, a TLS client
certificate, and an HMAC-SHA256 signature. Its requests go out through the
[egress client](egress.md).

Design: T16 §4.9 in [T16](../../designs/technical/T16-alert-evaluator.md); ALR-055 and ALR-062 in
[07](../../designs/product/07-alerting.md); T16-022 and T16-038;
[ADR-0074](../../designs/adr/0074-delivery-claims-marks-and-stored-bodies.md);
[ADR-0085](../../designs/adr/0085-credential-requests-in-webhook-delivery.md) (OAuth2 token
requests, #602); T18-021 and T18-030 in [T18](../../designs/technical/T18-security.md). The body's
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
`/auth/password` for basic, `/auth/token` for bearer, `/auth/clientSecret` for oauth2,
`/signing/secret` when `signing` is an object, and `/tls/clientCert` and `/tls/clientKey` when
`tls` is an object. A secret form anywhere else is refused with `secret.inactive`.

`CheckShape` (`notify.ShapeChecker`), run by the API before any slot is discovered and first in
`Validate`, checks the exact structure: a case variant (`Auth`, `URL`, `Value`) or an unknown
member is `contact.settings.unknown` at its pointer and is not descended into; an explicit `null`
where none is allowed (`method`, `maxAlerts`, `auth`, `headers` and every string; `signing`,
`tls` and secret slots may be `null`) or a wrong type is `contact.<path>.invalid`; a present
`auth` needs `kind` and a header needs `name`; `method` must be `POST` or `PUT`, `auth.kind`
`none`, `basic`, `bearer` or `oauth2` and `auth.clientAuth` `basic` or `body` when present (an
empty string is refused); a member the other members leave unused (`auth.password` unless
`basic`, `auth.token` unless `bearer`, `auth.clientSecret` unless `oauth2`, `auth.username` with
`oauth2`, a header's `secretValue` beside a plain `value`) is `secret.inactive` even when `null`; more than 20 headers is
`contact.headers.invalid`; a secret form where no secret belongs is `secret.inactive`. Omitted
optional members are fine. Go's decoder matches names case-insensitively and turns `null` into a
zero value, so without this a variant could shadow the checked member, or a `null` be stored.

| Setting | Rule | Secret key |
|---|---|---|
| `url` | always a secret (ALR-062): absolute, `https` (or `http` with `egress.allow_http`), no user info, at most 2048 bytes, no whitespace (#755; a URL stored before that rule is still sent) | `url` |
| `method` | `POST` (default) or `PUT` | — |
| `maxAlerts` | 0 to 1000; 0 sends every alert | — |
| `headers` | at most 20 `{name, value}` or `{name, secretValue}`, exactly one of the two | `header.<lower-case name>` |
| `auth` | `{kind: none \| basic \| bearer \| oauth2}`: basic has `username` (no `:`) and `password`; bearer has `token`; oauth2 is [below](#oauth2-client-credentials). A secret the kind does not use is refused (it would be neither sealed nor sent) | `auth.password`, `auth.token`, `auth.client_secret` |
| `signing` | null, or `{secret, header, timestampHeader}`: the secret at least 16 bytes; the headers default to `X-Pulsus-Signature` and `X-Pulsus-Timestamp`. The two names must differ, and neither may be (ignoring case) `Idempotency-Key`, `Authorization`, `Content-Type`, `User-Agent`, another header the custom headers may not set, or a custom header's name | `signing.secret` |
| `tls` | null, or `{caCertPem, serverName, clientCert, clientKey}`: the PEM at most 64 KiB, all certificates parsing; extra trusted CAs (they also verify the OAuth2 token endpoint). The [client certificate](#client-certificates) and its key are two secrets | `tls.cert`, `tls.key` |
| `urlScheme`, `auth.binding`, `tls.clientCertNotAfter` | read-only, written by the server (`BindSecrets`); a client's value is dropped. Ordinary settings never gain them | — |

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
| custom headers, `Authorization` | as configured (`Basic base64(user:password)`, `Bearer <token>`, or `Bearer <access token>` with oauth2) |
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

**Order.** The requests of one alert group arrive in order: one starts only after the one before it was answered.
A request that timed out may still be processed late by your service. After a long wait (a paused rule, a long
`Retry-After`) a newer message can pass an older one. It then also lists the alerts that ended in the older one,
`resolved` with their own `endsAt`, and the older one is not sent: [order](alert-delivery.md#order).
`status` is that of the group: it can be `firing` in a request that lists only alerts that ended, when an earlier request told of others that still fire
([what is left of an older message](alert-delivery.md#nothing-older-than-what-was-sent)).

## Client certificates

`tls.clientCert` and `tls.clientKey` (#602) make the webhook present a TLS client certificate
(mutual TLS). They are both set or both absent; writing one needs the other written in the same
save (`contact.secret.pair_required` at the missing one). A written value is checked:

| Member | Rule | Message key on failure |
|---|---|---|
| `clientCert` | PEM certificates (a chain, leaf first), at most 16 KiB, all parsing; the leaf unexpired; its extended key usage none, `clientAuth` or any | `contact.tls.clientCert.invalid`, `contact.tls.clientCert.expired` |
| `clientKey` | one unencrypted PEM private key (`PRIVATE KEY`, `RSA PRIVATE KEY` or `EC PRIVATE KEY`): RSA of at least 2048 bits, ECDSA P-256, P-384 or P-521, or Ed25519 | `contact.tls.clientKey.invalid` |
| the pair | `tls.X509KeyPair` succeeds | `contact.tls.clientKey.mismatch` |

`tls.clientCertNotAfter` (read-only) is the leaf's expiry, recorded from the certificate as
written and copied while the certificate is kept. The server does not renew certificates; an
expired one fails the handshake (class `tls`).

`Send` parses the pair inside the send's `UseAll` (a pair that no longer parses is class
`internal`) and sends on a one-shot egress transport: HTTP/1.1, no keep-alive, never pooled, so
the key is not held after the request (see [egress](egress.md#client-certificates)). Every send
makes a full TLS handshake.

## OAuth2 client credentials

`auth.kind = "oauth2"` (#602, RFC 6749 §4.4) obtains an access token from the token endpoint with
the client's own credentials and sends it as `Authorization: Bearer <access token>`.

| Member | Rule | Message key on failure |
|---|---|---|
| `tokenUrl` | required; absolute `https` (whatever `egress.allow_http` says), no user info, no fragment, at most 2048 bytes, no whitespace (checked again for every job: a stored one with whitespace fails it, [fix](../operations/alerting.md#upgrading-whitespace-in-receiver-urls)) | `contact.auth.tokenUrl.invalid` |
| `clientId` | required; 1 to 256 bytes, no control characters | `contact.auth.clientId.invalid` |
| `clientSecret` | required secret; 1 to 4096 bytes, no CR, LF or NUL | `contact.auth.clientSecret.invalid` |
| `scopes` | at most 20 unique scope tokens (`^[\x21\x23-\x5B\x5D-\x7E]{1,256}$`), sent space-joined | `contact.auth.scopes.invalid` |
| `audience` | at most 2048 bytes, no control characters; sent as `audience` when set | `contact.auth.audience.invalid` |
| `clientAuth` | `basic` (default): `Authorization: Basic base64(formEncode(id) ":" formEncode(secret))`; `body`: `client_id` and `client_secret` in the form | `contact.auth.clientAuth.invalid` |
| `url` | must be `https`: a written url by its scheme, a kept one by `urlScheme`. A webhook stored before #602 has no `urlScheme`, so switching it to oauth2 needs the url entered again | `contact.url.https_required` at `/url` |

**The binding.** The client secret is bound to the token endpoint and the CAs it was written for:
`auth.binding = "v1:" + hex(SHA-256(len(tokenUrl) ‖ tokenUrl ‖ SHA-256(tls.caCertPem)))`. A save
that keeps the secret while changing `tokenUrl` or `caCertPem` is refused
(`contact.secret.rebind_required` at `/auth/clientSecret`): supply the secret again. A test send
of an unbound secret (for example after a direct row edit) answers the same, and the worker fails
such a job (`secret not usable`) without a token request.

**The token request** is a form `POST tokenUrl` (`Content-Type: application/x-www-form-urlencoded`,
`Accept: application/json`) of `grant_type=client_credentials`, `scope` and `audience`, sent
through the egress client with the webhook's `caCertPem` (no server name, no client certificate),
a 10 s timeout and at most 64 KiB of the answer kept. The answer:

| Answer | Result |
|---|---|
| 2xx JSON: `access_token` 1 to 8192 bytes of visible ASCII; `token_type` absent or `bearer` (any case); `expires_in` absent, an integer or a decimal string | a token, valid for `L` = `expires_in` (at most 24 h; 300 s when absent) from just before the request |
| the same with `expires_in` ≤ 0, or not usable on arrival | `token_expired`; never cached, and the identity's cached token is dropped |
| another 2xx, an answer over 64 KiB, or not JSON | `token_response_invalid` |
| non-2xx | its status and `Retry-After`; the reason is the RFC 6749 §5.2 `error` (`invalid_request`, `invalid_client`, `invalid_grant`, `unauthorized_client`, `unsupported_grant_type`, `invalid_scope`), else `other` |
| not reached | `token_timeout`, `token_dns`, `token_connect_refused`, `token_connection_reset`, `token_tls`, else `token_unreachable` |

**The token cache** (`server/internal/notify/oauth2cc`) is in memory, per process: at most 1,024
tokens, least recently used out, keyed by the organisation and an HMAC-SHA256 (under a random
per-process key) of the token URL, client id, audience, client auth, sorted scopes, the CAs and
the secret. A cached token is used while at least 30 s are left and before `start + L −
min(60 s, L/2)` (a 3600 s token is refreshed after 3540 s). Concurrent sends of one identity make
one request; the others wait. A test send always requests a new token (and caches it). Tokens are
never stored, logged or answered; a token prints `[redacted]`.

**The send.** The worker requests the token before the receiver mark, as a credential request
([delivery](alert-delivery.md#credential-requests)). `Send` then re-checks that the url is
`https` (else the egress refusal `scheme`), and refuses to send with less than 10 s of the token
left (the attempt is `not_sent`); otherwise the request's deadline is the earlier of the send
deadline and the token's expiry. A 401 drops the token from the cache; for a cached token it is
`token_rejected` (retried with a new token), for a token requested for this send it is the
receiver's own answer (permanent).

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
- `new` is `true` on a firing alert that no delivered message to this integration has carried as firing
  since it began (#783, [when](alert-delivery.md#new-alerts)): on every alert of a group's first message,
  on the one that joined later, not on a repeat. It is absent otherwise, also when it is not known, so
  read "absent" as "not marked", never as "seen before". It is an addition to the version 4 format: a
  receiver that refuses unknown members must allow it.
- Alerts are ordered firing first, then by `startsAt`, then by fingerprint (`SelectAlerts`, before
  the templates render, so the message describes exactly the alerts sent).
- `maxAlerts` keeps the first N; only when it leaves any out are they ranked first: new alerts, the
  others that fire, those of paused rules, then the resolved ones, so a new alert is never dropped for
  one the receiver knows. An alert left out is still new in the next message. A body over 4 MiB drops
  alerts from the end, whatever their rank, renders `title` and
  `message` again over the alerts kept, and re-encodes, for up to seven rounds; the eighth takes
  the longest prefix that fits with the worst-case title (6 000 bytes escaped) and message
  (1 572 864 bytes escaped) and renders once more. All drops are counted in `truncatedAlerts`.
- With many alerts the title can name a new alert that is not in the text or in the body (#783). `message`
  by default lists the first ten alerts in the body's order, by start, so with more than ten a new one is
  only counted in `… and N more`; it is in `alerts`, with `new`. And a body over 4 MiB drops the alerts
  that started last, so the new one first: `title` still names it, `truncatedAlerts` counts it, and as it
  was not carried each repeat names it again. Set `maxAlerts` to keep new alerts in so large a group. To
  list them in the message, use a text override that ranges over the alerts with `.New`.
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
  `fingerprint` (16 hex), `new`, the times, the counts, `idempotencyKey` and the keyed `groupKey`.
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
- A missing client certificate or key, or a pair that no longer parses, is class `internal`.
- A failed OAuth2 token request is class `oauth2_token` with the reasons above
  ([classification](alert-delivery.md#classification-and-retries)); it never writes an attempt
  row.
- Client certificates and OAuth2 are saved only while `webhook_auth_v1` is active
  (`contact.webhook.rollout_pending`, [contact points](contact-points.md#webhook-client-certificates-and-oauth2)).
- A proxy with destination pinning is #602 part B
  ([#750](https://github.com/digitalis-io/pulsus-dash/issues/750)).
