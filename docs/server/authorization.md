# Authorization of the alert rule routes

Who may read, write, link and detach an alert rule is decided at one seam, `core.Authorizer`
(#530). Every alert rule, history and board overlay route asks it the questions T16-036 lists
before it reads or writes anything. Who the caller is comes from [authentication](authentication.md), which is off in this
release; when it is on, the gateway admits administrators only, since the routes check no roles yet. Roles on the
routes, grants and teams are not built yet (#60 part B, #391, #392, #393), so production answers
those questions with `authz.Local`: the local principal holds every permission and nothing changes
for a user. What #530 adds is the enforcement points, the detach route that board editors use
(`DELETE …/rules/{uid}/links/{board}/{panel}`), the author's name on every rule version, and a
test-only authoriser that proves each point against fixture principals.

The rule routes themselves are in the [alert rules API](alert-rules-api.md); the history routes in
the [alert state and history API](alert-history-api.md). The user's view is in
[Alerting](../user/alerting.md#who-may-add-edit-and-detach-rules).

Design: [T16](../../designs/technical/T16-alert-evaluator.md) T16-036, T16-023 (save-time part),
§4.17 and §5.3; [T06](../../designs/technical/T06-bff-architecture.md) T06-023 (declaration,
`x-permission-any`); [T11](../../designs/technical/T11-postgres-schema.md) T11-024 (permission
filters in SQL) and §4.6 (`alert_rule_versions.author_name`);
[07](../../designs/product/07-alerting.md) ALR-104;
[ADR-0069](../../designs/adr/0069-alert-rules-own-their-queries-and-links.md),
[ADR-0015](../../designs/adr/0015-go-bff.md),
[ADR-0073](../../designs/adr/0073-leader-elected-alert-evaluation.md).

## The seam

`server/internal/core/authz.go`:

| Method | Asked for |
|---|---|
| `ReadableRules(ctx, rc) (RuleSet, error)` | The rule list, its facets and keyset, and the instance list: `All`, or exactly `IDs` |
| `RuleAllowed(ctx, rc, perm, RuleAuthzRef) (bool, error)` | `alert.rule.read` or `alert.rule.write` on one rule |
| `TeamRulesWritable(ctx, rc, team) (bool, error)` | Creating a rule of a team, or moving a rule to it |
| `BoardAllowed(ctx, rc, perm, board) (bool, error)` | `board.read` or `board.write` on one board |

A `RuleAuthzRef` is the rule's id, uid, the head spec's `ownerTeam` and whether it is deleted (the
folder joins with #391). The service reads it with `AlertRules.RuleAuthzRef` (deleted rules too),
from the `RuleAuthzRefByUID` statement.

**Fail closed.** The zero `RuleSet` reads nothing. An authoriser error fails the request with
`503 unavailable`; it is never treated as an allow. The overlay read hides every rule on its first
failure, as before (T16-035).

**Where the checks run.** A read of one rule (the rule, its versions, a version, its history, its
notifications, one instance) is authorised against the rule as the read itself saw it: the service
reads the data and the rule's `RuleAuthzRef` (its head's owner team) in one `READ ONLY` snapshot,
and the gateway asks `alert.rule.read` on that ref before it answers. A save that moves the rule to
another team while the read runs therefore cannot leak the moved head: the read returns either the
old head with the old team or the new head with the new team, never the new head checked against
the old team (`TestRBACReadRacesMove`). Write checks run in the rule service, in the rule's
row-locked transaction, so a permission and the write it allows see the same head. A foreign organisation's rule is `ErrNotFound` before any authoriser
call (RLS and the organisation-bound transaction).

**`authz.Local`** (`server/internal/authz`) returns `AllRules` and `true` everywhere. `serve` builds
one and hands it to the rule service (`rules.NewWith(db, logger, rules.Options{Authz: az})`), the
gateway (`Deps.Authz`) and the overlay read (`overlays.New(db, loader, authz.ReadFilter(az))`).
A nil authoriser anywhere means `Local`. `authz.ReadFilter(a)` turns an authoriser into a rule
filter (`core.RuleReadFilter`): given rules as a read saw them (`RuleAuthzRef`, the head's owner
team from the read's own snapshot), it keeps the ids `RuleAllowed(alert.rule.read)` allows. The
overlay read and the list re-checks use it.

**The principal.** `Deps.Identify` names the principal and the actor of a request. It is nil in
`serve`, which keeps the fixed local principal (D12). A user's actor (`core.ActorUser`) carries
its display name, `Actor.Name`.

## Boards and folders: who a statement is for

Whether a board is visible is not a question to the authoriser: `BoardAllowed` is about permission, may read the database, and its
refusal names the board. A board in another user's [Personal area](boards-api.md#shared-and-personal) must
look as if it never existed, so the filter is in the SQL, in the statement's own snapshot, before any
limit or count (#879, IA-029).

Every statement on `boards` or `folders` in `server/queries` has a comment that says who it is for:

| Comment | For | The statement |
|---|---|---|
| `-- audience: viewer` | one person | compares `folders.owner_id` with `sqlc.arg(viewer)`, the caller's `Actor.ID` |
| `-- audience: shared` | everyone, so all of alerting | leaves out every folder with an owner |
| `-- audience: system` | nobody: a lock or write after a visible read in the same transaction, the tag repair | is in the short list `systemStatements` of the test |

`TestBoardQueryAudience` fails on a statement without the comment or without its filter, and `TestNoBoardSQLInCode` on such a
statement outside `server/queries`. To add a statement, choose the audience first; add to `systemStatements` only what
answers nothing to a person.

A lock may wait while the board goes to another area. So `LockBoard` and `LockSharedBoard` look before the lock,
which keeps them from waiting on a board the caller may not see, and again after it.

## Route permissions

Each operation declares `x-permission` in `api/openapi.yaml` (T06-023;
`TestRulePermissionDeclared` checks every one below). `x-permission-any` lists alternative
permissions, any one of which allows the operation.

| Operation | `x-permission` | Checks, in order | A denied caller gets |
|---|---|---|---|
| `listAlertRules` | `alert.rule.read` | `ReadableRules`, then the SQL predicate, then each row re-checked against the list's snapshot | The rule absent from items, facets and pages |
| `createAlertRule` | `alert.rule.write` | parse → data scope → write on `spec.ownerTeam` → `board.read` on each link's board → key claim → on a replay, read on the stored rule | 403, nothing written; an unreadable replay is 403 `idempotency_replay_forbidden` (#527) |
| `createAlertRules` (`…/rules/batch`, #527) | `alert.rule.write` | parse every spec → data scope → per spec: write on its `ownerTeam`, `board.read` on each link's board (pointer `/rules/<i>/spec/links/<j>/board`) → key claim → on a replay, read on every stored rule | 403, nothing written; an unreadable replay is 403 `idempotency_replay_forbidden` |
| `getAlertRule`, `listAlertRuleVersions`, `getAlertRuleVersion` | `alert.rule.read` | read on the rule as the read's snapshot saw it | 404 `not_found`, as an unknown rule |
| `updateAlertRule` | `alert.rule.write` | parse → data scope → under the row lock: read (404) → write on the head's team → write on the new team when it changes → `board.read` on each link the save adds or changes | 403, nothing written |
| `deleteAlertRule`, `pauseAlertRule`, `resumeAlertRule` | `alert.rule.write` | under the row lock: read (404) → write on the head's team | 403 |
| `detachAlertRuleLink` | `alert.rule.write`; `x-permission-any: [alert.rule.write, board.write]` | [below](#detach) | A reader: 403. Anyone else: 404 |
| `getAlertInstance`, `getAlertRuleHistory`, `listAlertNotifications` | `alert.rule.read` | read on the rule (deleted too) as the page's snapshot saw it | 404 |
| `listAlertInstances` | `alert.rule.read` | `ReadableRules`, then the SQL predicate, then each scanned rule re-checked against the page's snapshot | The rule's instances absent |
| `getBoardAlertOverlays` | `board.read` | `board.read` on the board, then the service keeps the rules readable as its snapshot sees them | 404 for the board; an unreadable rule absent |
| `listAlertEvents` | `alert.rule.read` | every rule of the organisation, deleted too, asked as the page's snapshot saw it, before any other read | The rule's events absent; no other field of the answer changes |
| `getAlertEvent`, `getAlertEventSeries`, and `listAlertNotifications` with `event` | `alert.rule.read`; `board.read` for each linked panel; `alert.ack` for `canAck` | the rule, deleted too, as the read's snapshot saw it, before its instance or its runs are read | One same 404, also for what doesn't exist; before the kept history one same `outOfRetention`. Panels of other boards absent |
| `openAlertLink` | `alert.rule.read` | read on the rule as the read's snapshot saw it | 404 |

**Added or changed links.** A save checks `board.read` only on the links it adds or changes: a
link whose `(board, panel)` pair is new to the head, or whose `refs` or `source` differ. A rule
editor can rename a rule that keeps a link to a board they cannot read; changing that link needs
the board (T16-036 as revised by #530).

**The list predicate (T11-024).** `ReadableRules` answers `All`, or the readable rules as pairs:
`IDs[i]` while its head's owner team is `OwnerTeams[i]`, the team it was authorised with.
`ListRules`, `RuleFacets`, `InstanceKeys` and `ActiveInstanceKeys` take `read_all`, `read_ids` and
`read_teams`, and keep a rule when `read_all` holds or a pair matches its id and its head's owner
team in the query's own snapshot. Filtering in SQL keeps pages, the keyset and the facet counts
right; filtering in Go after the page would break them. `Local` sets `read_all`, which needs no
pairs. A set whose ids and teams differ in length is refused (503).

**Ownership moving during a list (review r2, r3).** `ReadableRules` answers before the list's
snapshot, so a save can move a rule to another team in between:

- A rule that **left** the caller's teams after the set was computed no longer matches its pair:
  it is absent from the rows and from the facets alike, both read in one snapshot under one filter.
- A rule that **joined** the caller's teams after the set was computed was not in the set, so it
  is absent from this answer; the next read lists it. This only under-shows.

As a guard, each listed row also carries the rule as the list's snapshot saw it
(`RuleListItem.Authz`; the instance scan reads it with the rule's display fields), and the service
re-checks it with `alert.rule.read` (`RuleFilter.ReadCheck`, `InstanceQuery.ReadCheck`, set by the
gateway to `authz.ReadFilter`). A row the re-check drops is skipped: when every row of a rule page
is dropped, the service reads on after it until it keeps a row or reaches the end, and the cursor
is always the last row kept, never a dropped one, so `nextCursor` is absent only at the real end
(`TestRBACListSkipsDroppedPage`). The instance scan skips such rows like rows the label matchers
drop and continues with its own cursor.

The overlay read and the push link read the owner team with the data, in the same snapshot, and
authorise that, so a rule that joined the caller's teams after its restricted content was read
does not reveal that content, and one that left is shown as it was when it was readable
(`TestRBACListRacesMove`).

## Detach

`DELETE /api/dash/v1/alerting/rules/{uid}/links/{board}/{panel}` removes one link from a rule in
one transaction (ALR-101, ALR-104). `board` and `panel` match `^[a-z0-9-]{1,40}$`. `If-Match` is
optional; a malformed one is 400.

| Step | A caller who can read the rule | A caller who cannot |
|---|---|---|
| 1. Lock the rule, read and decode the head | none: 404 | none: 404 |
| 2. `board.write` on `{board}` (an error is 503) | kept for step 5 | false: 404 |
| 3. `If-Match` | absent: 428; stale: 409 with `current` | ignored: the current head |
| 4. The `(board, panel)` link on the head | absent: 404 | absent: 404 |
| 5. Permission | `alert.rule.write` on the rule's team, or `board.write` from step 2; else 403 | passed at step 2 |
| 5b. `managed_by` set (T11-019) | 409 `conflict`, `hint.reason` `managed` | 409 `managed` (the link is on their own board) |
| 6. Write | The head without the link as version n+1 by the caller, the link rows, audit `alert_rule.detach`, `NOTIFY` | the same |
| 7. Answer | 200 `AlertRuleSaveResult` with `ETag` | 204, no body, no `ETag` |

No data scope check runs (no query changes), the board is not read or changed, and evaluation keeps
its state: the new version differs from the old only in `links` (T16-030). Every 404 of the route
has one body, `{"error":{"code":"not_found","message":"alert rule link not found"}}`, so a caller
who cannot read the rule learns only that a link existed on a board they edit. A link to a board
that does not exist gets the same 403 as an unreadable board until #529 decides `boardMissing`
with #393.

## 404 or 403

A rule or a board the caller cannot read is answered exactly as an unknown one (404, same body):
its existence is not revealed. A caller who can read the rule but lacks a write permission gets 403
`forbidden`:

```json
{
  "error": {
    "code": "forbidden",
    "message": "permission denied",
    "hint": { "reason": "board.read", "request_access": { "board": "x7k2m9q4p1" } },
    "fields": [ { "pointer": "/spec/links/0/board", "message_key": "rule.links.board.forbidden" } ]
  }
}
```

`hint.reason` is the refused permission (`alert.rule.write`, `board.read`, or
`alert.rule.write|board.write` for a detach). `hint.request_access` names whom to ask:
`{owner_team}` for a team's rules, `{board}` for a board. `fields` is present only when the refusal
is about one member of the request body (a link's board). A data scope refusal stays
`403 scope_denied` and comes first.

**Keyed replays.** A create that repeats an `Idempotency-Key` (#629) runs every create check first,
then reads the rule the key created (deleted too) and asks `alert.rule.read` on it. A caller who can
read it gets the stored 201 verbatim; anyone else gets `403 forbidden` with `hint.reason`
`idempotency_replay_forbidden` (#527; it was `422 idempotency_key_reused`) and no uid, `ETag`,
`Location` or rule, and nothing is written. A batch (`…/rules/batch`) replays only to a caller who
can read every rule it made.

## Author names

Every rule version stores its author's display name as it was when the version was written
(`alert_rule_versions.author_name`, migration 24, T11 §4.6), so the version list names a board
editor who detached a rule: `{"kind": "user", "name": "Board Editor", "id": "…"}`. The local
principal and the server store `NULL` and read as "Local user" and "System"; a user without a
stored name reads "Unknown". Names are never rewritten. `Author.kind` is `local`, `user`,
`service_account` or `system`; `id` is absent for `local` and `system`. A name is 1 to 200
characters (a `CHECK` added `NOT VALID` and validated by `migrate` afterwards). Audit rows are
unchanged, which keeps the T11-017 chain.

## The test fixture and its guard

`server/internal/authz/authztest` is a test-only authoriser. `Fixture.By` maps a principal id to
its `Grants` (rules read by id, teams read and written, boards read and written); `Fixture.Rules`
reads the organisation's rules for `ReadableRules`. `authztest.Identify` reads `X-Test-Principal`
for the fixture principals of 07 Table 4.4 and maps anything else, `local` included, to `nobody`
with no grant. `itest:rule-link-rbac` (`server/internal/gateway/rulelinkrbac_itest_test.go`) runs
the full gateway over the real services with them: each Table 4.4 row's allow and deny, detach by a
board editor authored as them, the no-reveal 404s, managed rules, replays, and the local principal
passing everything.

The binary never links the fixture: `TestFixtureNotInBinary` runs `go list -deps` on
`cmd/pulsus-dash` and fails if `authztest` appears, and `Deps.Identify` is nil in `serve`.

## Handover to #391–#393

When roles and grants land, #393 swaps `authz.Local` for an authoriser over the grant tables; the
enforcement points, the SQL predicate and the error envelope stay. `ReadableRules` may then return
a large set of pairs; a grants predicate can replace `read_ids` and `read_teams` behind the same
`RuleSet`. Because
`RuleAllowed` runs under the rule's row lock, it must answer in milliseconds. #579 checks pin and
re-sync with `alert.rule.write` and `board.read`, and a new panel with `board.write`, through the
same seam. `listJobAttempts` spans a group's rules, so #393 decides its check.

## Configuration

None. There is no setting: every request is the local principal's until authentication lands.

## Tests

| Test | What it proves |
|---|---|
| `itest:rule-link-rbac` (`TestRBAC…`) | 07 Table 4.4 rows over fixture principals, on PostgreSQL 15 and 16 |
| `TestRBACReadRacesMove` | A move to another team landing inside a rule read: all six reads answer 404, never the moved head, its versions or its history |
| `TestDetachRouteUnit` | The detach route's paths, 200 and 204, the 403 envelope with and without a pointer, 409 managed, 428 |
| `TestRulePermissionDeclared` | Every operation above declares its `x-permission`; detach its `x-permission-any`; detach is excluded from generation |
| `TestAuthzLocalAndReadFilter` | `Local` allows everything; `ReadFilter` keeps the rules the authoriser allows (all with `All`, none for the zero set) and fails with the authoriser |
| `TestRBACListRacesMove` | A team move inside the rule list (rows and facets), the instance list, the overlays and the push link, in both directions: no moved or restricted content, no count |
| `TestRBACListSkipsDroppedPage` | A page whose rows the re-check drops is read past to the next readable rule; the cursor is never a dropped row |
| `TestFixtureNotInBinary` | The binary links `authz`, never `authztest` |
| `TestRuleAuthorNameSnapshot` | The stored name, "Local user", "Unknown", and the 200-character limit |
| `TestListRulesReadablePredicate` | Items, facets and the keyset over the readable rules; a pair whose team is stale does not match; the zero set lists nothing |
