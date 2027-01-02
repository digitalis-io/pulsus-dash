# Alert rules API

An alert rule is one versioned document: its own queries, a typed condition, its timing and
labels, and an optional list of links to the board panels it was made on or pinned to. A rule
made on a panel and a rule written from a query are the same entity; a rule with no link is a
standalone rule (ALR-088). This page covers the store and its REST routes under
`/api/dash/v1/alerting/rules` (#524 Part A). The [alert evaluator](alert-evaluator.md) on the
alerting leader evaluates the saved head versions; the [rule link lifecycle](rule-link-lifecycle.md)
covers the link states, the pin, drift and re-sync routes and the link sweeper (#579). The
[alerting overview](alerting.md) places this page among the other alerting pages, and the
[user guide](../user/alerting.md) explains the rule's fields for rule authors.

The contract is in `api/openapi.yaml` (tag `alerting`). The routes have hand-written handlers
(`server/internal/gateway/alertrules.go`; the [rule preview](#rule-preview) in `rulepreview.go`;
pin, drift and re-sync in `alertrulelinks.go`) so that the raw request body reaches the strict
validator, and are excluded from the generated server; the client's TypeScript types are generated
from the same document. The designs are [T16](../../designs/technical/T16-alert-evaluator.md)
§4.17 and §5.3, [T11](../../designs/technical/T11-postgres-schema.md) §4.6,
[ADR-0069](../../designs/adr/0069-alert-rules-own-their-queries-and-links.md) and, for the change
notification, [ADR-0073](../../designs/adr/0073-leader-elected-alert-evaluation.md).

## Scope and actor

Rules belong to the organisation (T11-002). The user owns the rules they create (`owner_sa_id`) and is the author of the
version and the actor of the audit event; while sign-in is off that is the local principal, an administrator. The
routes check `x-permission` `alert.rule.read` (list, get, versions) and `alert.rule.write`
(create, save, delete, pause, resume, detach), and every one asks the `core.Authorizer` seam
before it reads or writes (#530): read on the rule (else the unknown rule's 404), write on its
owner team, `board.read` on each link a create or save adds or changes. The answers come from the user's role (`authz.Roles`). The checks of each route, the `403 forbidden` envelope and the
fixture principals of the tests are in [Authorization](authorization.md).

**Data scope (T16-036).** Before anything is written, a create or save checks that the caller's
data scope covers the rule's queries. The full tenant scope, which everybody has so far, covers every
query. An unset scope, a scope that does not compile and any restricted scope are refused with
`403 scope_denied` "data scope denied": there is no PromQL or LogQL compiler under scope clauses
until T10, and the data routes refuse restricted scopes the same way. A refused request writes no
row, no audit event and no notification.

## The rule spec

The request body of a create or save is `{"spec": AlertRuleSpec}` and nothing else. A standalone
rule:

```json
{
  "spec": {
    "title": "Checkout 5xx ratio",
    "ownerTeam": "payments",
    "kind": "threshold",
    "queries": [
      { "ref": "A", "lang": "promql", "text": "sum(rate(http_requests_total{job=\"checkout\",code=~\"5..\"}[5m]))" },
      { "ref": "B", "lang": "promql", "text": "sum(rate(http_requests_total{job=\"checkout\"}[5m]))" },
      { "ref": "C", "lang": "expression", "text": "A / B" }
    ],
    "condition": { "type": "threshold", "ref": "C", "op": "above", "value": 0.02 },
    "interval": "1m",
    "for": "5m",
    "severity": "SEV2",
    "labels": { "env": "prod", "team": "payments" }
  }
}
```

A linked rule adds `links` (here made on panel `p-1` of board `checkout` at its version 42):

```json
"links": [
  {
    "board": "checkout", "panel": "p-1", "refs": ["C"], "origin": true,
    "source": { "boardVersion": 42, "queryHash": "sha256:6b0f…" }
  }
]
```

| Member | Rule |
|---|---|
| `title` | 1 to 200 code points, no control character |
| `ownerTeam` | a uid, `^[a-z0-9-]{1,40}$` (teams arrive with T10; `owner_team_id` stays null) |
| `tenant` | optional; the slug of a tenant binding of the organisation (`^[a-z0-9-]{1,40}$`), checked at save (`rule.tenant.unknown`). Absent means the organisation's default binding, resolved at evaluation, so an exported rule stays portable |
| `kind` | `threshold`, `absence` or `sloBurn`; the other kinds of the schema (`entityTemplate`, `anomaly`, `journey`, `composite`) are refused with `rule.kind.unsupported` until their stores ship |
| `queries` | 1 to 4 refs `A`–`D`, each `promql`, `logql` or `expression`, one data language per rule; a text of at most 16 384 bytes, not blank; an expression names at least one data ref of the rule and no expression (T07 §4.14 v1); `rate` at most 64 bytes; `planStepMs` an integer from 1 000 to 2^53 − 1; `scrapeMs` (#888), how often the query's data arrives, an integer from 15 000 to 86 400 000 (`rule.queries.scrapeMs.notInteger`, `.outOfRange`), on an expression too ([what a tick sends](alert-query-source.md#what-a-tick-sends)) |
| `condition` | `threshold` (`op` `above`/`below`, `value`), `range` (`inside`/`outside`, `low` < `high`), `change` (`increase`/`decrease`, `by` > 0, `byMode` `absolute`/`percent`, `over`), `noData` (no `op`, `over`) or `sloBurn` (no `op`, `objective`, `windows`; [below](#slo-burn-conditions)); `ref` names a query, for every type; a `threshold` rule takes the first three, an `absence` rule `noData`, an `sloBurn` rule `sloBurn`; `anomaly` is refused as unsupported |
| `interval`, `for`, `keepFiringFor` | `^[1-9][0-9]{0,4}[smh]$` with `interval` at least 30 s; `for` and `keepFiringFor` may be `0` |
| `severity` | `SEV1`–`SEV4`; `noData` is `ignore` or `alert` (absent: `ignore`): whether [missing data](../user/alerting.md#missing-data) is an alert of its own; a stored rule with `keepLast` or `ok`, which it once could have, reads as one without it; `error` is `alert`, `ignore`, `keepLast` or `ok` (absent: `alert`); absent `keepFiringFor` is 0 |
| `notify`, `damping` | optional booleans, checked by the shape pass only. `notify` (absent: true) is carried on every outbox event; a rule with `false` is evaluated but must not notify (T16-029, honoured by the dispatcher, #601). `damping` (absent: false) holds a flapping instance's notifications until two consecutive evaluations agree ([records, flapping and damping](alert-core.md#records-flapping-and-damping)) |
| `labels`, `annotations` | at most 32 / 16 keys `^[A-Za-z_][A-Za-z0-9_]*$`, values at most 1 024 / 16 384 bytes |
| `vars`, `varAll`, `filters`, `fanOut` | the bound variables (at most 32 names, 200 values of 200 characters, counted as code points like a board's, and at most 65 536 bytes per name as a JSON array: `rule.vars.value.tooLong`, `rule.vars.values.tooLong`), every value a literal (`$__all` included); `varAll` marks a variable whose board selection was All: a name of `vars` whose list is `[]`, with the regex the board sends (1 to 4 096 bytes); the board filters in effect (at most 20); one fan-out variable of `vars` with 1 to 200 literal values, or `[]` with `allValue` (the All regex, 1 to 4 096 bytes). The fan-out variable must be the whole value of a positive selector matcher (`l="$v"` or `l=~"$v"`) in every data query: `rule.fanout.partialUse` at `/queries/<i>/text` (T16-034; [what a tick sends](alert-query-source.md#variables-fan-out-and-all)) |
| `sloRef` | refused (`rule.sloRef.unsupported`) |
| `links` | at most 8; `board` and `panel` uids; `refs` 1 to 4 distinct refs of the rule; one `(board, panel)` per rule; at most one `origin: true`; `source.boardVersion` an integer from 1 to 2^53 − 1; `source.queryHash` `^sha256:[0-9a-f]{64}$`. Absent or `[]` is standalone |

### SLO burn conditions

An `sloBurn` condition (#684) reads an error-ratio query (`ref`) with an `objective` in per cent and
1 to 4 `windows`, each `{"long", "short", "factor"}` (no other key): the rule holds when both
windows of some pair burn the budget faster than the factor ([the core](alert-core.md#burn-windows-t16-041)).
The rules pass checks, after the condition's other checks, in this order (pointers below
`/condition`; `…` is `/condition/windows/<i>`):

| Check | Pointer | Key (`rule.condition.` + …) |
|---|---|---|
| kind `sloBurn` with condition `sloBurn`, and only together | `/condition/type` | `kind.mismatch` |
| `objective` and `windows` present, and on no other type | `/condition/objective`, `/condition/windows` | `objective.required` / `.unexpected`, `windows.required` / `.unexpected` |
| 0 < objective ≤ 99.9999 | `/condition/objective` | `objective.range` |
| 1 to 4 pairs | `/condition/windows` | `windows.count` |
| `long` and `short` match `^[1-9][0-9]{0,4}[smhd]$` | `…/long`, `…/short` | `windows.long.invalid`, `windows.short.invalid` |
| short shorter than long | `…/short` | `windows.order` |
| each a whole multiple of `interval` (when `interval` is valid) | `…/long`, `…/short` | `windows.grid` |
| long ÷ interval ≤ 10 000 | `…/long` | `windows.points` |
| 0.001 ≤ factor ≤ 1000 | `…/factor` | `windows.factor.range` |
| round(factor × 1000) × (10⁸ − round(objective × 10⁶)) < 10¹¹: a ratio of 1 can pass it | `…/factor` | `windows.factor.unreachable` |
| a (long, short) pair listed twice (by duration: `60m` is `1h`) | `…` | `windows.duplicate` |

The cases are `wire/fixtures/alert-rule-spec/slo-burn.json`, which the Go (`TestSloBurnValidation`)
and TS (`spec sloBurn`) validators both pass. `sloRef` stays refused: the policy is inline until
SLO objects exist. A preview or backtest of a burn draft sends it as kind `threshold` with
`condition: {ref}`, so those routes plan the ratio ref unchanged.

**Strictness.** Before any decoding the body must be UTF-8 with no leading BOM, and every
`\uD800`–`\uDFFF` escape inside a string must be part of a valid pair: otherwise
`"" rule.text.malformed`. Then the shape pass walks the JSON in document order: unknown, wrongly
cased or repeated keys, a missing required key, `null`, a wrong type, a non-finite number, U+0000 in
any key or string (`rule.text.nul`; Postgres `jsonb` cannot store it), and an integer member
written with `.`, `e` or `E` (`…notInteger`) or outside its bounds (`…outOfRange`) are refused, as
is a second top-level `fanOut` (`rule.fanout.tooMany`). The rules pass then checks the table above
in this order: title, ownerTeam, tenant, kind, queries, condition, interval, for, keepFiringFor,
severity, noData, error, labels, annotations, vars, varAll, filters, fanOut, sloRef, links; lists by index,
maps by byte-sorted key; at most 50 fields. Each pass stops the later ones.

The client mirrors the three passes in `client/src/alerts/spec.ts` (`checkRuleSpecBytes`,
`checkRuleSpecText`, `checkRuleSpec`) with the same keys and order; both read
`wire/fixtures/alert-rule-spec/`. Valid text is stored byte for byte.

**Canonical form.** A rule is stored as canonical JSON (sorted keys, empty optional members
dropped, so `links: []` and `labels: {}` are not stored) with its SHA-256 `content_hash`, at
`schema_version` 2 when a query has `scrapeMs` and at 1 otherwise (`rulespec.SchemaVersionOf`, #888).
So a rule without the field is stored as every release before stored it, and `schemaVersion` in an answer is the
version of the spec it holds. A server of the previous release lists a rule of version 2, and answers 503 for
the rule itself (all but its list of versions) and for an export that holds it ([upgrading](../operations/alerting.md#upgrading-rules-with-a-data-interval)). A save whose canonical spec equals the head is unchanged. `varAll` and
`fanOut.allValue` (#570) are optional: a spec without them keeps its canonical form and hash, and
`schema_version` 1. There is no compatibility shim for `$__all`: rule specs shipped only in
#585 and no release carried them, so a stored `$__all` value is a literal.

## Links

A link records where a rule came from or is pinned: the board uid, the panel id, the refs it
covers, whether the rule was made on this panel (`origin`), and the board version and query hash
of the panel when the link was made. Saving a rule never changes a board (ALR-088); a link to a
board that does not exist is accepted (`unlinked · boardMissing`).

Each save rewrites the rule's rows in `alert_rule_links` from `spec.links`, with the rule-side hash
of each link's refs and its state against the board head (#579). The query hash (T16-032) is `"sha256:"` + the hex SHA-256 of the RFC 8785 JSON
of the refs and, transitively, the refs their expressions name, sorted by ref, each
`{"lang","ref","text"}` with the text byte-exact; legend names, the visualisation, variables and
filters are not part of it. Go computes it in `internal/alertlinks`, the client in
`client/src/alerts/links/`; both read `wire/fixtures/alert-links/hash.json`.

**Link state.** Each link of `linkStatus` reads `{board, panel, state}`, with `drift` (`panel`,
`rule` or `both`) when `drifted`, `reason` (`boardDeleted`, `panelRemoved`, `refRemoved`,
`boardMissing`) when `unlinked`, and `boardTitle` when a live board of the organisation has the
uid. `unverified` is a link not yet checked (a board of a newer spec, or a row the previous release
wrote), which the link sweeper retries. Rule writes and board creates, saves and deletes keep the
states current; the table, the lock order and the sweeper are in
[Rule link lifecycle](rule-link-lifecycle.md).

## Routes

| Route | Answer |
|---|---|
| `GET /api/dash/v1/alerting/rules?q&link&board&team&folder&kind&severity&state&limit&cursor` | 200 `AlertRuleList` (items are `AlertRuleListItem`) |
| `GET /api/dash/v1/alerting/rule-filter-options?field&q&limit&cursor` | 200 `RuleFilterOptions`: the boards, teams or folders of the readable rules ([below](#filter-options)) |
| `POST /api/dash/v1/alerting/rules[?paused=true]`, optionally with `Idempotency-Key` | 201 `AlertRule` with `ETag` and `Location` (and `Idempotent-Replayed: true` on a replay, [below](#idempotent-create)); `paused=true` creates it paused ([below](#creating-a-rule-paused)) |
| `GET …/rules/export?q&link&board&team&folder&kind&severity&state` | 200 `application/yaml`: the readable rules the filters match as one canonical YAML stream ([below](#export-and-the-managed-lock)) |
| `POST …/rules/import?dryRun=true\|false[&digest=sha256:<hex>]`, body `application/yaml` | 200 `AlertRuleImportReport`: a dry run's report and digest, or what a commit wrote, all or none ([below](#import-and-restore)) |
| `POST …/rules/batch`, optionally with `Idempotency-Key` | 201 `{rules}` in request order, no `ETag` or `Location` (and `Idempotent-Replayed: true` on a replay): 1 to 8 rules all or none ([below](#batch-create)) |
| `GET …/rules/{uid}` | 200 `AlertRule` with `ETag`; 404 when the caller cannot read it ([below](#reading-a-rule)) |
| `PUT …/rules/{uid}` with `If-Match` | 200 `{rule, changed}` with `ETag` |
| `DELETE …/rules/{uid}` with `If-Match` | 204 |
| `GET …/rules/{uid}/versions?before&limit` | 200 `{items}`, newest first |
| `GET …/rules/{uid}/versions/{n}` | 200 the version with its spec |
| `POST …/rules/{uid}/pause` with `If-Match` | 200 `{rule, changed}` with `ETag` |
| `POST …/rules/{uid}/resume` with `If-Match` | 200 `{rule, changed}` with `ETag` |
| `POST …/rules/preview` | 200 `RulePreview`: a draft's condition query planned as a tick and run over a window ([below](#rule-preview)) |
| `DELETE …/rules/{uid}/links/{board}/{panel}`, `If-Match` from a reader | 200 `{rule, changed}` with `ETag` for a caller who can read the rule; 204 for a board editor who cannot ([below](#detaching-a-link)) |
| `POST …/rules/{uid}/links` with `If-Match` and `AlertRulePin` | 200 `{rule, changed}` with `ETag`: pinned to an existing panel or to a new one ([pin](rule-link-lifecycle.md#pin), #579) |
| `GET …/rules/{uid}/links/{board}/{panel}/drift` | 200 `AlertRuleLinkDrift` with the rule's `ETag` ([drift](rule-link-lifecycle.md#drift), #579) |
| `POST …/rules/{uid}/links/{board}/{panel}/resync` with `If-Match` and an optional `AlertRuleResync` (`expect`) | 200 `{rule, changed}` with `ETag` ([re-sync](rule-link-lifecycle.md#re-sync), #579); a drifted link whose board moved from `expect` is 409 `panelChanged` (#674) |

A rule reads:

```json
{
  "uid": "k3v9q2x7m1p0ab", "title": "Checkout 5xx ratio", "kind": "threshold", "severity": "SEV2",
  "version": 2, "updatedAt": "2026-12-02T10:00:00.123456Z",
  "updatedBy": { "kind": "local", "name": "Local user" },
  "links": { "count": 1 }, "paused": false, "etag": "2", "schemaVersion": 1, "spec": { "…": "…" },
  "linkStatus": [ { "board": "checkout", "panel": "p-1", "state": "drifted", "drift": "panel", "boardTitle": "Checkout" } ],
  "folder": "root", "managedBy": "git:ops"
}
```

`folder` is the uid of the rule's folder (#672; optional, since an `Idempotency-Key` replay stored
by an earlier release lacks it). `managedBy` is present only for a rule managed from its source:
`git:<repo>` or `terraform` (T11 §4.9). List items carry `managedBy` the same way,
and `etag`, the mark that a write of the rule takes as `If-Match` (#883), so that a program needn't read each rule first.

**Reading a rule.** `GET …/rules/{uid}`, its versions and one version ask `alert.rule.read` on the
rule as their own `READ ONLY` snapshot saw it, its head's owner team included (T16-036, #530), so a
concurrent move to another team cannot leak the moved head: a rule the caller cannot read answers
the same 404 as an unknown rule. The push link's redirect `GET /a/{uid}/{fp}/{win}` keeps the rule through
`authz.ReadFilter` of the same authoriser ([push links](alert-links.md#the-route)). A version's
`author` is `{kind, name, id?}`: `name` is the author's display name stored with the version
(`alert_rule_versions.author_name`, migration 24), else "Local user", "System" or "Unknown" by
kind; `id` is absent for `local` and `system` ([author names](authorization.md#author-names)).

**Detaching a link.** `DELETE …/rules/{uid}/links/{board}/{panel}` (#530) writes the head without
that link as the next version, authored by the caller, with an `alert_rule.detach` audit event and
a notification at commit; no data scope check, the board untouched, evaluation state kept
(T16-030). A caller who can read the rule sends `If-Match` (absent → 428, stale → 409 with
`current`), needs write on its team or `board.write` on `{board}` (else 403
`alert.rule.write|board.write`), and gets 200 `{rule, changed}` with `ETag`. A board editor who
cannot read the rule needs `board.write` on `{board}`; `If-Match` is ignored and the answer is 204
with no body or `ETag`. A rule managed from its source is 409 `conflict` with `hint.reason`
`managed`. Every 404 of the route (an unknown rule, a link not on the head, any refusal of a caller
who cannot read the rule) has one body, "alert rule link not found". The step table is in
[Authorization](authorization.md#detach).

**Saving.** `If-Match` takes exactly one strong ETag from the last read (`"2"`), checked as the
contact points check it, before any service call: absent → 428; empty, weak, `*`, a list or two
header lines → 400 (on `PUT`, `DELETE`, pause and resume). A stale ETag is `409` with `{error, current, submitted}`: the current
rule and the spec that was sent. A uid off `^[a-z0-9-]{1,40}$` is 404.

**Pausing (#616).** `POST …/pause` and `POST …/resume` take no body and the same `If-Match` as a
save (absent → 428; empty, weak, `*`, a list or two header lines → 400; stale → 409 with `current` and no `submitted`).
They set the head's `paused` flag; a pause opens the rule's pause span (`rule_pause_spans`), a
resume records `resumed_at` on it and makes the rule's held notification jobs due at once, all in
the same transaction; no version is written, so `version` stays and the ETag moves
by one. A rule already in that state answers 200 with `changed: false` and the unchanged ETag:
nothing is written, audited or notified. Every rule and list item reads `paused`. While a rule is
paused the evaluator runs no query and every known instance is Paused, and no notification is
sent; after a resume the next tick evaluates from Normal
([evaluator](alert-evaluator.md#pause-and-resume), [dispatcher](alert-dispatcher.md#paused-rules)).

**Listing.** `q` (1 to 100 characters, no control character) matches a substring of the title, a
query text, a label key or a label value, ASCII case-insensitive (`%` and `_` are literal). `link`
is `linked` (at least one link row), `standalone` (none), `unlinked` or `drifted` (at least one link
in that state, #579). `board` keeps rules with a link to that board uid; it lists nothing
unless a live board of the organisation has the uid and the caller holds `board.read` on it (an
unknown, deleted or denied board answers like a board without rules; an authoriser error is 503).
`team` keeps the rules whose head spec's `ownerTeam` is that team, and `folder` the rules in the
folder with that uid (an unknown uid or a [personal folder](#personal-boards) lists nothing); both are single values of
`^[a-z0-9-]{1,40}$`. `kind` is a comma-separated list of `AlertRuleSpec.kind` values and
`severity` of `SEV1` to `SEV4`; repeats fold, and absent keeps every rule (#529). The parameters are
checked in the order `q`, `link`, `board`, `team`, `folder`, `kind`, `severity`, `state`, `limit`,
`cursor`, and the first bad one answers 400 `rules.<name>.invalid` with nothing read. `limit` is
1 to 200 (default 50). The order is the head version's time, newest first, then uid ascending;
`nextCursor` (absent on the last page) is the unpadded base64url of `0x01`, the head time in
microseconds (big-endian int64) and the uid. `facets` counts `linked` and `standalone`, and
`unlinked` and `drifted` (the rules with at least one link in that state; subsets of `linked`,
#579), over the rules matching every filter but `link`, `state` and the cursor. `applied` echoes
`q`, `link`, `board`, `team` and `folder` as given. Each item carries `ownerTeam` (its head spec's)
and `links` `{count, boards, drifted, unlinked, reason?}`: its stored link rows, their distinct
boards, its rows drifted and unlinked, and the reason of its first unlinked row by (board, panel)
(#579). A replica of the previous release sends no `unlinked`, `drifted` or `reason`. Only the rules
the caller can read are listed, counted and paged: the predicate is in the SQL (T11-024, #530).

**State (#576 part A).** Each list item is an `AlertRuleListItem`: the summary plus `state`,
`counts`, `lastEvalAt` and `lastEvalStatus`. `state` is `paused` when the rule is paused, else the
worst state of its instances in the order `firing`, `error`, `nodata`, `pending`, `resolved`, else
`normal`. It is `nodata` instead of `pending`, `resolved` or `normal` when `lastEvalStatus` is `noData` and the kind isn't `absence`, whether the
rule tells of missing data or not; `nolines` in its place when `lastEvalStatus` is `noLines`. `counts` holds the number of its instances in each non-normal state (`pending`,
`firing`, `resolved`, `nodata`, `error`, `paused`); `lastEvalAt` (ms since the epoch) and
`lastEvalStatus` (`ok`, `error`, `noData`, `noLines`) are the rule's last evaluation, absent when it was never
evaluated; the rule's own read has the two as well. So it has `dataStopped` (`{count, since}`), and the overlays too: the alerts of the rule that fired, weren't seen
fine since and have had no data for three checks or more, and since when the first; absent when there is none. `openOutside` (`{count, since, at}`) of a list item and of the rule's own read are the alerts that ended here unseen (T16-003) and whose incident or ticket is still open, `at` the kinds of integration that keep one (`incidentio`, `jira`, `pagerduty`) and `since` when the first has no data (absent when that isn't known of one, as after a pause); it is read from the dispatcher's `notify_alerts.unseen`, the latest message of the open lineage and the log of deliveries (a kind that the group's messages never reached isn't in it), so it is gone after 7 days, and an incident that somebody closed there is still in it. `state` filters by a comma-separated list of those eight values (`rules.state.invalid`
otherwise); the facets ignore it. Because the items carry instance counts, the list needs a
full-tenant data scope (`403 scope_denied`, `hint.reason` `scope.restricted` otherwise). The
page, its facets and the redaction policy are read in one `READ ONLY` snapshot with a 5 s
statement timeout, and each displayed title passes the organisation's redaction policy (masking
is display-only; `q` searches the stored titles); an unusable policy answers `503` with
`hint.reason` `redaction_policy_failed`. A replica of the previous release answers with
`AlertRuleSummary` items without these fields: the Rules room shows their state as unavailable. The rule read (`AlertRule`) and the mutation answers carry none
of these fields. The instances themselves, a rule's history and what was sent are in the
[alert state and history API](alert-history-api.md).

## Personal boards

An alert rule reaches other people, so to all of alerting a board in a [Personal area](boards-api.md#shared-and-personal) is
a missing board and a personal folder an unknown one, for their owner too (#879, ALR-101). Each answer equals the one for
a uid that never existed:

| Where | Answer |
|---|---|
| A link to it, saved or imported | accepted, `unlinked · boardMissing`, no `boardTitle` |
| A pin, also with `newPanel` | 400 `board.unknown` |
| The `board` filter, the filter options, the panels of an alert's page | nothing |
| The board's overlays | 404 |
| An import whose `metadata.folder` is a personal folder or `personal` | `unknownFolder` |

A shared board that moves to Personal unlinks its rules in the move's transaction, and links them again when it comes back; a deleted
shared board stays `boardDeleted`. The rules of a folder that moves to Personal go to `root` and stay there. A rule
that ends up in a personal folder all the same (an import that read the folder just before it moved) reads as
one in `root` in every answer, filter and export.

## Filter options

`GET /api/dash/v1/alerting/rule-filter-options?field=board|team|folder&q&limit&cursor` (#529,
`alert.rule.read`) feeds the Rules room's Board, Team and Folder filters. It answers the values of
`field` that the live rules the caller can read carry, whose label or value contains `q` (ASCII
case-insensitive; absent: all), at most `limit` (1 to 50, default 50) per page:

| Field | Option |
|---|---|
| `team` | `{value, label}`: the head spec's owner team, both the same |
| `folder` | `{value: uid, label: title, detail: uid}` |
| `board` | `{value: uid, label: title, detail: "‹folder title› · ‹uid›"}`, live boards only; the detail tells same-titled boards apart |

```json
{ "items": [ { "value": "co-06", "label": "Checkout", "detail": "Root · co-06" } ], "next": "eyJzIjoi…" }
```

- **Order and paging.** By label, then value, byte order (`COLLATE "C"`). `next` (absent on the
  last page) is the unpadded base64url of `{"s": label, "v": value}` of the last option returned,
  and the next page starts strictly after it.
- **Checks.** The SQL keeps only the readable rules (the list's predicate, T11-024). Each option
  then stays only while one rule carrying it passes the read check as the options' snapshot saw it
  (#530): its first three contributors, by rule id, are asked in one call per page; when all three
  fail, the next contributors are asked 50 at a time until one passes or none remain. A board also
  needs `board.read`. A value that only unreadable rules carry, or a board the caller cannot read,
  or a board that is deleted or never existed, is never offered.
- **Pages stay full.** Each page reads `limit + 1` rows and reads on while rows are dropped, until
  `limit + 1` options are kept or the rows end; the extra kept option only sets `next`, and the
  options dropped after the last one returned are read (and dropped) again by the next page, so
  none kept is skipped.
- **Errors.** 400 `rules.options.<name>.invalid` for the first bad parameter in the order `field`,
  `q` (the list's rule), `limit`, `cursor`; nothing is read. One `READ ONLY` snapshot under one
  5 s deadline over the whole request, started by the route before it asks for the caller's
  readable rules: that call, the transaction, every page and every authoriser call (each statement
  also keeps the 5 s statement timeout). A restricted data scope is `403 scope_denied`,
  as for the list; an authoriser or store error, or the deadline, is 503 with no items.
- **Previous release.** A server without the route answers 404; the Rules room then shows "No
  matches" in the filter lists, and the list itself ignores the new parameters.

## Rule preview

`POST /api/dash/v1/alerting/rules/preview` (`previewAlertRule`, `x-permission` `alert.rule.write`,
#528 Part A) shows what a rule's condition query returns before the rule is saved: the draft's
condition ref is planned exactly as the [evaluator](alert-evaluator.md) plans a tick of the saved
rule, and that text runs as a range query over the window on the rule's own step grid. It answers
no verdict; the [backtest](#backtest) does. The
rule editor calls it ([client](../client/alerts.md#preview)).

```json
{
  "draft": {
    "kind": "threshold",
    "queries": [
      { "ref": "A", "lang": "promql", "text": "sum(rate(http_requests_total{code=~\"5..\"}[5m]))" },
      { "ref": "B", "lang": "promql", "text": "sum(rate(http_requests_total[5m]))" },
      { "ref": "C", "lang": "expression", "text": "A / B" }
    ],
    "condition": { "ref": "C" },
    "interval": "1m"
  },
  "from": 1767225600000,
  "to": 1767229200000
}
```

The draft (`AlertRulePreviewDraft`) is closed: `kind`, `queries`, `condition` (its `ref` alone) and
`interval`, and optionally `tenant`, `vars`, `varAll`, `filters` and `fanOut`, each as in the spec.
A draft needs no title, owner, severity, `for`, labels or links.

| Step | What happens; a refusal makes no PulsusDB call |
|---|---|
| 1 Body | at most 256 KiB (else 413); exactly `draft`, `from` and `to`, the last two JSON integers (`/from` or `/to` `field.type`; an unknown key `field.unknown`) |
| 2 Draft | `rulespec.ParsePreview`: the raw pass on the draft's bytes, the closed draft's shape, then the draft's members with `"title":"preview"`, `"ownerTeam":"preview"`, `"severity":"SEV4"`, `"for":"0"` and the condition a tick of this ref would test (threshold above 0; `absence`: no data over 1m) through every pass of a save. Errors are at `/draft…` (`/draft/interval rule.interval.min`) |
| 3 Window and step | `0 ≤ from < to`, `to` at most the PromQL bound or, for LogQL, `9 223 372 036 854` (`/from` or `/to` `field.range`). The step a tick runs at before any class floor (the condition ref's `planStepMs`, else the interval) is at most 7 days (`/draft/interval` or `/draft/queries/<i>/planStepMs` `rule.preview.stepTooLarge`), and the window at that step at most 11 000 steps (`/from range.too_long`) |
| 4 Tenant and scope | the organisation's bindings, read under RLS; the draft's `tenant`, else the first by slug, as the evaluator resolves it (`/draft/tenant rule.tenant.unknown`); the data scope must cover the queries (T16-036, 403 `scope_denied`) |
| 5 Plan | `pdbsource.Source.PlanWith` with the preview's request context (the interactive class, request id `alert/preview`): the expansion of an expression, the rate rewrite, variables (the fan-out as one `=~` regex), filters and the step. The evaluator's own plan calls the same function with its alerting context. A refusal is at `/draft/queries/<i>/text` with its key (`query.no_window`, `rule.fanout.partialUse`, `variable.unrepresentable`, …) |
| 6 Grid | the planned step's exact grid: start floored to it, end raised to it (`pulsusdb.ExactGrid`), at most 11 000 steps; a LogQL grid whose end passes the LogQL bound is `/to field.range` |
| 7 Run | the planned text byte for byte: PromQL `query_range` with the step in decimal seconds (`45`, `1.5`), LogQL `query_range` with the step in ms (`1500ms`). A LogQL query that answers log lines is `/draft/queries/<i>/text rule.preview.notMetric` |
| 8 Answer | the range body of the query routes (`start`, `end`, `step`, `frames`, `completeness`) after `planned` and `window` |

`planned` is `{"language":"promql","query","expanded","stepMs","rateApplied","bytes"}` or
`{"language":"logql","query","expanded","stepMs","bytes"}`; `window` is the window asked for.
PulsusDB failures are answered as on the query routes: 429 `budget_exhausted` with `Retry-After`
when the tenant's interactive queries are at their limit, also when that refusal came while reading
the metric types the plan needs; 503 when PulsusDB or the metric types are otherwise unavailable.

## Backtest

Two routes serve the backtest (#578; ALR-005, ALR-011; [T16](../../designs/technical/T16-alert-evaluator.md)
§4.5): the browser fetches the condition query's series in chunks, then simulates the rule over
them with the TS core ([client](../client/alerts.md#backtest)). Both need `alert.rule.write` on the
owner team (`x-permission`), are hand-written and excluded from the generated server
(`server/internal/gateway/backtest.go`).

### The chunk route

`POST /api/dash/v1/alerting/backtest` (`runAlertBacktest`) reads one chunk:

```json
{
  "draft": { "kind": "threshold", "queries": [{ "ref": "A", "lang": "promql", "text": "rate(x[5m])", "planStepMs": 15000 }], "condition": { "ref": "A" }, "interval": "1m" },
  "ownerTeam": "payments",
  "from": 1767225600000,
  "to": 1767261540000,
  "ruleUid": "checkout-errors",
  "pastMs": 3600000
}
```

`draft` is the preview's draft; `ruleUid` (optional) is the saved rule being edited, whose grid the
chunk reads on; `pastMs` (optional) reads the same grid shifted back by it, the change condition's
lookback. The checks, in order; steps 1 to 5 make no PulsusDB call:

| Step | What happens |
|---|---|
| 1 Body | at most 256 KiB (else 413); exactly `draft`, `ownerTeam` (a string of 1 to 128 bytes), `from` and `to` (JSON integers), and optionally `ruleUid` (a string) and `pastMs` (an integer of 1 to 31 536 000 000, `/pastMs field.range`); an unknown key is `field.unknown`, a missing one `field.required` |
| 2 Draft | `rulespec.ParsePreview`, as the preview's; errors at `/draft…` |
| 3 Permission | `alert.rule.write` on `ownerTeam` (`TeamRulesWritable`): 403 `forbidden` with hint `reason: alert.rule.write`, `request_access: {owner_team}`; 503 when the authoriser fails (never allowed). With `ruleUid` the rule is read in the organisation as `getAlertRule` reads it and must be readable: unknown or unreadable is 404 `not_found` at `/ruleUid` (`rule.notFound`) |
| 4 Grid | `0 ≤ from ≤ to`, `to` at most the PromQL bound (LogQL: `9 223 372 036 854`) (`/from`, `/to field.range`), and `from − pastMs ≥ 0` (`/pastMs field.range`). The grid is `pulsusdb.OffsetGrid(from, to, interval, offset)`: the first tick at or after `from` and the last at or before `to` with t ≡ offset (mod interval); `offset` is the saved rule's evaluator offset (`eval.OffsetOf(id, interval)`, ADR-0073 §6), 0 for a draft. At most 10 000 points (`/to rule.backtest.chunkTooLong`). **No tick** in `[from, to]`: 200 `application/json` `{"ticks":0}` with the header `X-Pulsus-Ticks: 0`, whatever the Accept (DSF has no zero-length grid), and nothing is read |
| 5 Tenant and scope | as the preview's: the draft's binding and the data scope (403 `scope_denied`); the request context's priority is `PriorityBacktest` and its request id `alert/backtest` |
| 6 Plan | `PlanWith` as the preview's: the planned text is byte for byte the preview's and the evaluator's (`planStepMs` sets the rate window and macros; the grid stays the interval's) |
| 7 Read | the planned text as a range query on the grid, shifted back by `pastMs` when given (start and end minus `pastMs`, same step), which matches the evaluator's instant query at t − over. The deadline is 10 s, sent to PulsusDB as its `timeout` too (504 `unavailable`, reason `upstream_timeout`): the browser gives a read up after as long and sends it again once (#814). A read the browser cancels ends at PulsusDB at once ([cancellation](pulsusdb.md#cancellation-prf-030)) |
| 8 Answer | at most 500 series: reading the 501st ends the stream, truncated with the warning `backtest.series_cap`. DSF when Accept lists `application/vnd.pulsus.dash-stream;v=1`, else the range JSON body `{planned, start, end, step, frames, completeness}`; every answer varies on Accept |

`planned` is the query routes' object: `{query, expanded, bytes, value_type: "unknown",
rate_candidate: false, rate_applied, histogram: false, step_ms}` (`step_ms` the planned step). The
reads, the metric types read and their retries run in the interactive lane and budget, never the
alerting one (T16-010, [PulsusDB client](pulsusdb.md#priority-classes)): 429 `budget_exhausted`
with `Retry-After` when the tenant's interactive queries are at their limit; other PulsusDB failures
as the preview's.

### The context route

`POST /api/dash/v1/alerting/backtest/context` (`getAlertBacktestContext`) answers what the
simulation needs beyond the series: the notification groups and the incident history.

```json
{
  "ownerTeam": "payments",
  "title": "Checkout 5xx",
  "severity": "SEV2",
  "labels": { "team": "payments" },
  "series": [{ "labels": { "job": "api", "entity_id": "svc-checkout" } }, { "labels": {} }],
  "from": 1767225600000,
  "to": 1769817600000
}
```

The body is at most 1 MiB: `title` 1 to 200 bytes, `severity` SEV1 to SEV4, `labels` at most 64,
`series` 1 to 501 objects `{labels}` (the client sends its series, then `{}` for the placeholder),
`0 ≤ from ≤ to`. Then `alert.rule.write` on `ownerTeam`, as above.

1. **Groups.** Each series' labels are merged with the rule's labels (the rule's win, as the
   evaluator stores them), then given `severity` unless set, `alertname` = title, and `alertstate`
   and `pulsus_state` firing (as the dispatcher routes them). `policy.Service.RouteSets` routes
   every set through the routed policy version in one snapshot transaction under the
   organisation's RLS, as the simulator's non-draft path does: each distinct group key is one group
   (first-seen order) with its route's timings. At version 0 every set is in the one group `rule`
   with the built-in root's timings.
2. **History.** The distinct `entity_id` values of the merged sets are read from the organisation's
   `core.IncidentSource` over `[from − 30 min, to]`, at most 1 000 incidents. No entity: no read,
   and `{"available": true, "truncated": false, "incidents": []}`. The source is
   `incidents.Source` ([incident grouping](incidents.md#the-incident-history-backtest), #678): the
   incidents the grouper wrote, with an alert on one of the entities, overlapping the window (both
   ends inclusive), in start order. It answers `{"available": false}` while the grouper is marked
   failed after the outbox prune passed its cursor, and for a window starting before the
   recovery's gap (`gap_until`): history there may be incomplete. A nil source in `Deps` is
   `backtestinc.Unavailable` (always `{"available": false}`). A failing source is 503.

```json
{
  "groups": [{ "key": "rule", "waitMs": 10000, "intervalMs": 300000, "repeatMs": 14400000 }],
  "seriesGroups": [[0], [0]],
  "policyVersion": 0,
  "history": { "available": false }
}
```

`seriesGroups[i]` are the indexes in `groups` of request series `i`'s groups. An incident is
`{id, startMs, endMs (null while open), entities}`: `id` is the incident's uuid, `startMs` its
earliest alert onset, `endMs` its resolution (the last alert's leave), `entities` its alerts'
distinct `entity_id` values, sorted. `wire/fixtures/backtest-context/history.json` is an answer over
real grouped incidents (`TestBacktestContextPostgres`), read by the client's figures test. An `IncidentSource` reads only `rc.Org`'s rows:
the organisation comes from the request context, never from the body.

## Idempotent create

A create whose answer is lost may still have committed; sent again, it would make a second rule
with a new uid, and both would be evaluated. A client that may retry sends an `Idempotency-Key`
header (#629): one key per draft, the same on every retry of it. The rule editor sends one.

- **The key.** 1 to 255 characters from U+0021 to U+007E (no spaces), sent once. Anything else,
  an empty value or two header lines is `400 invalid` "invalid Idempotency-Key" with
  `hint.reason` `idempotency_key_invalid`, before the body is read and before any write. Without
  the header a create behaves as before.
- **What is kept.** One row per organisation and key in `alert_rule_idempotency`
  ([migration 20](database.md#schema-migration-20)): the key, the SHA-256 of the canonical spec
  (`content_hash` of the version; two bodies that differ only in whitespace or member order are
  the same request), the rule it created, the time, and the create's answer: the uid, the ETag
  and the 201 body byte for byte, written in the create's transaction. Keys are the organisation's: another
  organisation's same key is unrelated.
- **A repeat within 24 hours with the same spec** writes nothing (no version, audit event or
  notification) and answers the first create's 201 verbatim: the same body (version 1, as it was
  created), `ETag` and `Location`, plus `Idempotent-Replayed: true`. This holds for the key's 24
  hours even if the rule has been edited or deleted since; read the rule (`GET …/rules/{uid}`) for
  its current head, or a 404 once deleted. Before the key is looked up, a repeat passes the same
  checks as any create: the `Idempotency-Key` header, the body envelope, the spec's validation
  passes, the data scope (T16-036) and the create's permissions (write on the owner team,
  `board.read` per link; #530); one the caller may no longer make is refused like a create. The
  stored answer then replays only to a caller who can read the rule it created, live or deleted
  (`alert.rule.read`, #530); anyone else gets `403 forbidden` with `hint.reason`
  `idempotency_replay_forbidden` (#527; it was a 422 before), without the rule's uid, `ETag` or
  body: the request was saved, but its rule cannot be shown to them.
  The `tenant` binding check runs only after a key is newly claimed, so a repeat is not refused
  when the tenant binding it names has been removed since the first create.
- **The same key with another spec** is `422 conflict` "Idempotency-Key was used with another
  request" with `hint.reason` `idempotency_key_reused`; nothing is written.
- **A key a batch holds** (live in `alert_rule_batch_idempotency`, [below](#batch-create)) is
  `422 idempotency_key_reused` on a create too; nothing is written (#527).
- **Concurrent repeats.** The create first takes the key's transaction-scoped advisory lock
  (`pg_advisory_xact_lock` of the organisation and the key, shared with the batch route), then
  claims its key (`INSERT … ON CONFLICT`) before it inserts the rule, in the same transaction, so a
  second create or batch with the key waits for the first to commit and then replays it (or is
  refused), or takes the key if the first rolled back. A create that fails (a 400, a 403, a
  rollback) keeps no key.
- **Expiry.** After 24 hours (Postgres time) the key is free: a create with it replaces the old
  row and makes a new rule. Each keyed create also deletes up to 100 of the organisation's other
  expired keys of each key table, oldest first; there is no background job.

## Creating a rule paused

`POST /api/dash/v1/alerting/rules?paused=true` creates the rule paused in the same write (#627,
ALR-099): the editor's **Save paused**. A create then a separate `POST …/pause` could lose its
second request and leave a live rule; this cannot.

- **Values.** `true` creates the rule paused; `false` or no parameter, live. Any other value, or the
  parameter twice, is `400 invalid` "invalid request" with `/paused rules.paused.invalid`, before
  the body is read and before any write.
- **What it writes.** As any create, with the rule row `paused`, an open pause span
  (`rule_pause_spans`, as a pause opens), one `alert_rule.create` audit event and no
  `alert_rule.pause`, and one notification at commit. The answer reads `"paused": true` at version
  1 and ETag 1; the list's state is `paused`. The evaluator runs no query for it and sends nothing
  until it is resumed ([pausing a rule](../user/alerting.md#pausing-a-rule)).
- **Idempotency.** The key's request hash binds the flag: a live create keeps the canonical spec's
  hash (as before #627), a paused one is `SHA-256(hash ‖ "\x00paused")`. The same key and spec with
  the same flag replays; with the other flag it is `422 idempotency_key_reused`, nothing written.

## Ids of the caller's choice

`POST …/alerting/rules` takes a `uid` beside `spec`: `^[a-z0-9-]{1,40}$`, else 400 `rule.uid.invalid` at `/uid`; `export` is a path of its own
(`rule.uid.reserved`). A batch takes none.

- **In use:** 409 `conflict`, `hint.reason` `uid_taken`, with `hint.uid` when the caller may read the rule that has it. A rule that they may not read is only "taken", live or deleted.
- **The uid of a deleted rule** brings that rule back, as the [import](#import-and-restore) does: the same rule at its next version with the new spec, its ETag and `eval_epoch` moved
  (`alert_rule.restore`), and [everything starts from Normal](#import-and-restore). Unlike there it is live unless `paused=true`, and at the top level of Shared. The caller needs `alert.rule.write` on the deleted rule's team too (403).
- While somebody else is changing that deleted rule: 409, `hint.reason` `uid_busy`. Try again.
- The uid is part of what an [Idempotency-Key](#idempotent-create) is bound to. A create without one is hashed as before.

## Batch create

`POST /api/dash/v1/alerting/rules/batch` (#527, ALR-090) creates 1 to 8 rules in one transaction,
all or none: the app's **Promote thresholds to alerts** posts one rule per display threshold step.
The body is `AlertRuleBatch`, `{"rules": [{"spec": …}, …]}`, each item an `AlertRuleWrite`.

- **Checks, in order, before anything is written.** The `Idempotency-Key` header as on a create;
  the envelope (`rule.json.*` at body pointers; 0 or more than 8 items is `/rules
  rule.batch.count`); every spec's validation, all of their problems in one 400 with each
  pointer under `/rules/<i>/spec` (`/rules/2/spec/condition/value rule.condition.value.required`;
  at most 50); the data scope (403 `scope_denied`); each create's permissions (write on its owner
  team, `board.read` on each link's board: a refusal at `/rules/<i>/spec/links/<j>/board`
  `rule.links.board.forbidden`). In the transaction, an unknown `tenant` is `/rules/<i>/spec/tenant
  rule.tenant.unknown` and rolls the whole batch back.
- **What is written.** Each spec as a create writes it (version 1, link rows, one
  `alert_rule.create` audit event and one notification per rule, `insertNew`), then the 201 body
  `AlertRuleBatchCreated`, `{"rules": [AlertRule, …]}` in request order.
- **The key.** One row per organisation and key in `alert_rule_batch_idempotency`
  ([migration 26](database.md#schema-migration-26)), with the SHA-256 of `"batch\n["` and the
  canonical specs in request order joined by `,` and `"]"` (so a batch never matches a create of
  the same spec, and another order is another request), the uids of the rules it made and its 201
  body. A repeat within 24 hours with the same specs writes nothing and answers that body verbatim
  with `Idempotent-Replayed: true`, to a caller who can read every rule it made (live or deleted);
  anyone else gets `403 forbidden` `idempotency_replay_forbidden` with no rule data. Other specs
  with the key, or a key a create holds live, is `422 idempotency_key_reused`. The create and the
  batch take the same advisory lock before reading either table, so a key is never live in both.
  Each keyed batch prunes up to 100 expired rows of each table.
- **A server of schema 25** does not know the batch table: its creates never read it. Keys are
  random per submission (the client's 128-bit keys), so its create never meets a batch's key; the
  batch rows it leaves are harmless and expire.

## Export and the managed lock

Rules as code (#672, ALR-103, T11 §4.9): the export writes rules as YAML documents, and a rule
managed from its source refuses every write of this API. Import and the restore of a deleted uid
(#682) are [below](#import-and-restore).

**Export.** `GET …/rules/export` takes the list's filters with the list's checks, in the list's
order (`q`, `link`, `board`, `team`, `folder`, `kind`, `severity`, `state`; the first bad one is 400
`rules.<name>.invalid`); `limit` and `cursor` are refused (400 `rules.limit.unexpected`,
`rules.cursor.unexpected`). It needs `alert.rule.read` and exports only the rules the caller can
read: the list's readable set and its per-row re-check, both counted (T11-024, #530); a board filter
exports nothing unless a live board has the uid and the caller holds `board.read` on it. A
restricted data scope is 403 `scope_denied`, as the list. The service (`rules.ExportRules`) reads the
matching rules 200 at a time, then their head specs, in one `READ ONLY` snapshot with a 5 s
statement timeout under a 20 s deadline; past it, or when the store or the authoriser fails, or a
head was saved by a newer server, the answer is 503. The answer is 200 with
`Content-Type: application/yaml; charset=utf-8` and
`Content-Disposition: attachment; filename="alert-rules.yaml"`: one document per rule by uid in
byte order, each spec canonical at the current schema version; no match is an empty body. More than
500 matching rules is 422 `too_broad` with `hint` `{reason: "export.tooMany", count, max: 500}`; a
body over 16 MiB is 422 `too_broad` with `{reason: "export.tooLarge", count, maxBytes: 16777216}`.
Titles are not redacted (as on `GET …/rules/{uid}`): a redacted export would not import back. No
audit event is written; the service logs `alert rules exported` with `count` and `request_id`. A
disconnect cancels the statements and rolls the snapshot back. The static `/export` is routed
before `/{uid}`; created uids are random 14-character strings, and import (#682) refuses the uid
`export`.

```yaml
---
apiVersion: "dash.pulsus.io/v1"
kind: "AlertRule"
metadata:
  uid: "cpu-hot"
  folder: "root"
spec:
  condition:
    op: "above"
    ref: "A"
    type: "threshold"
    value: 0.9
  for: "5m"
  interval: "1m"
  kind: "threshold"
  labels:
    env: "prod"
  ownerTeam: "platform"
  queries:
    - lang: "promql"
      ref: "A"
      text: "avg(rate(node_cpu_seconds_total{mode!=\"idle\"}[5m]))"
  severity: "SEV3"
  title: "CPU hot"
```

**The canonical YAML.** Go `server/internal/alerting/ruleyaml` (`Document`, `Stream`) and TS
`client/src/alerts/ruleYaml.ts` write the same bytes; both read the shared cases in
`wire/fixtures/alert-rule-yaml/cases.json` (`unit:rule-yaml-canonical`). The encoder is hand-written,
not a YAML library, so its output is fixed:

| Element | Output |
|---|---|
| Document | `---`, then `apiVersion`, `kind`, `metadata` (`uid`, `folder`: the folder's uid) and `spec`, in that order; every line ends in `\n`, with no trailing space, no comment and no end marker |
| Keys | Sorted by UTF-16 code units at every depth (RFC 8785, the JS default sort); plain when they match `^[A-Za-z_][A-Za-z0-9_]*$` and are not `y`, `n`, `yes`, `no`, `on`, `off`, `true`, `false` or `null` in any case; else double-quoted |
| Members | `key: scalar`; `key: {}` and `key: []` when empty; else `key:` and the block 2 deeper |
| Sequences | Items at their key's indent + 2 as `- scalar`; a mapping item's first member on the dash line and the rest at the dash's indent + 2; a sequence item as `-` and its items on the next lines |
| Strings | Always double-quoted: `\"`, `\\`, `\n`, `\t`, `\r`; every other U+0000–U+001F, U+007F–U+009F, U+2028, U+2029 and U+FEFF as `\uXXXX` (uppercase hex); everything else raw UTF-8 |
| Numbers, booleans | The canonical JSON number text (`0.02`, `1e+21`, `5e-7`); `true`, `false` |
| null | Refused (an error); a stored spec never holds one |

Empty optional members are not in the spec (the canonical form omits them), so a standalone rule's
document has no `links` key.

**The managed lock (T11-019).** A rule whose `managed_by` is set (Git sync or Terraform, M-UI6) takes
no write from this API: save, delete, pause, resume, pin, detach and re-sync answer 409 `conflict`
with `hint.reason` `managed` and no `current`, and nothing is written (no version, ETag, audit
event, pause span or notification). The check comes under the rule's row lock, after the read, the
write permissions and the ETag:

| Write | Order of checks (the first failure answers) |
|---|---|
| `PUT` | lock → read (404) → write on the head's team, then on a new team (403) → `board.read` on each added or changed link (403) → ETag (409 with `current`) → managed (409 `managed`) → an unchanged spec is a no-op → write |
| `DELETE`, pause, resume | lock → read (404) → write (403) → ETag (409 with `current`) → managed (409 `managed`) → for pause and resume, already in that state is a no-op |
| Pin, detach, re-sync | As before ([rule link lifecycle](rule-link-lifecycle.md), [Authorization](authorization.md#detach)) |

A caller who cannot read the rule gets 404 before the managed check, so `managed` tells them
nothing (T16-036). `managed_by` is never set through this API.

## Import and restore

Rules as code, part B (#682, ALR-103, T11-020): `POST …/rules/import` reads a stream of the
export's documents back and writes them, all or none, after a dry run the caller has seen. It needs
`alert.rule.write`, plus the save's permissions per document; a restricted data scope is 403
`scope_denied`.

**The request.** The body is `Content-Type: application/yaml` (else 415), at most 16 MiB (the
route's own limit, not the 2 MiB of the other bodies: 413 with `hint` `{reason: "import.tooLarge",
maxBytes: 16777216}`). The query is `dryRun=true` or `dryRun=false` (anything else 400
`rules.dryRun.invalid`) and, for a commit, `digest`, the dry run's `sha256:<64 hex>` (missing: 400
`rules.digest.required`; malformed, also on a dry run: 400 `rules.digest.invalid`).

**Reading the YAML** (`ruleyaml.ParseStream`, [T11](../../designs/technical/T11-postgres-schema.md)
§4.9). Strict: only what the export writes, plus plain scalars a hand edit may leave (`for: 5m` is
the string `"5m"`, `value: 10` the number 10, `on` the string `"on"`). Empty documents are skipped.

| In a document | Refusal (at its pointer from the document root) |
|---|---|
| Root not a mapping; a key other than `apiVersion`, `kind`, `metadata`, `spec`; one missing; `apiVersion` not `"dash.pulsus.io/v1"`; `kind` not `"AlertRule"`; a member of the wrong type | `import.document.{notMapping,unknownKey,required,apiVersion,kind,type}` |
| `metadata.uid` or `metadata.folder` not matching `^[a-z0-9-]{1,40}$` (empty too) | `import.metadata.{uid,folder}.invalid` |
| An alias, anchor, `<<` merge key, explicit tag (`!!str`, `!foo`), duplicate key, nesting past 64, a key that is not a scalar | `import.yaml.{alias,anchor,merge,tag,duplicateKey,tooDeep,key}` (never expanded) |
| A number outside JSON's grammar (`+1`, `.5`, `0x1F`, `.inf`) | `import.yaml.number` |

At most 50 refusals per document. A body that is not YAML at all is 400 with `hint` `{reason:
"import.yaml.syntax", document, line}` (the 0-based non-empty document and the line where reading
stopped); more than 500 documents is 422 `too_broad` `{reason: "import.tooMany", count, max: 500}`.

**Classifying.** Each document's spec is checked as a save checks it (`rule.*` refusals at
`/spec/…`), then the first of these answers, in order:

| # | Check | Item |
|---|---|---|
| 1 | Parse, envelope or spec refusals | `refused` `invalid` with `errors` |
| 2 | uid `export` (the export's path) | `refused` `reservedUid` |
| 3 | The uid of an earlier document | `refused` `duplicateUid` |
| 4 | No folder with `metadata.folder` (`root` is made by a commit), a [personal one](#personal-boards), or a [deleted one](boards-api.md#folders) and no rule with the uid | `refused` `unknownFolder` |
| 5 | A rule with the uid the caller cannot read (`alert.rule.read` on it as the row shows it, deleted or not) | Treated as no rule: never decoded, locked or checked further, the item and digest those of an unused uid (T16-036); a commit then meets the row and answers 409 `importChanged` |
| 6 | Write on the rule (and on the document's team when it changes); with no rule, write on the document's team | `refused` `forbidden` with `forbidden` `{permission, ownerTeam}` |
| 7 | `board.read` on each link added or changed against the rule's head (none for a deleted rule) | `refused` `forbidden` with `{permission: "board.read", board, pointer: "/spec/links/<i>/board"}` |
| 8 | The rule is managed from its source (T11-019), whatever the change | `refused` `managed` |
| 9 | A `tenant` that names no binding | `refused` `invalid` (`/spec/tenant rule.tenant.unknown`) |
| 10 | The rule lives in another folder (moves are not imported) | `refused` `folderMove` |
| 11 | — | `create` (no rule), `restore` (a deleted rule), `unchanged` (the same content hash), else `update` |

`boardMissing` on an item lists its links to no live board, in spec order: they are saved
`unlinked · boardMissing` and the rule list shows that reason.

**The report.** `AlertRuleImportReport` `{dryRun, committable, digest, counts: {create, update,
unchanged, restore, refused}, items}`; an item is `{index, line, action}` and, when set, `uid`,
`title`, `reason`, `errors` (`{pointer, message_key}`), `forbidden`, `boardMissing` (`{board,
panel}`) and `version` (what a commit wrote). `committable` is true when nothing is refused. The
`digest` is `sha256:` and the hex SHA-256 of the JSON array of the items in document order, each
`{i, u, a, r, h, f, b, m}`: index, uid, action, reason, the document's content hash (empty for an
invalid one), folder, the rule's ETag (0 for none or a rule the caller cannot read) and the missing
links as `board/panel`. A dry run reads in one `READ ONLY` snapshot and writes nothing.

**The commit.** In one transaction, with a 5 s statement timeout under a 60 s deadline (past it, or
on a store or authoriser error, or a head saved by a newer server, 503):

1. Ensure the root folder; take a `pg_advisory_xact_lock` on (organisation, uid) for each document
   uid, one statement each in byte order (two imports of the same new uids serialise and never
   deadlock).
2. Read the rules with those uids, drop the ones the caller cannot read, then lock the rest
   `FOR UPDATE … SKIP LOCKED`, never waiting: a row another transaction holds is tried again twice,
   100 ms apart; one still held, or one no longer readable once locked (its owner moved
   meanwhile), is 409 `conflict` with `hint.reason` `importChanged`, the same answer as an unused uid
   another create took meanwhile.
3. Take the link locks of every document's links and every locked head's links, then classify
   again. Another digest is 409 `importChanged`; a refused item is 422 `invalid` with `hint.reason`
   `import.refused` and the recomputed `report` beside the error.
4. Write each item in document order, with source `import` and one audit event each:
   `create` inserts the rule under its uid, in its folder, **paused** with an open pause span, at
   version 1 (`alert_rule.import.create`); `update` writes version n+1, the pause flag unchanged
   (`alert_rule.import.update`); `restore` writes version n+1 whatever the content and brings the
   deleted rule back under the same id, **paused** with a new pause span, its ETag and
   `eval_epoch` moved (`alert_rule.import.restore`); `unchanged` writes nothing. Each written rule
   notifies `dash_alerting_rules` at commit.

Any error rolls everything back; a disconnect cancels the statements. The service logs
`alert rules imported` with `dry_run`, the counts and `request_id`. The static `/import` is routed
before `/{uid}`.

**Restore and the evaluator** (T16 §4.17 Restore, migrations 28 and 52). A restore, by an import or by a [create under the rule's uid](#ids-of-the-callers-choice), keeps the rule's id and
its instance rows. `alert_rules.eval_epoch` fences ticks: each tick reads the rule's pause flag and epoch as it starts, and its mark moves
only while the rule's epoch is still the one the tick read. A tick that began before the restore commits nothing; the rule is reloaded and runs again.

**Every way back starts from Normal.** The restore sets `starts_fresh`. The first tick after it, paused or not, first ends each instance that wasn't Normal, or was last told as something else
(`alertcore.Restart`): one record to `paused`, in the history and for the dispatcher and the incidents, a millisecond before the tick. Then the tick's result counts from
Normal: `for` starts anew, and flapping, holds and an acknowledgement of before are gone. Until that tick the rows show `normal`.
So an alert that is still true is told again if the dispatcher had closed it at `deleted_at`. If it hadn't, because the rule was back before the group's next deadline, it goes on as the one alert it was, or is resolved
when the first result says so. The time while the rule was deleted has no missed ticks. A paused restore also
opens a pause span, which holds the deadlines until the rule runs again.

**The first tick is never of a time before the restore** (`restored_at`, rounded up to a millisecond): the event list, the history and the dispatcher take what began before it as ended by the deletion.
The tick is moved up to that time if it would have been earlier. For a rule that was back paused and is resumed before its first tick, the time is that of the resume: the tick then ends the pause span, and what fires is told at once. `restored_at` is by the database's clock. While the evaluator's own clock is behind it, the rule has no due tick, and runs as soon as the
clock gets there; other rules and the leader's lease don't wait for it.

**During an update.** A leader of a release before migration 52 doesn't know `starts_fresh`. If a rule comes back in the minutes while such a server still leads, the start from Normal happens when a server of this release takes
over. Until then: an alert that is firing at the handover is told then, but one that clears before it may never be told; and one with `for` that the old leader told after the restore may be resolved and told again. To avoid both,
bring no rule back while an update is under way.

`TestRuleBackFiresAgain`, `TestRuleBackQuickly`, `TestRuleBackCountsAnew`, `TestRuleBackHistory`, `TestRuleBackIsFiring`, `TestRuleBackToldAtOnce` (`internal/alerting/dispatch`, with the real evaluator); `TestFirstTickAfterRestore` (`internal/alerting/eval`).

## Errors

| Status | When |
|---|---|
| 400 `invalid` "invalid request" | the envelope: not one JSON object `{"spec": …}` (`rule.json.*` at body pointers such as `/x`), a malformed body (`"" rule.text.malformed`); a create's `paused` other than `true` or `false`, or sent twice (`/paused rules.paused.invalid`, #627); a list or versions parameter (`rules.{q,link,board,team,folder,kind,severity,state,limit,cursor,before}.invalid`) or a filter options parameter (`rules.options.{field,q,limit,cursor}.invalid`); an import's query (`/dryRun rules.dryRun.invalid`, `/digest rules.digest.required`, `/digest rules.digest.invalid`) |
| 400 `invalid` "invalid Idempotency-Key" | the create's `Idempotency-Key` is empty, sent twice, longer than 255 or outside U+0021 to U+007E (`hint.reason` `idempotency_key_invalid`) |
| 400 `invalid` "invalid alert rule" | the spec, with `fields` relative to the spec (`/title rule.text.nul`, `/links/1 rule.links.duplicate`, `/tenant rule.tenant.unknown`); on the batch route under `/rules/<i>/spec`, and the batch's count `/rules rule.batch.count` |
| 403 `scope_denied` | the data scope does not cover the queries |
| 403 `forbidden` | a missing permission (#530): `hint.reason` the permission, `hint.request_access` `{owner_team}` or `{board}`, and a link's board at `/spec/links/<i>/board` `rule.links.board.forbidden` (on the batch route `/rules/<i>/spec/links/<j>/board`) ([Authorization](authorization.md#404-or-403)); a create or batch replayed for its key whose rule the caller cannot read (`hint.reason` `idempotency_replay_forbidden`, no rule data, #527) |
| 404 `not_found` | no live rule with the uid in the organisation, a rule the caller cannot read, or no such version; on the detach route, also a link not on the head and every refusal of a caller who cannot read the rule ("alert rule link not found") |
| 409 `conflict` | a create whose `uid` is in use (`hint.reason` `uid_taken`, with `hint.uid` if the caller may read that rule), or is that of a deleted rule that somebody else is changing (`uid_busy`: try again); an import commit whose items changed since its dry run, a target row held, or a uid taken meanwhile (`hint.reason` `importChanged`, nothing written, #682); a stale `If-Match`, with the current rule; a save, delete, pause, resume, pin, detach or re-sync of a rule managed from its source (`hint.reason` `managed`, no `current`, #672); a re-sync of an unlinked link (`hint.reason` `unlinked`) or of a drifted one whose board moved from `expect` (`hint.reason` `panelChanged`, nothing written) |
| 422 `too_broad` | an export over 500 rules (`hint.reason` `export.tooMany`) or 16 MiB (`export.tooLarge`), with `count`; an import of more than 500 documents (`import.tooMany`, `count`, `max`) |
| 422 `invalid` | an import commit with a refused item (`hint.reason` `import.refused`), with `report` |
| 400 `invalid` "the import is not YAML" | `hint.reason` `import.yaml.syntax` with `document` and `line` |
| 415 | an import whose body is not `application/yaml` |
| 422 `conflict` | a create's or batch's `Idempotency-Key` was used in the last 24 hours with another request, or the other route holds it live (`hint.reason` `idempotency_key_reused`) |
| 413 | a body over 2 MiB; an import over 16 MiB (`hint.reason` `import.tooLarge`, `maxBytes`) |
| 428 | `If-Match` missing on `PUT`, `DELETE`, pause or resume, or on a detach by a caller who can read the rule |
| 503 `unavailable` | the configuration store or the authoriser failed, or the rule was saved by a newer server version ("alert rule saved by a newer server version"; nothing is written) |

## What a write does

One organisation-bound transaction per write; the rule row is the only row locked:

1. Before the transaction: parse, canonicalise, hash, check the data scope; a create also asks
   write on its owner team and `board.read` on each link's board (#530).
2. Create: with an `Idempotency-Key`, take the key's advisory lock, refuse a key a batch holds,
   prune expired keys of both tables and claim the key; a live key ends the write here (a replay,
   if the caller can read its rule, a 403 otherwise, or a 422, [above](#idempotent-create)). A
   batch does the same with its own table, then inserts each spec as a create does. Ensure the root folder, insert the head (version 1, ETag 1, a 14-character uid with up to
   5 attempts, `shard = xxh3(id) % 256`; with `?paused=true` the head is paused and a pause span
   opens, #627). Save: lock the rule; read (else 404), write on the head's
   team and on a new team, `board.read` on each added or changed link (else 403); then a stale ETag
   is 409; an unchanged spec returns the head with nothing written. Delete, pause and resume ask
   read and write under the lock the same way.
3. A `tenant` that names no binding of the organisation is `400 rule.tenant.unknown`, rolled back.
4. Insert the version, move the head (save), rewrite the link rows.
5. Append the audit event: `alert_rule.create` (the diff adds the whole spec, and `/paused` and `/folder` of a rule that starts paused or in a folder;
   that of a restore says `/paused` either way), `alert_rule.update`
   (the RFC 6902 diff from the locked head's canonical spec), `alert_rule.detach` (the diff of the
   removed link, #530), `alert_rule.delete`, or
   `alert_rule.pause` and `alert_rule.resume` (one `replace` of `/paused`); resource kind
   `alert_rule`, id the uid (T11-017).
6. `NOTIFY dash_alerting_rules` with `<org id>:<rule id>`, delivered at commit only (a rollback, a
   409 and an unchanged save notify nothing). The alerting leader (ADR-0073) reloads the rule.

A delete soft-deletes the rule, ends its unsettled pause spans at the deletion, deletes its link
rows, keeps its versions, audits and notifies. A
pause or resume locks the rule, checks the ETag, sets `paused` and moves the ETag
(`SetRulePaused`), audits and notifies.
Cancelling the request rolls back.

## Limits

- Bodies are at most 2 MiB (T06-021).
- At most 4 queries, 8 links, 50 field errors per answer, 200 rules or versions per page, 8 rules
  per batch.
- Integers are exact up to 2^53 − 1 on both sides.
- An export answers at most 500 rules and 16 MiB, in at most 20 s (#672).
- An import takes at most 500 documents and 16 MiB, 50 refusals per document, nesting to 64, and
  runs in at most 60 s, each statement 5 s (#682).

## Later parts

**Shipped with #529.** The team, folder, kind and severity filters, the board filter's checks,
the owner team and link summary of each list item, and the [filter options](#filter-options).

**Shipped with #530.** The detach route (`DELETE …/rules/{uid}/links/{board}/{panel}`, used by the
panel list's Detach) and the permission checks of every rule, history and overlay route behind the
`core.Authorizer` seam, answered by the built-in roles (`authz.Roles`, #60) ([Authorization](authorization.md)).

**Shipped with #579.** Link states and their checked head (migration 27), the recompute on board
create, save and delete, the link sweeper, the pin, drift and re-sync routes, and the `unlinked` and
`drifted` filters and facets ([Rule link lifecycle](rule-link-lifecycle.md)).

**Shipped with #627.** `?paused=true` on create ([above](#creating-a-rule-paused)). The rule editor
pins through the pin route, to an existing chart or a new one, pauses and resumes, and draws the
backtest ([client alerts](../client/alerts.md#the-editor-backtest-save-paused-and-pin-627)); it still
detaches from its own page by saving the spec with `links` changed.

**Shipped with #674.** Re-sync's optional `expect` body and its 409 `panelChanged`; the client's
drift mark, Compare and Re-sync dialog ([client alerts](../client/alerts.md#drift-compare-and-re-sync)).

**Shipped with #578.** The [backtest routes](#backtest) and the TS core twin; the incident source is
#678 (below). The alert window draws the backtest on the panel's chart with #673, with no route change
([client alerts](../client/alerts.md#the-backtest-on-the-chart-673)), and the standalone editor with
#627.

**Shipped with #678.** The backtest context's incident history from the grouper's incidents
(`incidents.Source`; [incident grouping](incidents.md)).

**Shipped with #672.** The canonical YAML, the export route, `folder` and `managedBy` on the rule
and list items, and the managed lock on save, delete, pause and resume
([above](#export-and-the-managed-lock)).

**Shipped with #682.** The [import](#import-and-restore) with its dry run, digest and all-or-none
commit, restore under the same id and the evaluation epoch (migration 28), and the Rules room's
import dialog ([client alerts](../client/alerts.md#import-682)).

**Still to come.** The anomaly and SLO conditions and the fan-out label check against the answer (#525; the
bound variables, All and the `rule.fanout.partialUse` check are built); folder moves and foreign
importers;
Git sync, Terraform and Propose change (M-UI6); roles, grants and teams behind the seam, sign-in and
service accounts (#391, #392, #393, #60). Evaluation is built: the [alerting leader](alerting-leader.md) (#568), the
[evaluator loop](alert-evaluator.md) (#569) and the [PulsusDB query source](alert-query-source.md)
(#570).

## Contact points API (coming, #600)

Contact points are stored (`contact_points`, [migration 11](database.md#schema-migration-11)) and
the [delivery engine](alert-delivery.md) reads them, but the routes that write them are
[#600](https://github.com/digitalis-io/pulsus-dash/issues/600). As designed (T16 §5.1, T16-028,
ALR-060 to ALR-063):

| Route (planned) | Purpose |
|---|---|
| `GET`, `POST /api/dash/v1/alerting/contact-points`; `GET`, `PUT`, `DELETE …/contact-points/{id}` | create, read, update and delete, with `x-permission` `alert.contact.read` and `alert.contact.write` |
| `POST …/contact-points/{id}/integrations/{n}/test` | a real test send through the delivery engine's `test` job path |
| `GET …/contact-points/{id}/used-by` | the routes and rules that use it (with routing, #575) |

- **Secrets are write-only.** Each secret setting of an integration (for the webhook: `url`,
  secret headers, `auth.password`, `auth.token`, `signing.secret`) is written as a
  [`SecretInput`](secrets.md#wire-contract) (`{"value"}`, `{"keep": true}`, an echoed status, or
  `null` to clear) and read back only as `SecretStatus` (`{set, last4, rotated_at}`). A client can
  send back what it read and change nothing.
- **Validation** is the integration's `Validate`: errors are `contact.<path>.invalid` at JSON
  pointers into the settings ([webhook settings](webhook.md#settings)). Secret input errors are
  422 `invalid` with the `secret.*` keys; a set without a KEK is 503 `unavailable`
  (`hint.reason: secret_store_unconfigured`).
- **Delivery settings** default to `{"retries": 5, "timeoutSeconds": 10, "sendResolved": true}`
  (retries 0 to 10, timeout 1 to 30 s).
- **A test send** answers only the receiver's HTTP status, the content kind of its answer (`json`,
  `text`, `html`, `xml`, `other`, `none`), the answer's length and the result class; never the
  answer's text or headers. It is recorded with status `test`.

## Tests

`unit:rule-spec-links`, `unit:rule-spec-raw`, `unit:rule-text-roundtrip` (Go
`server/internal/alerting/spec/validate_test.go`, TS `client/src/alerts/spec.test.ts`);
`unit:rule-preview-route` and the preview pre-checks (`server/internal/gateway/rulepreview_test.go`),
the backtest routes (`server/internal/gateway/backtest_test.go`: `TestBacktestRoute`,
`TestBacktestOffsetGrid`, `TestBacktestDSFOffGrid`, `TestBacktestPastMatchesEval`, `TestBacktestZeroTicks`,
`TestBacktestPreChecks`, `TestBacktestSeriesCap`, `TestBacktestPriority`, `TestBacktestContext`),
`TestOffsetGrid` and `TestBacktestNeverAlertingLane` (`server/internal/pulsusdb`), `TestRouteSets`
(`server/internal/alerting/policy/service_itest_test.go`, PostgreSQL 15 and 16), `unit:rule-preview-plan-parity` and the preview priority (`server/internal/alerting/pdbsource/preview_test.go`), `unit:exact-grid` and `unit:prom-step-seconds` (`server/internal/pulsusdb`), `itest:rule-preview` (`server/internal/gateway/rulepreview_itest_test.go`);
`unit:rule-query-hash` (`server/internal/alertlinks/hash_test.go`,
`client/src/alerts/links/{hash,sha256}.test.ts`); `unit:rule-scope-gate`; `unit:rule-routes`, `TestRulePauseRoutes`, `TestRuleIfMatchStrict` and
`unit:rule-permission-declared` (`server/internal/gateway`); rules as code (#672):
`unit:rule-yaml-canonical` (`server/internal/alerting/ruleyaml/yaml_test.go`: every fixture case
byte for byte, read back losslessly, the stream's order, a null refused; TS
`client/src/alerts/ruleYaml.test.ts`), `TestExportRoute`, `TestExportRouteRefusals`
(`gateway/alertrules_export_test.go`), `TestRuleJSONManagedFolder`, the export itests
(`rules/export_itest_test.go`: filters and order, readable rules only, the cap, scope and board) and
the managed lock (`rules/managed_itest_test.go`; `gateway/rulemanaged_itest_test.go`: every write
route's 409 over HTTP); import and restore (#682): `TestParseFixtures`, `TestParseStrict`,
`TestParseStreamShape` (`ruleyaml/parse_test.go`), `TestImportRoute`, `TestImportRouteRefusals`
(`gateway/alertrules_import_test.go`), the import itests (`rules/import_itest_test.go`: the dry run
writes nothing, the commit, all or none, a changed import, opposing orders, unreadable rules as
unused uids, the refusals, `boardMissing`, a restore starting its instances anew, an owner change between
the check and the lock), `itest:rule-yaml-roundtrip` (`gateway/ruleimport_itest_test.go`),
`TestRestoreFencesInFlightTick` (`eval/retention_itest_test.go`) and `TestRestoredRuleHeldAsPaused`
(`dispatch/pause_itest_test.go`); `TestAlertLinkDenied` (the read
gate on the read and on the push link, `alertlink_test.go`); `TestDetachRouteUnit` and
`itest:rule-link-rbac` (`rulelinkrbac_itest_test.go`, [Authorization](authorization.md#tests)); `itest:rule-store`
(`server/internal/alerting/rules/rules_itest_test.go`, PostgreSQL 15 and 16) and
`TestRulePauseResume` (`pause_itest_test.go`: the flag, the ETag, the audit events, the notifications,
an unchanged repeat and a stale ETag); `unit:rule-create-idempotency-key`
(`server/internal/gateway/alertrules_idem_test.go`: the header's checks, the replay headers, the
422) and `itest:rule-create-idempotency` (`idempotency_itest_test.go`: a create whose answer is
dropped and its retry make one rule with one uid; another spec 422 with nothing written; per
organisation; after an edit and after a delete the replay is still the first answer byte for byte;
expiry and pruning; eight concurrent creates with one key make one rule with one answer), with
`TestRuleCreatePaused` and `TestRuleCreatePausedKey` (`create_paused_itest_test.go`, #627: one
paused write with its pause span and one create event; the key binds the flag) and
`TestRuleCreatePausedParam` (`gateway/alertrules_test.go`: the parameter's values and refusals);
`unit:rule-batch-envelope`, `unit:rule-batch-hash` (`spec/batch_test.go`),
`unit:rule-batch-route` (`gateway/alertrules_batch_test.go`), `itest:rule-batch`
(`rules/batch_itest_test.go`: all or none with every spec's pointer, an unknown tenant in the
transaction, a held commit and its retry, another author's rule of the same title, key reuse across
the two tables, an unreadable replay), `TestBatchCreateBoardForbidden` and
`TestRBACReplayUnreadableRule` (403 `idempotency_replay_forbidden`, `rulelinkrbac_itest_test.go`),
and `TestBatchKeyMixedVersion` (`store/migrate_itest_test.go`: the schema-25 create's claim beside
the batch table).
The list and its options (#529): `itest:rule-list-filters` (`TestRuleListFilters` over fixture
F85, 85 rules: the facets 34/51, the board, search, team, folder, kind and severity filters, alone
and together) and `TestRuleListHiddenFolder` (a folder or board only unreadable rules use, a
missing board and a denied board all answer the unknown value's body; 503 when the authoriser
fails) in `list_itest_test.go`; `TestRuleFilterOptions` (`options_itest_test.go`: 260 teams in six
pages, 111 folders in three, boards with their details and `next`, no unreadable, moved, deleted
or denied value on any page, pages kept full past denied boards, a revocation after the readable
set, contributors past the first three) and `TestRuleFilterOptionsDeadline` (a read check or a
readable set that stalls past the 5 s deadline answers 503 without items); `TestListLinkFacets` (the
`unlinked` and `drifted` facets and filters, #579); `TestListRulesNilFilters` and `TestListRulesLinkSummary`
(`server/internal/store/alertrules_itest_test.go`); the parameters and JSON of both routes in
`unit:rule-routes`.

## Designs

ALR-005, ALR-011 (the backtest routes), ALR-046, ALR-088, ALR-090 (the batch), ALR-099 (the preview; Save paused's paused create, #627), ALR-102, ALR-103 (export, the
managed lock and import) in
[07](../../designs/product/07-alerting.md);
T16-010 (the backtest class), T16-031, T16-032 (hash and rows), T16-036 (the data-scope part; the options' read and board
checks), §4.5 (the backtest) and the §5.1 and §5.3 routes in
[T16](../../designs/technical/T16-alert-evaluator.md); T11-002, T11-003, T11-005, T11-006,
T11-017, T11-019, T11-020 (the dry run), T11-024 and §4.9 (the canonical YAML and reading it back)
in [T11](../../designs/technical/T11-postgres-schema.md); T16 §4.17 Restore (the epoch fence); T06-021
(the import's body limit) and T06-023 (declaration) in [T06](../../designs/technical/T06-bff-architecture.md);
[ADR-0069](../../designs/adr/0069-alert-rules-own-their-queries-and-links.md),
[ADR-0073](../../designs/adr/0073-leader-elected-alert-evaluation.md),
[ADR-0012](../../designs/adr/0012-derived-state-in-postgres.md),
[ADR-0015](../../designs/adr/0015-go-bff.md).
