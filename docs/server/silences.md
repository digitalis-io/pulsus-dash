# Silences

**In parts.** The tables, what a silence matches, its schedules and the decisions of the [dispatcher](alert-dispatcher.md#silences) are there: it holds back the
messages of a stored silence and tells an alert that still fires when it ends. There is no API or screen yet, so nobody can save one.

Nobody is told about the alerts that a silence matches while one of its windows lasts. Planned work is a silence that starts later or
repeats. States, history and incidents go on as if there were none.

Design: [ADR-0098](../../designs/adr/0098-silences-are-decided-at-the-deadline.md); T16 §4.8 in
[T16](../../designs/technical/T16-alert-evaluator.md); T11 §4.6 in [T11](../../designs/technical/T11-postgres-schema.md); ALR-077 and ALR-078 in
[07](../../designs/product/07-alerting.md).

| Code | What it does |
|---|---|
| `server/internal/alerting/silences` | the scope (`scope.go`), the schedule (`schedule.go`) and the windows (`windows.go`); no I/O |
| `server/internal/store/silences.go`, `server/queries/silences.sql` | the statements |
| `server/migrations/00053_silences.sql` | the [tables](database.md#schema-migration-53) |

## What a silence matches

`scope` is a JSON object. An alert must satisfy **every part that is given**. In a part any entry will do, but every condition must hold.

| Part | Matches | At most |
|---|---|---|
| `everything: true` | all alerts; no other part beside it | |
| `alerts: [{rule, instance}]` | these alerts: the rule's uid and the labels hash in hex | 200 |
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

## Tests

`TestScope…`, `TestLoadUnreadable`, `TestWindows…` and `TestEndedStaysEnded` in the package; `TestSilenceTablesTenancy`, `TestSilenceStore`, `TestSilencesLock`,
`TestRulePlaces`, `TestSilencedAlertNotice`, `TestMigrationKeepsData`, `TestMigration53BesideWriter` and `TestClaimPlanAfter53` against PostgreSQL 15 and 16.
The decisions are tested in the [dispatcher](alert-dispatcher.md#tests).
