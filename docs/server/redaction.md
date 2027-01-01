# Redaction policy

Every value an outbound notification carries passes the organisation's redaction policy before it
is stored or sent (T16-019, T18-024). The policy is a non-removable **built-in floor** plus the
organisation's own **document**, which can only add: protected keys, the phone and ip detectors,
and RE2 rules. The code is `server/internal/redact`; the delivery worker applies it in the
[render](alert-delivery.md#one-job) of each job, and the [webhook](webhook.md#the-body) is its first
integration. Later integrations, templates and AI prompt assembly reuse the same `Policy`.

Design: T18-024 in [T18](../../designs/technical/T18-security.md) (§4.10); T16-019 in
[T16](../../designs/technical/T16-alert-evaluator.md); the `redaction_policies` DDL in
[T11](../../designs/technical/T11-postgres-schema.md) §4.7; ALR-067 in
[07](../../designs/product/07-alerting.md).

## The built-in floor

The floor always applies; no document can turn any of it off.

| What | Mask |
|---|---|
| the whole value of a label or annotation named `password`, `passwd`, `secret`, `token`, `api_key`, `apikey`, `authorization`, `cookie`, `session`, `private_key`, `ssn`, `credit_card` or `card_number` (any case) | `[redacted]` |
| secret shapes: `AKIA` + 16 upper-case letters or digits; `ghp_`, `gho_`, `ghu_`, `ghs_`, `ghr_` + 36 to 255 letters or digits; `xoxb-`, `xoxp-`, `xoxa-`, `xoxs-` + 10 or more; our own `pulsus_sa_` and `pulsus_pat_` + 49; a JWT (three base64url parts of at least 8, the first two starting `eyJ`); a PEM private key block | `[redacted-secret]` |
| a value assigned to `key`, `token`, `secret`, `password`, `passwd`, `pwd`, `bearer` or `authorization` (any case; `=`, `:` or a space, optional quotes) of 12 or more `[A-Za-z0-9+/_.~=-]` with a Shannon entropy of at least 3.0 bits per character (only the value is masked) | `[redacted-secret]` |
| a card number: 13 to 19 digits (spaces or dashes allowed between them) starting `4`, `51`–`55`, `22`–`27`, `34`, `37`, `6011` or `65`, with a valid Luhn sum. Inside a run of digit groups a card starts at any group and may end at any digit; from every group start the longest valid one is masked, and overlapping ones merge, so numbers before or after a card (`4111 1111 1111 1111 22`, `4 4111111111111111`) never hide part of it | `[redacted-card]` |
| an IBAN: two letters, two digits and 11 to 30 more letters or digits (single spaces allowed), 15 to 34 characters, passing the ISO 13616 mod-97 check. It starts at any group and may end at any character; from every group start the longest valid one is masked, and overlapping ones merge, so a word before or after it (`GB82 WEST 1234 5698 7654 32 REF`, `AB25 GB82WEST12345698765432`) never hides part of it | `[redacted-iban]` |
| an e-mail address | `[redacted-email]` |

So `ts=1733212345678123` (no card prefix), `4111111111111112` (bad Luhn) and
`token=aaaaaaaaaaaaaaaa` (no entropy) are left alone.

The optional detectors are on or off per document:

| Detector | Default | Matches | Mask |
|---|---|---|---|
| `phone` | on | `+`, a digit 1–9, then 7 to 14 digits with optional single separators (space, `.`, `(`, `)`, `-`) | `[redacted-phone]` |
| `ip` | off | an IPv4 or IPv6 address (`netip.ParseAddr` accepts it once a leading period or single colon and a trailing period or colon are trimmed, so `host 10.0.0.1.` keeps its period and `host:2001:db8::1` its colon, while a leading `::` stays part of the address; an address starts at the candidate's start, right after a colon or at a `::`, and ends at the candidate's end or just before a period or colon; the one ending last (earliest start, at most 45 characters) is masked and the search repeats on the text before it, so a field name and its colon (`node:2001:db8:0:0:0:0:0:1`, `host:::1`) and a port (`192.0.2.1.443`, `10.0.0.1:8080`) never hide it; brackets and commas are never part of it) | `[redacted-ip]` |

## The document

One document per organisation, schema version 1, stored in `redaction_policies`
([database](database.md#schema-migration-12)). Without a row the policy is the default document:

```json
{"schemaVersion":1,"detectors":{"phone":true,"ip":false},"protectedKeys":[],"rules":[]}
```

An example:

```json
{"schemaVersion": 1,
 "detectors": {"phone": true, "ip": false},
 "protectedKeys": ["customer_id", "user.email"],
 "rules": [
   {"name": "customer-ref", "match": "value", "pattern": "CUST-[0-9]{6}"},
   {"name": "internal-hdr", "match": "key", "pattern": "^x-internal-"}]}
```

- `protectedKeys`: label and annotation names (case-insensitive) whose whole value becomes
  `[redacted]`. Repeating a built-in key is allowed and changes nothing.
- A `value` rule masks each match inside any value with `[redacted-<name>]`.
- A `key` rule masks the whole value (`[redacted]`) of every key it matches; it is matched against
  the lower-cased key, with no implicit anchors. Any match counts, a zero-width one too: a key
  rule `\b` masks the value of every key with a letter, digit or underscore. (A `value` rule's zero-width matches mask nothing.)
- Patterns are Go RE2 (no look-around or back-references), so matching is linear in the value.

A stored document is read with the same strict rules, under the database's bound on `doc::text`
(131 072 bytes, since jsonb adds spaces), and its canonical size is then checked against
65 536 bytes. The stored form is canonical: protected keys lower-cased, deduplicated and sorted; rules in the
order given; both detectors written.

### Limits and refusals

A save, or a draft passed to `/test`, is refused with `400` and every failing field
(`{"pointer", "message_key"}`, ordered by pointer):

| Check | Limit | Pointer | `message_key` |
|---|---|---|---|
| Document size, as sent and in its canonical (stored) form, which adds the default detectors and can be longer | ≤ 65 536 bytes; the refusal is `413` on `PUT` | `` | `redaction.size.exceeded` |
| Not one JSON object, an unknown field, a property name in another case or repeated (names are exact, at every level), an object or array where a string, number or boolean belongs (refused before it is read, so deep nesting is a fast `400`), a wrong type, an explicit `null` anywhere (omit the field instead), `schemaVersion` absent or not 1 | — | the field, or `` | `redaction.schema.invalid` |
| Unknown detector | `phone`, `ip` | `/detectors/<name>` | `redaction.detector.unknown` |
| Too many protected keys | ≤ 256 | `/protectedKeys` | `redaction.keys.too_many` |
| Key shape | `^[A-Za-z_][A-Za-z0-9_.:-]{0,127}$` | `/protectedKeys/<i>` | `redaction.key.invalid` |
| Key repeated (any case) | — | `/protectedKeys/<i>` | `redaction.key.duplicate` |
| Too many rules | ≤ 64 | `/rules` | `redaction.rules.too_many` |
| Rule name | `^[a-z0-9][a-z0-9-]{0,39}$`, unique | `/rules/<i>/name` | `redaction.rule.name.invalid`, `redaction.rule.name.duplicate` |
| Rule match | `value` or `key` | `/rules/<i>/match` | `redaction.rule.match.invalid` |
| Pattern length | ≤ 512 bytes | `/rules/<i>/pattern` | `redaction.pattern.too_long` |
| Pattern syntax | Go RE2 (Perl flags), no NUL character | `/rules/<i>/pattern` | `redaction.pattern.invalid` |
| Pattern program | ≤ 2 000 instructions (simplified, compiled) | `/rules/<i>/pattern` | `redaction.pattern.too_complex` |
| Pattern matches the empty string | refused | `/rules/<i>/pattern` | `redaction.pattern.matches_empty` |
| All rules' programs together | ≤ 40 000 instructions | `/rules` | `redaction.total.too_complex` |

## How a value is masked

`Policy.Apply(key, value)` (key is the label or annotation name, `""` for other strings):

1. A value over 65 536 bytes becomes `[redacted-oversize]`.
2. A built-in or protected key, or a key a `key` rule matches, masks the whole value as
   `[redacted]`.
3. Otherwise the secret, card, IBAN, e-mail, phone and ip detectors and every `value` rule all
   match the **original** value. Their spans are sorted by start, then by step (in that order)
   and rule order. Spans that overlap or touch merge into one, which takes the mask of its first
   span; the text between spans is kept. So a short rule cannot hide part of a longer later match:
   with rules `first` (`CUST`) and `cust-id` (`CUST-[0-9]{6}`), `id CUST-123456 x` becomes
   `id [redacted-first] x`.
4. Memory is bounded by the value's length whatever the number of rules: spans go into a union
   that keeps, per start byte, the furthest end and the first class, as each pattern's matches are
   found; one pattern's matches are released before the next.
5. The output is built within 65 536 bytes: when the next piece would pass that, the whole value
   becomes `[redacted-oversize]` (not an error).

A policy is immutable and safe for concurrent use. A panic inside `Apply` is recovered as
`redact.ErrPolicy` (counted as `apply`); the value is never logged.

**What passes the policy.** In the webhook body: `receiver`, `groupLabels`, `commonLabels`,
`commonAnnotations`, `externalURL`, `notificationReason`, and each alert's `labels`,
`annotations` and `generatorURL` (label and annotation names pass it as values with the key `""`).
Exempt, because they are generated by the service from non-tenant inputs and receivers parse
them: `version`, `status`, each alert's `status`, `truncatedAlerts`, `startsAt`, `endsAt`,
`fingerprint`, `idempotencyKey`, and `groupKey` (the HMAC-SHA256 of the internal group key under
the organisation's own key, so a protected group label value never shows through it).
`TestRenderFieldsClosed` fails when a body field is on neither list.

## Performance

`Apply` scans a value once for its byte classes (digits, upper-case letters, `@`, `+`, any byte
at or above 0x80) and runs a detector only when the value meets a necessary condition of its
pattern (#670). A detector skipped could not have matched, so the output and the errors are
those of running every detector:

| Detector | Runs only when |
|---|---|
| Secret shapes (AWS, GitHub, Slack, JWT, PEM; literal-prefixed) | always |
| Secret assignment (`key`, `token`, `secret`, `password`, `passwd`, `pwd`, `bearer`, `authorization`, any case) | the value is not ASCII, or its lower-case form holds one of those words. A non-ASCII value always runs it: the case-insensitive match also folds U+212A (Kelvin sign) to `k` and U+017F (long s) to `s` |
| Card | at least 13 digits |
| IBAN | at least 2 upper-case letters, 2 digits and 15 of both |
| E-mail | an `@` |
| Phone (when on) | a `+` and at least 8 digits |
| IP (when on), `value` rules | always |

So a typical label such as `host-12.example.net:9100` runs only the always-on detectors: on the
reference host its cost fell from about 6 µs to under 1 µs, with no allocation. `TestPrefilterSame` (about 60 values under the floor, the floor with ip on and three value
rules, with and without a key) and `FuzzPrefilterSame` compare every output and error with every
detector run (the `noPrefilter` seam); `BenchmarkApplyLabels` reports the cost per label
(report-only).

`redact.MapMemo` is `Map` with a memo of the key masks (`Apply("", key)`), shared across the maps
redacted with one policy: the feed snapshot keeps one per encoding goroutine. Its output and errors
are `Map`'s (`TestMapMemoSame`); a memo is not safe for concurrent use.

**What people see** of alerts passes it too: labels, annotations and titles in the lists of alerts, rules and incidents, [silences](silences.md), and what the [audit log](audit-log.md#answering) says of them.

## Freshness

`redact.NewLoader` is one cache per process (at most 4 096 organisations by default, least
recently used evicted). For each render the worker calls `PolicyFor(ctx, org, tx)` inside the
job's render transaction: one statement reads the row's `version`, with the document only when it
is not the cached version. A new version is parsed and compiled outside the cache lock and cached
only if no newer version is cached meanwhile. So a policy saved (committed) before a render
applies to it on every replica, and nothing listens for changes. A body already stored is sent as
it was rendered (ADR-0074); a policy change does not re-render it.

## Failures

Redaction fails closed (T16-019):

| Failure | Job | Decision row (attempt 0) |
|---|---|---|
| The stored document is unusable (a newer schema, a hand edit) or `Apply` fails | `failed`, `redaction policy failed`; nothing stored or sent | one row, `failed`, `error_class` `redaction` |
| The policy read fails (Postgres error, or the run is cancelled) | retried after the backoff with `redaction policy unavailable`; nothing stored or sent; the delivery lifetime still expires it | one row per job, `retrying`, `error_class` `redaction_unavailable`; each failure moves its time to now, so the contact point's health counts it while reads fail; the error becomes `redaction policy recovered` when a render succeeds |

`pulsus_redaction_policy_failures_total{stage}` counts them: `read` (a failed version read),
`compile` (an unusable stored document) and `apply` (a panic in `Apply`). The loader logs
`redaction_policy_unusable` with the organisation, the version and the stage; the worker logs
`alerting_delivery_failed` (class `redaction`) or `alerting_delivery_deferred` (class
`redaction_unavailable`). Logs never carry a value, a match or the document. Fix an unusable
document with a `PUT`.

## API

Organisation-scoped; each route checks `redaction.write` (Admin, see [Authorization](authorization.md)). The routes are hand-written
(`server/internal/gateway/redaction.go`) and described in `api/openapi.yaml`.

| Route | Request | Responses |
|---|---|---|
| `GET /api/dash/v1/redaction-policy` | — | `200` `RedactionPolicy` with `ETag: "<version>"` (`"0"` without a saved policy); `503` |
| `PUT /api/dash/v1/redaction-policy` | `If-Match: "<version>"` (`"0"` for the first save); the document as the body | `200` `{policy, changed}` with the new `ETag`; `400` with `fields`, or for an `If-Match` that is not a strong ETag (`W/"1"`); `409` `{error, current}`; `413` over 65 536 bytes, as sent or in canonical form (with `fields`); `428` without `If-Match`; `503` |
| `POST /api/dash/v1/redaction-policy/test` | `{"policy"?: document, "values": [{"key", "value"}]}`: 1 to 100 values, each value at most 65 536 bytes, the body at most 1 MiB | `200` `{"values": [{"key", "value"}]}` with `Cache-Control: no-store`; `400` (`/values` `redaction.test.too_many`, `/policy` for `"policy": null`, a `null` key or value, `/values/<i>/value` `redaction.size.exceeded`, or a draft's fields under `/policy`); `413`; `503` (also when the saved policy is unusable) |

`RedactionPolicy` is `{policy, version, etag, updatedAt?, updatedBy?, builtIn}`; `builtIn` lists
the 13 floor keys and the floor detectors (`secret`, `card`, `iban`, `email`).

```sh
curl -s "$PULSUS_DASH_URL"/api/dash/v1/redaction-policy -i | grep -i etag    # ETag: "0"
curl -s -X PUT "$PULSUS_DASH_URL"/api/dash/v1/redaction-policy -H 'If-Match: "0"' \
  -d '{"schemaVersion":1,"protectedKeys":["customer_id"],"rules":[{"name":"customer-ref","match":"value","pattern":"CUST-[0-9]{6}"}]}'
curl -s -X POST "$PULSUS_DASH_URL"/api/dash/v1/redaction-policy/test \
  -d '{"values":[{"key":"note","value":"see CUST-123456, ops@example.test"}]}'
# {"values":[{"key":"note","value":"see [redacted-customer-ref], [redacted-email]"}]}
```

**Audit (T11-017).** A save that changes the document appends `redaction_policy.create` or
`redaction_policy.update` (resource `redaction_policy`, the organisation's id) in the same
transaction, with the diff `{"from", "to", "protectedKeys": {"added", "removed"}, "rules":
{"added", "removed", "changed", "reordered"}, "detectors": {"<name>": [old, new]}}`: versions and names only,
never a pattern or a value. `reordered` names the kept rules whose position among the kept rules
changed, because rule order picks the mask where two rules start at the same byte. An unchanged
document writes nothing and answers `changed: false`; a stored document that is unusable is
never unchanged, so a `PUT` of what `GET` shows repairs it with a new version and an event.
`GET` of an unusable document shows a lenient view built from its exact property names only,
over the defaults: a field it omits or sets to `null` (the phone detector, for example) keeps its default, a
case-variant alias (`protectedkeys`) is ignored, and a repeated name keeps the stricter result
(every protected key and rule, a detector on if any occurrence has it on). A `PUT` of the view
never protects less than the stored document did.
Two concurrent first saves give one `v1` and one `409`. `/test` is not audited and stores
nothing.

## Tests

`internal/redact` unit tests (`unit:redaction-policy`): `TestDefaultFloor`,
`TestCompileTenantRules`, `TestValidateRejects`, `TestDocCanonical`, `TestApplyOversize`,
`TestApplyOverlappingRules`, `TestApplyOutputBudget`, `TestApplyRecoversPanic`, the loader's
`TestLoaderVersionCache`, `TestLoaderFailures`, `TestLoaderEvicts` and
`TestLoaderStaleCompileLoses`, and the fuzz target `FuzzApplyNoEmail` (no e-mail address survives
`Apply`), with `TestPrefilterSame`, `FuzzPrefilterSame` and `TestMapMemoSame` (#670, see
[Performance](#performance)). `BenchmarkApply` (`bench:redaction-apply`, report-only) applies 64 rules to 1 000
values of 64 bytes. The itests (`make itest`, PostgreSQL 15 and 16):
`itest:redaction-policy-store` is `TestRedactionPolicyRLS`, `TestRedactionSaveAudit` and
`TestRedactionSaveConcurrent`; `itest:redaction-all-payloads` is `TestDeliveryTenantRedaction`,
`TestDeliveryGroupKeyOpaque`, `TestDeliveryPolicyLoadFailureBlocks`,
`TestDeliveryPolicyFreshAcrossReplicas` and `TestDeliveryPolicyReadErrorRetries`. The routes are
`TestRedactionRoutes`.

## Designs

T18-024 in [T18](../../designs/technical/T18-security.md); T16-019 in
[T16](../../designs/technical/T16-alert-evaluator.md); T11-003, T11-005, T11-017 and §4.7 in
[T11](../../designs/technical/T11-postgres-schema.md); ALR-067 in
[07](../../designs/product/07-alerting.md);
[ADR-0015](../../designs/adr/0015-go-bff.md),
[ADR-0073](../../designs/adr/0073-leader-elected-alert-evaluation.md),
[ADR-0074](../../designs/adr/0074-delivery-claims-marks-and-stored-bodies.md).
