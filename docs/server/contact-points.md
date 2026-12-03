# Contact points API

A contact point is a named list of integrations (today the [generic webhook](webhook.md)) and its
delivery settings. This page covers the store and its REST routes under
`/api/dash/v1/alerting/contact-points` (#600): how secrets are written and read, the body rules,
optimistic concurrency, deletion, audit, and the test send of one integration through the
[delivery engine](alert-delivery.md). The [user guide](../user/alerting.md#contact-points-and-notifications)
explains the settings for people who configure notifications.

The contract is in `api/openapi.yaml` (tag `alerting`). The six routes have hand-written handlers
(`server/internal/gateway/contactpoints.go`) so that the raw body reaches the service's strict
decode and secret resolution (`server/internal/alerting/contacts`); they are excluded from the
generated server, and the client's TypeScript types are generated from the same document.

Designs: [07](../../designs/product/07-alerting.md) ALR-061 and ALR-062,
[T16](../../designs/technical/T16-alert-evaluator.md) T16-016 (health), T16-022 and T16-028,
[T18](../../designs/technical/T18-security.md) T18-020 and T18-030,
[T11](../../designs/technical/T11-postgres-schema.md) §4.6 and T11-003 to T11-005,
[ADR-0073](../../designs/adr/0073-leader-elected-alert-evaluation.md),
[ADR-0074](../../designs/adr/0074-delivery-claims-marks-and-stored-bodies.md).

## Routes and permissions

There is no authentication yet (decision D12): every request acts as the fixed local principal,
which holds every permission. The routes declare `x-permission` for when permissions arrive.

| Method and path (under `/api/dash/v1/alerting/contact-points`) | Permission | Success |
|---|---|---|
| `GET` | `alert.contact.read` | 200 `ContactPointList` |
| `POST` | `alert.contact.write` | 201 `ContactPoint`, `ETag`, `Location` |
| `GET /{uid}` | `alert.contact.read` | 200 `ContactPoint`, `ETag` |
| `PUT /{uid}` | `alert.contact.write` | 200 `ContactPointSaveResult`, `ETag` |
| `DELETE /{uid}` | `alert.contact.write` | 204 |
| `POST /{uid}/integrations/{integration}/test` | `alert.contact.write` | 200 `ContactPointTestResult` |

Contact points belong to the organisation (T11-002); every statement runs in an
organisation-bound transaction under RLS (T11-003), so another organisation's uid answers 404.

## Example

```http
POST /api/dash/v1/alerting/contact-points
Content-Type: application/json

{"uid": "sre-pager", "name": "SRE pager",
 "delivery": {"retries": 5, "timeoutSeconds": 10, "sendResolved": true},
 "integrations": [{"uid": "hook", "kind": "webhook", "settings": {
   "url": {"value": "https://hooks.example.test/T0/B0/abcdef0123456789"},
   "headers": [{"name": "X-Team", "value": "sre"}, {"name": "X-Key", "secretValue": {"value": "k-0123"}}],
   "auth": {"kind": "bearer", "token": {"value": "bearer-token"}},
   "signing": {"secret": {"value": "0123456789abcdef0123"}}}}]}
```

```http
HTTP/1.1 201 Created
ETag: "1"
Location: /api/dash/v1/alerting/contact-points/sre-pager

{"uid":"sre-pager","name":"SRE pager","isDefault":false,"version":1,"etag":"1",
 "createdAt":"2026-12-03T12:00:00.123456Z","updatedAt":"2026-12-03T12:00:00.123456Z",
 "delivery":{"retries":5,"timeoutSeconds":10,"sendResolved":true},
 "integrations":[{"uid":"hook","kind":"webhook","disabled":false,"settings":{
   "url":{"set":true,"last4":"6789","rotated_at":"2026-12-03T12:00:00.12Z"},
   "headers":[{"name":"X-Team","value":"sre"},{"name":"X-Key","secretValue":{"set":true,"rotated_at":"…"}}],
   "auth":{"kind":"bearer","token":{"set":true,"rotated_at":"…"}},
   "signing":{"secret":{"set":true,"last4":"0123","rotated_at":"…"}}}}]}
```

`GET /{uid}` reads the row, its secrets' statuses and its health in one `REPEATABLE READ`
snapshot, so the ETag and the statuses always belong to the same version.

### Health

`GET /{uid}` (only) adds `health` (#615, T16-016): the contact point's delivery rows over the
last hour by final status (`in_flight` excluded; test sends included) and, when the newest
finished row was refused, the refusal reason and that row's time:

```json
"health": {"windowSeconds": 3600, "outcomes": {"failed": 2, "delivered": 5},
           "reason": "denied_cidr", "reasonAt": "2026-12-03T12:30:00.123456Z"}
```

`reason` is one of `mode`, `scheme`, `host`, `denied_cidr`, `cluster_cidr` (the egress policy
refused the receiver) or `redirect` (the receiver answered 3xx, which is never followed); it names
the rule, never the URL or the address ([refusals](alert-delivery.md#refusals)). A later
delivery, or a failure of another kind, clears it. `health` is read-only: a PUT body may carry it
(an object), and it is ignored, so a GET body is still a valid PUT body.

The list (`GET`) is projected in SQL: each integration's `uid`, `kind` and `disabled`, in order,
so no settings reach the server process for a list. It shows `{uid, name, isDefault, version, updatedAt, integrations: [{uid, kind,
disabled}]}` per contact point, ordered by name (case-insensitive) then uid, at most 1000, with
`truncated: true` when there are more. It shows no settings and no secret status.

## Secrets are write-only

Every secret setting of an integration is a **slot** (T18-020). The notifier names its slots from
the settings' shape (`notify.SecretLayout`); for the webhook they are `/url` (always),
`/headers/<i>/secretValue` (a header without a plain `value`), `/auth/password` (basic),
`/auth/token` (bearer) and `/signing/secret` (when `signing` is an object). Each slot's secret is
stored in the [secret store](secrets.md) under the owner field `"<integration uid>.<key>"`, for
example `hook.url` or `hook.header.x-key`; the field never contains an array index.

A slot is written as a `SecretInput`:

| Written | Effect |
|---|---|
| `{"value": "…"}` | sets or replaces the secret (a replace keeps its id and moves `rotated_at`) |
| absent, `{"keep": true}` or an echoed status (`{"set": true, …}` or `{"set": false}`) | keeps the stored secret of the same integration uid and kind; with none stored, the slot stays empty |
| `null` | clears the secret |

In `api/openapi.yaml` a create's body is `ContactPointCreate` (each webhook needs `url`, and
`signing.secret` when it signs); an update's is `ContactPointWrite`, where every slot, `url` and
`signing.secret` included, may be omitted to keep its secret.

A secret the request no longer has a slot for is cleared: a removed integration, a removed or
renamed header, `signing` set to `null`, a changed auth kind, or a changed integration kind.

A read shows each present slot as its `SecretStatus`: `{"set": true, "rotated_at": …}`, plus
`last4` for values of 16 or more characters. A slot whose secret row is gone reads
`{"set": false}`. No response, log line, audit event or error carries a value, and the row keeps
only `{"ref": "<uuid>"}` at each slot; no `ref` leaves the server.

**Echo round trip.** The GET body is a valid PUT body: `version`, `etag`, `createdAt` and
`updatedAt` are type-checked and ignored, and every status echo keeps its secret. Saving the
unchanged GET body with its ETag is a no-op (`changed: false`, no version, no audit event).

**Unsupported integrations.** A stored integration whose kind this server does not have (or
whose settings cannot be shown safely) reads as `{uid, kind, disabled, unsupported: true}` with no
`settings`, in GET, the list, a stale 409's `current` and the audit images, so no ref or status
leaves. It cannot be echoed (its kind is refused); a save without it clears its secrets, found from
the secret store's owner rows rather than from the unreadable settings.

**Inactive secrets.** A secret form (`{value}`, `{keep}`, `{ref}` or a status) anywhere in the
settings that is not a slot is refused with `secret.inactive` and removed before validation, for
example `auth.token` with auth kind `basic`: it would be neither sealed nor sent.

**Plaintext.** The handler zeroes its copy of the body after the call, and `ApplyAll` zeroes each
input once sealed. Strings decoded from JSON cannot be zeroed; they are dropped with the request.

## Body rules

The body is decoded strictly; every failure is reported in one 422 with `fields[]`
`{pointer, message_key}`, pointers from the body root, at most 100 fields, each pointer at most
512 bytes. Before any rule runs, the body is refused as a whole at the first duplicate member
(`contact.body.duplicate`), at a nesting depth over 16 or over 20 000 values
(`contact.body.too_complex`). A string whose raw bytes are not UTF-8 is refused
(`contact.body.not_utf8`, or `secret.not_utf8` at a secret slot) rather than decoded with
replacement characters. Settings members must match their names exactly: a case variant or an
unknown member is `contact.settings.unknown` at its pointer, so what is validated is exactly what
is stored. That structural check ([webhook](webhook.md#settings)) runs before any slot is
discovered: explicit `null`s where none is allowed, wrong types, missing required members
(`auth.kind`, a header's `name`), empty or unknown enum values (`method`, `auth.kind`), inactive
secret members even when `null`, and more than 20 headers are refused at their parent, and
nothing below an unknown member is visited. The itests check every answer of these routes against
its OpenAPI response schema.

| Pointer | Rule | `message_key` |
|---|---|---|
| any unknown member, at any depth outside `settings` | refused | `contact.body.unknown` |
| `/uid` | `^[a-z0-9-]{1,40}$`; on PUT absent or the path's uid; absent on create: 12 random `[0-9a-z]` | `contact.uid.invalid` |
| `/name` | 1 to 100 characters, no control character | `contact.name.invalid` |
| `/isDefault` | boolean, default `false`; one default per organisation | `contact.isDefault.invalid` |
| `/delivery/retries`, `/delivery/timeoutSeconds`, `/delivery/sendResolved` | 0 to 10 (default 5), 1 to 30 (default 10), boolean (default `true`) | `contact.delivery.<name>.invalid` |
| `/integrations` | required, at most 20 | `contact.integrations.invalid` |
| `/integrations/<i>/uid` | `^[a-z0-9][a-z0-9-]{0,19}$`, unique; absent: 8 random `[0-9a-z]` | `contact.integrations.uid.invalid` |
| `/integrations/<i>/kind` | a registered kind (`webhook`) | `contact.integrations.kind.invalid` |
| `/integrations/<i>/settings` | an object | `contact.settings.invalid` |
| a slot | a valid `SecretInput` | `secret.invalid_form`, `secret.empty`, `secret.too_long`, `secret.not_utf8`, `secret.value.nul` |
| a secret form outside the slots | refused | `secret.inactive` |
| any setting | the notifier's validation of the resolved settings | its key, for example `contact.url.invalid` ([webhook settings](webhook.md#settings)) |
| `/version`, `/etag`, `/createdAt`, `/updatedAt`, `/health` | integer, string, RFC 3339, object; ignored | `contact.<name>.invalid` |

Validation runs before anything is sealed: a refused body writes no row, secret, data key or audit
event.

## Writes, concurrency and errors

A create or save runs in one transaction of the organisation, in the secret store's owner order
([secret store](secrets.md#writing-applyall)):

1. Save: lock the row (`FOR UPDATE`) and compare `If-Match` with its version. Create: insert the row
   at version 1 with no integrations; the insert locks it.
2. Resolve each slot's input against the stored integration of the same uid and kind, and remove
   inactive secret forms.
3. Validate each integration's resolved settings.
4. `ApplyAll` seals the values and clears what is dropped (`secret.set`, `secret.replace`,
   `secret.delete` audit events).
5. Put each new ref at its slot and check that the integration's refs are exactly those of its
   fields, with no value left.
6. Write the row (refs only). A save with an equal row and no set or clear of a stored secret is
   rolled back and answers `changed: false`.
7. Append `contact_point.create` or `contact_point.update`, whose diff is the RFC 6902 patch of the
   audit images (each slot `{"set": true}`, never `last4` or `rotated_at`, T11-004).
8. Read back the row and its statuses.

| Cause | Status | `code` | Body |
|---|---|---|---|
| body not a JSON object; an empty, repeated, list or otherwise malformed `If-Match` (checked before any write) | 400 | `invalid` | envelope |
| unknown or malformed uid or integration uid | 404 | `not_found` | envelope |
| invalid members | 422 | `invalid` | envelope with `fields[]` |
| stale `If-Match` | 409 | `conflict` | `ContactPointConflict {error, current}` (read under the lock) |
| uid taken (also a deleted one), second default, test running, integration disabled, test send with `alerting.delivery.enabled: false` | 409 | `conflict` | envelope, `hint.reason` `uid_taken`, `default_taken`, `test_running`, `integration_disabled`, `delivery_disabled` |
| `If-Match` absent | 428 | `invalid` | envelope |
| a value written with no KEK configured (possible only with `alerting.delivery.enabled: false`, since delivery needs a KEK, #617) | 503 | `unavailable` | `hint.reason: secret_store_unconfigured` |
| test send not enqueued by its deadline | 503 | `unavailable` | `hint.reason: test_timeout` |
| a stored secret cannot be opened (its KEK is gone, its binding fails) | 500 | `internal` | "the secret cannot be read; re-enter it" |
| body over 2 MiB | 413 | `invalid` | envelope |
| store unavailable | 503 | `unavailable` | envelope |

No 409 carries the submitted body. Without a KEK, reads and echo saves work; only writing a value
is refused, and nothing is written.

**Delete.** `DELETE` with `If-Match` deletes every secret of the contact point (`secret.delete`
each), sets `deleted_at` and clears `isDefault`, then appends `contact_point.delete`. The uid stays
reserved (a create with it answers `uid_taken`), and pending jobs of the contact point fail as
`contact point deleted`.

**Audit order.** A create with two secrets appends `secret.set`, `secret.set`,
`contact_point.create`; a delete `secret.delete` for each secret, then `contact_point.delete`. All
are in the organisation's hash chain (T11-017).

## Test send

`POST /{uid}/integrations/{integration}/test` sends a real notification marked TEST through the
delivery worker's path (T16-022, T16-028): the API never decrypts a secret. The payload is one
firing alert `alertname=TEST`, `contact_point=<uid>`, summary "TEST notification", group key
`test:<uid>`, reason `test`; the webhook sends it as its usual body with `notificationReason:
"test"`.

With `alerting.delivery.enabled: false` it answers `409 delivery_disabled` at once and enqueues
nothing (#617). Otherwise the call answers by its deadline `D = start + the contact point's
timeoutSeconds`:

1. A plain read of the timeout (bounded at 1 s, the smallest timeout) sets `D`.
2. Under the row lock, a lower timeout moves `D` earlier. The integration must exist (else 404),
   be enabled (else 409 `integration_disabled`) and have no pending test (else 409
   `test_running`). A job is enqueued with `kind=test`, one attempt, `expires_at = D − 50 ms` and a
   send timeout of `(D − 50 ms) − now` (stored as at least 1 000 ms, the column's floor), and
   `contact_point.test` is audited (`{integration, kind, job}`). A pending test is judged at
   that statement (`statement_timestamp()`), after the lock wait, so a job that expired meanwhile
   does not block.
3. One state word decides the answer at `D`. If the caller's deadline comes before the commit is
   issued, the transaction rolls back and the answer is 503 `test_timeout`: nothing exists and
   nothing is sent. Once the commit is issued, the answer at `D` is `pending` with the `job`,
   whether the commit landed, was delayed or was lost.
4. After the commit, the job's outcome is read every 100 ms until `D`.

The worker never sends a test job at or after its `expires_at`: it checks after the claim and
before the send mark, the mark statement itself refuses an expired test job, and a job marked but
past `expires_at` before dispatch ends `expired` without a send. One absolute deadline (the
claim's start plus the lifetime Postgres reported) is carried through the mark and the send, which
is cut at `expires_at`. So a test sends at most once, never
after the API answered. A test is pending while its job is unexpired or one of its sends is still
in flight; only then is a second test of the integration refused.

The result has enums and numbers only, never receiver text:

| Job | Result |
|---|---|
| `delivered` | `{outcome: success, status, contentKind, responseLength, latencyMs}` |
| `failed` with a send | `{outcome: failed, class, latencyMs}` and `status`, `contentKind`, `responseLength` when the receiver answered |
| `failed`, outcome lost | `{outcome: failed, class: unknown, reason: outcome_unknown}` |
| `failed` before a send, or `expired` | `{outcome: failed, class: not_sent, reason}` |
| not done by `D` | `{outcome: pending, job}` |

Every result has `integration`, `kind` and `job`. `class` is one of the nine send classes
(`http_status`, `body_too_large`, `canceled`, `timeout`, `dns`, `connect_refused`,
`connection_reset`, `tls`, `internal`), `not_sent` or `unknown`. `reason` is one of
`contact_point_deleted`, `integration_removed`, `integration_disabled`, `kind_unsupported`,
`settings_invalid`, `secret_unusable`, `redaction_failed`, `outcome_unknown`, `expired`, `internal`.
`contentKind` is `json`, `text`, `html`, `xml`, `other` or `none`. A receiver code outside
100–599 is a failed send with class `internal` and no `status`. A mark that fails before the
deadline (the worker's database connection lost, or its commit's answer lost) answers
`{outcome: failed, class: not_sent, reason: internal}` with no `latencyMs`, never `expired`:
nothing was sent, and a committed attempt row is closed `failed` with no latency. A pending test's outcome is its
`notification_deliveries` row (`job_id`, status `test`); there is no read route by job id yet.

**Limits.** `expires_at` is computed on the server's clock and compared on the worker's and
Postgres's: keep their clocks NTP-synchronised. The work goroutine of a test may outlive the call
until `D` (the outcome reads), and an issued commit for at most 5 s more (the budget starts when
COMMIT is issued, so a long lock wait with send time left still commits); every rollback is
bounded at 5 s (`store.Db.TxWith`), so a stalled connection is dropped by then.

## Logs

`contact point saved` (`op` create or update, `contact_point`, `version`, `integrations`,
`request_id`), `contact point deleted`, and `contact point test` (`contact_point`, `integration`,
`job`, `outcome`, `elapsed_ms`). Bodies are never logged.

## Not built yet

The editor screen (ALR-060), "used by" (ALR-063), import (ALR-059), testing unsaved settings,
`managed_by`, name uniqueness, kinds other than `webhook` (#574), webhook mTLS and OAuth2 (#602),
and permission enforcement (#393).
