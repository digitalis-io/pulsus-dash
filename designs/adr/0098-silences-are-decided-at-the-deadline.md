# ADR-0098: Silences are decided when a message is decided

| | |
|---|---|
| **Status** | Proposed (2026-12-30); built in parts: the tables, what a silence matches and its schedules; then the decisions of the dispatcher (§1 to §3) and new alerts first (§4); then the API (T16 §5.1); then what people see (§11) |
| **Amends** | [ADR-0077](0077-policy-groups-by-receiver-and-label-set.md) §8 (its sentence on silenced alerts as sources), [ADR-0086](0086-messages-of-a-group-are-claimed-in-order.md) (new alerts are claimed first, and pass marked messages of their lane) |
| **Applies** | [ADR-0073](0073-leader-elected-alert-evaluation.md) (the fenced leader), [ADR-0076](0076-notification-episodes-and-lineages.md) (episodes and lineages), [ADR-0012](0012-derived-state-in-postgres.md) |
| **Source** | Epic #12; owner decisions of 30 December 2026 |
| **See** | [07](../product/07-alerting.md) ALR-076, ALR-077, ALR-078; [T16](../technical/T16-alert-evaluator.md) §4.8; [T11](../technical/T11-postgres-schema.md) §4.6 |

## Context

T16 had the evaluator set a flag on an alert that a silence matches, and separate objects for silences, maintenance windows and mute
timings. The dispatcher takes an event with that flag as the end of the alert: receivers would hear that an alert is over which
still fires, and an on-call tool would close its incident. A flag is also late by up to a rule's interval. And people who plan work ask for one
thing: nobody is told about these alerts from then until then.

## Decision

1. **Decided at the deadline.** Whether an alert is muted is decided where its group's message is decided: in the dispatcher's fenced
   transaction, on the database's clock, under a lock that it shares with other deadlines and that a save of a silence takes alone. Once
   a save has answered, no message is decided that it mutes. The evaluator isn't touched: states, history and incidents go on.
2. **Carried, then told again.** An alert that was told and is muted stays carried, as an inhibited one does: no repeat, its incident
   stays open, and its end still goes out. When the mute is over and it still fires, it is told again (`unmuted`), whatever the repeat
   interval. One that began while muted is told then for the first time, with its true start. Every kind of contact point hears it: a ticket, which hears only of news
   otherwise, gets a comment, or a successor when a person closed it. The time of that decision goes with every later message, so the news outlasts a message that was replaced.
3. **No false all-clear.** A told alert isn't reported as over, withdrawn or moved while it still runs, in any state or group, and all its
   running copies are muted or inhibited. When it has moved to another group meanwhile, its old group tells its end only once the new one has told it, and that message no longer waits: behind those of new alerts (§4), for a token or another attempt, or in a rate limit's digest.
   One exception: when the group's contact point became a different one and another alert of the group must be told there, the old incident closes at once, as moved; the
   new contact point hears of the muted alert at the end of the mute.
4. **New alerts first.** Messages that only tell alerts coming out of a mute are marked, decided at a bounded pace and claimed after all others,
   so the end of a broad silence doesn't delay a new page. They use at most half of a worker's slots and of each rate limit, and have a digest of their own. A
   message that also tells a new alert, or another's end, isn't marked.
   **The order within a group** isn't kept here: a receiver never gets news that is older than what it was sent, whatever goes first (ADR-0086 §10). So a new alert's message doesn't wait for a marked one of its
   group; it goes at once, tells what that one tells, and that one is skipped. A digest of marked messages leaves out, when its turn comes, what is old by then. An on-call tool hears only the later of two messages, so one isn't marked while an unmarked one of
   its lane waits.
5. **Two concepts.** A **silence** belongs to alerts and always ends. It is from now, planned, or repeating; planned work is a silence
   and has no object, state or calendar of its own. **Quiet hours** belong to a route of the notification policy and stay until the route is changed.
6. **What a silence matches** has parts: alerts, rules, folders, boards, conditions on labels, or everything. An alert must satisfy every
   part that is given. In doubt it is sent: a label it lacks satisfies no condition, not even *is not*; a scope without a part is refused; a
   stored silence that a release can't read mutes nothing, is reported, and stops no other. No label name has a meaning in the code.
7. **Windows are rows.** A schedule is written out, when it is saved, as exact instants in the database. So every node agrees, and
   "active" is one comparison. A repeat keeps local times in a zone: a time that a clock change leaves out is the moment of the change; of one that comes twice
   a start is the first and an end the second.
8. **An ended window stays ended.** One that a person ends keeps the end it would have had. No later change of that silence starts a window
   before it, and no window that has begun is written again but for its end.
9. **30 days without a break** are the most, on the finished windows, whatever the schedule, the change or the extension. Windows less than 15 minutes
   apart are one. The limit counts 722 hours: a clock change can make 30 days of the calendar two hours longer, and a one-off names no zone
   by which to count them.
10. **A silenced alert is a source** for inhibition as before: a silence stops messages, it doesn't say that the fault is gone. Else
    silencing a node would page all that runs on it.
11. **What people see is apart from what is decided.** Which alert which silence muted from when to when is kept in rows of its own (`silenced_alerts`), which the leader brings up to date beside the decisions, by the same matching. No decision
    reads them, and they have their own transactions: a failure delays a display, never a message. They and the ended silences are kept as long as the organisation's alert history.

## Consequences

- A message that was decided before the silence still arrives. Dropping it could lose an alert.
- Checks of alerting itself, the heartbeat and test sends never pass the groups and can't be silenced.
- During a roll a leader of the release before ignores silences: it sends too much, never too little.
- Windows are up to a year old when a country changes its clocks at short notice. Saving the schedule anew corrects them.
- After a broad silence a backlog can last for hours at a receiver with a low limit. A new page is delayed only where the limit is one message, by one interval, or where a
  worker has one slot, by one send.
- What the order costs: one or two indexed reads more for each send, and a wait of up to a second when another message of the group is being sent. A receiver can hear that an alert ended without having heard that it was told again, or
  that it began in the silence at all.
- The old group's end (§3) waits for the new group's latest message, also when an earlier one told the alert: it can be late with a receiver that is down, never wrong.
- One gap is left in that wait. When a part of the new group's message had become old ([ADR-0086](0086-messages-of-a-group-are-claimed-in-order.md) §10), what is left of it is a new message, due now, that counts as sent like any
  ordinary one until a worker has tried it. If it then has to wait for a token again, the old group's end can arrive before it. The alert is told after that, not lost.
- An alert that begins anew under a leader whose clock is behind the last one's by more than the time since its end counts as going on, so its page may wait with the messages after a silence.
- Such a leader can decide at a time at which, by the events, the alert was in a state that is over by now and of which no group has a copy. The old group's end then waits until the leader's clock is past that state, which is about as long as the clock is behind at most.
- A deadline reads the active silences. With none that is one indexed read. Each pass reads them once more for the marks, and compares all alerts that run when a silence or an alert changed.

## Alternatives considered

| Option | Rejected because |
|---|---|
| Flags set by the evaluator | They end the alert for its receivers, and come late |
| Dropping messages in the delivery worker | The dispatcher has recorded them as told: a dropped one is a lost alert |
| A maintenance window as an object of its own | The same matching, permission and effect under a second name |
| Recurrence rules read at each decision | Every reader needs the same zone database and the same reading of a clock change; a window ended by hand needs a row in any case |
| Keeping the order on the way: lifting marks, moving members between digests | Each form of a message needed its rule, and two reviews found a path that had none; the check at the send (ADR-0086 §10) covers them all |
| Reading a missing label as an empty value | *is not* would then match every alert that has no such label, more than anybody means |
