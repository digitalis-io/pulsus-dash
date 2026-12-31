# Silences

**In parts.** The tables, what a silence matches, its schedules, the decisions of the [dispatcher](alert-dispatcher.md#silences), [the API](#the-api) and
[the screens](../client/alerts.md#silences) and [the marks](#what-people-see) of what was muted when are there. The marks in the alert lists and quiet hours follow. How to use them: [in the app](../user/alerting.md#silences) and [over the API](../api/silences.md).

Nobody is told about the alerts that a silence matches while one of its windows lasts. Planned work is a silence that starts later or
repeats. States, history and incidents go on as if there were none.

Design: [ADR-0098](../../designs/adr/0098-silences-are-decided-at-the-deadline.md); T16 §4.8 in
[T16](../../designs/technical/T16-alert-evaluator.md); T11 §4.6 in [T11](../../designs/technical/T11-postgres-schema.md); ALR-077 and ALR-078 in
[07](../../designs/product/07-alerting.md).

| Code | What it does |
|---|---|
| `server/internal/alerting/silences` | the scope (`scope.go`), the schedule (`schedule.go`), the windows (`windows.go`) and a silence as it is sent (`input.go`); no I/O |
| `server/internal/alerting/dispatch/marks.go` | [the marks](#what-people-see) |
| `server/internal/alerting/silenceapi` | the API's service: saves, ends and extensions (`service.go`), what a scope covers (`cover.go`), the list, preview and labels (`read.go`), the JSON (`wire.go`) |
| `server/internal/gateway/silences.go` | the routes |
| `server/internal/alerting/policy/simsilences.go` | the simulator's `silencedBy` |
| `server/internal/store/silences.go`, `silenceapi.go`, `server/queries/silences.sql` | the statements |
| `server/migrations/00053_silences.sql` | the [tables](database.md#schema-migration-53) |

## What a silence matches

`scope` is a JSON object. An alert must satisfy **every part that is given**. In a part any entry will do, but every condition must hold.

| Part | Matches | At most |
|---|---|---|
| `everything: true` | all alerts; no other part beside it | |
| `alerts: [{rule, instance}]` | these alerts: the rule's uid and, as stored, the labels hash in hex. In the API `instance` is [the id of the alert](alert-history-api.md), never the hash | 200 |
| `rules: [uid]` | every alert of these rules, NoData and Error too | 200 |
| `folders: [uid]` | rules in these folders and below; `root` is every rule | 200 |
| `boards: [uid]` | rules linked to a panel of these boards | 200 |
| `conditions: [{label, op, values}]` | `is`, `isNot` or `startsWith` one of the values; case counts | 20, with 100 values each |

- **In doubt an alert is sent.** A label that the alert lacks, or has empty, satisfies no condition, not even `isNot`. So a condition on a
  server's label doesn't cover the rule's own NoData or Error alert, which has no such label.
- **Nothing is read as "all"** but `everything`. A scope without a part, or a part without an entry, is `silence.scope.empty`. A `null` is refused,
  because a part that goes missing makes the silence wider.
- **No label name is built in.** Labels are the alert's [routing labels](alert-routing.md), as they are, never masked ones.
- **Places are read at each decision.** A folder that is gone reads as the root. A board that is deleted or in somebody's Personal area matches nothing.
- **Masked labels.** `CheckMasked` refuses a condition on a label when the [redaction policy](redaction.md) changes its name, a value that an alert
  has now, or a value of the condition (`silence.label.masked`). Otherwise the counts of a preview would tell, letter by letter, what the
  mask hides. Such an alert can be silenced by naming it.
  A mask itself (`redact.HasMask`: `[redacted]`, `[redacted-email]` and so on, of any policy) is refused as a label or a value, whether or not an alert has the label. It was shown in place of a value; `isNot` it
  would cover the alerts that the value leaves out.
- **Several silences on one alert:** the one whose window ends last counts, then the lowest uid (`Covering`).

**A stored silence that can't be read** mutes nothing. `Load` leaves it out, reports it and goes on with the others. This can happen when an
older release reads what a newer one wrote. The gauge `dash_alerting_silences_unreadable` counts them, and the log line `alerting_silence_unreadable` names each version once.

## When it holds

`schedule` has one of three forms.

| Form | Meaning |
|---|---|
| `{minutes}` | from now, for so long |
| `{from, until}` | from one moment until another, in epoch ms; without `from`, from now |
| `{repeat: {…}}` | at local times on days that come back |

| Member of `repeat` | Value |
|---|---|
| `zone` | a name of the time zone database, such as `Europe/London`. The server's own copy is read, never the host's |
| `unit`, `every` | `day`, `week` or `month`, and every how many of them (1 to 366), counted from `firstDay`. A week begins on Monday |
| `weekdays` | with `week`: `mon` to `sun` |
| `monthDay` or `nth` | with `month`: 1 to 31 or `last`; or `{week: 1 to 4 or last, weekday}`. A day that the month lacks is its last |
| `start`, `end`, `endDay` | `HH:MM`, and how many days after the start it ends (0 to 6). With 0 an earlier `end` is on the next day. The whole day is `00:00` to `24:00` |
| `firstDay`, `lastDay` | `YYYY-MM-DD`: the days on which an occurrence may start |

**Windows.** When the schedule is saved it is written out as rows of exact instants, `silence_windows`. A window holds from its start until before its end.
All nodes go by these rows and by the database's clock.

**Clock changes.** A local time that is left out in spring becomes the moment of the change; an occurrence with both ends in that hour has no window. Of a time
that comes twice in autumn, a start is the first and an end the second. If a country changes its rules at short notice, save the schedule again after an
update of the server.

**Limits**

| Limit | Code |
|---|---|
| 30 days without a break, counted on the finished windows. Those less than 15 minutes apart are one. The limit is 722 hours, because clock changes make 30 days of the calendar up to two hours longer: those always fit, and 31 never do. `minutes` can be 43 200 at most. It holds for a change and an extension too, from the first start | `silence.too_long` |
| A start, and the last day of a repeat, at most 366 days ahead | `silence.too_far` |
| An occurrence lasts at most 7 days | `silence.too_long` |
| 400 windows in progress and ahead | `silence.limit` |
| No end; equal times; unknown zone; no window left | `silence.end.missing`, `.times_equal`, `.zone`, `.no_window` |
| Anything else that isn't as above | `silence.schema.invalid` |

## Ending and changing

| | What becomes of the windows |
|---|---|
| End the current window (`EndWindow`) | It ends now and keeps, in `planned_end`, the end it would have had. The later ones stay |
| End the silence (`EndAll`) | The same, and the later ones are gone. It can't be changed any more |
| Extend (`Extend`) | A one-off's end moves; a repeating one is `silence.repeats` |
| Change the reason or the scope | None is touched |
| Change the schedule (`Change`) | One that is over, or was ended by hand, stays. The one in progress keeps its start and gets the end of the new schedule's window that holds now, else it ends now. Those ahead are written anew |

**A window that was ended by hand stays ended.** No change starts a window of that silence before the planned end, and the statements never
rewrite or delete such a row, whatever they are given (`TestEndedStaysEnded`, `TestSilenceStore`). A window less than 15 minutes after the one in progress is
joined to it.

## The lock

A save takes the organisation's advisory lock `pulsus.silences:<org>` alone, a deadline shares it. So a save waits for the deadlines being decided, and
every later one sees it: once a save has answered, no message is decided that it mutes (`TestSilenceSaveRace`). The time that counts is read after the lock (`LockSilences`, `LockSilencesShared`). A save sets a lock timeout
first.

A save that ends, narrows or shortens a silence passes `wake` to `UpdateSilence`: the leader then [looks](alert-dispatcher.md#looks) at the groups that it muted in its next pass.

## The API

Under `/api/dash/v1/alerting`. Shapes, codes and statuses: `api/openapi.yaml`.

| Route | Permission | Least role | What it does |
|---|---|---|---|
| `GET /silences?state=&rule=&limit=&cursor=` | `alert.rule.read` | Viewer | Those that aren't over by the end of their last window, the soonest first, then, when `state` asks for them, the ended ones, the last first |
| `POST /silences` | `alert.silence` | Responder | Makes one; a `uid` of the caller's makes a retry safe (409 `silence.uid.taken`) |
| `POST /silences/preview` | `alert.silence` | Responder | What it would cover, its next five windows, warnings; writes nothing |
| `GET /silences/labels?name=&q=` | `alert.rule.read` | Viewer | Names of labels, or the values of one, from the alerts of now, with counts; at most 200 |
| `GET /silences/{uid}` | `alert.rule.read` | Viewer | One, with its `ETag` |
| `PUT /silences/{uid}` | `alert.silence` | Responder | Changes it; `If-Match` is required, and a stale one is 409 `stale` with `current`, as everywhere in this API |
| `POST /silences/{uid}/end` | `alert.silence` | Responder | `{"which": "window"}` or `"all"`; `If-Match` if you like |
| `POST /silences/{uid}/extend` | `alert.silence` | Responder | `{"minutes": n}` from its end; `If-Match` if you like |

Anybody with the permission may change, extend and end any silence: its author may be asleep. `labels` and `preview` can't be uids.

**What is covered** (`cover.go`) is counted over the rules that the caller may read and all their instances, in one read:

- *Alerts* are instances in Firing, NoData or Error of rules that notify. The dispatcher mutes the same ones: `TestSilencePreviewEqualsDecision` compares both for 60 random scopes. Pending ones are
  counted apart, compared as if they fired.
- *Rules* are those that the scope covers by their uid, their place or the labels that they set themselves, and those with an instance in any state that matches, a normal one too. So a condition on a team's label counts its rules
  though nothing fires.
- *Unsure* rules are in the scope's places and pass the conditions as far as their own labels tell, but a condition asks for a label that they don't set, and they have no instance of a series (at most
  the evaluator's placeholder, `is_placeholder`). Nobody can say what labels their alerts will have. `unsure` has their number and the first 100; the preview and the save both answer it, and
  the preview warns `unsureRules`. One of them *has to be confirmed* only when each condition on a label that it doesn't set is an `isNot` (`Matcher.OnlyExcludes`): that names what isn't covered, and so may cover whatever the rule will
  send. `is` and `startsWith` name what they cover. If they counted too, any silence of one server would be broad once 25 rules had no series, and a rule that loses its series would refuse a save.
- **Rules that the caller may not read** (T16-036) aren't read into the counts at all: not into `covers`, `unsure`, `heldBack`, `onTheirWay`, `muting`, `confirmRules` or the question which labels are masked. Otherwise `startsWith` would
  spell out the labels of their alerts, letter by letter. The preview only warns `otherRules`, by the form of the scope alone: whenever it doesn't name its rules. The silence covers them all the same, and the audit log
  counts them. No built-in role is limited like that.

**Broad** is: `everything`; 25 rules; half of the rules that aren't paused, from 3 on; or 50 alerts now. Unsure rules count when only `isNot` conditions are open for them. Then a save needs `confirmRules` of at least the number of these and the covered ones at the time of the save (the preview's `confirmRules`), else 409 `silence.confirm` with the
counts. A `confirmRules` that is sent holds for a small silence too. A `PUT` asks again when the scope or the schedule changes, not for the reason alone.

**A save** finds out what is covered first, then takes [the lock](#the-lock) for at most 2 s (else 503 `store_unavailable`, nothing written), and counts by the database's time after it. `minutes` is stored as the `from` and `until` that it stands
for; `from` and `until` are stored as sent. `onTheirWay` are the notifications decided and not finished that name a covered alert, those collected in a digest too. They are counted after COMMIT, in a transaction of their own of at most 2 s (0.5 s for a preview): the count unpacks the payload of every waiting job, which
takes seconds in a storm, and neither the save nor a deadline waits for it. When it fails the save stands, `onTheirWay` is `null` and the log says `silence_messages_not_counted`. A preview counts them the same way.

**A scope that is sent back as it was shown stays as it is stored**, also when a rule or board in it is gone or a label has become masked. Only a scope that differs is resolved and checked again. Otherwise somebody could no longer
correct the reason or the time. A scope that differs in any part is refused while a condition in it is masked (`TestSilenceMaskIsNoValue`).

**Ending always works.** `end` and `extend` need neither the secret store nor the redaction policy, and `end` works for a silence that this release can't read. Their answers therefore have no scope. Ending all of one that is over
changes nothing and is 200.

**Waking.** An `end`, and a `PUT` that changes the scope or the schedule, pass `wake`. Whether the change makes the silence smaller isn't asked: a look at a group that is still silenced costs little. A new reason and an extension don't.

**Titles** of what the scope names are in `refs`. `missing` covers deleted, no longer in Shared and not the caller's to read, in one word. Titles, labels and the values of conditions are masked by the redaction policy.

**Audit:** `silence.create`, `.update`, `.extend` and `.end`, with the scope as stored, the schedule, the reason, `until` (the end of the last window) and `covered: {rules, unsure, alerts}` of all rules. For `end` and `extend` that count is taken before the lock
and left out when it takes longer than a second. A silence whose time runs out writes nothing. The log line `silence_changed` has the uid, never the reason.

**Limits:** 500 silences that aren't over (`silence.limit`), a body of 256 KiB, pages of 200. A preview over 50,000 instances of 2,000 rules takes about 0.15 s.

**The routing simulator** answers `silencedBy: [{uid, reason, until}]` for its label set. A silence of rules, folders or boards needs `pulsus_rule_uid` among the labels, one of single alerts all labels of a present alert. A rule that the caller
may not read is as one that doesn't exist.

## What is told

| The alert | What a contact point hears |
|---|---|
| begins and ends in the silence | nothing |
| begins in it and still fires at its end | the alert, as a new one, with its true start |
| was told, and still fires at the end | the alert again (`unmuted`), once; then repeats count from it |
| was told, and ends in the silence | the end, at the group's regular deadline |
| was told, and changes between Firing, NoData and Error in it | nothing; at the end the new state as new and the old one as ended |
| was told, and goes to another group in it, by its state or a new policy | nothing; at the end the new group's contact point hears the alert, and then the old one its end (or its incident closes) |
| of the group, that no silence covers | what it always does |

**On each kind of contact point**, at the end of a silence, an alert that was told before and still fires:

| Kind | Still open there | Closed there by a person |
|---|---|---|
| Webhook, Slack, Teams, email, push | a new firing message, or a place in the digest where the contact point uses one | the same |
| [PagerDuty](pagerduty.md) | a trigger with the same dedup key: the incident is updated | the same key opens a new incident |
| [incident.io](incidentio.md) | a firing event with the same key: the alert goes on | the same key opens a new alert, by its published API; never tried on the real service |
| [Jira](jira.md) | a comment: "Still firing after a silence" | a new ticket; also when it was deleted there |

A repeat after that is as any repeat. An alert that began in the silence and joins a group with an open ticket is a comment there too.

**After a broad silence new alerts go first**, from the decision to the send: see the [dispatcher](alert-dispatcher.md#new-alerts-first) and the [worker](alert-delivery.md#messages-after-a-mute).
The rest follows as fast as the receivers take it. A paging tool limited to 30 messages a minute gets 2,000 groups in over two hours, at half its limit.
What isn't sent within the delivery lifetime (24 h) is told by the group's next repeat.

A message that was decided before the silence still arrives. A silenced alert still inhibits others. The heartbeat, alerts about alerting itself and test messages never
pass the dispatcher's groups, so no silence covers them. At the end of a silence an alert is told within seconds, by the database's clock; when something else moves it
out of a silence (a label, its folder or board), within 5 minutes.

## What people see

`silenced_alerts` says which alert which silence muted, from when to when: one row for each run of an alert in one state, each silence that covers it, and each stretch of time. **No decision reads it.** The alerting
leader keeps it (`markSilenced`): after the ingest of each pass it compares the alerts that run with the silences in effect, by the dispatcher's own matching, and writes what differs. The history of an alert and the lists will read it.

- **When.** When a silence begins, ends or is changed, when an event came, and otherwise every 30 s, for what changes without either: a rule that is deleted or no longer notifies, a folder, a board.
- **The begin** is that of the alert's run, of the window, or of the last change of the silence, whichever was last. An alert that ran before and comes into the scope by a label, its folder or a board is marked from when that was seen. A new
  leader doesn't know what the last one saw: for an alert that came into the scope while nobody led, the mark can begin too early, but never before the window.
- **The end** is that of the run, of the window or of the rule, whichever was first, whenever it is written: by the alert's copy in the dispatcher, or by the history when that is gone. After a change of the scope it is when that was seen.
- A mark goes on through a pause of the rule, an inhibition and an acknowledgement. The mark says how long the silence covered the alert, not when the next message went.
- A run that began and ended between two comparisons has no mark. That happens when nobody leads.
- **A failure delays what people see, never a message.** The marks have transactions of their own, of at most 1,000 rows, and a third of a pass's budget; what there is no time for follows in the next pass. After a failure the organisation waits 10 s, and one that ran out of time then gets the time of a whole pass (`dash_alerting_silence_marks_failed_total`). While no
  leader runs, marks stay open; the next one ends them at the right time.

**How long it is kept.** The daily maintenance (`Prune`, every replica) deletes the marks that ended before the organisation's [alert history](retention.md) begins, then the silences whose last window ended before that and that no mark names, with
their windows. So a repeating silence stays as long as a time of it is ahead, and loses its old marks only; and a silence stays while the history can show an alert that it muted. The audit log keeps who made it.

## Tests

`TestScope…`, `TestLoadUnreadable`, `TestWindows…` and `TestEndedStaysEnded` in the package; `TestSilenceTablesTenancy`, `TestSilenceStore`, `TestSilencesLock`,
`TestRulePlaces`, `TestSilencedAlertNotice`, `TestMigrationKeepsData`, `TestMigration53BesideWriter` and `TestClaimPlanAfter53` against PostgreSQL 15 and 16.
The decisions and the marks are tested in the [dispatcher](alert-dispatcher.md#tests).
The API is tested over the whole gateway in `silenceapi` (`TestSilence…`, `TestSimulatorSilences`), where each answer is also held against `api/openapi.yaml`; the guide's examples run in `TestAPIGuide`.
