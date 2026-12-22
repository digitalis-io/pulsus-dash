# Push integration (Web Push)

The push integration (kind `push`, `server/internal/notify/push`, #662, ALR-055) delivers a
notification to one browser **push subscription**, the PulsusIX PWA on a phone or a desktop. It
is a [delivery](alert-delivery.md) integration like [Slack](slack.md): the body is rendered once
per job and stored. Each attempt then encrypts it for the subscription (RFC 8291), authorises it
with the organisation's VAPID key (RFC 8292) and posts it to the push service through the
[egress client](egress.md). The push text and its link are #630's [push output](templates.md),
with the [compact link](alert-links.md).

The service worker that shows the push and the subscription UI are epic #16. Until then a push
integration is created through the [contact points API](contact-points.md) with a subscription
taken from a browser.

Design: T16 §4.9 (*Push, as built*), §4.10, T16-014, T16-016, T16-022, T16-038 in
[T16](../../designs/technical/T16-alert-evaluator.md); T11 §4.6 in
[T11](../../designs/technical/T11-postgres-schema.md); T18-019, T18-020 and T18-021 in
[T18](../../designs/technical/T18-security.md); ALR-044, ALR-055 and ALR-065 in
[07](../../designs/product/07-alerting.md);
[ADR-0074](../../designs/adr/0074-delivery-claims-marks-and-stored-bodies.md).

## Settings

```json
{"uid": "phone", "kind": "push", "settings": {
  "subscription": {"endpoint": {"value": "https://push.example.test/wpush/v2/abc…"},
                   "keys": {"p256dh": {"value": "BCVx…iw4"}, "auth": {"value": "BTBZ…Igg"}}},
  "ttlSeconds": 14400, "urgency": "auto"}}
```

`subscription` is what the browser's `PushSubscription.toJSON()` gives. All three of its members
are secrets: they are sealed in the [secret store](secrets.md) and read back only as
`{set, rotated_at}`.

| Pointer | Rule | Secret key | Error key |
|---|---|---|---|
| (settings) | `server.public_url` must be set: it is the VAPID subject and the link's base | | `contact.push.public_url_required` at `""` |
| `/subscription/endpoint` | required; absolute `https` (or `http` with `egress.allow_http`), no user info, at most 2048 bytes, no whitespace | `endpoint` | `contact.subscription.endpoint.invalid` |
| `/subscription/keys/p256dh` | required; unpadded base64url of a 65-byte uncompressed point on P-256 | `p256dh` | `contact.subscription.keys.p256dh.invalid` |
| `/subscription/keys/auth` | required; unpadded base64url of 16 bytes | `auth` | `contact.subscription.keys.auth.invalid` |
| `/ttlSeconds` | optional integer, 0 to 2 419 200 (28 days); default 14 400 (4 h) | | `contact.ttlSeconds.invalid` |
| `/urgency` | optional: `auto` (default), `very-low`, `low`, `normal`, `high` | | `contact.urgency.invalid` |

The structure is exact: an unknown member is `contact.settings.unknown`, and `subscription` and
`subscription.keys` must be present. The secrets' owner fields are `<uid>.endpoint`, `<uid>.p256dh`
and `<uid>.auth`. Saving a new endpoint value keeps its ref and gives it a new `rotated_at`, which
is a new **endpoint version** (see [Gone subscriptions](#gone-subscriptions)). The destination host
of the [rate limits](alert-delivery.md) is the endpoint's host: the contact points API records it
on save, and a worker repairs a missing row from the endpoint secret (`notify.HostSecret`, the
destination secret's key, `endpoint` here and `url` by default).

## The VAPID key

Each organisation has one VAPID key pair, an organisation-owned secret: owner `orgs`, the
organisation's id, field `alerting.push.vapid`, holding the hex of a 32-byte P-256 scalar. It is
created on first use, either by the first push job (before its render) or by the key route. The
creation is `CreateIfAbsent` (insert `ON CONFLICT DO NOTHING`), so replicas racing on first use
keep one key, and only the winner writes the `secret.create` audit. The key is not rotated in v1; only
[`secrets recover --replace-server-keys`](../operations/secrets-kek.md#losing-the-kek) replaces it, after a KEK
loss, and browsers must then subscribe again.

```
GET /api/dash/v1/alerting/push/vapid-key
200 {"publicKey": "BP4z9KsN…3jl7A8"}        Cache-Control: private, no-cache
```

`publicKey` is the 65-byte public key as 87 base64url characters: the `applicationServerKey` a
browser subscribes with. The route is organisation-scoped (`alert.contact.read`) and takes at most
5 s. Without a KEK it answers 503 with `hint.reason` `secret_store_unconfigured` (serve passes no
key function then, so the answer is a plain 503 `unavailable`). Any other failure is 503
`unavailable`. `push.PublicKey` reads the key's row on every call and caches only
the public key derived from it, by the secret's ref: a replaced key is served at once, and it is the one
deliveries sign with. `no-cache` makes the browser ask each time.

## The envelope

`Render` stores a binary envelope, `PDP1` version 1, which T20 adopts for the service worker. It is
never JSON, so the service worker parses nothing (PRF-041):

```text
"PDP1" | flags u16be | sev u8 | n u8 = 6 | 6 × (len u16be | bytes)
fields: 0 title · 1 body · 2 tag · 3 url · 4 ack · 5 card
flags:  bit 0 test · bit 1 resolved          sev: 0 none · 1–4 = SEV1–SEV4
```

| Field | Value |
|---|---|
| title | empty in v1: the body already starts with the title (#16 may set one) |
| body | #630's push output: at most 178 characters, redacted, its link last. Empty fails the job `push link unavailable` |
| url | the text after the body's last space, the whole body when it has none |
| tag | base64url of the first 24 bytes of `SHA-256("pulsus-push-tag\0" ‖ group id)` (32 characters). The group id is the organisation-keyed HMAC of the group, so the tag groups one alert group's pushes on the device without revealing it |
| ack, card | empty until #16 |
| flags | test for a test send; resolved when the notification is resolved |
| sev | the lowest `severity` label SEV1 to SEV4 (any case) of the firing alerts; of all alerts only when none is firing (a resolved alert never raises a firing push); else 0 |

An envelope is at most 3072 bytes, and the decoder is strict: the magic, six fields, exact lengths,
nothing after the last field. A real one is about 0.5 KB. Its `payload_hash` on the attempt row is
the SHA-256 of the stored envelope, which is also the plaintext the device decrypts (T16-016).

A digest job ([rate limits](alert-delivery.md)) sends its members one push each: the composed
digest has no single link, so each digest send carries its first member alone. That push is
rendered as the member's own notification, under its own alert group's id, so its tag is the tag
of every other push of that group (the digest's internal group never reaches the device).

## Sending

Each attempt runs inside one `UseAll` over the endpoint, the two keys and the VAPID key (T16-022):

1. It decodes the keys and the VAPID scalar. A missing or unusable one is a permanent failure
   (class `internal`) with no request. So is a stored body that is not an envelope.
2. It encrypts the envelope as one `aes128gcm` record (RFC 8291, a fresh salt and ephemeral key
   each time, so no two attempts' bytes are equal). The body is at most 4096 bytes.
3. It POSTs it through the egress client, with no redirects and without reading the answer's body.
   The headers are:

| Header | Value |
|---|---|
| `Content-Type`, `Content-Encoding` | `application/octet-stream`, `aes128gcm` |
| `TTL` | `ttlSeconds` |
| `Urgency` | the setting, or for `auto` the first match of: test → `normal`, resolved → `low`, SEV1 or SEV2 → `high`, SEV4 → `low`, else `normal` |
| `Topic` | base64url of 24 bytes of `SHA-256("pulsus-push-topic\0" ‖ job key)`: one topic per job |
| `Authorization` | `vapid t=<JWT>, k=<public key>`: ES256 over `{"aud": <endpoint origin>, "exp": <now + 12 h>, "sub": <server.public_url>}` |
| `User-Agent` | `pulsus-dash/<version>` |

A 2xx is delivered. Any other status is `HTTPStatus{Code, RetryAfter}`, classified like every
integration (T16-014): 429 and 5xx retry, honouring `Retry-After`, and other 4xx are permanent. A
status outside 100 to 599 is a failure with no kept code.

The crypto is in `server/internal/notify/webpush`. It uses only the standard library (lint rule
`webpush-leaf`) and is pinned by the RFC 8291 Appendix A vector. `webpush/webpushtest` is an
independent decrypter used by the tests.

**One topic per job.** A push service holding messages for an offline device replaces an
undelivered message with a newer one of the same topic (RFC 8030 §5.4). A job's retries share its
topic, so a retry replaces only its own undelivered copy. Distinct jobs (firing, a re-notification,
resolved) never share one, so the device receives each of them.

**Residual duplicates.** Delivery is at least once. When an attempt's outcome is unknown (the
worker was lost after the request left), the job is sent again with the same envelope and topic.
The device sees a duplicate only if the first copy was already delivered; otherwise the push
service replaces it.

**Order.** The messages of one alert group are handed to the push service in order: a request starts only after the
one before it was answered. The service and the device decide when each is shown. A message can also count an alert
that ended earlier, when it passed one that had to wait: [order](alert-delivery.md#order).

## Gone subscriptions

A push service answers 404 or 410 when the subscription no longer exists. The browser was
unsubscribed, or the app was uninstalled. The attempt fails permanently and is not retried (one
attempt row with the status). The worker also records the subscription **gone**, so the next
notifications are not sent to it:

- `push_subscription_state` holds one row per integration: the endpoint version the attempt used
  (the endpoint secret's ref and `rotated_at`, read in the same snapshot as the secret), `ok` or
  `gone`, the status, the job, the attempt and its send sequence. A 2xx records `ok`.
- A later notification job whose endpoint version has a `gone` row fails with `last_error`
  `push subscription gone`. Nothing is sent, and the job has no attempt row. Failed jobs count
  toward the contact point's health and the integration-failing meta-alert (T16-017).
- A test send is always sent and records its outcome, so a test can confirm a subscription is
  back.
- Saving the integration with a new endpoint value (a new subscription) is a new version. The
  `gone` row no longer matches, and the next job is sent.

**Ordering.** Attempts run concurrently on several workers and replicas, so outcomes can arrive out
of order. Two rules keep the row right:

- An outcome is written only while its endpoint version is still the current one. The write
  selects the secret row with that ref and `rotated_at` `FOR SHARE`, so a replacement in flight is
  waited for and a stale answer writes nothing. Versions are compared by equality only, never by
  time.
- Within one version, the attempt with the larger **send sequence** wins. The sequence is
  `nextval('push_send_seq')`, taken in the mark transaction immediately before the mark, and kept
  on the attempt row (`notification_deliveries.send_seq`). An attempt that marks later has the
  larger value even if its transaction began earlier. So an older success never clears a newer
  gone, and an older 410 never overrides a newer success.

A re-seal of the endpoint secret under a new DEK also changes `rotated_at`; it costs at most one
more 410.

## Worker steps

The push kind uses three optional notifier interfaces of `notify`:

| Interface | Worker step |
|---|---|
| `PushComposer` | the render passes `PushBase` (`server.public_url`) and `At` (the worker's clock) so the templates compose the push, and sets `RenderedNotification.Push` |
| `OrgSecrets` | before a job's first render, each organisation secret is ensured in its own transaction (`notify.EnsureOrgSecret`). It is then opened with the integration's secrets under its key (`vapid`). An absent or unusable one fails the job `secret not usable`; a store error retries it |
| `GoneTracker` | the version and gone check in the secrets' snapshot; the send sequence in the mark transaction; the outcome in the finalise transaction, written even when the attempt row was no longer this claim's |

The organisation secret is ensured in its own transaction because the load's transaction may
already hold the audit lock from creating the group key, and the secret store takes no other
secret's locks after it.

## Limits and errors

| Case | Outcome |
|---|---|
| `server.public_url` unset | the settings are refused; stored settings fail `invalid integration settings` |
| `server.public_url` over `http` | sent as the VAPID `sub`; push services may refuse it (use `https`) |
| endpoint host not allowed by the egress policy | a [refusal](alert-delivery.md#refusals), permanent |
| 404, 410 | failed, not retried; the version is recorded gone |
| 413 | failed, permanent (the payload is at most 4096 bytes, so this means a misbehaving service) |
| 429, 5xx | retried with backoff, `Retry-After` honoured |
| KEK missing | the VAPID key cannot be created: the job fails `secret not usable`, the key route answers 503 |

## Tests

| Test | What it pins |
|---|---|
| `TestEncryptRFC8291Vector`, `TestDecryptRFC8291Vector`, `TestEncryptBounds` | the encryption against the RFC vector, the test decrypter, the 4096-byte record and key checks |
| `TestVAPIDAuthorization`, `TestAudience` | the JWT bytes, the signature, the audience |
| `TestEnvelopeCodec`, `TestPushRender`, `TestPushUrgency`, `TestPushValidate`, `TestPushSend` | the envelope, the render, the urgency map, the settings, the request and its answers |
| `TestPushVapidKeyRoute`, `TestPushVapidKeyItest` | the route; one key per organisation under concurrent first use, tenancy |
| `itest:push-delivery` (`TestPushDelivery`) | a push through the worker, decrypted to #630's text and link |
| `itest:push-gone` (`TestPushGone`) | 410 and 404 recorded gone; later jobs unsent; test sends and a new endpoint sent |
| `itest:push-gone-races` (`TestPushGoneRaces`) | stale versions, out-of-order answers, the send sequence over the transaction start, versions by equality |
| `itest:push-topic` (`TestPushTopicPerJob`) | one topic per job; a retry shares it; an offline device keeps every job |
| `TestPushDigestTags`, `TestPushHostRepair` | a digest member's tag is its own group's; the destination host repaired from the endpoint |
