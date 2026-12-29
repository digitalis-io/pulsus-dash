# Alert state and history API

Alert state and history (#576 part A, #640, #666): the current state of alert instances, their
state at a past time, a rule's transition history with its summary (including MTTA), what was sent
for each alert, the sends of a notification job, and acknowledging an instance. The reads are
hand-written `GET`s in
`internal/gateway/alerthistory.go`, the ack and unack hand-written `POST`s in
`internal/gateway/alertack.go`, all over `internal/alerting/history`; the rule list's state fields
are in [Alert rules API](alert-rules-api.md). The live feed is [its own page](alert-feed.md). The state
at a past time (`state-at`, #666) is [below](#state-at-a-past-time), as are the
[board overlay read](#board-overlay-read) (#526), the [Explore overlay read](#explore-overlay-read) (#647)
and the [incident routes](#incidents) (#695).

Design: [T16](../../designs/technical/T16-alert-evaluator.md) §4.7, §4.15, §4.16 and §5.1,
[T11](../../designs/technical/T11-postgres-schema.md) §4.13.6, §4.13.7 and §5.3,
[ADR-0012](../../designs/adr/0012-derived-state-in-postgres.md),
[ADR-0074](../../designs/adr/0074-delivery-claims-marks-and-stored-bodies.md),
[ADR-0076](../../designs/adr/0076-notification-episodes-and-lineages.md). Requirements ALR-045,
ALR-047, ALR-068, ALR-084, ALR-102, ALR-020 and ALR-021 (the API parts), ENT-017
([07](../../designs/product/07-alerting.md), [11](../../designs/product/11-enterprise.md)); T16-026,
T16-009, T16-023, T16-036.

## Routes

All routes need `alert.rule.read` ([Authorization](authorization.md)) and a full-tenant data
scope: a restricted scope is `403 scope_denied` with `hint.reason` `scope.restricted` and no data
(T16-023, until T10). The gateway builds each request's scope once, from its principal
(`Deps.Scope`; everybody sees the full tenant so far), and carries it unchanged to the
services, which check it; the data routes, the annotation routes and the bootstrap's scope epoch
use the same scope. Times are ms since the Unix epoch.

| Route | Query | 200 body |
|---|---|---|
| `GET /api/dash/v1/alerting/instances` | `rule` (uid, repeatable, ≤ 50), `state` (comma-separated instance states; default every state but `normal`), `labels` (repeatable `name=value` or `name!=value`, ≤ 20), `limit` 1–500 (100), `cursor` | `AlertInstancePage`: `{items, nextCursor?}`; each names its rule by uid (`rule`) and by the title it has now, redacted (`ruleTitle`, #883) |
| `GET …/alerting/rules/{uid}/instances/{instance}` | — | `AlertInstance` with `lastNotification?` |
| `GET …/alerting/rules/{uid}/history` | `from`, `to` (default the last 24 h; at most 400 days), `instance?`, `kind` = `state`, `flag` or `all`, `limit` 1–1000 (200), `cursor` | `AlertHistoryPage`: `{rule, items, summary?, nextCursor?}`; `summary` on the first page only |
| `GET …/alerting/rules/{uid}/notifications` | `from`, `to`, `instance?`, `limit` 1–200 (50), `cursor`; or `instance` and `event` ([one event's messages](#one-event)) | `AlertNotificationPage`: `{rule, items, nextCursor?, toldBefore?}` |
| `GET …/alerting/jobs/{job}/attempts` | `limit` 1–100 (50), `cursor` | `AttemptPage`: `{items, nextCursor?}` |
| `POST …/alerting/rules/{uid}/instances/{instance}/ack` | `since?` (no body) | `AlertInstance` with `lastNotification?` ([Acknowledging](#acknowledging)) |
| `POST …/alerting/rules/{uid}/instances/{instance}/unack` | `since?` (no body) | `AlertInstance` with `lastNotification?` |
| `GET …/alerting/events` | `from` (required), `to` and the filters ([Alert events](#alert-events)) | `AlertEventPage`: `{items, nextCursor?, …}` ([Alert events](#alert-events)) |
| `GET …/alerting/events/{rule}/{instance}/{at}` | the path: rule uid, instance id, a time inside the event in ms ([One event](#one-event)) | `AlertEventDetail` |
| `GET …/alerting/events/{rule}/{instance}/{at}/series` | `from`, `to` (required) | as [the rule preview](alert-rules-api.md) |
| `GET …/alerting/state-at` | `t` (required), `rule` (uid, repeatable, ≤ 50) | `AlertStateAt`: `{t, rows}` ([State at a past time](#state-at-a-past-time)) |

The schemas are in `api/openapi.yaml`. An instance is `{rule, ruleTitle, instance, isPlaceholder, state, since,
activeAt?, firedAt?, resolvedAt?, lastEvalAt?, value?, flags, dataStatus, severity, entityId?,
ackedBy?, ackedByName?, ackedAt?, labels, annotations}`: `value` is the last sample as its shortest decimal text
(`"0.125"`), absent when the sample was not a finite number (the evaluator stores NaN and ±Inf as
NULL); `flags` names the bits `acked`, `silenced`, `maintenance`, `flapping`, `stale`; `acked`,
`ackedBy`, `ackedByName` (when a user did it: the name as it is now, #60) and `ackedAt` appear only while the ack is effective (its episode, below); `severity`
and `annotations` are the rule head's. The history's `summary` is `{fired, flaps, acked, mttaMs?,
lastEvalAt?, lastEvalStatus?}`. A transition is `{at, kind, from?, to, flagsBefore,
flagsAfter, instance, ruleVersion, severity, dataStatus, value?, threshold?, entityId?, actor?,
labels}`. A notification is `{job, at, instance, sentAs, alertState, reason, contactPoint: {uid,
name, deleted}, integration: {uid, kind}, routeId, outcome, attempts, finishedAt?, truncated}`. An
attempt is `{attempt, at, status, responseCode?, latencyMs?, errorClass?, reason?}`.

### Which rules

The state routes (instances, one instance) serve live rules only: a deleted rule is `404`, and
its instances are not listed. The history routes serve a rule by uid whether it is deleted or not
(uids are never reused), with `rule.deleted`. A paused rule shows `rule.paused` at once; its
instances become `paused` at its next tick, and the first evaluation after a resume is persisted
from `paused` (`normal`, `pending`, `firing`, `nodata` or `error`).

### Errors

| Status | When |
|---|---|
| 304 | `If-None-Match` is `*` or holds the response's ETag |
| 400 | `alerts.query.<param>.invalid` (`rule`, `state`, `labels`, `limit`, `from`, `to`, `kind`, `instance`, and `state-at`'s `t`: absent, repeated, not epoch ms or after now + 1 min); `history.window.invalid` (`from ≥ to`, or `to` more than 1 min after now); `history.window.tooLong` (over 400 days); `history.cursor.invalid` |
| 403 | A restricted data scope |
| 404 | An event that isn't there, with `hint.reason` `history.event.outOfRetention` and `hint.oldest` when its time lies before the kept history; an unknown rule (a deleted one on the state routes); an instance id unknown or of another rule or organisation; an unknown job, a test send or a job never frozen |
| 409 | An ack of an instance not `firing`, `nodata` or `error` (`hint.reason` `alerts.ack.notActive`); an ack or unack whose `since` isn't the start of the run under way (`alerts.ack.moved`) |
| 422 | `state-at` only: `alerts.stateAt.outOfRetention` (`/t`, `hint.oldest`), `alerts.stateAt.incomplete` (`/t`, `hint.reason` `beforeCoverage`, `evaluatorGap`, `ruleGap` or `olderRelease`), `alerts.stateAt.tooBroad` (`/rule`, code `too_broad`) |
| 503 | `hint.reason` `redaction_policy_failed`, `secret_store_unconfigured`, `query_timeout` (the 5 s statement timeout; 10 s for `state-at`; for an ack, 2 s, or a wait over 1 s for a tick in flight) or `store_unavailable` (also a read filter that fails) |

The ack routes also answer `400 alerts.ack.body.invalid` for a body and `405` for another method;
they need `alert.ack` (Responder) and a full-tenant scope.

## Alert events

`GET /api/dash/v1/alerting/events` (#792, ALR-105, T16-043) lists what alerted in a range. An
**event** is one run of one instance in `firing`, `nodata` or `error`, read from the transitions as
stored: it begins with the state row that enters the state and ends with the instance's next state
row or a deletion of its rule, whichever is first. Firing, then Error, then Firing again is three
events. Deleted rules are listed too.

| Query | |
|---|---|
| `from` (required), `to` | ms, at most 400 days. Without `to` the range ends now and stays open |
| `state` | Comma list: `firing` (still firing), `resolved` (fired and ended by itself: `endedBy` `resolved` or `normal`), `interrupted` (fired, ended by anything else), `nodata`, `error` (running or over). All five together are every event, each once |
| `severity` | Comma list of `SEV1` to `SEV4`: the severity at the start |
| `rule` (≤ 50), `labels` (≤ 20) | as the instance list; `labels` also finds the rule's own labels, which the events don't repeat |
| `q` | ≤ 100 characters, in the redacted title or a redacted label value, without case |
| `fp` | with exactly one `rule`: the instance whose labels hash, or whose fingerprint in messages, this is |
| `limit` 1–200 (50), `cursor` | |

**Order.** The events that began in the range, newest start first; then those that began before it
and still ran when it started, at most 2,000 of them (more: `beforeCapped`).

An event is `{rule: {uid, title, deleted}, instance, at, start, startsBefore, state, end?, endedBy?,
severity, value?, threshold?, ruleVersion, silenced, isPlaceholder, labels, ackedAt?, ackedBy?, ackedByName?}`.
`at` is its address, a time inside it: its start, except when `startsBefore` says that it is over and
began before the kept history; `start` is then only the latest it can have begun. Severity, value,
threshold and version are those of the start; `silenced` is now, or at the end. The ack is the one
written in this run (its `from_since` is the run's start), also when it was committed after the run's
nominal end.

**What isn't known** is said, on the first page:

| Member | Means |
|---|---|
| `firingNow` | the alerts that fire now, whatever the filters |
| `historyFrom` | the kept history begins here, later than `from` (rounded up to the hour) |
| `gaps`, `gapsKnownFrom` | the newest 20 runs of whole hours in which alerting did not run, and the time before which that isn't known. The hour under way is never a gap, and an outage inside an hour isn't seen |
| `staleSince` | the newest evaluation, only when every rule that should run (readable, live, not paused) is overdue: over 3 min and over three of its intervals. Absent for a range that ended before it |
| `overdue` | how many rules that should run, of those `rule` names or of all, are overdue by the same limits, counted from the newest resume when that is later, and were last evaluated before the end of the range: alerts of theirs may be missing. Absent for none |
| `noRules` | no such rule: gaps aren't known |

"No alerts" is proven only by a first page with no item, no cursor, no gap, `noRules` or
`beforeCapped`, and none of `historyFrom`, `gapsKnownFrom`, `staleSince` and `overdue`.

**Budget.** `state=firing` alone reads the live alerts. Every other filter is checked on the rows as
they are read, after redaction, and a page looks at 5,000 of them or for 1 s at most. A page that
ends there has fewer items than `limit`, often none, with `searchedTo` (every event that began after
it was looked at) and `nextCursor`: go on, it is not the end. A rule or a shorter range is fast.

**Which rules.** The read filter is asked about every rule before anything else is read. When the
caller may not read them all, or names some, each rule is read by itself and the rows are merged, so
a rule that cannot be read changes nothing in the answer.

### One event

`GET /api/dash/v1/alerting/events/{rule}/{instance}/{at}` (`getAlertEvent`, `alert.rule.read`) is the run
of the instance that holds the time `at`, from its start to its last millisecond: the event as the list
has it, and

| Member | |
|---|---|
| `lastEvalAt`, `stale` | the rule's newest evaluation, and whether it should run and is overdue (the limits of `staleSince`): what is said is then as of `lastEvalAt` |
| `canAck` | the caller may acknowledge it (`alert.ack`, asked of the same authoriser); never for a deleted rule. The ack routes ask it too, and refuse with 403 |
| `headVersion` | absent for a deleted rule |
| `seriesKey` | the instance's series in the answer of `…/series` |
| `summary`, `description`, `runbookUrl` | the annotations `summary`, `description` and `runbook_url` of the rule as it is now, or was last, redacted. `runbookRedacted`: the redaction changed the address, so it is no link |
| `condition`, `for` | of the version at the start |
| `log`, `logTruncated` | the run's rows, newest first, at most 500 (the newest): the pending row before it, its state and flag rows, the acks written in it, and the row that ended it |
| `panels` | the panels its rule is linked to that are still there, on boards the caller can read |
| `previous`, `next` | the instance's events beside it, by their `at` |

**How it is found.** By the last state row up to `at`. Without one, and only when `at` is inside the
kept history, by the state before the next row (`startsBefore`). Without that too by the instance's own
row, when its run had begun by then: so a running alert keeps its true start and its address however long
it lasts. A link to an event past retention therefore never opens a later run of the same instance.

**When it isn't there**, the rule can't be read, or it is another organisation's, the answer is one same
404. With an `at` before the kept history each of them is `history.event.outOfRetention`, with
`hint.oldest`, where the history begins. A link to an alert that began before the kept history expires
once the alert has ended, although the list still shows it, under another `at`.

**Its series.** `…/series?from&to` (`getAlertEventSeries`) runs the query of the version at the start, planned
and answered as the [rule preview](alert-rules-api.md) does, with its errors. The stored rule is decoded as
the evaluator decodes it, not checked as a save would. At most 11,000 steps (`range.too_long`).

**Its messages.** `GET …/rules/{uid}/notifications?instance=…&event=<at>` lists the messages of the event;
`from`, `to` and their default don't apply. A message names the start of the alert as people were told of
it, which isn't always this event's: a paused and resumed alert goes on under its first start, and a damped
rule is told a tick late, or once for several runs. So these are the messages in the event's state that

- name a start inside it; or
- name an earlier one and were sent from its start until the instance's next run in that state. One sent as
  resolved counts only when this run had ended by then, and not when it closes an earlier run: one that
  ended by itself and was not sent as firing again since the run after it began. With `damping` one message
  can close several runs, which the stored rows can't tell apart: a run can list the resolved message of an
  earlier one.

Each message has its `startsAt`; `at` is when it was made and `finishedAt` when it got through or was given up,
which can be a day later. What its outcome alone doesn't say:

| Member | Means |
|---|---|
| `skipped` | an `expired` message was never sent, as a newer one replaced it (`newer`), its receiver changed (`receiverChanged`), or it was held for a paused rule until its lifetime ended (`rulePaused`) |
| `waitsFor: rulePaused` | a `retrying` one is held for a paused rule: nobody tries to send it |
| `mayHaveArrived` | an `expired` or `failed` one had a try whose outcome nobody knows: its worker died (`unknown`), or the try timed out or lost its connection (`errorClass` `timeout`, `connection_reset` or `canceled`), so the receiver may have taken it all the same (#840). It says so also when a newer message then replaced it (`skipped` is still set). The record can't tell every case apart, and then says it on the careful side ([below](#may-have-arrived)) |

<a id="may-have-arrived"></a>`mayHaveArrived` is also set for some tries that sent nothing, or that the receiver had refused, as the stored
class is the same:

- a timeout before the connection was made;
- a mail server that was lost before the message itself (`DATA`) was sent;
- a [ticket](tickets.md): a search or a read that timed out before anything was created or commented; a create that was
  not started because its answer might not have come in time; one that was refused (400, 403, 404) and whose check of the
  sign-in then timed out; and an answer that could not be read (`connection_reset`).

The page has `event`, the event asked for. An answer without it comes from a replica of an older release, which
ignores the parameter and answers for the instance's last 24 hours: don't use it. When no message carries the event as firing, the first page has
`toldBefore` `{at, startsAt, cause, event}`: the last delivered one of the run that this one goes on from,
because only pauses lie between them (`pause`), or damping without a quiet hour (`damping`). There is none when
a message since then said that that alert was over: nobody was told of this one.

**Acknowledging it.** `POST …/ack?since=<start>` and `…/unack?since=<start>` name the run that is meant. When
another one is under way by now, or none, they answer 409 `alerts.ack.moved` and write nothing, also
when that other run is acknowledged already. A replica of an older release ignores `since`.

## Incidents

The same service answers the incident routes (#695 part 1, `internal/gateway/incidents.go`): what
they return, who sees which incident and what each write does are in
[Incident grouping](incidents.md#the-incident-api). Their parameters and errors:

| Route | Parameters | Errors |
|---|---|---|
| `GET /api/dash/v1/alerting/incidents` (`listIncidents`) | `status` `open` (default), `resolved` or `all`; `from`, `to` epoch ms (an incident overlapping the window); `limit` 1 to 200 (default 50); `cursor` | 400 `alerts.query.{status,from,to,limit}.invalid`, `history.cursor.invalid` (also a cursor of another status or window); 403 `scope.restricted`; 503 as the reads |
| `GET …/incidents/{id}` (`getIncident`) | `id` `INC-n` | 404 (one body for a malformed id, an unknown, another organisation's or a hidden incident); 403; 503 |
| `POST …/incidents/{id}/ack`, `/unack` (`ackIncident`, `unackIncident`) | no body | 400 `alerts.incident.body.invalid`; 404; 409 `alerts.incident.merged` (an incident merged into another, #693: checked first; nothing written or audited), 409 `alerts.incident.notOpen` (ack of an incident resolved for the caller); 403; 503 `query_timeout` past a 1 s lock wait |
| `POST …/incidents/{id}/resolve` (`resolveIncident`) | no body | as ack, without the 409; 403 `forbidden` with `hint.reason` `incident.partialRead` when a member's rule is unreadable (only after the 404 checks) |

The list and the detail need `alert.rule.read`, the writes `alert.ack` (Responder),
and every route a full-tenant scope. The list carries no ETag. Its status and window apply to each incident as the caller sees it (from R after the read check), so a page scans at most 10 × `limit` incidents and may be short with a `nextCursor`.

Since #693 (part 1) an `Incident` may carry `originEntity` (the entity of the caller's
earliest-joined member with role `origin`, redacted; absent when none), the detail's members carry
`role` (`origin`, `victim` or `none`), and a **merged** incident is left out of the list for every
status. Its detail still answers 200: resolved, with `mergedInto` naming the incident it merged
into (always the survivor). See [Origins, merges and roles](incidents.md#origins-merges-and-roles-693).

## State at a past time

`GET /api/dash/v1/alerting/state-at?t=<ms>&rule=<uid>…` returns the organisation's instances as
they were at `t`. That is every instance that was not `normal` then, of the rules created by `t`
and not deleted at `t` (all of them, or the named ones) that the caller may read. Each rule is
authorised as its head was at `t`: the read filter is asked about the owner team of the newest
version created at or before `t`. So a rule moved to another team after `t` still answers to the
team that owned it then (T16-036). A uid that is unknown, not visible at `t` or not readable adds
no row and never causes a refusal.

A row is an `AlertFeedRow` as of `t` (the feed's row: no annotations, no last notification). Rows
come in `(rule id, labels hash)` order.

| Field | As of `t` |
|---|---|
| `state`, `since`, `activeAt`, `firedAt`, `resolvedAt`, `flags` (bits 1–4), `dataStatus` | The instance's opening row: the evaluator's newest transition or carry at or before `t`, as that tick wrote it. A later tick's values never show. |
| `labels` | The opening row's. A relabel applies from the tick that merges it, which writes a carry. |
| `severity` | The rule head's at `t`, as the live feed shows the head's. |
| `acked`, `ackedBy`, `ackedAt` | The episode's newest ack evidence at or before `t`: an ack or unack row, or a carry's copy of the instance's effective ack. Shown only while the state is `firing`, `nodata` or `error`. |
| `value`, `lastEvalAt` | Absent: they are not stored per tick. |

A timer that the evaluator shifts on a skipped tick (a first error under `alert`, no data under
`ignore`) writes no row, so its value at `t` is the opening row's.

The answer is streamed: `200 {"t":…,"rows":[…]}` with `Cache-Control: no-store`. The rows are
prepared in pages of 1 000 in the read's snapshot and encoded after it commits, on 4 workers with
part A's redaction (T16-019). The first page is encoded before any byte is written, so its failure
is still an error answer. A failure on a later page aborts the connection (`http.ErrAbortHandler`),
so a client never reads a cut body as whole.

### How it is read

The read is one READ ONLY snapshot with a 10 s statement timeout (`history.Service.StateAt`,
`internal/store/stateat.go`):

1. The window is `[t − 48 h, t]`. It must not start before the later of the alert history floor
   and the evaluation health floor, because the read needs both the rows and the evaluated hours.
   If it does, the answer is `422 alerts.stateAt.outOfRetention` with `hint.oldest`, the oldest `t`
   answerable now.
2. The rules visible at `t` (`RulesAt`, metadata only) go through the read filter. If none is
   readable, the answer is an empty `200`. A rule is not visible while it was deleted: its
   `deleted_at`, or a past deletion its restore recorded in `alert_rule_deletions`. A rule that the
   previous release restored after `t` has no recorded deletion, so a read before its restore
   answers `ruleGap` when it is readable.
3. Completeness is checked in this order, each failure a `422 alerts.stateAt.incomplete` with
   `hint.reason`:
   - `beforeCoverage`: the organisation's replay coverage starts after the window's start.
   - `evaluatorGap`: a run of the window over 21 h has no recorded replay hour, so the leader did
     not evaluate.
   - `ruleGap`: a readable rule has such a run without an evaluated hour in `rule_eval_stats`. The
     rule was deleted and restored, stuck, or is evaluated less often than every 21 h or so.
4. The window scan of the readable rules' transitions and carries is streamed, never held whole.
   It keeps, per instance, the opening row and the ack evidence of each episode. Over 1 000 000
   rows is `422 alerts.stateAt.tooBroad` (`/rule`: name fewer rules). The rules the caller may not
   read are never scanned or counted.
5. The opening rows of the live instances are read in batches of 1 000. An opening row that the
   previous release wrote (a transition without `state_since`) is
   `422 alerts.stateAt.incomplete` `olderRelease`. Nothing is reconstructed; the instance's next
   row or carry from this release ends the refusal, within a day.

### Why the window is enough

The leader writes a carry, a full snapshot of a live instance with its episode's ack, in two
cases: at the first tick of a new rule version that writes no transition for the instance, and a
day after the episode start or the last carry (see
[Evaluator](alert-evaluator.md#carries-and-replay-hours)). So when the leader and every readable
rule were evaluated with no run over 21 h, every instance live at `t` has its opening row in the
window, and an episode that began earlier has a carry in it. `TestStateAtMatchesReference` checks
this against every stored row.

## Acknowledging

An ack belongs to its **episode**: one run of the instance in one state. Every write that changes
`alert_instances.state` (the leader's, any release's) increments `episode` (a trigger); an ack
stores the episode it was written in (`acked_episode`). The ack is effective only while bit 0 is
set, `acked_episode = episode` and the instance is `firing`, `nodata` or `error`
(`alertcore.EffectiveAck`, the one definition every read, the ack answer and the feed use). So a
resolve, a re-fire or firing → error ends the ack: the new episode is not acked and may be acked
again. Its stale bit stays until the next ack, unack or delete; the leader deletes only `normal`
rows, so a stale bit never pins a row.

An ack is an unfenced write from any replica (`history.Service.SetAck`), in one
organisation-bound transaction with `statement_timeout` 2 s and `lock_timeout` 1 s:

1. Full scope, else 403; the organisation's instance key (provisioned on first use).
2. The rule by uid (live), the instance id under its key, then `LockInstanceForAck` (`FOR NO KEY
   UPDATE`: it waits for a leader tick holding the row; past 1 s, 503 `query_timeout`).
3. Already so (an effective ack acked, or an unacked instance unacked): the instance is answered
   and nothing is written. An ack outside `firing`, `nodata` and `error` is 409.
4. One `clock_timestamp()` read, `t`.
5. `SetAck`: bit 0, `acked_by` the actor, `acked_at` t, `acked_episode` the locked episode (an
   unack clears all four). It never writes `state`.
6. A human flag transition: a random UUIDv4 id, `fencing` 0, the actor, `from = to` the state,
   `from_since` the episode's start, `flags_before`/`flags_after` differing in bit 0, the last
   value, the head's severity and version, and the binding of the instance's newest transition.
7. A `flag` outbox event (fencing NULL, visible at `t`, key SHA-256 of `"ack1"`, the organisation
   and the transition id): the evaluator's v1 body plus `actor` and `ack`. The dispatcher consumes
   it without folding it ([Alert dispatcher](alert-dispatcher.md)).
8. `NextAckSeq` (the organisation's commit-ordered seq, its row locked to COMMIT) and the
   `alert_ack_log` row the feed sends as an `alerts.ack` frame; an audit event `alert.ack` or
   `alert.unack`, resource `alert_instance` `<uid>/<instance>`, diff `{state, seq}` (no labels).

Against a tick, whichever locks the row first commits first; the leader's upsert keeps bit 0 and
never writes the ack columns, so both persist, and an ack never covers a state written after it
(the episode moved). Lock order is the instance row, then the seq row, which the leader never
takes. Each written ack is logged (`alert ack`, op, rule, instance, seq, request id).

## MTTA

The history summary's `acked` counts the firing episodes that started in the window and were first
acknowledged before its end, and `mttaMs` (absent when `acked` is 0) is the mean of first ack −
the episode's start, in ms, floored (T16 §4.16). Both come from the human flag rows: a row with an
actor, `to_state = firing`, bit 0 clear before and set after, `from_since` (the episode's start) at
or after `from`; per episode (`labels_hash`, `from_since`) its earliest such row is the first ack,
so a later unack and ack do not move it. An episode that started before the window, or was first
acked after it, is not counted. Human rows close no interval (`state-at`, #666, leaves them out).

## The read path

Every route runs, in order:

1. Validate the query (the gateway) and require a full-tenant scope.
2. Make sure the organisation's instance key exists: if this replica has not seen it yet,
   `notify.EnsureOrgKey` runs in its own write transaction. It seals 32 random bytes, inserts the
   secret `orgs/<org>/alerting.instance-key` with `ON CONFLICT DO NOTHING` and audits
   `secret.create` only when its insert won, so concurrent first reads on several replicas keep one
   key. The rule list skips this step.
3. One organisation-bound `READ ONLY`, `REPEATABLE READ` transaction (`Db.TxWith` with `Snapshot`):
   RLS and the retention floors, `statement_timeout` 5 s. The policy, the rows and the summary are
   read in that one snapshot, so a stricter policy and a row it protects never meet in a response
   unmasked. In it: resolve the uid, read the redaction policy, run the statements, redact, then
   read the key with `GetForUse` and build the ids and cursors inside `Plain.Use`. The key and every
   key derived from it are zeroed before `Use` returns; nothing is cached (a later request reads the
   key again, so a key that can no longer be opened is `503` at once).
4. Pages are built as they are scanned, in batches of 50 rows. The instance list reads only keys
   and labels a statement at a time (`InstanceKeys`) and runs the `labels` matchers on the
   redacted labels; a row that does not match is dropped at once. The batch's matching rows get
   their display fields (`InstancesByKeys`), and each rule's severity and annotations are read and
   redacted once, when the page reaches its first instance (`RuleDisplay`). Each match is then
   encoded and charged to the byte budget before the next batch is read, so a page holds at most
   one batch of label data beyond the items it returns. The history works the same way over the
   transitions: a row of another `kind` is dropped at once (no index has `kind`), a kept row is
   redacted, encoded and charged at once. A page scans at most 10 × `limit` rows when filtered
   (`limit` otherwise).
5. Each item is encoded once, under a **byte budget**: the page stops at the last item that keeps
   its encoded items within 4 MiB (an item over the budget alone is still sent). Finding the cut
   takes a **one-item lookahead**: the first item left out is read and encoded, and when it is the
   first instance of a new rule, that rule's head is read and redacted too. The continuation
   starts after the last item sent, so it reads that item, and its rule head, again. The ETag is
   hashed over the sent bytes and the `200` body is written from them; nothing is marshalled
   twice and a `304` writes nothing.
6. Where a page ends, its `nextCursor` points:
   - `limit` items: at the last item;
   - the byte budget: at the last item sent;
   - the scan cap of a filtered page (a short page): at the last row scanned.
   Clients follow the cursor until there is none.

## Board overlay read

`GET /api/dash/v1/alerting/boards/{uid}/overlays?from=<ms>&to=<ms>` (#526 part A, T16-035) answers,
in one request, every rule linked to a board's panels that the caller may read, once, with what a
board needs to show it: its panels and link states, its live state and counts, and its proven
history in the window. The board polls it every 15 s until the live feed
([#640](https://github.com/digitalis-io/pulsus-dash/issues/640)) replaces the poll. It is a
hand-written route in `internal/gateway/alertoverlays.go` over `internal/alerting/overlays`
(`core.AlertOverlays`); the statements are `server/queries/alertoverlays.sql`.

**Permissions.** The route needs `board.read` (`x-permission`); each batch of linked rules passes
the rule read filter (`core.RuleReadFilter`, today `core.AllRulesReadable`: the local principal
reads every rule, D12) before any other read of those rules, and a rule it drops is absent
everywhere. A restricted data scope answers `200 {rules: []}`.

**Window and errors.** `from` and `to` are both required: `from < to`, `to` at most 1 min after
now, at most 400 days, else `400 overlays.window.invalid` with the offending parameter's pointer.
An unknown or deleted board is `404`. `503` as the routes above (`redaction_policy_failed`,
`query_timeout`, `store_unavailable`).

**Body** (`BoardAlertOverlays`, every property required): `{board, from, to, rules}`, the rules in
uid order, with no cap. A rule (`AlertRuleOverlay`) is:

| Field | What it is |
|---|---|
| `uid`, `kind`, `for`, `title`, `severity`, `paused` | the rule head's; the title redacted (T16-019) |
| `condition`, `queryRefs` | the head spec's condition verbatim; the refs of the rule's own queries |
| `panels` | every panel of the board it is linked to: `{panel, refs, link: {state, drift?}}`, `state` `unverified`, `inSync` or `drifted` |
| `state` | `paused` if paused, else the first of `firing`, `error`, `nodata`, `pending`, `silenced`, `maintenance` with a live instance, else `normal` |
| `counts` | live instances: `total`, `firing`, `silenced`, `maintenance`, `pending`, `nodata`, `error` |
| `problem`, `problemKeys` | `exact` with the raw `labels_hash` hex of every instance with a proven firing, silenced or maintenance time in the window, or `unknown` with `[]` |
| `spans` | the lane: `{from, to, clipped, state}`, `to` null while open, `clipped` when it began before the proven start; ≤ 200 |
| `steps` | `{at, n}`: the firing instances (silenced and maintenance included) from `at`; `n` null where unproven; ≤ 1 000 |
| `marks` | `{at, kind}`: proven `onset` and `resolved` events in `[from, to)`; ≤ 200 |
| `truncated` | a cap was hit: the window or boundary scan's 5 001 rows (the cut or the overflow below; also when the floor leaves nothing of the window proven), or a span, step or mark cap above |

**What is proven.** The read is one `READ ONLY REPEATABLE READ` snapshot with a 5 s statement
timeout. Per rule it reads the window's transitions (state and flag rows, newest 5 001), the first
row of each instance at or after `to` (a raw scan of 5 001 rows) and the live instances. The
proven start is `from`, or the retention floor of `alert_history` when later; before it the lane is
`unknown`. Each instance's state just before the start comes from its first row in the window,
else its first row after the window, else its live row when that row was already current. When
the window's rows hit the cap, the oldest kept time cuts the window: before and at it the lane is
`unknown`, and proof starts after it. When the scan after the window hit its cap, instances may be
unseen: their time is unconstrained, the steps there are null, and the lane is `firing` only where
a proven instance fires (else `unknown`). The lane takes the worst instance at each instant
(firing, error, nodata, pending, silenced, maintenance); equal neighbours join. A span reaching
`to` is open only when `to` is within a minute of now and the scan after the window was complete
with no row; otherwise it ends at `to`. An `onset` mark is a proven 0 becoming ≥ 1 firing; a
`resolved` mark a proven ≥ 1 becoming 0 where every instance leaving firing went to `resolved` or
`normal`. Any cap, the cut or a late start makes `problem` `unknown`. Past 200 spans the newest 199
are kept behind one `unknown` span from `from`; steps and marks keep the newest; each of these
caps, the window cut and the boundary overflow sets `truncated`.

**ETag.** Weak, the first 16 hex of SHA-256 over the body, computed after the scope, the rule
filter and the redaction made it; `304` only when that fresh tag matches `If-None-Match`. A change
of scope, of the readable rules or of the policy therefore changes the tag.

## Explore overlay read

`GET /api/dash/v1/alerting/explore/overlays?tenant=<slug>&hash=<h>[&hash=<h>…]&from=<ms>&to=<ms>`
(#647, ALR-040, T16-032, T16-035) answers the rules that cover an Explore query: every live rule of
the tenant one of whose refs has the same query hash as the query Explore shows. Explore sends no
query text: it hashes its one query under each ref A–D (the link query hash of
[the rules API](alert-rules-api.md), `[{ref, lang, text}]` of refs `[ref]`) and sends the four
hashes. The
route is hand-written in `internal/gateway/alertoverlays.go` over
`internal/alerting/overlays/explore.go` (`core.AlertOverlays.ExploreOverlays`); its statement is
`LiveRuleQueryBatch` in `server/queries/alertoverlays.sql`. Explore polls it every 15 s, as the
board polls its read.

**Checks, in order.** `tenant` (`400 tenant.invalid`, as the data routes); the window, as the board
read (`400 overlays.window.invalid` at `/from` or `/to`); `hash`: one to four values, each
`sha256:` and 64 lower-case hex digits, duplicates folded (else `400 overlays.hash.invalid` at
`/hash`); the tenant's binding (`404` for an unknown tenant, `503` when the configuration store is
unavailable).

**Matching.** In one `READ ONLY REPEATABLE READ` snapshot with a 5 s statement timeout, the read
scans every live rule head by id, 500 a batch, to the end, hashes each of the rule's refs
(`alertlinks.RefHashes`; a ref whose closure is missing has none, and a rule whose queries do not
decode is skipped) and keeps the refs whose hash is one of `hash`. A match counts only for the
rule's tenant binding: its `tenant`, or for a rule without one the organisation's first binding by
slug (the binding the evaluator queries). The hash decides: a query matches only a rule query of the
same language and byte-equal text, so variables (`$service` against its value), rate rewrites and
label filters are not compared. An expression ref (`A / B`) never matches an Explore query.

**Permissions.** The route declares `alert.rule.read` (`x-permission`). The matches pass the rule
read filter in chunks of 500 before any read of their counts, instances or history; a rule it drops
is absent everywhere. A restricted data scope answers `200 {rules: []}`.

**Body** (`ExploreAlertOverlays`, every property required): `{tenant, from, to, rules}`, every
readable match in uid order, with no cap. Each rule is the board read's `AlertRuleOverlay` above
(the same caps, evidence and title redaction) whose `panels` is exactly
`[{panel: "explore", refs: <the matched refs, ascending>, link: {state: "inSync"}}]`. No query text
is in the body: the condition's ref is already in `condition.ref` and `queryRefs`, so a client can
tell when the threshold compares another query than the one shown.

**Errors and ETag.** `503` as the board read (`redaction_policy_failed`, `query_timeout`,
`store_unavailable`; logged `explore overlays unavailable` with the reason). The weak ETag is
computed over the body after the scope, the match, the filter and the redaction made it; `304`
only when that fresh tag matches `If-None-Match`.

**Cost.** A read hashes every live rule's refs: at the 2,000-rule capacity (T16 §7) of four queries
each, `TestExploreOverlaysBudget` measures, for a warm read inside the server, about 30 ms for 3 matches of 300 spans and
about 70 to 90 ms when all 2,000 match, the same on PostgreSQL 15 and 16 (budgets 50 ms and 150 ms). A first,
cold read and the browser's request come on top. No index or migration
is needed: the scan is keyed on the rules' primary key.

The read of the matches sends their ids to PostgreSQL four times, 40 KB each for 2,000. If PostgreSQL
is reached through the published port of a rootless container, that port can hold each of these messages
for about 208 ms ([database](database.md)), and the marks then come after 0.9 s (#827). It is not the
version, a plan or just-in-time compilation. The test measures what the connection alone takes for
such messages (1 to 2 ms on any other connection) and leaves it out of the 150 ms. It judges the lower
quartile of ten to thirty reads, because other work on the host only adds time, and logs the median too.

## Ids and cursors

Both are opaque under the organisation's instance key K (never rotated here; #603).

- **Instance id.** `Kr = HMAC-SHA256(K, "inst1" ‖ rule UUID)`; the id is the lowercase hex of
  `AES-256_Kr(labels_hash ‖ 0x00×8)`, one block, 32 hex. It is stable, differs per organisation
  and per rule, and is reversed by decrypting under the rule's key: non-zero padding (an id of
  another rule or organisation, or a forged one) is not found (false accept 2⁻⁶⁴).
- **Cursor.** `base64url(nonce ‖ AES-256-GCM_{HMAC(K, "cur1")}(1 ‖ route ‖ filter hash ‖ from µs ‖
  to µs ‖ position))`. A forged cursor, one of another route or filter, or a `from` or `to` that
  differs from the cursor's is `history.cursor.invalid`. The window travels in the cursor: the
  default window is resolved once, on the first page, and a continuation reuses it (an absent
  `from` and `to` take the cursor's).

| Route | Position | Order |
|---|---|---|
| instances | rule id ‖ `labels_hash` | ascending |
| history | `at` ‖ id | newest first |
| notifications | `at` ‖ `job_id` ‖ `labels_hash` ‖ `starts_at` | newest first |
| attempts | `at` ‖ id | oldest first |

## Redaction

Display redaction uses the organisation's notification policy (T16-019, [Redaction
policy](redaction.md)): label and annotation keys and values (`redact.Map`), the rule title, the
contact point name and an attempt's `reason` pass `Apply`. Uids, states, times, counts, opaque ids,
`routeId`, `errorClass` and `outcome` are exempt; no error text, response body or secret is read.
An unusable policy or an `Apply` error answers `503 redaction_policy_failed`.

**Masking is display-only.** A rule reader can still infer masked values: the order of rows
(instances are ordered by `labels_hash`), and by trying values against the `labels` filter, which
compares masks. Masking protects what is displayed, not what can be inferred.

## ETag

Weak: `W/"` + the first 16 hex of SHA-256 over the response's bytes (`{"items":[…]`, then
`rule` and `summary` where the route has them, then `nextCursor`, the items being the encoded
bytes the body is written from), with `nextCursor` replaced by its plaintext logical position and
window (or `end`) + `"`; the single instance's tag is over its bytes. A fresh
cursor nonce does not move it; any visible change does: an item, the rule (a rename, a pause), the
summary (an advancing `lastEvalAt`) or the policy.

## Tables

Migration 18 (`server/migrations/00018_alert_history.sql`) adds two class-13 tables, kept 13
months like the transitions (ALR-084): monthly leaves under `notification_job_log_r13` and
`alert_notifications_r13`, created 3 months ahead and dropped whole by
`pulsus_alerting_partitions_maintain()` (T11-008, T11-021), with the `alert_history` floor in their
RLS policies (T11-010). Since migration 25 the organisation's [retention class](retention.md) sets
how long (3 to 37 months; rows are stamped with it and live under `<table>_r<class>`), the reads
join a member to its log row on `(org_id, at, job_id)` in any class, and a job's log row and
members always move between classes together.

| Table | One row per | Written by |
|---|---|---|
| `notification_job_log` | frozen notification job: contact point, integration, route, reason, payload alerts, `truncated`, `outcome`, `attempts`, `frozen_at`, `finished_at`; `at` is the job's `created_at` | the delivery worker, in the transaction that freezes the body |
| `alert_notifications` | (job, alert) actually in the frozen body: rule, `labels_hash`, `starts_at`, `sent_as` (`firing`/`resolved`), `alert_state` (`firing`/`nodata`/`error`) | the same transaction |

A member's `at` is its log row's, so a job's rows share a leaf and are dropped together.

**Membership at freeze.** After `SetDeliveryJobBody`, the worker writes the log row and one member
per alert in the prefix of the selected alerts the body carries (`RenderResult.Kept`): alerts
dropped by the integration's `maxAlerts` or by the 4 MiB body limit are not members, and the log's
`truncated` counts them. A routed send's held and active alerts are members exactly when the body
carried them: a held alert's payload has an empty `ruleId` and its rule in `heldRuleId`, and its
member is recorded under its rule from the alert's `key` (`TestMembershipRouted`). A test job, a job never frozen (a redaction failure, expired unrendered), a payload
whose alerts carry no `key` (an older dispatcher) and a job frozen by an older worker write no rows.

**Outcome by trigger.** `delivery_jobs_job_log` (`AFTER UPDATE OF status, attempt, done_at`, only
when one of them changes, notification jobs only) runs `pulsus_notification_job_log()` as the
invoker under RLS: `outcome` = the job's status with `pending` read as `retrying`, `attempts` =
`attempt`, `finished_at` = `done_at`. Any binary that retries, finishes or prunes the job keeps the
log current: the log is final before the job can be pruned, and the prune never touches it. An
`unknown` attempt awaiting its resend reads `retrying`.

Indexes: `alert_notifications (org_id, rule_id, labels_hash, at)` (an instance's) and `(org_id,
rule_id, at, job_id, labels_hash, starts_at)` (a rule's, the whole keyset, so a page reads no row
past it), `notification_job_log (org_id, job_id)` (the attempts route). Two follow-up indexes are
built by `migrate` after the migrations, concurrently (`ensureFollowUpIndexes`, T11-013):
`alert_instances_active (org_id, rule_id, labels_hash) WHERE state <> 'normal'` (the default
instance list) and `alert_transitions_rule (org_id, rule_id, at, id)` (the rule history), built per
leaf and attached. Queries are correct without them, only slower.

Migration 30 (#666) adds what the state at a past time reads: the transitions' `state_since`,
`fired_at` and `resolved_at` (the tick's own timers; `NULL` on human rows and on rows of the
previous release), `alert_transition_carries` (class `alert_history`, monthly leaves, the index
`(org_id, rule_id, at)`), `alert_replay_coverage` (the organisation's first recorded hour) and
`alert_replay_hours` (one row per hour the leader evaluated in, pruned daily below the alert
history floor less 3 days). See [Database](database.md#schema-migration-30).

## Statements

`server/queries/alerthistory.sql`; each names `org_id` (T11-002).

| Statement | Shape |
|---|---|
| `ActiveInstanceKeys`, `InstanceKeys` | one scan batch of the live rules' instance keys and labels, `state` filter (the default by `alert_instances_active`), keyset `(rule_id, labels_hash)` |
| `InstancesByKeys`, `RuleDisplay` | the display fields of the matching instances; a rule head's severity and annotations, once per rule |
| `GetInstance`, `LastInstanceNotification` | one instance; its newest notification |
| `RuleTransitions`, `InstanceTransitions` | `at` in `[from, to)`, keyset `(at, id)` newest first; one batch of a `kind`-filtered scan |
| `RuleHistorySummary` | one window scan: fired, state rows into `firing` from another state; flaps, rows setting bit 3 where it was clear, on either kind; acked and mtta_ms over the first acks per episode |
| `RuleNotifications`, `InstanceNotifications` | members in the window (one instance's, by `alert_notifications_instance`), the page cut first, then each one's log row by its primary key and its contact point; keyset on the primary key |
| `JobLogAt`, `JobAttempts` | the job's log row; its sends (`attempt > 0`, the decision rows left out) from the log's `at`, keyset `(at, id)` |
| `FreezeJobLog`, `FreezeMembers` | the freeze (members in chunks of 1 000) |

The alert events' are in `server/queries/alertevents.sql`:

| Statement | Shape |
|---|---|
| `EventRules`, `EventDeletions` | every rule with what its head says; the past deletions of restored rules |
| `EventStarts` | a batch of the starts of every rule, keyset `(at, id)` newest first (`alert_transitions_open`) |
| `RuleEventStarts` | the same of each given rule, from its own position (`alert_transitions_rule`) |
| `EventsRunningAt` | the runs that contain a time: one per instance, by the first row after it and by the instances' own rows |
| `EventEnds`, `EventAcks`, `EventInstances`, `EventRuleLabels` | of the events shown: the next state row, the last ack of the run, the instance's own row, the label names their rule versions set |
| `EventsLive`, `EventsFiringNow` | the alerts that fire now, newest first, and their number |
| `EvalGaps`, `EventCoverage` | the hours without a recorded evaluation, and the first recorded one |

The state at a past time uses these statements:

| Statement | Shape |
|---|---|
| `StateAtFloor` | the later of the alert history and evaluation health floors |
| `RulesAt` | the rules visible at `t`, with their head's owner team and severity then |
| `ReplayCoverage` | the coverage start, and the longest run of the window without a replay hour (≤ 49 hour rows) |
| `RuleEvalGaps` | whether a rule has a run over 21 h without an evaluated hour (≤ 49 stats rows a rule) |
| `stateAtWindowSQL` (`internal/store/stateat.go`) | the window's transitions and carries, streamed through `alert_transitions_rule` and `alert_transition_carries_rule` |
| `StateAtOpening` | the opening rows by key, in order |
| `PruneReplayHours` | the daily prune of the replay hours |

The ack's statements are in `server/queries/alertack.sql`: `LockInstanceForAck`,
`InstanceBinding`, `SetAck`, `ClockTimestamp`, `InsertHumanTransition`, `InsertHumanEvent`,
`NextAckSeq`, `InsertAckLog`.

## Limits and sizing

- A notification page lists no attempts (only their count); the attempts are their own route.
- Every statement reaches the big tables by index and visits about twice the rows it fetches
  (a page, or a scan batch of 51, plus one row per monthly leaf merged); a filtered page scans at
  most 10 × `limit` rows, a batch at a time, and reads annotations only for the rows it returns
  and the one-item lookahead, within the 5 s statement timeout (`TestHistoryLoadBounds`); the first page's summary over 30 days of 200 000 transitions
  stays within 1.5 s, with 4 000 acked episodes in it (`TestHistorySummaryLoad`).
- The first page of the alert events, with 1.25 million alerts of 2,000 rules over 400 days: about
  30 ms, a filter without a match (5,000 rows looked at) 50 to 250 ms, and under 1 s for a reader of
  1,999 of the rules (`TestEventsBench`).
- The acks of one organisation serialise on its seq row (milliseconds each, at a human rate).
- Rows with very large labels (32 names of 8 KiB each, as a rule's labels allow) page by bytes:
  about 15 items a 4 MiB page, with a page and its continuation each allocating about 60 MiB on
  the server for 500 such instances or transitions (`TestLargeLabelsPaging`).
- About 0.1 KB per member row and 0.3 KB per log row.
- A state-at read scans at most 2 leaves per class of each history table and no row before its
  window: for one rule of 40 instances, and for 50 rules of 2 000 instances in 300-day episodes
  with daily carries, beside 400 000 other rows (`TestStateAtCost`). It holds one opening row and
  the newest ack evidence of each episode per instance of the readable rules, and one page of
  1 000 records at a time; the window scan stops at 1 000 000 rows.

## Rollout gaps

During a rolling upgrade, jobs frozen by a worker of the previous release have no log row or
members (they are not in the history), and payloads built by the previous dispatcher carry no
alert keys. Jobs frozen by this release stay correct whichever binary retries, finishes or prunes
them (`itest:history-old-binary`). A replica of the previous release (schema 22) shows an ack bit
as acked even after the episode moved (it has no episode); its dispatcher folds ack events with
equal state, flags and labels, which changes no decision (only the episode's event id moves,
`TestFoldHumanEventOld`).

The state at a past time refuses, rather than reconstructs, what the previous release wrote:
in the first 48 h after the upgrade (`beforeCoverage`), while the previous release leads (it
records no replay hour, so `evaluatorGap` once that lasts over 21 h), and for an instance whose
interval it opened (`olderRelease`, until this release's next row or carry for it, within a day).
The previous release never reads the carries, the coverage tables or the new columns, and its
answers are unchanged by them (`itest:state-at-old-binary`).

## Tests

The alert events: `itest:alert-events` (`TestEventsMatchReference`, `TestEventsRunningAtFrom`,
`TestEventsEndCauses`, `TestEventsAckEpisode`, `TestEventsStale`, `TestEventsGaps`,
`TestEventsPermission`, `TestEventsRedacted`, `TestEventsScanBudget`, `TestEventsPlaceholder`),
`bench:alert-events` (`ALERT_EVENTS_BENCH=enforce`, `TestEventsBench`), `TestEventsQuery` and
`TestEventsPage` (`internal/gateway`), `TestTransitionsOpenIndex` (`internal/store`),
`e2e:alert-history`.

`TestParseQueries`, `TestCursorOpaque`, `TestInstanceIDs`, `TestRuleListWireTypes`,
`TestHistoryPermissionDeclared`, `TestRenderKept` (unit); `TestDefaultWindowPaging`,
`TestInstanceKeyProvisioning`, `TestKeyNotCached`, `TestSnapshotRead`, `TestResponsesRedacted`,
`TestETag`, `TestInstancesList`, `TestNonFiniteValue`, `TestResumeFirstEvaluation`,
`itest:rule-history-summary` (`TestRuleHistory`), `TestFlapCount`, `itest:delivery-attempt-record`
(`TestNotificationHistory`), `TestAttemptsBounded`, `TestHistoryLoadBounds`,
`TestHistorySummaryLoad` (`internal/alerting/history`); `TestFirstFreeze`,
`TestGroupKeyFirstUseOneConn`, `TestMembershipActual`, `TestOutcomeDurable` (`internal/notify`);
`TestMembershipRouted` (`internal/alerting/dispatch`); `TestLargeLabelsPaging`
(`internal/alerting/history`);
`itest:rule-list-filters` (`TestRuleListState`); the overlay read's `TestEvidence`,
`TestEvidenceCut`, `TestEpisodes`, `TestLaneSpans`, `TestCap`, `TestRuleState` (unit,
`internal/alerting/overlays`), `TestParseOverlayQuery`, `TestOverlaysPermissionDeclared`
(`internal/gateway`), `itest:board-overlays-read` (`TestBoardOverlaysRead`, ≤ 50 ms for 20 rules
of 300 spans), `TestBoardOverlaysLinks` and `TestBoardOverlaysFailClosed`; the Explore read's
`TestMatchRule` (`internal/alerting/overlays`), `TestRefHashes` (`unit:rule-query-hash`,
`internal/alertlinks`), `TestParseExploreQuery` (`internal/gateway`) and
`itest:explore-overlays-read` (`TestExploreOverlaysAcceptance`, `…NoMatch`, `…EveryMatch`,
`…ConditionRef`, `…Filter`, `…FailClosed`, `…Budget`); `itest:retention-drop` (`TestRetentionDrop`),
`TestFollowUpIndexes` (`internal/store`); `itest:history-old-binary` (`TestHistoryOldBinary`,
`make itest-old-binary`). The ack: `TestEffectiveAck`, `TestFlagsFromDB` (`internal/alertcore`),
`TestAckRouteParse`, `TestAckPermissionDeclared` (`internal/gateway`), `TestAckUnack`,
`TestAckRefusals`, `TestAckEpisodeScope`, `TestInstanceDerivedAck`, `itest:ack-during-tick`
(`TestAckDuringTick`), `TestRuleHistoryMTTA` (`internal/alerting/history`), `TestEpisodeTrigger`
(`internal/store`), `TestDeleteIgnoresStaleAck` (`internal/alerting/eval`). The state at a past
time: `TestStateAtRoute`, `TestHistoryPermissionDeclared` (`internal/gateway`); `TestCarryRows`,
`TestRowTimers`, `TestReplayHours` (`internal/alerting/eval`); `itest:alert-replay-at-t`
(`TestAlertReplayAtT`, against `api/fixtures/state-at/expected.json`), `TestStateAtErrorSides`,
`TestStateAtRuleEdit`, `TestStateAtRuleFilter`, `TestStateAtEviction`, `TestStateAtAckEpisode`,
`TestCarryAckSnapshot`, `TestStateAtIncomplete`, `TestStateAtOwnership`, `TestStateAtCapAuthorised`,
`TestStateAtMatchesReference`, `TestStateAtRedacted`, `TestStateAtTenancy` and
`itest:alert-replay-cost` (`TestStateAtCost`) (`internal/alerting/history`); `TestConvergeCarries`,
`TestPruneReplayHours`, `TestMigration30Additive` (`internal/store`); `itest:state-at-old-binary`
(`TestStateAtOldBinary`, `make itest-old-binary`).
