# Rule link lifecycle

A rule's links to board panels carry a state: in sync with the panel, drifted from it, or unlinked
from it (T16 Table 4.17a). This page covers how the server computes and keeps that state, the
lock order of the writers, the link sweeper, and the three link routes: pin, drift and re-sync
(#579). The rule store itself is in [Alert rules API](alert-rules-api.md); the link hash is in
[Alert rules API § Links](alert-rules-api.md#links).

The code is `server/internal/linkstate` (the evaluation, the writers and the sweeper),
`server/internal/store/linkstate.go` with `server/queries/linkstate.sql` (the statements),
`server/internal/alerting/rules/links.go` (the routes' service) and
`server/internal/gateway/alertrulelinks.go` (the handlers).

## States

Each row of `alert_rule_links` holds `link_state`, `drift` or `unlinked_reason`, the panel-side
hash, `checked_at` (display only) and the **checked head**: the board state the row was computed
from, `(checked_board_version, checked_board_deleted)` (migration 27). `linkstate.Evaluate` is a
pure function of the board head and the link; the first match wins:

| Board head | State | Checked head |
|---|---|---|
| No board of the organisation has the uid | `unlinked` · `boardMissing` | `(0, false)` |
| The board is soft-deleted | `unlinked` · `boardDeleted` | `(head version, true)` |
| The head spec is of a newer schema than this build reads | `unverified` | NULL |
| No panel with the id, top-level or in any section (collapsed too) | `unlinked` · `panelRemoved` | `(head version, false)` |
| The panel's closure of the link's refs lacks a ref (a widget too) | `unlinked` · `refRemoved` | `(head version, false)` |
| panel hash p, source hash s, rule hash r: p = s = r | `inSync` | `(head version, false)` |
| p ≠ s, r = s | `drifted` · `panel` | `(head version, false)` |
| p = s, r ≠ s | `drifted` · `rule` | `(head version, false)` |
| p ≠ s, r ≠ s (p = r included) | `drifted` · `both` | `(head version, false)` |

The panel hash is the query hash of the panel's queries (its one `query` as ref A, else its
`queries`) over the link's refs; a legend, the visualisation or thresholds never change it.
`unverified` is a link not yet checked: the board is of a newer spec (the next release's), or the
row was written by the previous release. It is the only state with no checked head, and the
sweeper retries it.

## A uid used again

Once a board is deleted, a create may give its uid to a new one ([ids of the caller's choice](boards-api.md#ids-of-the-callers-choice)). A rule that was linked to the deleted board
isn't linked to its successor by that, even if a panel has the same id:

- The board's delete marks its link rows (`board_gone`, migration 52) under the board's link lock, so a link is either there and marked, or made later and
  sees the deletion. For a board deleted before migration 52 (`boards.links_gone` false) the create marks all there are. A marked link to a live board is
  `unlinked` · `boardDeleted`, with that board's `(head version, false)` as its checked head. It is on no board, names none, and can't be re-synced.
- A marked link keeps which board it was made for (`board_gone_id`, migration 55), unless nobody knows: marked before that migration, or by a create as above.
- The mark stays when the rule is saved with the same link (board, panel and source). A link taken out and added again, or with another source, is a new
  one, and binds.
- A link made after the deletion, or to a uid that no board had yet, is meant for the board to come and binds when that is created. So the order
  in which a program makes its boards and rules doesn't matter. The same holds for a rule that came back after the deletion.

### A board that comes back

When a deleted board is [brought back](boards-api.md#deleted-boards), the marked links of its uid that were made for it (`board_gone_id`) lose their mark, under the board's link lock, and the rows are recomputed: they are in sync again if nothing
changed meanwhile, also when their rule was saved in between. Links of another board that had the uid before stay marked. Of a link marked without a board, by an older server, nobody knows whose it was; it counts as the returning
board's only if the audit log has no `board.uid.free` of the uid, so if there never was another board.

**Known limit:** the audit log ends after 13 months, or what the organisation [has chosen](retention.md#the-audit-log). If the uid went to another board longer ago, a link marked without a board can be taken for one of the board that comes back, though it was made for the other. Only the link that is shown is
wrong then: no rule changes and each goes on with its own queries. Links marked since migration 55 name their board and aren't concerned.

If the uid was given away, the board comes back under another one and its rules stay `unlinked` · `boardDeleted`: their links name the old uid, which is another board's.

`TestBoardUndeleteLinks`, `TestOwnUIDLinks`, `TestOwnUIDLinksOfRestoredRule`, `TestOwnUIDLinkBesideDelete`, `TestOwnUIDLinksDeletedBefore`.

## When rows are recomputed

| Writer | What it does |
|---|---|
| Rule create, save, detach, pin, re-sync, delete | Rewrites the rule's rows (`linkstate.RuleRows`), each evaluated against its board's head; a delete deletes them |
| Board create, save or restore that moves the head, delete, return | Recomputes every row of the board (`linkstate.RecomputeBoard`) after the head moved: no audit event, no notification (no rule changes, T16-030) |
| Pin to a new panel | Saves the board as version n+1, then recomputes the board's other rows |
| The sweeper | Recomputes a board whose rows' checked head is not its committed head |

`linkstate.Preview` says what a board that isn't saved would do to its links, for the [preview of a restore](boards-api.md#restoring-a-version). It writes nothing and takes no lock.

A save of an unchanged board, a 409 and a version restore that saves nothing recompute nothing; a
version restore is a save. A duplicated board or panel gets new uids and panel ids, so it has no
rows (T16-033). Board and panel operations never delete, pause, re-own or change a rule.

## Lock order

Every writer of a board's link rows takes that board's **link lock**: a transaction-scoped
advisory lock on (organisation, board uid), `pg_advisory_xact_lock(hashtextextended(
'pulsus.boardlinks:' || org || ':' || uid, 0))`. It serialises a board's creation against a link to
its uid, which no row lock can (there is no board row yet).

| Writer | 1 | 2 | 3 | 4 |
|---|---|---|---|---|
| Rule writes (delete included) | the rule's row (`LockRule`; none on create) | a pin to a new panel: the board's row (`LockBoard`) | `LockLinkBoards(S)` | rewrite the rule's rows |
| Board save, delete, return, create; the sweeper | the board's row (create: its insert; return: after its folder; sweeper: none) | — | `LockLinkBoards([uid])` | `SetLinkStates` |

S is the rule's boards: create, the new links' boards; save, the head's and the new links'; detach,
re-sync and delete, the head's (a link not on the head is 404 first); pin, the head's and the
target. Three invariants make the order deadlock-free: `LockLinkBoards` is called once per
transaction (a second call is an error) and takes the distinct uids in byte order; a board's row
lock is only ever taken before it; and no board is read for a state before it. A board writer
never waits for a rule's row lock.

The race of a board's creation and a rule linking its uid ends right either way: when the rule
takes the lock first it reads the board as missing (`boardMissing`) and commits, and the create,
waiting on the lock, then recomputes the row in sync; when the create takes it first the rule
waits and reads the created board.

## The sweeper

`linkstate.Sweeper` runs on every replica, without a lease (`serve` starts it): a pass at start,
then one every 10 minutes. Its passes are idempotent, so several replicas sweeping at once only
repeat work.

- **Stale rows.** A board is stale when a row's checked head is not the board's committed head
  (`StaleLinkBoards`): NULL (unverified, or written by the previous release), an older version, or
  another deleted flag. No timestamp is compared, so rows a previous release wrote or a board it
  saved or deleted (it recomputes nothing) are fixed whatever the commit order.
- **Pages.** Per organisation (those with a live rule), stale boards are read 100 at a time in uid
  order from a cursor that moves past every board returned, whatever its outcome; a short page
  resets the cursor and ends the organisation's pass.
- **Budget.** A pass evaluates at most 500 boards per organisation, one transaction each
  (`RecomputeBoard`, 30 s).
- **Backoff.** A board whose evaluation fails or leaves a row unverified is not evaluated again
  before `now + min(10 min · 2^fails, 6 h)`; a success clears it. A board it cannot evaluate never
  starves the boards after it.
- **State.** The cursors and backoffs are in memory; a restart resets them. Failures are logged
  with their SQLSTATE only (`link sweep: board failed`, `op=link_sweep`).

## Pin

`POST /api/dash/v1/alerting/rules/{uid}/links` with `If-Match` and an `AlertRulePin`
`{board, panel?, refs?, newPanel?}` (ALR-101). One transaction, in order:

1. The rule's row lock and head; a rule the caller cannot read is 404.
2. `alert.rule.write` on its team (else 403).
3. `board.read` on the board, and `board.write` for a new panel (else 403 with the board at
   `/board`).
4. The ETag (409 with `current`) and `managed_by` (409 `managed`).
5. The pin's own rules, then (a new panel: the board's row lock) the link locks and the board's
   rules.

**An existing panel** is linked `{board, panel, refs, origin: false, source: {head version, panel
hash}}`; the rule's queries, owner team and folder are unchanged.

**A new panel** (`newPanel: true`; the board's ETag is not asked) is added to the board: id `al-` and
8 characters of `[a-z0-9]` new to the board and its link rows (5 tries), titled as the rule, a
`line` panel showing the closure of the condition ref (one query as `query`, 2 to 4 as `queries`),
`{x: 0, y: below the last panel, w: 12, h: 8}` in the first section, else among the top-level
panels. The board passes `spec.ParseBoard` again (a failure is 503) and is saved as version n+1
with the message "pinned alert rule ‹uid›" and a `board.update` audit event; the link is
`{panel id, [condition ref], origin: false, source: {n+1, panel hash}}`. A board editor with the
board open gets 409 on their next save and reloads it.

Both forms save the rule as version n+1 authored by the caller, whose diff touches `/links` only
(T16-030), with an `alert_rule.pin` audit event and a `dash_alerting_rules` notification.

| Field error (400 `invalid pin`, the first) | When |
|---|---|
| `rule.json.*` at its pointer | The body is not a closed `AlertRulePin`; a board or panel off `^[a-z0-9-]{1,40}$`, refs not 1 to 4 unique of A–D, or `newPanel` other than `true` is `rule.json.type` |
| `"" rule.pin.target.invalid` | Both or neither of `panel` and `newPanel` |
| `/refs rule.pin.refs.required` / `.unexpected` | `panel` without `refs`; `newPanel` with `refs` |
| `/refs/j rule.pin.ref.unknown` | The rule has no query with that ref |
| `"" rule.pin.links.tooMany` | The rule has 8 links already |
| `/panel rule.pin.duplicate` | The rule is linked to that panel already |
| `/newPanel rule.pin.newPanel.ref` | A new panel for a condition whose closure is one query of a ref other than A: the panel's single query reads as ref A, so the link could never be in sync. Pin it to an existing panel instead |
| `/board rule.pin.board.unknown` | No live board has the uid |
| `/panel rule.pin.panel.unknown` / `.notData` | No panel with the id; a panel without a PromQL or LogQL query (a widget) |
| `/panel rule.pin.lang.mismatch` | The panel's first data language is not the rule's |
| `/refs/j rule.pin.panel.refMissing` | The panel's closure lacks the ref |
| `/board rule.pin.board.full` | A new panel on a board of 200 panels |

## Drift

`GET …/rules/{uid}/links/{board}/{panel}/drift` (ALR-096) answers `AlertRuleLinkDrift`, read in one
`READ ONLY` snapshot: the link evaluated against the board head now (`link`), `boardVersion` (the
live head; absent for a deleted or missing board), the link's `source`, `ruleHash`, `panelHash`
(when in sync or drifted) and `refs`: the union by ref of the rule's and the panel's closures of the
link's refs, each with `rule` and `panel` `{lang, text}` (the panel's side when it has one) and
`same`. The `ETag` is the rule's, for the re-sync that follows. Order: the rule (404 when unknown or
unreadable), the link on its head (404), `board.read` (403).

## Re-sync

`POST …/rules/{uid}/links/{board}/{panel}/resync` with `If-Match` (ALR-096) and an optional
`AlertRuleResync` body (#674):

```json
{"expect": {"boardVersion": 43, "panelHash": "sha256:…"}}
```

`expect` is what the caller compared: the `boardVersion` and `panelHash` of its drift read. The body
is read under the server's body limit (413) and checked before any call by `rulespec.ParseResync`:
closed objects, both members required, `boardVersion` an integer ≥ 1 and `panelHash`
`^sha256:[0-9a-f]{64}$`, else 400 "invalid re-sync" with `rule.json.*` keys at body pointers (the
first pass with a problem only). An empty body, or `{}`, is the unconditional re-sync of #579. The
checks are the pin's steps 1 to 4 with `board.read` only, then:

| Step | What happens |
|---|---|
| 1 | A link not on the head is 404. The link locks, then the evaluation: `unlinked` is 409 `conflict` (`hint.reason` `unlinked`, "the linked panel is not on the board"); `unverified` is 503 (a board of a newer spec); `inSync` answers `changed: false` and writes nothing, whatever `expect` says |
| 1b | With `expect`, a drifted link whose board head version or panel hash is not `expect`'s is 409 `conflict` (`hint.reason` `panelChanged`, "the panel changed since it was compared"): the board moved after the caller compared it, so the preview it confirmed no longer holds. The check runs under the link lock, so no board save can land between it and the write |
| 2 | Each query of the panel's closure of the link's refs replaces the language and text of the rule's query with its ref (`rate` and `planStepMs` kept; a ref the rule lacks is appended; the `scrapeMs` as [below](#data-intervals)); the link's source becomes the head version and panel hash; `vars`, `varAll`, `fanOut` and `filters` are kept |
| 3 | A board variable that is not a key of `vars` and is used in a changed query: 400 `rule.resync.var.unbound` at `/queries/<i>/text` |
| 3b | The panel's `dataInterval` of a query that the re-sync brings is a variable that is not a key of `vars`, and the rule's query has no `scrapeMs` of its own (one with its own keeps it): 400 `rule.resync.interval.unbound` at `/queries/<i>/scrapeMs`. **Brought** are, here and in steps 3 and 3c, the queries with a new text, and those that an expression with a new text names, itself or through others, and did not name before: the rule starts to depend on them, though their own text stays |
| 3c | A variable that the rule binds to an All (`varAll`, any pattern; [a listed All is stored as `.+`](../client/alerts.md#a-listed-all-888)), and that a query the re-sync brings uses otherwise than as the whole value of a `=~` matcher, unless the board, read under the link lock, still sends that pattern: 400 `rule.resync.var.every` at `/queries/<i>/text`. There the rule would watch other series than the panel shows: `!~".+"` finds only those without the label, `!~".*"` none. So it is refused whether the board's All is now its listed values (`allMode`) or another pattern, or the variable has no All or was removed: a re-sync never changes `varAll`. A text variable that takes patterns has no All: the rule has the text of the day it was made, and that isn't refused, except `.*` and `.+`. **Limit:** a rule on an All of a pattern of its own, such as `a.*`, whose variable later becomes a text variable, looks the same and isn't refused either: the rule doesn't store which of the two it had. An expression's own text counts too; the fan-out's variable has its own rule. Make the alert again from the panel to bind what the panel sends now |
| 4 | The rule's spec validation (400, pointers relative to the spec, e.g. `rule.queries.lang.mixed`), then the data scope (403 `scope_denied`, T16-036) |
| 5 | Saved as version n+1 (`alert_rule.resync`), the link in sync, and a notification: the evaluator re-plans the queries (T16-031) |

Any refusal writes nothing. A replica of the previous release ignores the body (it re-syncs
unconditionally) until it is replaced; the client's dialog only loses the board-moved check on
such a replica.

## Data intervals

A panel query's `dataInterval` and a rule query's `scrapeMs` are one thing ([ADR-0092](../../designs/adr/0092-a-minimum-step-and-a-data-interval.md)):
how often the data arrives, which sets the window of a rate. It goes along where a query is copied, and is no part of the query hash, so a
difference is no drift.

| Copy | What the copy has |
|---|---|
| Re-sync, a data query whose text is replaced | the panel's if that is longer, never a shorter one: the new text may be of slower data, and rated over too short a window the rule would stay silent. A variable is read as for a ref it lacks; if it isn't in `vars`, a query with a `scrapeMs` keeps that, and Compare says that it can miss data that arrives less often; one without is refused, step 3b. A rule made on a panel binds the variable of a data interval, so that it can follow |
| Re-sync, a query whose text stays | the rule's own, but for two cases, which take the panel's as a replaced one does: a replaced expression newly names it, or an expression now reads it with a shorter interval than before, since it lost the input whose interval was the longest |
| Re-sync, an expression of the rule with a `scrapeMs` | raised to the largest of the inputs it then has, never lowered, and one that the link doesn't cover when its inputs got slower: the planner takes an expression's own first, so a slower new input would be rated over too short a window. One without keeps none; the planner takes the largest itself |
| Re-sync, a ref it lacks | the panel's: a duration as it is, none at 15 s. A variable is read in the rule's `vars`: its one value if that is a duration, else none (several values, All, no duration), as on the panel. Not in `vars`: refused, step 3b, since the rule would then rate over too short a window without a word |
| Pin to a new panel | each query's `scrapeMs` as `dataInterval`, in whole seconds, rounded up. An expression has none on a panel |

The drift answer has the board's variables as `boardVars`: `name`, `all` (the pattern that its All sends; absent for listed values and
without an All) and `typed` (people type the pattern). So the dialog says a refusal of steps 3 to 3c before, and what is no refusal but leaves the rule different from
the panel ([Compare](../client/alerts.md)): a linked query on an All that watches fewer series than the panel's now can (`.+`, and the board's All now
matches a series without the label), and a query that stays and uses a variable whose All has changed or gone otherwise than as a whole `=~`. The re-sync makes neither worse. A panel's interval that is longer than what the rule reads the query with is named too. Server and client run the same cases,
`wire/fixtures/json/alert-resync.json`, and 1,200 random ones, `alert-resync-random/cases.json`. It names both intervals: `scrapeMs` on the rule's side is its own; on the panel's side `dataInterval` is the setting as it is written
and `scrapeMs` what a re-sync would give a ref that the rule lacks, or raise the rule's own to; absent where the rule's query keeps what it has.

## Rolling upgrade

Migration 27 adds the two checked-head columns, nullable, with two CHECKs added `NOT VALID` and
validated by `migrate` afterwards. The previous release (schema 26) serves this schema: its link
rows carry no checked head and its board saves recompute nothing, and the sweeper fixes both. It
must be the release deployed before schema 27 is applied ([deploy](../operations/deploy.md#migrations-and-releases)).
`TestRuleLinksOldBinary` (`make itest-old-binary`) runs the previous release's rule list, create,
PUT with a link and board save beside this one, and sees its rows swept.

## Tests

`unit:link-state` (`TestEvaluate`); `itest:rule-link-lifecycle`: the rule-side tests in
`server/internal/alerting/rules/links_itest_test.go`, the board race and lock order in
`server/internal/boards/links_itest_test.go`, the sweeper in
`server/internal/linkstate/sweep_itest_test.go`; `itest:rule-list-filters`
(`TestListLinkFacets`); `unit:rule-link-routes` (`TestRuleLinkRoutes`, the `expect` body and
`panelChanged` included); `TestParseResync`; `TestResyncExpect` (#674); `unit:alert-resync-cases` (`TestResyncFixture`, and `resyncCases.test.ts` for Compare and the stub); `unit:alert-resync-random` (`TestResyncRandom`, `resyncRandom.test.ts`); `unit:rule-permission-declared`;
`TestRuleLinksOldBinary`.

## Designs

[T16](../../designs/technical/T16-alert-evaluator.md) §4.17, Table 4.17a, T16-030 to T16-033,
T16-036 and §5.3; [T11](../../designs/technical/T11-postgres-schema.md) §4.6;
[ADR-0069](../../designs/adr/0069-alert-rules-own-their-queries-and-links.md);
[ADR-0073](../../designs/adr/0073-leader-elected-alert-evaluation.md) (the notification on pin and
re-sync only); ALR-088, ALR-096, ALR-097, ALR-101 to ALR-104 in
[07](../../designs/product/07-alerting.md).
