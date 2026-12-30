# Contact points API

A contact point is a named list of integrations (the [generic webhook](webhook.md),
[Slack](slack.md) and [email](email.md), #574, [push](push.md), #662,
[Microsoft Teams](teams.md), #755, [PagerDuty](pagerduty.md), #754, [incident.io](incidentio.md), #756, and [Jira](jira.md), #757) and its delivery settings. This page covers the store and its REST routes under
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
[ADR-0074](../../designs/adr/0074-delivery-claims-marks-and-stored-bodies.md),
[ADR-0085](../../designs/adr/0085-credential-requests-in-webhook-delivery.md) (#602).

## Routes and permissions

Each route checks its permission first ([Authorization](authorization.md)): Editors may read contact points,
Administrators change them. While sign-in is off everybody is an administrator.

| Method and path (under `/api/dash/v1/alerting/contact-points`) | Permission | Success |
|---|---|---|
| `GET` | `alert.contact.read` | 200 `ContactPointList`, each with its `etag` |
| `POST` | `alert.contact.write` | 201 `ContactPoint`, `ETag`, `Location` |
| `GET /{uid}` | `alert.contact.read` | 200 `ContactPoint`, `ETag` |
| `PUT /{uid}` | `alert.contact.write` | 200 `ContactPointSaveResult`, `ETag` |
| `DELETE /{uid}[?confirm=sha256:<hex>]` | `alert.contact.write` | 204 ([confirmed](#used-by-and-a-confirmed-delete) when routes use it) |
| `GET /{uid}/used-by` (#635) | `alert.contact.read` | 200 `ContactPointUsedBy` ([below](#used-by-and-a-confirmed-delete)) |
| `POST /{uid}/integrations/{integration}/test` | `alert.contact.write` | 200 `ContactPointTestResult` |
| `POST /api/dash/v1/alerting/templates/preview` (#573) | `alert.contact.write` | 200 `TemplatePreview` ([templates](templates.md#the-preview-route)) |
| `GET`, `POST /api/dash/v1/alerting/notification-templates`; `GET`, `PUT`, `DELETE …/{name}` (#628) | `alert.contact.read` (reads), `alert.contact.write` (writes) | the template library ([templates](templates.md#the-template-library)) |
| `GET /api/dash/v1/alerting/push/vapid-key` (#662) | `alert.contact.read` | 200 `PushVapidKey`: the organisation's VAPID public key a browser subscribes with ([push](push.md#the-vapid-key)) |

Contact points belong to the organisation (T11-002); every statement runs in an
organisation-bound transaction under RLS (T11-003), so another organisation's uid answers 404.

The app's screens over these routes are in [Alerts](../client/alerts.md#contact-points-763).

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

`GET /{uid}` (only) adds `health` (#615, T16-016): the contact point's delivery health over the
last hour, derived exactly as the [alerting status](alerting-status.md) derives it
(`core.DeliveryHealth` over the same `DeliveryOutcomes` rows, test sends not counted), so both
surfaces agree; and, when the newest finished notification row was refused, the refusal reason and
that row's time:

```json
"health": {"windowSeconds": 3600, "state": "failing", "successRatio": 0.75, "delivered": 3,
           "failed": 1, "lastDeliveredAt": 1796299740000, "lastFailedAt": 1796299800000,
           "reason": "denied_cidr", "reasonAt": 1796299800000, "unsent": 0,
           "week": {"sent": 212, "failed": 1,
                    "lastFailure": {"at": 1796285000000, "integration": "s1", "kind": "slack",
                                    "class": "http_status", "status": 429},
                    "integrations": [{"uid": "s1", "sent": 212, "failed": 1, "lastFailed": false,
                                      "lastFailure": {"at": 1796285000000, "…": "…"}}]}}
```

`state` is `healthy`, `degraded`, `failing` or `unknown` (no counted row; `successRatio` is then
null). `reason` is one of `mode`, `scheme`, `host`, `denied_cidr` (the egress
policy refused the receiver) or `redirect` (the receiver answered 3xx, which is never followed);
it names the rule, never the URL or the address, and a cluster address reads `denied_cidr` too (#767; [refusals](alert-delivery.md#refusals)). A later
delivery, or a failure of another kind, clears it. Times are ms since the epoch. `health` is
read-only: a PUT body may carry it (an object), and it is ignored, so a GET body is still a valid
PUT body.

`delivered` and `failed` count **tries**, so a message that was refused twice and then arrived is 1
delivered and 2 failed. An attempt that never contacted the receiver is not a try: the redaction
policy failed or cannot be read, the access token expired before the request, or the message expired.
Such a message counts once in `failed` and in `unsent`, while none of its attempts did contact it. A
message that waits for an unreadable secret or a failed token request has no attempt row and is in neither.
A
message held for a
[paused rule](alert-delivery.md) until its lifetime ended is in neither number.

**`week`** (#765) counts **messages**, each once, when it finished, in the last 7 days:

| Member | Meaning |
|---|---|
| `since` | when the counts begin, in ms: the upgrade to schema 43 or the contact point's creation; absent once they cover all 7 days |
| `sent`, `failed` | over every integration, removed ones included |
| `lastFailure` | the newest failure: `at`, `integration`, `kind`, `class`, and `status` and `reason` when there is one, in the [test send's](#test-send) tokens. `reason` also has `secrets_unavailable` and `redaction_unavailable`: the secret store or the redaction policy could not be read until the message's lifetime ended; and `subscription_gone`: the push service said that the browser's subscription ended ([push](push.md)) |
| `integrations` | the current ones in their order: `uid`, `sent`, `failed`, `lastFailed`, `lastFailure` |

`lastFailed` is true while the integration is enabled and its last message to finish failed, within
the 7 days. A delivery clears it. An edit that ended a waiting message (disabled, removed, another
kind) is counted and leaves it as it was, and a test send does not touch it. An integration's
`lastFailed` and `lastFailure` are only of the kind it has: a uid given to another kind starts without
them, but keeps the `sent` and `failed` counted under it. The list answers the
same as `lastFailed` on each contact point: the uids of its marked integrations.

| What happened to the message | Counts as |
|---|---|
| delivered, at once or after retries | 1 sent |
| refused, out of retries, or not sent within its lifetime | 1 failed |
| ended because its integration was disabled, removed or changed kind | 1 failed |
| held for a paused rule until its lifetime ended | nothing |
| waiting, retrying or held | nothing yet |
| a digest | 1; the messages it holds are not counted |
| replaced by a newer message of its group, or by a change of its receiver | nothing; 1 failed if a try had failed and no newer one was delivered |
| refused for its content, then sent again without what it [took over](alert-delivery.md#order) (#790) | 1 failed, and the new message counts as its own |
| a test send | nothing |

An hour counts while it began within the last 7 days, so the numbers cover 6 d 23 h to 7 d.
Heartbeats and pipeline alerts count as any other message. The numbers come from the
[outcome trigger](alert-watchdog.md#integration-health), not from the attempt rows, so the alert
history's retention does not change them. Neither `week`, `unsent` nor the list's `lastFailed` is in
an answer of an earlier release's replica. No member holds the receiver's answer, the URL or an
address.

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
| `/isFallback` | boolean (#577): the organisation's fallback contact point, which receives the pipeline meta-alerts ([pipeline watchdog](alert-watchdog.md)); one live fallback per organisation. Create: absent is `false`. Save: absent keeps the stored flag (an older client never clears it); only an explicit `false` clears it | `contact.isFallback.invalid` |
| `/delivery/retries`, `/delivery/timeoutSeconds`, `/delivery/sendResolved` | 0 to 10 (default 5), 1 to 30 (default 10), boolean (default `true`) | `contact.delivery.<name>.invalid` |
| `/delivery/rateLimit` | absent or `null` (no limit), or exactly `{count, intervalSeconds}` (#633, [rate limits](#rate-limits-and-digests)) | `contact.delivery.rateLimit.invalid` |
| `/delivery/rateLimit/count`, `/delivery/rateLimit/intervalSeconds` | integers, 1 to 1000 and 1 to 3600 | `contact.delivery.rateLimit.<member>.invalid` |
| `/integrations/<i>/settings/digest` | email only: absent, or `{severities, intervalSeconds}` ([email digest mode](#rate-limits-and-digests)); the object's shape is checked first | `contact.settings.unknown` and the shape's keys |
| `/integrations/<i>/settings/digest/severities` | 1 to 16 distinct strings | `contact.digest.severities.invalid` |
| `/integrations/<i>/settings/digest/severities/<j>` | 1 to 64 bytes | `contact.digest.severities.invalid` |
| `/integrations/<i>/settings/digest/intervalSeconds` | 60 to 86 400 | `contact.digest.intervalSeconds.invalid` |
| `/templates` | absent, `null` or an object (#573) | `contact.templates.invalid` |
| `/templates/title`, `/templates/text` | absent, `null` or 1 to 16 384 bytes; then the template check below | `contact.templates.<member>.invalid` |
| `/integrations` | required, at most 20 | `contact.integrations.invalid` |
| `/integrations/<i>/uid` | `^[a-z0-9][a-z0-9-]{0,19}$`, unique; absent: 8 random `[0-9a-z]` | `contact.integrations.uid.invalid` |
| `/integrations/<i>/kind` | a registered kind (`webhook`, `slack`, `email`, `push`, `teams`, `pagerduty`, `incidentio`, `jira`) | `contact.integrations.kind.invalid` |
| `/integrations/<i>/kind` | the stored kind of the uid, when the uid is stored ([kinds](#kinds)) | `contact.integrations.kind.immutable` |
| `/integrations/<i>/settings/auth/password` | email: a kept password needs the relay identity it was set for ([email](email.md#settings)) | `contact.secret.rebind_required` |
| `/integrations/<i>/settings/auth/clientSecret` | webhook oauth2 (#602): a kept client secret needs the token URL and CAs it was set for ([webhook](webhook.md#oauth2-client-credentials)) | `contact.secret.rebind_required` |
| `/integrations/<i>/settings/tls/clientCert`, `…/tls/clientKey` | webhook (#602): both or neither; one written needs the other written ([webhook](webhook.md#client-certificates)) | `contact.secret.pair_required` |
| `/integrations/<i>/settings/url` | webhook oauth2 (#602): `https`, whatever `egress.allow_http` says | `contact.url.https_required` |
| `/integrations/<i>/settings/auth/kind`, `…/tls/clientCert` | webhook with oauth2 or a client certificate, while `webhook_auth_v1` is not active ([below](#webhook-client-certificates-and-oauth2)) | `contact.webhook.rollout_pending` |
| `/integrations/<i>/settings` | an object | `contact.settings.invalid` |
| `/delivery/sendResolved` | not `false` on a contact point with a pagerduty (#754), an incidentio (#756) or a jira (#757) integration: what they open closes only on a resolve | `contact.delivery.sendResolved.<kind>`, the kind of the first such integration |
| `/isHeartbeat` | the heartbeat contact point (the flag set, or kept on a save) has no pagerduty (#754), incidentio (#756) or jira (#757) integration | `contact.isHeartbeat.<kind>`, the kind of the first such integration |
| `/integrations/<i>/settings/token` | incidentio: a kept token needs the URL that it was saved with (#756); jira: its URL, deployment and email (#757) | `contact.secret.rebind_required` |
| a slot | a valid `SecretInput` | `secret.invalid_form`, `secret.empty`, `secret.too_long`, `secret.not_utf8`, `secret.value.nul` |
| a secret form outside the slots | refused | `secret.inactive` |
| any setting | the notifier's validation of the resolved settings | its key, for example `contact.url.invalid` ([webhook](webhook.md#settings), [Slack](slack.md#settings), [email](email.md#settings), [push](push.md#settings), [Teams](teams.md#settings), [PagerDuty](pagerduty.md#settings), [incident.io](incidentio.md#settings), [Jira](jira.md#settings) settings; push also needs `server.public_url`: `contact.push.public_url_required` at the settings) |
| `/version`, `/etag`, `/createdAt`, `/updatedAt`, `/health`, `/limitsState`, `/managedBy` | integer, string, RFC 3339, object, string, string; ignored (a read view is a valid write body) | `contact.<name>.invalid` |

Validation runs before anything is sealed: a refused body writes no row, secret, data key or audit
event.

### Kinds

In OpenAPI, `IntegrationWrite`, `IntegrationCreate` and `Integration` are a `oneOf` over the kinds,
discriminated by `kind` (#574): `WebhookIntegration*`, `SlackIntegration*`,
`EmailIntegration*`, `PushIntegration*` (#662), `TeamsIntegration*` (#755), `PagerDutyIntegration*` (#754), `IncidentioIntegration*` (#756) and `JiraIntegration*` (#757), each closed with its own settings schema, and on read `UnsupportedIntegration`
(`unsupported: true`, no settings) for a stored kind this server cannot show. A URL-only webhook
and a Slack or Teams integration have alike settings; the `kind` constant keeps every body on exactly one
branch.

**A uid keeps its kind** (#574 §4.2, a correctness fix to #600). A save that names a stored
integration's uid with another kind is refused with `contact.integrations.kind.immutable` at
`/integrations/<i>/kind`; to change a kind, remove the integration and add one under a new uid
(the old uid's secrets are cleared with it). A delivery job records the kind it was enqueued for
(`delivery_jobs.integration_kind`): a job whose integration has since changed kind (an older
release's in-place edit, or a removed uid reused by another kind) fails `integration kind changed`
before anything is rendered or sent ([delivery](alert-delivery.md#one-job)), and a test send of it
answers reason `integration_removed`. A kind changed in place on the live default also bumps the
route revision, so the dispatcher retires the lineage
([migration 16](database.md#schema-migration-16)).

### Webhook client certificates and OAuth2

A webhook with a client certificate or OAuth2 client credentials (#602) needs every replica to
run a release that sends them. The capability `webhook_auth_v1` has its own activation
(`capability_activation`, like the rate limits' `delivery_activation`): `pending` until every live
member advertises it and the last member without it was seen more than the liveness TTL plus the
longest claim ago (the leader then turns it `active`), and `deactivated` at once by a heartbeat of
a member without it. A create or save of such settings, holding the contact point `FOR UPDATE`,
reads the activation `FOR SHARE` (an older member's heartbeat waits for the save, then
deactivates) and is refused unless it is `active`: 422 `contact.webhook.rollout_pending` at
`/integrations/<i>/settings/auth/kind` (oauth2) or `/integrations/<i>/settings/tls/clientCert`.
The save then marks the integration's pending jobs `needs_webhook_auth`, so an older binary never
claims them; a job enqueued while the save runs is marked by the insert trigger, in either order
([delivery](alert-delivery.md#credential-requests)). Ordinary settings are not gated and gain no
member.

The read-only members `urlScheme`, `auth.binding` and `tls.clientCertNotAfter` are written by the
save from the written values (copied when kept); a client's values are dropped.

## Templates

`templates` (#573, ALR-064) holds the contact point's title and text overrides in Go template
syntax ([templates](templates.md)). A body that passes the rules above has its templates checked
by the template engine: each member must parse, use no forbidden function or form, call only
templates the defaults, the organisation's [template library](templates.md#the-template-library) or
its own defines provide (#628), and execute on the sample notification for every kind among the
integrations. The library is read in the save's transaction under the library lock, held shared
until the commit: a library write waits, and then refuses to strand the saved override. A
failure is
`contact.templates.<member>.invalid`; a template over its budget (an endless `range`, say) is
`contact.templates.<member>.budget`; all of them come in one 422, sorted by pointer.

The row stores the canonical JSON of the members set, or NULL when none is (`{}` and `null` both
clear). A change of `templates` is a change of the contact point: a new version, and the audit
diff shows the old and new members (`templates` is omitted from the audit image when none is set).
Reads always carry `templates`, `{}` when none is set:

```json
{"uid":"pager","name":"SRE pager","templates":{"title":"{{ .CommonLabels.team }} down"},"…":"…"}
```

The worker reads the stored templates, with the library, at the job's first render only, in one
statement checked against its secrets' snapshot ([templates](templates.md#rendering-a-notification));
a body already stored is never rendered again.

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
6. Write the row (refs only). Setting the fallback flag first takes the organisation's
   contact-point flag lock (`pg_advisory_xact_lock(hashtextextended('pulsus.cpflags:' ‖ org, 0))`)
   and refuses `fallback_taken` while another live contact point holds it; the unique index
   `contact_points_fallback` backs the check (a 23505 on it maps the same). Setting the heartbeat
   flag (`isHeartbeat`, #645) does the same under the same lock: `heartbeat_taken` while another
   live point holds it, backed by `contact_points_heartbeat`. A point that would be both the
   heartbeat point and the fallback is a field error at `/isHeartbeat`
   (`contact.isHeartbeat.fallback`; the CHECK `contact_points_heartbeat_not_fallback`'s 23514 maps
   the same). A PUT without `isHeartbeat` keeps the stored flag; `false` clears it. A create, save,
   delete or restore that changes a flagged point notifies `dash_alerting_rules`, so the evaluators
   discover the organisation's heartbeat within one tick. A save with an equal row and no set or
   clear of a stored secret is rolled back and answers `changed: false`.
   A create that is refused for a role answers `uid_taken` instead when its uid is taken as well
   (#801): the holder is then most likely the same create, sent before, whose answer was lost. The uid
   is read in a transaction of its own after the refused one, so a create takes no other locks for it.
7. Append `contact_point.create` or `contact_point.update`, whose diff is the RFC 6902 patch of the
   audit images (each slot `{"set": true}`, never `last4` or `rotated_at`, T11-004; `isFallback`
   and `isHeartbeat` appear only while set, so a legacy save that keeps a flag audits no change of
   it).
8. Read back the row and its statuses.

| Cause | Status | `code` | Body |
|---|---|---|---|
| body not a JSON object; an empty, repeated, list or otherwise malformed `If-Match` (checked before any write) | 400 | `invalid` | envelope |
| unknown or malformed uid or integration uid | 404 | `not_found` | envelope |
| invalid members | 422 | `invalid` | envelope with `fields[]` |
| stale `If-Match` | 409 | `conflict` | `ContactPointConflict {error, current}` (read under the lock) |
| uid taken, second default, second fallback, second heartbeat point, test running, integration disabled, test send with `alerting.delivery.enabled: false` | 409 | `conflict` | envelope, `hint.reason` `uid_taken`, `default_taken`, `fallback_taken`, `heartbeat_taken`, `test_running`, `integration_disabled`, `delivery_disabled` |
| PUT of a provisioned contact point (`managed_by` starts `provisioning:`, #645), or DELETE of one other than the deployment heartbeat's | 409 | `conflict` | envelope, `hint.reason` `contact_point_managed` |
| delete of a contact point that a notification policy version that can still send (#771) or a group's receiver reference names (#575) | 409 | `conflict` | envelope, `hint.reason` `contact_point_in_use`, `hint.refs` `{versions: [...], groups: n}`, `hint.sendingOff` |
| delete that waited too long for the alerting leader (#771) | 409 | `conflict` | envelope, `hint.reason` `contact_point_busy`: try again |
| delete of a contact point routes use, by a caller who does not read every rule (#635) | 403 | `org_wide_required` | `{error, usedBy}` |
| delete of a contact point routes use without `confirm` | 428 | `confirm_required` | `{error, usedBy}` |
| delete with a `confirm` other than the current used-by digest | 409 | `used_by_changed` | `{error, usedBy}` |
| `If-Match` absent | 428 | `invalid` | envelope |
| a value written with no KEK configured (possible only with `alerting.delivery.enabled: false`, since delivery needs a KEK, #617) | 503 | `unavailable` | `hint.reason: secret_store_unconfigured` |
| test send not enqueued by its deadline | 503 | `unavailable` | `hint.reason: test_timeout` |
| a stored secret cannot be opened (its KEK is gone, its binding fails) | 500 | `internal` | "the secret cannot be read; re-enter it" |
| body over 2 MiB | 413 | `invalid` | envelope |
| store unavailable | 503 | `unavailable` | envelope |

No 409 carries the submitted body. Without a KEK, reads and echo saves work; only writing a value
is refused, and nothing is written.

**Moving a role (#764).** `POST /{uid}/roles/{role}` (`default`, `fallback`, `heartbeat`;
`alert.contact.write`) with `{"from": "<uid>"}`, the holder the caller was shown, moves the role in one
transaction, so every read sees exactly one holder:

1. Lock both contact points in uid order; one that is provisioned is 409 `contact_point_managed`.
2. Take the flag lock and read the holder. `{uid}` holds the role already: 200 `changed: false`, so a
   move whose answer was lost can be repeated. Another one than `from` does: 409 `holder_changed`, with
   `hint.holder` `{uid, name}`, or `null` when nobody holds it. Nothing is written.
3. Check the role as a save does: 422 `contact.isHeartbeat.fallback`, or `contact.isHeartbeat.<kind>` of a pagerduty, an incidentio or a jira integration.
4. Clear the flag on one and set it on the other. Both go up one version, their rate-limit hosts with
   them, each audited as `contact_point.update`; a heartbeat move notifies the evaluators.

200 is `{contactPoint, changed}` with the target's `ETag`; 400 for another body; 404 for an unknown
contact point or role.

```sh
curl -s -X POST "$BASE/api/dash/v1/alerting/contact-points/db-pager/roles/default" \
  -H 'Content-Type: application/json' -d '{"from":"sre-pager"}'
```

**Delete.** `DELETE` with `If-Match` deletes every secret of the contact point (`secret.delete`
each), sets `deleted_at` and clears `isDefault`, then appends `contact_point.delete`. Pending jobs of the contact point fail as
`contact point deleted`. **A create may use the uid again** (`TestContactUIDAgain`): outwardly the contact point's next version, inside a new row with a new inner id. The deleted
row gets a random uid (`contact_point.uid.free`), and keeps its jobs, digests and record of failures, so no message for the old one goes to the new address, and no secret comes back.
`fallback_generation` and `receiver_revision` go on, since the watchdog and the dispatcher compare them by uid. A deleted provisioned contact point keeps its uid (`uid_taken`). A contact point that a notification group's receiver reference names, or a
[notification policy](alert-routing.md) version that can still send (below), cannot be deleted: the
`contact_points_in_use` trigger refuses the update (SQLSTATE `PD409`), whichever binary runs it,
after taking the organisation's routing lock (so a delete racing a save that names the contact
point lets exactly one commit), and the API answers 409 `contact_point_in_use` with the versions
that hold it, the number of groups, `sendingOff`, and a message that says what to do (read after the
refused transaction; logged as `contact point in use`).

**Which versions can still send (#771).** A dispatcher goes from the version in use straight to the
newest one.

| The organisation's dispatcher | Versions that hold a contact point they name |
|---|---|
| at work in the leader's current term | every version from the one in use to the newest: the dispatcher may be on its way to any of them |
| not at work, and an alert's event waits, a notification group exists, or a chunked switch has begun | the one in use, the switch's target, the newest |
| not at work, and none of these | the newest: the delete first puts it in use (`TakeOverPolicy`), which is the dispatcher's switch with nothing to place |
| never at work (no `dispatch_state` row) | the newest |

- **At work** is `pulsus_dispatching`: the live lease's token is the one that the dispatcher stamped
  with its first write of the term. Heartbeats and what people did (an acknowledgement) are events that
  go by no version, so they hold nothing.
- **No event is lost or misrouted.** The takeover and the trigger lock the leader's lease row
  (`pulsus_dispatch_idle`). Every write of the leader holds that row, so an event or a dispatcher's
  first pass either commits before the delete looks, or waits until it has committed and then goes by
  the newest version.
- **The lease is held as briefly as can be**, since the alerting of every organisation waits for it.
  - Only a delete that needs it locks it: the version in use can send to this contact point, or an older
    version names it. A delete that is refused never does.
  - The used-by answer, the secrets and the audit entry come first. After the lock come the takeover,
    `deleted_at` and COMMIT: about 3 ms, with 2 000 rules as with 20 000.
  - They have 2 s together, and Postgres gives each statement and each pause 2 s, as for a write of the
    leader. A delete that stalls is ended and changes nothing.
- **Busy.** When the leader writes for longer than the delete waits (500 ms for one write), the answer is
  409 `contact_point_busy`: the same request goes through a moment later.
- **The switch is told:** the log line `alerting_policy_switched` with `from` and `version`, and
  `policyVersionInUse` in the delete's audit entry.
- **Never at work:** the delete writes no dispatcher's state. A row would count as the first
  enablement, and the later real one would page the alerts that began and ended in between.

### `managedBy` and `routeCount`

A read and a list item carry `managedBy` (#763) when something other than the API manages the
contact point, for example `provisioning:heartbeat`; it is absent otherwise. In a written body it
must be a string and is ignored (`contact.managedBy.invalid`), like the other read-only members.

A list item carries `routeCount`: the number of routes its used-by answer lists, over the routed
policy version and the head, with `@default` counted for the default point. It is computed for all
points in one pass (`policy.RouteCounts`), from a second transaction after the rows, so it can be
newer than them; a delete is checked against the digest whatever the count said. When the policy
cannot be read, the list still answers without `routeCount` and one `contact point route counts`
warning is logged: the rule editor and its preview use this list too.

### Used-by and a confirmed delete

In the app a contact point's page lists its routes; **Alerts › Routing** changes them ([destinations](alert-routing.md#destinations)).

`GET /{uid}/used-by` (#635, ALR-063) answers what uses the contact point, read in one
repeatable-read snapshot ([routing](alert-routing.md#used-by) has the rules):

```json
{"contactPoint": "db-pager", "scope": "all", "complete": true, "deletable": false, "groups": 4,
 "rulesTotal": 41, "possibleRules": 0, "digest": "sha256:…",
 "routes": [{"routeId": "r1f8c85e344bf2db3", "name": "database", "path": ["rdc0048fadb2c0732", "r1f8c85e344bf2db3"],
             "versions": ["7"], "explicit": true, "viaDefault": false}],
 "rules": [{"uid": "db-latency", "title": "DB latency", "basis": "observed", "routeIds": ["r1f8c85e344bf2db3"]}]}
```

| Field | Meaning |
|---|---|
| `routes` | The nodes of the routed and head versions (`versions`) placing alerts under the contact point: by its uid (`explicit`), or through `@default` while it is the default (`viaDefault`); an owner-of-origin route's fallback counts. |
| `rules` | The rules that use it, by uid, at most 2 000: `observed` (the dispatcher placed one of its alerts at a listed route), `predicted` (the policy routes the rule's fixed labels there), `possible` (only through a label the rule does not fix, such as the query's). |
| `scope`, `complete` | `all` for a caller who reads every rule; `readable` otherwise: only the rules it reads are listed and counted, `groups` is left out, and `complete` is false. `complete` is also false with a `possible` rule or more than 2 000 rules. |
| `deletable` | No policy version that [can still send](#writes-concurrency-and-errors) and no group names it: the in-use trigger lets a delete through. |
| `sendingOff` | `true` when no dispatcher works and this server's delivery is off (#771): what holds the contact point stays until sending is turned on. Absent otherwise, and not part of the digest. |
| `digest` | What a delete confirms, the same with and without `for=delete`. |

`?for=delete` (#771) answers as a delete judges it, and the delete dialog asks that: when the delete would
first put the newest policy version in use, `routes` and `rules` are by that version alone. The plain
answer still lists the version in use, by which an alert would go until then. Another value of `for` is
a 400.

A **delete** of a contact point no listed route uses is unchanged. Otherwise, after the contact
point's row lock and the routing lock, the service recomputes the answer: a caller who does not read
every rule gets 403 `org_wide_required`; without `confirm` 428 `confirm_required`; with a `confirm`
that is not the current digest 409 `used_by_changed` (each with `usedBy`, the answer it was judged
by); with the current digest the delete proceeds, and the in-use trigger may still refuse it (409
`contact_point_in_use`) while a policy version or a group names it. Re-point the routes, let the
dispatcher switch and the groups close, and a plain delete goes through.

```sh
curl -s "$BASE/api/dash/v1/alerting/contact-points/db-pager/used-by"
curl -s -X DELETE -H 'If-Match: "3"' "$BASE/api/dash/v1/alerting/contact-points/db-pager?confirm=sha256:…"
```

**Provisioned contact points (#645).** The alerting leader provisions the deployment heartbeat's
point `dash-deployment-heartbeat` (`managed_by provisioning:heartbeat`) from its own
configuration, as the system actor: `contact_point.create`, `contact_point.update` or
`contact_point.restore` (a deleted managed point brought back with the same id), with the secret
events of `ApplyAll` ([heartbeat](alert-heartbeat.md#the-deployment-heartbeat)). Through the API it
can be read and deleted (the operator's removal step), never edited.

**Audit order.** A create with two secrets appends `secret.set`, `secret.set`,
`contact_point.create`; a delete `secret.delete` for each secret, then `contact_point.delete`. All
are in the organisation's hash chain (T11-017).

## Test send

`POST /{uid}/integrations/{integration}/test` sends a real notification marked TEST through the
delivery worker's path (T16-022, T16-028): the API never decrypts a secret. The payload is one
firing alert `alertname=TEST`, `contact_point=<uid>`, summary "TEST notification", group key
`test:<uid>`, reason `test`; the webhook sends it as its usual body with `notificationReason:
"test"`, Slack and email as their usual message with `[TEST] ` before the title (Slack's `text`,
the email's Subject, the Teams card's title) and the text. An email integration whose stored password is no longer bound to
its relay (settings edited outside the API) is not tested: 422 `contact.secret.rebind_required`
at `/integrations/<i>/settings/auth/password`; a webhook whose OAuth2 client secret is no longer
bound to its token URL and CAs answers the same at `/integrations/<i>/settings/auth/clientSecret`
(#602). An OAuth2 webhook's test always requests a new access token.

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

The result has enums and numbers only, never receiver text or any part of the destination:

| Job | Result |
|---|---|
| `delivered` | `{outcome: success, status, contentKind, responseLength, latencyMs}` (email: `status` 250, `contentKind` `none`) |
| `failed` with a send | `{outcome: failed, class, latencyMs}` and `status`, `contentKind`, `responseLength` when the receiver answered |
| `failed`, refused by the egress policy (#767), the send or its OAuth2 token request | `{outcome: failed, class: internal, reason: egress_…}` |
| `failed`, outcome lost | `{outcome: failed, class: unknown, reason: outcome_unknown}` |
| `failed` by its OAuth2 token request (#602), no send | `{outcome: failed, class: oauth2_token}` (the recorded `token_class`) |
| `failed` before a send, or `expired` | `{outcome: failed, class: not_sent, reason}` |
| not done by `D` | `{outcome: pending, job}` |

Every result has `integration`, `kind` and `job`. `class` is one of the eleven send classes
(`http_status`, `smtp_reply`, `oauth2_token`, `body_too_large`, `canceled`, `timeout`, `dns`,
`connect_refused`, `connection_reset`, `tls`, `internal`), `not_sent` or `unknown`. For email, `status` is the SMTP
reply code (a 550 is `{outcome: failed, status: 550, class: smtp_reply}`); a send the SMTP client
stopped itself (`starttls_unavailable`, …) has class `smtp_reply` and no `status`. `reason` is one of
`contact_point_deleted`, `integration_removed`, `integration_disabled`, `kind_unsupported`,
`settings_invalid`, `secret_unusable`, `redaction_failed`, `outcome_unknown`, `expired`, `internal`, `egress_mode`, `egress_scheme`,
`egress_host`, `egress_address`. The last four come with class `internal`: a client that does not know
them still reads an internal failure. `egress_address` covers both address rules ([what a tenant learns](egress.md#what-a-tenant-learns)).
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

## Rate limits and digests

`delivery.rateLimit` (#633, T16-015) caps the notifications to **each** integration of the contact
point at `count` per `intervalSeconds`; an email integration's `settings.digest` collects the
notifications whose alerts all carry one of `severities` into a digest every `intervalSeconds`
(ALR-055). Both are stored and returned as written; the dispatcher and the workers enforce them
([dispatcher](alert-dispatcher.md#rate-limits-and-digests), [delivery](alert-delivery.md#the-send-log-and-digests)).

Every read view (create, get, save) carries `limitsState`, the deployment's activation:
`pending_upgrade` until every replica runs a release that obeys limits (and 115 s have passed),
`active`, or `deactivated` after an older replica joined. Limits are enforced only while `active`.

**Host rows.** A create or save records, in its transaction, each integration's destination host
(`notify_integration_hosts`, at the contact point's new `version`): the host of a URL the request
sets (webhook, Slack, Teams), or the email relay's `host`; an integration whose URL is kept has its row
moved to the new version; a removed integration's row is deleted. With
`alerting.delivery.host_limits` set, a notification whose integration has no row at the current
version is coalesced as `host_unknown` and its digest job records the host from the URL before it
is sent. A save that changes nothing writes nothing.

## Logs

`contact point saved` (`op` create or update, `contact_point`, `version`, `integrations`,
`request_id`), `contact point deleted`, and `contact point test` (`contact_point`, `integration`,
`job`, `outcome`, `elapsed_ms`), and `contact point route counts` (a warning: the list was answered
without them). Bodies are never logged.

## Not built yet

Last-7-day delivery counts and the latest failure (ALR-060 needs a new aggregate), import (ALR-059), testing unsaved settings,
`managed_by` beyond the deployment heartbeat's point, name uniqueness, the Slack and Teams apps (ALR-057), a
default rate limit for new contact points, a webhook proxy with destination pinning (#750),
the rule and past-firing preview (#628 part 2), and permission enforcement (#393).

## Tests

Moving a role (#764, `itest:contact-point-role`, PG 15 and 16): `TestMoveRole`, `TestMoveRoleNeverVacant`.

Used-by and the confirmed delete (#635, `itest:contact-point-used-by`, PG 15 and 16, in
`internal/alerting/contacts`): `TestUsedByThreeRoutes41Rules` (3 routes, 41 rules: 30 observed, 11
predicted), `TestUsedByDynamicLabel` (possible rules), `TestUsedByScopes` (a scoped caller's view,
digest and 403), `TestDeleteNeedsConfirm` (428, 409 `used_by_changed`, 409 `contact_point_in_use`,
204), `TestListRouteCountAndManaged` and `TestListWithoutPolicy` (#763: the list's members, and the
list while the policy cannot be read; `TestRouteCountsMatchUsedBy` is the unit test) and `TestUsedByDefault` (the default contact point and an owner-of-origin route; version 0).
