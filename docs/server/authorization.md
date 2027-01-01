# Authorization

What a caller may do is decided twice (#60, #530). **Every route** first checks the permission it declares, against the
caller's built-in role, before anything of the request is read. The alert rule, history and board overlay routes then ask
about the rule, the team or the board itself, at the same seam, `core.Authorizer`. Who the caller is comes from
[authentication](authentication.md). While sign-in is off, as in this release, everybody is the local principal, an
administrator, and nothing is refused. Grants for single teams, folders or boards are not built yet (#391, #392, #393).

## The built-in roles

`authz.RolePermissions` is the one table (ENT-003). A role holds what the one before it does, on everything of the
organisation. A role the release doesn't know, or none, holds nothing.

| Permission | Viewer | Responder | Editor | Admin |
|---|---|---|---|---|
| `query.read`, `board.read`, `annotation.read`, `alert.rule.read` | x | x | x | x |
| `alert.ack`, `alert.silence` | | x | x | x |
| `board.write`, `annotation.write`, `alert.rule.write`, `alert.contact.read`, `alert.policy.read` | | | x | x |
| `alert.contact.write`, `alert.policy.write`, `redaction.write`, `retention.write`, `audit.read`, `user.manage` | | | | x |

- `board.write` covers the caller's own Personal area too: a Viewer can't make boards there. [Saved queries](saved-queries.md#who-may-do-what) differ: everybody keeps their own. Starring a board and the
  list of recent boards need a session only.
- **No role opens somebody else's Personal area**, Admin included. That isn't asked here, but filtered in the SQL
  ([below](#boards-and-folders-who-a-statement-is-for)): such a board looks as if it didn't exist.
- `audit.read` is the [audit log](audit-log.md#answering). An access token with the role may read it too.
- `user.manage` covers [the users](authentication.md#the-users), the service accounts and everybody's tokens. Those routes also look the caller up in the transaction
  that writes: somebody who was demoted, disabled or given a temporary password is refused at once, whatever the session's memory says.

- **The permission isn't enough to give somebody access or more of it, or to take an administrator's away:** that needs the caller's [own password](authentication.md#the-own-password) too.

What each role is for, in an operator's words: [sign-in for operators](../operations/sign-in.md#roles).

## Every route declares its access

In `api/openapi.yaml` an operation has exactly one of:

| Declaration | Who passes |
|---|---|
| `x-access: public` | everyone, without a session: the probes, `csp-report`, `/auth/options`, `/auth/password`, `/auth/logout` |
| `x-access: session` | whoever is signed in, with any role: `version`, `bootstrap`, the stars, the recent boards, the own password and the own tokens |
| `x-permission: a` or `a, b` | who holds it, or all of them |
| `x-permission-any: [a, b]`, beside `x-permission` | who holds any one of them |

**`x-token` says whether an [access token](authentication.md#access-tokens) may call it:** `any`, `user` (a person's token, not a service account's) or `none`. Every `x-access: session` has to say it. An
operation with a permission is `any` unless it says less, and one with `user.manage` always `none`: the generator refuses anything else. `security` names the session, the token or both for clients, and
the generator compares it with this. Closed to tokens are the stars and recent boards (reading them is for a person's token), the own password, and everything about users, service accounts and tokens. The refusal is 403
`token.not_allowed`, before the role is asked. The zero value of `access` lets no token in.

A route that isn't a GET also says [what it leaves in the audit log](audit-log.md#a-new-route).

`make api-gen` writes them to `internal/gateway/access.gen.go` (`internal/gateway/accessgen`). It fails on an operation
without a declaration, with two, or with a permission that no role holds, and `make api-gen-check` does too. Two patterns
aren't operations and stand in `handAccess`: `/assets/*` (public) and `/a/*` (`alert.rule.read`).

`gateway.New` registers every route through a `guard` (`guard.go`), which wraps the handler itself. So the check is about the
route that really runs, however its path was spelled (`%2F` in a parameter). **A route without a declaration panics in
`New`: the server doesn't start, and every test of the gateway fails.** The guard implements each method of `chi.Router`
itself, without embedding, so a new way to register a route doesn't compile until it is guarded too. Middlewares added
through it run after the check; `Mount`, `NotFound` and `MethodNotAllowed` panic on it.

```
commonHeaders → accessLog → recoverer → crossOrigin → session → bodyLimit → router → [ check → boardBody → handler ]
```

To add a route: declare it in `api/openapi.yaml`, run `make api-gen`, and enter it in `leastRoles` of `guard_test.go`, a list
of all routes by hand that the test compares with the declarations.

**A refusal** comes before the body is read and before anything is looked up. So it is the same whether what the request names
exists, doesn't, or is somebody's own:

```json
{"error": {"code": "forbidden", "message": "this needs the role Editor",
  "hint": {"reason": "board.write", "request_access": {"role": "editor"}}}}
```

`reason` is the missing permission (`a|b` when any one would do), `role` the least role that has it. Each refusal logs
`permission_denied` at WARN with `user_id`, `role`, `permission`, `route` (the pattern), the client's `address` and `request_id`, and counts in
`dash_permission_denied_total{permission}`. The audit log has one lock for the organisation, and
somebody without a permission must not be able to hold it: so it only gets [a sum of them](audit-log.md#refused-attempts) every 5 minutes, as of failed sign-ins. An authoriser that fails is 503.

**Saved queries ask twice** (T06-030). Their five routes declare `query.read`, since everybody may keep queries of their own. The service asks
`board.write` where a shared one is written, after it has looked for the row: so a refusal can only be about one that the caller sees, and somebody's
personal one is 404. A handler answers it with `deniedFor`, and `guard.noteDenied` logs and counts it like the refusals above.

**Nobody.** A request without a principal is 401. `rcFrom` returns a context that holds no permission when there is none; it never
falls back to the local user.

**A token's role** is the lower of its own and its owner's now (`core.LowerRole`); an unknown one on either side holds nothing. `authz.Roles.Holds` never gives `user.manage` to an actor with a `Token`, and
`auth.admins` and `UserViews` accept a command or an able administrator without one, so both hold when another authoriser takes the place of `Roles`.

**The live alert feed** is checked when it is opened, and every 5 s with its session: it closes with 1008 when its user may no
longer read alert rules. A change of role holds at once on the node where it was made and within 2 s on the others.

**The bootstrap** has `permissions`, the list for the caller's role, while sign-in is on, and always for an access token (without `user.manage`), with `token`: which one it is. The client hides what the list doesn't allow (`useCan`, [sign-in in the client](../client/sign-in.md#what-a-role-is-offered)).

## The server's own work asks nobody

The evaluation of alert rules, incidents, dispatch, delivery, the watchdog, the link sweeper and retention run without a request.
Their packages don't import `authz` or `auth` at all (`TestAlertingKnowsNoRoles`), so no role, disabled user or ended session can
stop an alert. Requests to PulsusDB that they make are the principal `system`. PulsusDB is never told who asks, neither here nor for
a person's queries. `authz.Roles` lets `core.ActorSystem` do everything; no request can have that actor.

## Checks about one rule, team or board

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

**`authz.Roles`** (`server/internal/authz`) answers all of them from the role: every rule, team and board of the organisation,
or none. `Holds(ctx, rc, perm)` is the question of the routes. `serve` builds
one and hands it to the rule service (`rules.NewWith(db, logger, rules.Options{Authz: az})`), the
gateway (`Deps.Authz`) and the overlay read (`overlays.New(db, loader, authz.ReadFilter(az))`).
A nil authoriser anywhere means `Roles`. `authz.ReadFilter(a)` turns an authoriser into a rule
filter (`core.RuleReadFilter`): given rules as a read saw them (`RuleAuthzRef`, the head's owner
team from the read's own snapshot), it keeps the ids `RuleAllowed(alert.rule.read)` allows. The
overlay read and the list re-checks use it.

**The principal.** It is the session's user, or the local principal while sign-in is off. Only tests set
`Deps.Identify`, which names another. A user's actor (`core.ActorUser`) carries
its display name, `Actor.Name`.

## Boards and folders: who a statement is for

Whether a board is visible is not a question to the authoriser: `BoardAllowed` is about permission, may read the database, and its
refusal names the board. A board in another user's [Personal area](boards-api.md#shared-and-personal) must
look as if it never existed, so the filter is in the SQL, in the statement's own snapshot, before any
limit or count (#879, IA-029).

Every statement on `boards`, `folders` or `saved_queries` in `server/queries` has a comment that says who it is for:

| Comment | For | The statement |
|---|---|---|
| `-- audience: viewer` | one person | compares `owner_id` (of the folder, or of the saved query) with `sqlc.arg(viewer)`, the caller's `Actor.ID` |
| `-- audience: shared` | everyone, so all of alerting | leaves out every folder, or saved query, with an owner |
| `-- audience: system` | nobody: a lock or write after a visible read in the same transaction, the tag repair | is in the short list `systemStatements` of the test |

`TestBoardQueryAudience` fails on a statement without the comment or without its filter, and `TestNoBoardSQLInCode` on such a
statement outside `server/queries`. To add a statement, choose the audience first; add to `systemStatements` only what
answers nothing to a person.

**The database does it again (#60, migration 50).** Row security by viewer on `folders`, `boards`, `board_versions`, `board_imports` and `board_events` hides
other people's Personal areas from a statement that forgets its filter (`TestBoardRowSecurity`). Who the viewer is comes from the context:

| The context | Set by | Sees |
|---|---|---|
| `store.WithViewer(ctx, user)` | `requestCtx`, for the caller | Shared, and the user's own area |
| `store.WithSystem(ctx)` | `serve`, for its loops: evaluating, delivering, sweeping, pruning | everything |
| neither | nobody | Shared alone while sign-in is on; everything while it is off, as the release before, which names nobody |

So a statement for everyone must do without a folder it can't see: a rule left in a Personal folder joins it with `LEFT JOIN` and reads as `root`.
**[Saved queries](saved-queries.md) follow the same rules** (T11-028): the row itself has the `owner_id`, its statements name their audience, and it has the policy
`viewer`. There is no function for an administrator.

What an administrator may do about other people's areas goes through functions: `personal_board_counts` (numbers only),
`leaver_share_area` and `leaver_delete_area`, which refuse anybody who isn't disabled.

A lock may wait while the board goes to another area. So `LockBoard` and `LockSharedBoard` look before the lock,
which keeps them from waiting on a board the caller may not see, and again after it.

## Checks of the alert rule routes

They follow the check of the route's permission. With the built-in roles they can't refuse what that one let through; they
are for grants (#391).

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
| `listSilences`, `getSilence`, `listSilenceLabels` | `alert.rule.read` | `ReadableRules`; `board.read` on each board of a scope | The silence, without titles and labels of what it may not read (`refs[].missing`); its counts are of all rules |
| `createSilence`, `updateSilence`, `previewSilence` | `alert.silence` | read on each rule and alert that a new scope names, `board.read` on each board | 422 `silence.unknown`, as for what doesn't exist |
| `endSilence`, `extendSilence` | `alert.silence` | none more: whoever may silence may end any silence | |

**Added or changed links.** A save checks `board.read` only on the links it adds or changes: a
link whose `(board, panel)` pair is new to the head, or whose `refs` or `source` differ. A rule
editor can rename a rule that keeps a link to a board they cannot read; changing that link needs
the board (T16-036 as revised by #530).

**The list predicate (T11-024).** `ReadableRules` answers `All`, or the readable rules as pairs:
`IDs[i]` while its head's owner team is `OwnerTeams[i]`, the team it was authorised with.
`ListRules`, `RuleFacets`, `InstanceKeys` and `ActiveInstanceKeys` take `read_all`, `read_ids` and
`read_teams`, and keep a rule when `read_all` holds or a pair matches its id and its head's owner
team in the query's own snapshot. Filtering in SQL keeps pages, the keyset and the facet counts
right; filtering in Go after the page would break them. `Roles` sets `read_all`, which needs no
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

**Everywhere else** only the id is stored, and answers add the user's name as it is now, also of a disabled user (#60;
`internal/store/names.go`): the author of a board, a notification policy and the redaction policy; `ackedByName` and
`resolvedByName` beside `ackedBy` and `resolvedBy` of instances, events and incidents; `actor.name` in histories and in the
feed's `alerts.ack`. What the local user did has none of these, so its answers are as they were, and no name is looked up.

## The test fixture and its guard

`server/internal/authz/authztest` is a test-only authoriser. `Fixture.By` maps a principal id to
its `Grants` (rules read by id, teams read and written, boards read and written); `Fixture.Rules`
reads the organisation's rules for `ReadableRules`. `authztest.Identify` reads `X-Test-Principal`
for the fixture principals of 07 Table 4.4 and maps anything else, `local` included, to `nobody`
with no grant. `itest:rule-link-rbac` (`server/internal/gateway/rulelinkrbac_itest_test.go`) runs
the full gateway over the real services with them: each Table 4.4 row's allow and deny, detach by a
board editor authored as them, the no-reveal 404s, managed rules, replays, and the local principal
passing everything. The fixture lets every route through (`Holds`), so what these tests see is the rules' own checks.

The binary never links the fixture: `TestFixtureNotInBinary` runs `go list -deps` on
`cmd/pulsus-dash` and fails if `authztest` appears, and `Deps.Identify` is nil in `serve`.

## Handover to #391–#393

When grants land, #393 swaps `authz.Roles` for an authoriser over the grant tables, whose `Holds` says whether somebody holds
a permission on anything; the
enforcement points, the SQL predicate and the error envelope stay. `ReadableRules` may then return
a large set of pairs; a grants predicate can replace `read_ids` and `read_teams` behind the same
`RuleSet`. Because
`RuleAllowed` runs under the rule's row lock, it must answer in milliseconds. #579 checks pin and
re-sync with `alert.rule.write` and `board.read`, and a new panel with `board.write`, through the
same seam. `listJobAttempts` spans a group's rules, so #393 decides its check.

## Configuration

None. Roles are given with [`users add` and `users set-role`](../operations/sign-in.md#the-commands).

## Tests

| Test | What it proves |
|---|---|
| `unit:route-access` (`TestRouteAccess`, `TestGuardUndeclared`, `TestGuardChecksFirst`, `TestGuardRefusal`, `TestNobody`, `TestEveryRouteWhileOff`) | Every route has one declared access, the one of the list by hand; one without panics, in whatever way it is registered; what a refusal says and logs; nobody holds nothing; off, everybody passes everywhere |
| `itest:rbac-builtin-roles` (`TestRolesEveryRoute`, `TestRolesInUse`, `TestRolesFeed`) | Every route, signed out and as each role, with plain and encoded parameters: refused without reading the body, writing a row or reaching PulsusDB; what each role is for works; Personal areas stay closed to administrators; the feed |
| `itest:alerting-without-session` (`TestAlertingWithoutSession`), `TestAlertingKnowsNoRoles` | A rule by an editor fires, notifies and resolves after every user was disabled and every session ended; so does the heartbeat; PulsusDB hears of no user |
| `itest:actor-names` (`TestActorNames`) | The names, also after a renaming and a disabling; the local user's answers unchanged |
| `TestGenerate` | An operation without one valid access stops the generator |
| `itest:rule-link-rbac` (`TestRBAC…`) | 07 Table 4.4 rows over fixture principals, on PostgreSQL 15 and 16 |
| `TestRBACReadRacesMove` | A move to another team landing inside a rule read: all six reads answer 404, never the moved head, its versions or its history |
| `TestDetachRouteUnit` | The detach route's paths, 200 and 204, the 403 envelope with and without a pointer, 409 managed, 428 |
| `TestRulePermissionDeclared` | Every operation above declares its `x-permission`; detach its `x-permission-any`; detach is excluded from generation |
| `TestRoles`, `TestReadFilter` | Each role holds exactly the table above; `ReadFilter` keeps the rules the authoriser allows (all with `All`, none for the zero set) and fails with the authoriser |
| `TestRBACListRacesMove` | A team move inside the rule list (rows and facets), the instance list, the overlays and the push link, in both directions: no moved or restricted content, no count |
| `TestRBACListSkipsDroppedPage` | A page whose rows the re-check drops is read past to the next readable rule; the cursor is never a dropped row |
| `TestFixtureNotInBinary` | The binary links `authz`, never `authztest` |
| `TestRuleAuthorNameSnapshot` | The stored name, "Local user", "Unknown", and the 200-character limit |
| `TestListRulesReadablePredicate` | Items, facets and the keyset over the readable rules; a pair whose team is stale does not match; the zero set lists nothing |
