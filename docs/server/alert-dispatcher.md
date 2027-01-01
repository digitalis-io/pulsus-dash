# Alert dispatcher

The dispatcher (`internal/alerting/dispatch`, #601) turns the evaluator's outbox into
notifications. It runs on the alerting leader after the evaluator in every pass, writes only in
fenced, organisation-bound transactions, and hands each notification to the
[delivery engine](alert-delivery.md) as `delivery_jobs` rows in the same transaction that
records it in `nflog`. An organisation that never saved a
[notification policy](alert-routing.md) (version 0) has the **interim route**: the default
contact point and one aggregation group per rule. Once it saves one, the dispatcher switches to it
at a boundary it assigns and routes by it ([Routing](#routing)).

This page is item 6b of the [alerting reading order](alerting.md#reading-order). The operator's
view is [Operating alerting](../operations/alerting.md); the user's is
[Alerting](../user/alerting.md#when-a-notification-is-sent).

Design: [ADR-0076](../../designs/adr/0076-notification-episodes-and-lineages.md) (episodes,
deadlines, lineages, triggers),
[ADR-0077](../../designs/adr/0077-policy-groups-by-receiver-and-label-set.md) (routed groups, the
cutover, merged timings, per-rule notify, catch-up),
[ADR-0073](../../designs/adr/0073-leader-elected-alert-evaluation.md) §3 to §5 (the leader, the
outbox, the keys), [T16](../../designs/technical/T16-alert-evaluator.md) §4.8 (T16-013,
T16-029, T16-040) and §4.9 (T16-015: rate limits and digests, #633),
[T11](../../designs/technical/T11-postgres-schema.md) §4.6 and §4.11.

## The pass

The leader's pass is `leader.Sequence(evaluator, dispatcher)`: the evaluator runs first, then the
dispatcher. A fenced or ended term (`core.ErrFenced`, `leader.ErrNotLeader`) stops the sequence; a
pass that made no progress (`leader.ErrNoProgress`, the evaluator still loading) still lets the
dispatcher run and is reported after it.

One dispatcher pass has a budget of 1.5 s:

1. **Organisations.** `alerting_org_ids()`, cached 10 s. Each pass starts one organisation further
   along the list, so no organisation is always first.
2. **Ingest**, at most a third of the budget: per organisation one fenced transaction that folds
   at most 1,000 outbox events (below). Each transaction is bounded by what is left of that
   third; a batch that misses it is rolled back (`alerting_dispatch_failed stage=ingest`) and the
   organisation's next batch is halved (down to one event), a quick one doubles it back.
   Then the [marks of silenced alerts](silences.md#what-people-see) are brought up to date, in at most another third. No message depends on them.
3. **Flush**, the rest of the budget and never less than two thirds of it, so a slow backlog
   cannot starve due groups: round-robin over the organisations, at most 20 due groups per
   organisation and round, one fenced transaction per deadline, the budget checked before each.
   A group whose next deadline is still past after a flush is flushed again at that deadline, up
   to 10 deadlines per group per pass, each judged at its own time. A group whose flush failed
   (a timeout, a Postgres error) is marked stalled in memory and kept out of the healthy rounds.
   Each organisation's flush phase starts with a leading turn: exactly one flush (one deadline,
   no catch-up) of one stalled group, the next in turn (group-hash order from a per-organisation
   cursor, moved only when an eligible attempt starts). With an unchanged stalled set, every
   stalled group gets a turn within as many passes as there are stalled groups, however busy the
   healthy groups are. The attempt runs under the normal fenced deadline when no healthy group is
   due, and on every third consecutive leading attempt of the group (a counter cleared when a flush
   of it commits); otherwise it is capped at half of what is left of the flush budget, so a group
   that keeps timing out never takes more than half and healthy groups keep progressing. After its
   turn the group sits out the pass's healthy rounds; its catch-up runs in the healthy path of
   later passes. A group the cap cut short may take the trailing retry, which runs under the normal
   deadline when no healthy group is left and budget remains. A stalled group keeps its deadline
   until a flush of it commits.
   After the first round, and however many deadlines are left, come the [looks](#looks) at groups with a
   silenced alert.
4. **Progress stamp** (#577): each organisation whose flush pass completed (no healthy due group
   left, no flush, due read or read of the looks failed in the pass, and no look over 5 minutes late) gets `dispatch_state.flush_progress_at = now()`
   with the term's token, in its own fenced transaction, at most every 10 s. The term's first
   ingest transaction per organisation also writes `flush_stamp_capable = true` with the token. The
   [pipeline watchdog](alert-watchdog.md#detection) pages `dispatch_stalled` when a capable stamp of
   the current leader's term is older than 120 s while the outbox is healthy; a flush that keeps
   failing therefore pages even when ingestion drains. A stamp failure counts `stage=stamp`.
5. **Gauges**, every 15 s: the pending events, the oldest one's age and the groups.

Nothing else is kept in memory: a new leader resumes from Postgres. A failed step is counted
(`dash_alerting_dispatch_failed_total{stage}`), logged (`alerting_dispatch_failed` with `stage`
and `org`, never labels, URLs or bodies) and retried in the next pass.

## Ingest: events into episodes

An **episode** (`notify_alerts`) is one active run of a fingerprint (rule id ‖ `labels_hash`) in
one state: `firing`, `nodata` or `error`. Episodes are never overwritten, only ended, so a
deadline that falls during an episode can always be decided later, after a takeover too.

An event is **active in state s** when it moves the instance to s ∈ {`firing`, `nodata`, `error`}. The
event's flags aren't read: a [silence](#silences) is decided with the message and never ends an alert. Each event is folded into its fingerprint's
episodes in id order (`Fold`):

| The fingerprint's latest episode | The event | Result |
|---|---|---|
| none, or ended | inactive | unchanged; an ended episode keeps its end |
| none, or ended | active in s | a new episode `(t, s)`; older episodes are untouched |
| open in s | active in s | the labels are updated; start and state are kept |
| open in s | active in s′ ≠ s | the episode ends at t; a new one `(t, s′)` starts |
| open | inactive | the episode ends at t |
| open | a move to `paused` | held: the episode stays open (#616); only its event id moves |
| none, or ended | a move to `paused` | unchanged |
| open | inactive, `unseen: firing` | the episode ends at t, and every episode of the fingerprint gets the mark `unseen = open` |
| open | inactive, `unseen: nodata` | the episode is taken out, in every group, with those of other states that it followed without a gap |
| marked `open` or `back` | normal or resolved, without `unseen` | the mark is `fine` |
| marked `open` | active in firing | the mark is `back`; then as with an ended one |
| any | its id is not newer than the latest episode's event | ignored (a replay) |

**An end that nobody saw (T16-003).** An alert that fired and whose data stopped ends here after an hour, and nobody knows whether it is over. So nobody is told that it is, and no incident
of PagerDuty or incident.io and no Jira ticket is closed for it. `notify_alerts.unseen` keeps that on its copies, in Postgres, so it outlasts a restart and a change of leader:

| `unseen` | The alert | At a deadline, for a copy that was told |
|---|---|---|
| `open` | nobody saw it since | kept as sent, like a muted one (`Carried`, and `Left`): the group and its lineage stay, `all_resolved` waits, an ordered integration gets no resolve. An Error or NoData of it that runs here is told in its place |
| `back` | it fires again | told as firing (`new_alerts`), in the same lineage and so in the same incident or ticket, and not as resolved. If it runs in no episode here, its end is told: another group has it |
| `fine` | a check found it fine, or its rule was deleted | resolved, as of the deadline |

- **Where it fires again** is decided as at a policy switch: it keeps the groups where it was told whose receiver the policy still gives it (`Place`), also when it would be grouped otherwise now.
  At a node that groups by incident its new incident takes over the group of the old one.
- **7 days** after its end (`UnseenHoldMs`; the evaluator keeps the instance as long), a group that has nothing but such alerts is deleted, and its lineage closed with a `reset` row that resolves nothing (`resetLeft`).
  While another alert of the group runs, all stay.
- **Another contact point.** A lineage with such an alert isn't retired while nothing else is active. When something is, it is closed at the old contact point without a resolve. An edited one goes on as with
  muted alerts: its new lineage takes them over.
- A rule that stops notifying, or is deleted, closes what it has open, as it does for an alert that fires.
- Its inhibition source closes with the episode, and the [marks](#silences) of a silence end with the run.

A **NoData** whose rule no longer tells of missing data ends without a message, too. Its copies are deleted in the ingest's transaction, with its whole unbroken run, since the alert went on from there. A
latest member without a copy is withdrawn: in no set of the window, so the group goes on with its other alerts, and one that is left empty closes its lineage with a `reset` row (reason
`emptied`), which closes a PagerDuty or incident.io incident and a Jira ticket; every other kind gets nothing.

`TestNobodyHearsAnUnseenEnd` checks this with random runs against a model of what each receiver must have been told; `DASH_GONE_RUNS` and `DASH_GONE_FIRST` set how many, and the first seed.

**Human events (#640).** An ack or unack writes a `flag` event from the API replica that took it
(fencing NULL, visible at once; [Acknowledging](alert-history-api.md#acknowledging)), its body the
evaluator's v1 body plus `actor` and `ack`. `parseEvent` reports a body with `actor` as no
fingerprint event: the ingest consumes it with its batch and never folds it. It is
decision-neutral: an episode's activeness is its state, which an ack never changes. So an ack event that commits after a deadline whose cutoff is past its
id changes no decision (`TestAckEventNotFolded`), a pending cut consumes it as usual, and the
cutoff and the cutover are unchanged (T16 §4.8). A dispatcher of the previous release (schema 22)
folds it as an active event with the open episode's state, flags and labels: only the episode's
event id moves (`TestFoldHumanEventOld`).

t is the event's tick. Every event read is consumed (`consumed_at`), `heartbeat` and `meta`
events and bodies this release cannot read too.

**The heartbeat's schedule (#645).** Before the batch is consumed, the newest `heartbeat` event of
the batch becomes the organisation's send schedule: `heartbeat_state` locked `FOR UPDATE`, the
heartbeat contact point `FOR SHARE`, the Postgres clock read after both, then targets `P = 60 s − W`
apart up to the tick + 65 s, enqueued as parked jobs by `EnqueueHeartbeatJobs` only while the
statement's own clock is within 40 s of the tick. No group, episode or nflog row is written, and no
policy applies ([heartbeat](alert-heartbeat.md#the-schedule-step)). Its budget follows
`Options.DeliveryPoll` (`alerting.delivery.poll`). Metric:
`dash_alerting_heartbeat_enqueued_total{outcome}`.

**The first deadline.** A group that gains an episode is created with `next_flush_at =
max(visible + GroupWait, enabled_at)`, where `visible` is the event's `visible_at` (or
`created_at` when no stamp reached it) and `enabled_at` is the time of the organisation's first
ingest (`dispatch_state`). An existing group keeps its deadline: a new alert joins at the next
one. Each episode keeps its opening event's visibility as `origin`.

**The `GroupWait` contract.** The evaluator stamps its new events
`visible_at = clock_timestamp()` as the last statement of the tick transaction, just before
COMMIT. `GroupWait` runs from that stamp. Work in the transaction before the stamp never shortens
it; a stall between the stamp and COMMIT shortens the wait by the stall. A schema-12 leader
during a rolling upgrade writes no stamp: its events read `created_at`, the transaction's start.

**First enablement.** `enabled_at` clamps only events older than it: on the very first ingest of
an organisation, the outbox backlog of ended episodes is never paged, and what is still firing is
paged once at `enabled_at`. Turning delivery off and on again (`alerting.delivery.enabled`) is not
a first enablement: the backlog is replayed with its original deadlines.

## Flush: one deadline

A due group's deadline W is decided as of W in one fenced transaction, in this order:

1. Lock the group; stop if it is gone or not due.
2. **Hold** a deadline inside a pause span of the rule: nothing below runs
   ([paused rules](#paused-rules)).
3. **Cutoff.** The first try of a deadline records the rule's newest pending event id
   (`cutoff_event_id`). While an event of the rule at or below it is unconsumed, the deadline is
   deferred (`dash_alerting_dispatch_deferred_total`); newer events never hold it. A rule that
   keeps adding events still flushes.
4. Read the episodes, then the **snapshot**: the route revision, the default contact point and
   the rule's head (`notify`, `notify_revision`, `paused`, title, severity, annotations,
   `deleted_at`) in one statement, so one snapshot. A rule switched to `notify: false` and a default switched
   afterwards are seen together or not at all, never as "notifying, to the new default". A
   deleted rule's open episodes end at `max(starts_at, deleted_at)`.
5. **Retire** the lineage of the receiver recorded on the group when the receiver, the route
   revision or the rule's `notify_revision` changed, or the rule does not notify: write a `reset`
   row (no firing, no jobs) and close the lineage at W. It waits, or the lineage goes on, while nothing has to be told
   ([the retirement of a lineage](#the-retirement-of-a-lineage)).
6. Record the new receiver and revisions on the group. A rule with `notify: false` sends nothing
   and counts nothing (T16-029). With no default contact point, a deadline at which the group has
   something active (it would have sent) counts `skipped{no_receiver}`, once per such deadline, so
   a rule firing across two deadlines counts twice (logged `alerting_dispatch_no_receiver` at most
   hourly per organisation).
7. **Decide** from the open lineage's latest row (below), with the [silences](#silences) read now. A sending decision writes an `nflog`
   row and enqueues one job per enabled integration. With every integration disabled, a firing
   decision is `skipped{no_integration}` and writes nothing; an `all_resolved` is still recorded
   (no jobs).
8. **Cleanup.** Episodes that ended by W are deleted, except the identities the open lineage's
   latest row still holds as firing or carried. A group with nothing active at W and nothing retained closes
   its open lineage (a `reset` row, closed at W) and is deleted; if episodes that start after W
   remain, a new group is created for them with `next_flush_at = max(min(origin) + GroupWait,
   enabled_at)`. Otherwise the next deadline is W + GroupInterval, never clamped to now; after a
   [look](#looks) it is the regular deadline that was there before.

### The window and the decision

A fingerprint's episode is active at W when `starts_at ≤ W < ends_at` (or open). A **member** is
a sent identity `(key, state, starts_at)`: a state change or a re-fire is a new identity.

| Set | Definition |
|---|---|
| Active | the episodes active at W |
| New | Active minus the latest row's firing members |
| Resolved | the episodes of the latest row's firing members that are not active at W, each with its actual end |

The first matching row decides:

| # | Condition | Sends | Reason | Status |
|---|---|---|---|---|
| 1 | no latest row, nothing active | no | | |
| 2 | no latest row, something active | yes | `first` | firing |
| 3 | New is not empty | yes | `new_alerts` | firing |
| 4 | nothing active, the latest row had firing members | yes (jobs only with `sendResolved`) | `all_resolved` | resolved |
| 5 | Resolved is not empty and `sendResolved` | yes | `some_resolved` | firing |
| 6 | something active and W − the latest row's `sent_at` ≥ RepeatInterval | yes | `repeat` | firing |
| 7 | otherwise | no | | |

The code is that of the [routed flush](#the-routed-flush) with one rule at its current revision; with no silence it decides
exactly as this table (`TestInterimDecidesAsBefore`). A silenced alert is left out of Active and counts as Carried there.

An episode born and ended between two deadlines is in neither set and is never sent. With
`sendResolved: false` (row 4) the `all_resolved` row is written with no jobs, so the lineage still
knows nothing is firing.

### Paused rules

A rule paused through the [rules API](alert-rules-api.md) (#616) sends nothing until it is resumed:

- **Episodes are held.** The evaluator's move to `paused` neither ends nor opens an episode: an
  open episode stays open across the pause, so a resume into the same state is the same identity
  (`New` stays empty) and is not sent again. A resume into another state, Pending (a rule with a
  `for`) or Normal folds as any event: the episode ends at the resume tick.
- **Pause spans.** Every pause of a rule is a row of `rule_pause_spans`: `paused_at`, written by
  the pause route; `resumed_at`, written by the resume route on the open span (both in the route's
  transaction, under its `FOR UPDATE` on the rule); and `settled_at`, written by the evaluator in
  the tick transaction of the first tick that read the rule after `resumed_at`, ran unpaused and left no instance
  Paused or awaiting damping confirmation (an instance whose last notified state, flags or data
  differ from its current ones). So a damped resume settles only when its confirmation commits,
  and a pause tick that wrote history only, with no outbox record, is held all the same. `settled_at` is the
  tick's time, or a microsecond after `resumed_at` for a tick that was due before the resume.
- **Deadlines are held.** Before the cutoff is taken, one statement (`RulePauseSpans`) reads the
  rule's spans that are open, unsettled or settled after W, with the rule's `deleted_at`. A
  deadline W decides nothing while the rule has an open span (it is paused now: every deadline,
  also an overdue one from before the pause, so a receiver change made during the pause is not
  acted on), and when a span has `paused_at ≤ W` and is unsettled or `W < settled_at`: no row, no job, no `repeat`, no
  `skipped`, no retirement and no cleanup, for every span, so a catch-up across several pauses
  never sends from any of them. The group keeps its episodes and its recorded receiver, route
  revision and notify revision; its next deadline is W + GroupInterval (or the regular one that a look left), with no
  cutoff. A look that is due is put off by 5 minutes.
- **The route snapshot agrees.** The hold is the OR of the span read and the pause flag of the
  route snapshot used for reconciliation: a pause (and a receiver switch) committed between the two
  reads is held all the same, so the recorded lineage is never retired for a paused rule.
- **Folded before decided.** The spans are read before the cutoff, so once a deadline passes them
  the settling tick has committed and the cutoff covers its events: they are folded first.
- **A deleted rule.** The delete ends the rule's unsettled spans in its transaction
  (`resumed_at`, if unset, and `settled_at` become `deleted_at`). Deadlines before the deletion
  that a span covers stay held; no deadline at or after `deleted_at` is held, and `closeDeleted`
  ends the episodes at `deleted_at`, Paused instances or not. A span left open by an older binary's
  delete ends at `deleted_at` the same way.
- **Retention.** The daily retention run deletes spans settled (or ended by the rule's deletion)
  more than 2 × RepeatInterval ago that no deadline can still reach: no group of the rule, and no
  routed group holding a copy of it, is due (or has a deferred `cutoff_deadline`) before the span's
  end, and no unconsumed outbox event of the rule became visible before it (its
  folding could create a group whose first deadline falls inside the span).
- **The first eligible deadline reconciles.** A receiver, route or notify change made during the
  pause retires the old lineage then (a `reset` row), and the new default gets a `first`. An
  episode that ended before or during the pause is sent as resolved then.
- A paused rule that is deleted ends its episodes at `deleted_at` as any deleted rule.

Jobs enqueued before the pause are held by the delivery worker (in a routed group, for the rules listed in the payload's
`pauseCheckRules`: those eligible at the decision, so a held member kept firing never holds back
another rule's resolution), which checks the rule's flag before
marking each attempt ([alert delivery](alert-delivery.md#one-job)).

So pausing a firing rule sends no resolution; the receiver hears of the alert again only when it
resolves or changes after the resume. A pause and resume between two evaluations is invisible to
the receiver.

### The timings

At version 0, `dispatch.DefaultTiming`: GroupWait 10 s, GroupInterval 5 min, RepeatInterval 4 h
(T16 §4.8). A routed organisation takes its policy's ([Routing](#routing)).

## Routing

From an organisation's first saved [policy](alert-routing.md) on, every one of its groups is
decided by the rules below (#575, ADR-0077); at version 0 the rules above apply unchanged.

**Groups and copies.** A routed group is a (receiver reference, group labels) pair: key
`r1|<ref>|{labels}`, `rule_id` NULL, `receiver_ref` the contact point uid or `@default`,
`group_labels` its labels. An episode has one **copy** (`notify_alerts` row) in each group it is
placed in, with `route_ids`: every route of the routed version that places it there (one alert
matching two `continue` siblings of one receiver and labels is one copy with both ids). Every copy
of an episode carries its content; a fold updates them all. The interim route's groups that an
organisation had at its first save stay as they are (`route_ids` NULL, reference `@default`).

**Placement** happens only when an episode opens and at a switch (`FoldPlaced`, `Place`):

| Event | Placement |
|---|---|
| An episode opens | it joins every match of `Route(routed version, routing labels)`, one copy per group; a label change or a same-tick restate inside the open episode moves nothing |
| A new group | created with `next_flush_at = max(visible + the shortest wait of its routes, enabled_at)` and `decided = false`; while undecided, each new copy lowers its deadline to that copy's value; a decided group keeps its deadline |
| The switch | per receiver reference of the new version's matches: a copy in a group of that reference is kept (its `route_ids` recomputed); otherwise copies are added in the matched groups (deadline from `max(origin, B) + wait`); copies in groups of references no longer routed to are deleted (withdrawn) |

### The cutover

The policy save writes only the version; the leader applies it (§4.1):

1. In each organisation's own ingest turn (inside its ingest transaction, so within the pass's
   ingest share; an organisation without a policy costs one indexed read), an organisation whose
   head is ahead of `dispatch_state.policy_version` gets a cut, in the term's memory: B = the
   leader's clock, E_B = its newest outbox event id. A cut found switched (by this term or
   another) is ended.
2. Until the switch, its ingest folds only events up to E_B, and its flushes take only deadlines
   before B, with cutoffs at most E_B (the routed version still applies).
3. After the flush phase, the **switch** is one fenced transaction: it locks `dispatch_state` and
   every group (hash order), re-checks that no event up to E_B is pending and no deadline before
   B is left, then (a0) ends a deleted rule's open copies at `max(start, deleted_at)` keeping
   their placement, (a) places every open episode (in alert-key order) under the new version,
   (b) clears every cutoff, and (d) sets `policy_version` and `switched_at = B`.
4. **Stall.** When a deadline before B is left at the end of the pass (a group failed or was not
   reached), or the switch transaction itself fails (its commit may even have landed), the cut is
   dropped (`dash_alerting_policy_cutover_deferred_total`) and the organisation's normal pass runs
   at once under its durable routed version, with no E_B or B limit; the next pass reads the head
   and the routed version afresh and assigns a fresh B. With only events up to E_B pending, the cut
   is kept for the next pass.

A crash rolls the switch back and a new term assigns its own B; a committed switch is seen by the
next term (`policy_version` = P).

### The chunked cut

Over 2 000 open alert keys one switch transaction would lock too much for too long, so the switch
is a **durable cut** in fenced chunks (#635 §4.4, D8, `bench:policy-cutover`):

| Phase | What happens |
|---|---|
| Choose | Step 3's checks, under the locks; with at most 2 000 open keys the switch is the single transaction above. Otherwise `StartCut` records `dispatch_state.cut_target = P`, `cut_b = B`, `cut_eb = E_B` and the transaction commits. |
| Plan | The whole switch is computed from **one repeatable-read snapshot**: placement under P with the rule heads then, the incident resolution (each incident's route at a reference, or a member's rule fallback group, decided once and reused for every later placement in the plan), the grouper gate, and each added group's first deadline (`max(origin, B) + wait`). It is written to `cut_plan` in fenced batches of 5 000 rows; the last batch sets `cut_planned`. |
| Chunk k | A fenced transaction holding `dispatch_state` `FOR UPDATE`, whose stored cut must be this one and planned: it applies the plan rows of the next 2 000 alert keys after `cut_cursor` (ended copies end, kept ones take P's route ids, added ones join their planned groups, dropped ones are withdrawn), writes the planned `incident_routes` and `incident_route_fallbacks` and the rule routes, then `AdvanceCut` moves the cursor. Nothing is recomputed: a grouper advance or a rule edit after the plan changes nothing. |
| Last chunk | (b) clears the cutoffs, (d) `SwitchPolicy(P, B)`, `EndCut`; the plan is deleted. |
| During | The organisation is **frozen**: no ingest (its events wait) except its heartbeat ticks, which are still routed and consumed (ADR-0079); no flush, refused durably: each flush first reads `cut_target` `FOR SHARE` and decides nothing while it is set, whatever the leader holds in memory; no progress stamp, so `dispatch_stalled` fires for a stuck cut. Its target stays P (a newer head is applied by the next cut). |
| Failover | A failed step rolls back; the cut row stays. The next pass (or the next leader) reads it in the organisation's ingest turn: before `cut_planned` it deletes the partial plan and plans again; after it, it resumes at the cursor. |

The result is the atomic switch's taken at the plan's snapshot (`TestChunkedSwitch`,
`TestChunkedSwitchRuleEdits`, `TestChunkedSwitchGrouperAdvance`,
`TestChunkedSwitchIncidentFallback`, `TestCutFreezeDurable`, `TestStuckCutWatchdogHeartbeat`). A
pass runs chunks until the cut completes or ten pass budgets are spent. The previous release's
dispatcher (marked `'2'`) is refused for an organisation in a cut (P0001), so it never routes it by
the old version mid-cut.

### The routed flush

A due group of a routed organisation (a routed group or a retained legacy one) is decided once,
in one fenced transaction:

1. **Catch-up.** W* is the latest `next_flush_at + k·GroupInterval` at or before now, and before B
   while a cut is pending; skipped deadlines are subsumed and repeats coalesce. The same W* drives
   the hold, the decision and the next deadline (W* + GroupInterval).
2. **Contributing rules** are the rules of the group's copies and of the latest row's members.
   **Held** are those with a pause span holding W* (`RulePauseHolds`, #616); when every rule with a
   copy in the group is held, nothing is decided and the cutoff is cleared. A group with no copies
   left (its members withdrawn) is never held, whatever rules its latest row names: it goes to
   cleanup.
3. **Cutoff.** A routed group's is organisation-wide (its newest pending event; a legacy group's:
   its rule's, unless the routed version has inhibition rules: then a legacy group's is
   organisation-wide too, so every source event up to W* is folded first, #635), at most E_B during a cut, stored with `cutoff_holds` and with the deadline it was
   taken for (`cutoff_deadline`), and re-taken when the held rules change; while an event up to it
   is pending, the deadline is deferred. A deferred deadline is decided first, by this leader or the
   next, before the catch-up computes a later one.
4. **`RoutedSnapshot`**, one statement: the reference's contact point (the live default for
   `@default`, else the live contact point of that uid) with its `receiver_revision`, the
   organisation's route revision, and the rules' heads. A rule the snapshot shows paused is held
   too. A deleted rule's open copies end at `max(start, deleted_at)` (a rule gone at W*) and stay
   eligible.
5. **Retire** the recorded receiver's lineage when the contact point changed, or its revision:
   `@default` compares `notify_route_state.revision`, an explicit uid its own `receiver_revision`
   (bumped by `pulsus_receiver_revision` on a change of `deleted_at` or the integrations'
   `(uid, disabled)`, not of `is_default`). So switching the default away retires only `@default`
   groups, and toggling an integration only the explicit groups that name it. It may wait
   ([the retirement of a lineage](#the-retirement-of-a-lineage)).
6. **Per-rule notify.** Each nflog member records its rule's `notify_revision` as `n`; a latest
   member whose rule's revision differs (a legacy member without `n` reads the group's
   `notify_revision`) is **fresh**: neither kept nor resolved. No lineage is retired for notify.
7. **Timings.** The shortest GroupInterval and RepeatInterval over every route in every present
   copy's `route_ids` (a NULL or unknown route counts as the root).
8. **Window.** Eligible are the copies of notifying, non-held rules. An eligible copy running at W*
   that is muted, by an [inhibition](#inhibition) at W* or by a [silence](#silences) now, is never Active, H or fresh. Active: the other
   eligible copies running at W*. **Unmuted**: the Active latest members whose copy is still marked as silenced. **Carried**: the
   latest members (firing or carried, held ones
   too) whose alert (rule and labels) runs at W*, muted. The member itself may have ended (Firing became NoData or
   Error) or left the group: `inhibit_sources` names the alert's running episode, in whatever group. A Carried member
   keeps the group. **H**: the latest members of held, still-notifying rules
   whose copy is still in the group, not muted, and whose `n` is the rule's revision. Resolved:
   the eligible, non-fresh latest members (firing or carried) that ended and aren't Carried; when the alert is over,
   with the end of its last episode in the group. A latest member whose copy left the group (**withdrawn**) is Carried
   or in none of them. An alert whose end waits until it is told in another group ([moves](#a-silenced-alert-that-moves)) is Carried too.
9. **Decide** (first match), then the row's firing set is Active ∪ H; cleanup as above, where
   without a new row only the latest members whose rule still notifies at the revision they were
   sent with are retained (a disabled or stale identity never keeps a group, or its contact
   point, in use) (a group
   recreated for episodes that start after W* gets, as its first deadline, the earliest of each
   such copy's origin + its own routes' shortest wait, then the enablement floor); `decided` is
   set.

| # | Condition | Reason, status |
|---|---|---|
| 1 | no latest row (or one with no firing and no carried member), nothing eligible active | none |
| 2 | no latest row (or one with no firing and no carried member), or an active member is fresh | `first`, firing, in the open lineage (resolved members ride along) |
| 3 | an active member is not in the latest firing or carried set | `new_alerts`, firing |
| 4 | Unmuted not empty | `unmuted`, firing, whatever the repeat interval |
| 5 | nothing active, H and Carried empty, Resolved not empty | `all_resolved`, resolved (jobs only with `sendResolved`) |
| 6 | Resolved not empty and `sendResolved` | `some_resolved`, firing (H stays firing: a partial resolve); resolved when nothing is firing (only carried members are left) |
| 7 | something active and W* − the latest `sent_at` ≥ RepeatInterval | `repeat`, firing |
| 8 | otherwise | none; cleanup resets a group with nothing active and nothing retained (a withdrawn group ends with a `reset` row, no resolved) |

A row stores its carried members in `nflog.carried` (`[]` when none); they are retained by the
cleanup as the firing ones are.

### The retirement of a lineage

A retirement resolves the incident of the lineage, so it must not come while a told alert is still bad and nobody else would hear of it
(`retire`). It is decided with the window of the lineage's latest row:

| Something is Active | The contact point | The lineage |
|---|---|---|
| yes | another one, or none | is retired. The new contact point hears of a muted alert when that is no longer muted |
| yes | the same one, edited | is retired. The new one starts with the Carried members, so its incident lasts until they end, and with those that have ended, whose end its `first` message tells |
| no | the same one, edited | goes on with the integrations as they are now until something has to be told, if it has a Carried or a Resolved member. So chat, email and webhooks hear the end too; an integration that the edit added hears it as well |
| no | another one, or none | waits while it has a Carried member: the group keeps its recorded receiver. Else it is retired |

A rule that is deleted, no longer notifies or changed its notify revision has no Carried member: its lineage closes at once.

### Silences

Whether a [silence](silences.md) covers an alert is asked when its group is decided, on both routes ([ADR-0098](../../designs/adr/0098-silences-are-decided-at-the-deadline.md),
`mute.go`):

1. After the locks of the group, the lineages and the inhibition's rules, the deadline takes the organisation's lock of the silences, which a save takes
   alone, and reads `clock_timestamp()` and the silences with a window at that time. So a save waits for a deadline that has read them, and once it has answered
   every decision goes by it. The leader's clock doesn't count, and nor does W: an overdue deadline from before the silence is decided by the silences now.
2. An alert's labels are its routing labels with the head of its rule. Folders and boards are read only when a silence names some. A silence that can't be read
   mutes nothing: it is logged once per version (`alerting_silence_unreadable`) and counted, and the others work. A silence that was read is kept in memory by its version.
3. A covered alert is muted as an inhibited one is: not Active, and Carried when it was told. It is not told as ended, withdrawn or moved while it runs in any state or
   group and is muted there. `SourcesOf` names the episode that runs at W* in another group.
4. **The mark.** `notify_alerts.muted_by` is `silence:<id>`; with it one decision row per alert and mute (attempt 0, `silenced`, reason `silence <uid>`). A copy that
   opens where the alert's last one ended inherits it. The mark stays through a pause, an inhibition, a failover or a contact point without an integration, until a row is
   written with the copy among its Active alerts: then it goes and `unmuted_at` is the transaction's time.
5. A copy that is Active, was told and still has its mark is told again: `unmuted`, once.
6. While an alert is marked, the cleanup keeps the ended copies that lead back to the start of its run (`runCopies`, at most 50 changes of the state). So the message
   that tells it carries `runStart`, and an alert that went from Firing to NoData and back in the silence isn't told as new.

### A silenced alert that moves

An alert that a silence holds back can come to another group: it changes its state and has a route by state, or a new policy places it elsewhere. That group can have its
regular deadline hours later. **The old group tells its end only after the new one has told the alert.** Else a contact point would hear that an alert is over which is
still bad, and nobody that it is.

- **The end waits** (`await` in `mute.go`). At each decision and look, a told alert that was held back here (its copy has a mark, or was withdrawn while something was
  muted here), runs only in other groups and isn't muted any more, is asked for there: `CopiesElsewhere` are its running copies, and whether the latest row of their group's open
  lineage has them. While one is untold, the alert stays Carried here: its group, its lineage and its incident stay. This is asked of the rows themselves each time, so it holds
  whatever came first, the move, the silence or a deadline, and whoever leads.
- **Told means sent.** The new group's message can wait its turn behind those of [new alerts](#new-alerts-first), and the old group's end never does. So the end waits too as long as the new group's latest message to one
  of its integrations isn't sent, in whatever form it waits (`waiting_since` in `CopiesElsewhere`): marked `after_mute`; put off or tried by the worker (a job with a `last_error`: no token, a paused rule, a retry), it, an earlier one of its lane, or its own part;
  in a digest that a rate limit made, open or on its way, before and after its body was stored, or in that digest's short form. An ordinary message that is due now counts as sent, as it does everywhere: it is queued before the end. So does one in an email
  integration's digest by severity, which was asked for and can be a day away. The message is found by its key (`notify.JobKey`), for every index that an integration can have, so a changed contact point doesn't matter. That is asked again after a second, then less often, up to
  every 30 s. What is left of a message of which a part had become [old](alert-delivery.md#nothing-older-than-what-was-sent) is such an ordinary message too, until a worker has tried it: when it then waits for a token once more, the end can arrive first. A message that failed for good or expired isn't waited for. The *latest* message of the new group counts, also when an earlier one told the alert and was delivered: with a receiver that is down or a busy limit, news of
  other alerts there can so hold the end back for long. It is late then, never wrong: the alert still runs, and once it is over the old group tells that at once.
- **The new group is asked soon.** In the same transaction such a copy gets the mark `asked`, if it has none, and its group a look now, once. The old group asks again a second after the new one is
  due, 5 s later at the least and 5 minutes at the most.
- **A copy takes over the mark.** One that opens in the group of the alert's last copy starts with the mark of that, and one that comes to another group with `moved`, or with `asked` when no copy before it had another mark (`cameWith`; `heldCopies` at the ingest, `applyPlan` at a switch). It is stored with the copy, so any number of changes between two deadlines pass it on. The
  group is looked at in the same pass or the next. When the pass that decides a deadline takes in the change too, the new copy was made before the old one had its mark: the decision then passes the mark on, along all changes since
  (`markMoved`), but not to a group that has told the alert already. So an alert that was never told, or that is moved away and back, is told at the end of the silence too.
- **When no group has a copy** of the state in which the alert runs by the history, the end waits too, and asks again after 5 s. That happens under a leader whose clock is behind the last one's: at its W the alert is in a state that the
  events have ended already. Once its clock is past that, the state after it has its copy, or the alert is over.
- A group that was never decided gets no look: its first deadline is near, and its GroupWait holds.
- While the new group can tell nobody (no integration, no contact point), the old incident stays open until the alert is over. When the alert goes to several groups, the old one waits
  for each that can tell somebody; for one that can't only as long as no other has told the alert.

An alert that no decision found silenced moves as without silences: both groups speak at their regular deadlines.

### Looks

A muted alert must not change its group's rhythm, and its end must not wait for a deadline that may be 12 hours away (`look.go`).

- **When.** After each decision `notify_groups.look_at` is the first end of the mutes that hold an alert of the group back, plus a second; 5 minutes on if that is
  sooner, or if something else holds a marked alert: a pause, an inhibition, no integration. A second on at the least, so that a leader whose clock is ahead asks again
  soon. NULL when no alert is marked. It is due by the database's clock.
- **When an alert changes its state** while it is marked, its group is looked at in the same pass or the next: another silence, or none, can cover the new state. When the change comes
  after W in the pass that decides W, the look is a second later.
- **Woken.** A change or an end of a silence sets `silences.wake_pending`. The next pass makes the groups that name it in `notify_groups.muted_by` due and clears the flag, in
  one fenced transaction.
- **What it asks.** Whether a marked alert runs that nothing mutes any more and whose rule isn't paused; or whether a told one runs unmuted in another group, so that its end is due
  here, once it was told there ([moves](#a-silenced-alert-that-moves)). One that has ended doesn't count: its end waits for the regular deadline. If there is none, only `look_at` and `muted_by` are written, and what an end that waits asks of other groups: no cutoff, no row, no
  other change.
- **If there is one**, the group is decided at once by the normal path, with its regular deadline kept in `regular_at` and put back by the cleanup, or by the hold of a rule
  that was paused in between. Others of the group that joined or ended go along in that message. The time of the decision is the leader's, or the newest start or end among the
  group's alerts if that is later: a leader whose clock is behind must not decide at a time at which a told alert hasn't begun.
- **The order in a pass.** Wake, then looks, the oldest first, until 20 groups were decided or a fifth of the budget is spent. A look that fails stands back. In
  what is left of the 20 and of the time, one of these is tried again per organisation and pass, in turn; if it works, the ones after it follow until one fails, so many recover as fast as they
  came. A new leader starts afresh. A group whose regular deadline is due isn't looked at. There are no looks while a
  policy switch is pending; they follow in the pass after it.

What was muted when is recorded apart, [for people to see](silences.md#what-people-see).

### New alerts first

When a broad silence ends, thousands of alerts are told again. A new alert must not wait behind them ([ADR-0098](../../designs/adr/0098-silences-are-decided-at-the-deadline.md) §4).

- **Here** regular deadlines come first in each pass, and looks decide at most 20 groups in it: 2,000 groups take about 50 s.
- **The mark.** `tellsAfterMute` (`mute.go`) says of each row whether it only tells alerts that come out of a mute; its jobs then have `after_mute`. Every alert that it tells for
  the first time or again must have a mark, and every end in it must be of an alert that goes on in another state and comes out of the mute with it. In doubt it isn't: with a
  new alert or another's end beside them, after a change of the rule's notify settings, when the contact point was edited (the old incident closes at once, so the new one may not wait), for a repeat, and for an alert that only its old group knows as held back (`asked`: it may have ended there and begun anew). An alert that began in the silence counts as one that comes out of it. So does, by its clock, one that begins anew under a leader whose clock is behind the last one's by
  more than the time since its end: it goes on from there (`Fold`), so its page keeps the mark and waits with the others.
- **An on-call tool or a ticket** hears only the latest of a lane. So where an unfinished message of the lane isn't marked, the next one isn't either (the insert of the job looks at the lane): it replaces the page and must not be put off.
- **The order within a group** needs nothing here. A new alert's message doesn't wait for a marked one of its group, singly or in a digest: it goes at once and lists all that fires. Whatever goes first, the worker keeps a receiver from
  [news that is older](alert-delivery.md#nothing-older-than-what-was-sent) than what it was sent. A receiver may so hear the end of an alert without having heard that it was told again.
- What the mark does then: the [claim](alert-delivery.md#messages-after-a-mute), the send tokens, and the [admission](#rate-limits-and-digests) and digests below.

### Inhibition

With inhibition rules in the routed version (#635 §4.1, §4.2, [rules](alert-routing.md#inhibition-rules)):

**Source history.** The routed ingest writes, in its fenced transaction, a version of each
episode's instance labels and state to `inhibit_sources` over `[effective_from, effective_to)`:

| Event at t | `inhibit_sources` |
|---|---|
| An episode opens | a version `[t, ∞)` (upserted by its key) |
| Its labels or state change | in the version's own tick (a same-tick restatement, as `Fold`) the version is updated in place; else it is closed at t and a version `[t, ∞)` opens |
| It ends (an event, a deleted rule's close at a deadline or at a switch) | the open version is closed; a zero-length one is deleted; a replay finds none open |
| A new version | cuts back an ended version of its alert key that it overlaps (the events of a leader whose clock is behind the last one's); refused (the transaction rolls back) when it overlaps the open one |

**At a deadline W**, after the group's and the lineages' locks: the versions in effect at W are
read, their rules' rows (and the targets') are held `FOR SHARE` in uid order, then the rules
deleted at W (`deleted_at` at or before W, or a recorded deletion `[deleted_at, restored_at)`
holding W) are dropped and each source is labelled with its rule's head in effect at W: the version
of greatest number whose `effective_at` (else `created_at`) is at or before W. Row triggers stamp
`alert_rule_versions.effective_at`, `alert_rules.deleted_at` and `alert_rule_deletions.restored_at`
after the rule row's lock, whichever binary writes, so a save, delete or restore racing a decision
commits first (and is seen) or waits for the decision and is stamped after W. The targets are
labelled the same way; `Compiled.Inhibits` decides each.

**Writes.** Each copy's `notify_alerts.inhibited_by` is the inhibiting rule's id; when it becomes
set, one decision row (`notification_deliveries`, attempt 0, status `inhibited`, reason
`inhibited by <name or id>`, with the alert's `rule_id` and `labels_hash`) is written in the same
transaction.

**Upgrade.** An organisation's sources are backfilled once (`dispatch_state.sources_ready`): at a
routed organisation's first ingest of this release (before any deadline) or at a version-0
organisation's first switch, one version `[starts_at, ends_at)` of each episode open or ended at or
after the prune floor F whose alert key has none.

**Rule routes.** Every placement (an episode's open, a switch or a chunk) records
`rule_routes (rule, route)` with `seen_at`, moved at most hourly: the used-by answer's
**observed** basis ([contact points](contact-points.md#used-by-and-a-confirmed-delete)).

The payload of a routed group carries its `groupKey`, `groupLabels`, the `routeId`/`routePath` of
its first copy's route, `pauseCheckRules` (the rules of the eligible alerts it carries, which the worker
pause-checks; a held member's alert has an empty `ruleId` and its rule in `heldRuleId`), the routed fingerprints (16 hex of SHA-256("fp1" ‖ rule ‖ labels hash))
and each alert's own rule fields; a retained legacy group keeps its payload fields and
fingerprints.

### Routing by incident

A node with `groupBy: ["@incident"]` ([routing](alert-routing.md#routing-by-incident)) groups by
the alert's **incident**, which the [incident grouper](incidents.md) decides (#694,
[ADR-0080](../../designs/adr/0080-incident-groups-wait-for-the-grouper.md), T16 §4.8.1). The
grouper runs before the dispatcher in every leader pass and stamps the transitions it folds; the
dispatcher reads those stamps when an episode opens and at a switch.

**The ingest gate.** An organisation whose routed version, or a pending cut's target, has an
incident node ingests only events the grouper has settled:

| Step | Rule |
|---|---|
| G | 0 without a grouper state row; else the grouper's cursor `after_id`, or the lowest held event id − 1 while it holds events |
| Hold | while the first unconsumed transition event above G (the kind the grouper folds) became visible at most `MaxHold` (150 s = L + 30 s) ago, the ingest folds only the events before it (and up to E_B): folded transitions, and heartbeat, meta and flag events, which the grouper never folds and so never wait |
| Expired | once that event is older than `MaxHold`, the ingest folds everything as usual; an episode opened above G with no incident is placed in its rule's fallback group as `hold_expired` |

Organisations without an incident node never wait. **The switch** to a version with an incident
node waits the same way: until the grouper has settled every transition event up to E_B of an
alert with an open episode, consumed or not (an alert ingested under the previous version while
the grouper lagged), at most `MaxHold`; past it, the switch places as `hold_expired`. With the evaluator's frontier the grouper
normally folds an event in the pass that commits it, so the hold is under one pass and the page
goes at visible + `group_wait`. A tick still in flight delays it by its remaining run (at most the
query timeout, 30 s); with no progress published (a term starting, the grouper behind), by up to
L (2 min). This is the incident routes' trade-off against `group_wait`.

**Placement at an incident node** (an episode opening, or a copy the switch adds), in the fenced
ingest or switch transaction:

1. The episode's incident: the newest stamped state transition of its alert at or before its start
   (an Enter: its incident; a Leave: none). Without such a stamp (a stamp before a recovery's
   `gap_until`, or a transition the previous release folded, which it never stamps), only a
   membership valid for this episode decides: the one incident whose `incident_alerts` row of the
   alert (written by every release since #678) covers the episode's start (`joined_at` at or
   before it, `left_at` unset or not before it). So an incident built before the upgrade still
   routes as one, and an alert a recovery re-entered into another incident at its episode's start
   (two rows cover it) is not guessed: it takes its rule's fallback group.
2. With an incident: the group key recorded for (incident, reference) in `incident_routes`; none
   yet, the earliest fallback group of a member episode of that incident at this reference (an
   episode placed before the incident was known), else `r1|<ref>|@incident=<id>`. It is recorded
   once (`ON CONFLICT DO NOTHING`, then read back), so every later episode of the incident joins
   the same group, whichever leader places it.
3. Without one (a NoData or Error alert never grouped, a deleted rule, the hold expired): the rule's
   fallback group `r1|<ref>|@rule=<rule id>`, recorded in `incident_route_fallbacks` and counted in
   `dash_alerting_incident_route_fallback_total{reason}`.

Placement stays sticky (ADR-0077 §3): an episode never moves when its incident changes, and a
switch keeps an open copy at a reference the new version still routes to. An incident group's
labels are `{incident: "INC-n"}`, a fallback group's `{pulsus_rule_uid: "<uid>"}`.

**Residual.** A new alert's Enter not grouped within `MaxHold` falls back to its rule's group and
pages there, even when its incident already has a group; this needs a grouper stall of more than
150 s and shows in `fallback_total{reason="hold_expired"}`.

**Failover.** The stamps and `incident_routes` are committed before the ingest that reads them, so
a new term places an episode in the same group, with the same `nflog` key: one page (T16-013). A
takeover inside the ingest rolls the record back with it.

### Owner of origin

A group placed under `@owner:<ref>` (#703 part 1, T16 §4.8.2,
[ADR-0083](../../designs/adr/0083-owner-of-origin-groups-resolve-their-receiver-at-each-deadline.md),
[routing](alert-routing.md#routing-to-the-owner-of-the-origin)) resolves its receiver at each
deadline instead of using `<ref>`, the fallback:

- **The ownership seam.** `dispatch.Options.Owners` (`View(ctx, org) (OwnerView, error)`; an
  `OwnerView`'s `Receiver(entity)` returns the owner team and its contact point uid, in memory).
  It is read **once per organisation and pass, before the fenced transaction**: an organisation
  known to route to owners reads it before its first owner deadline; a group that needs one first
  rolls its transaction back, reads it and is decided again. At most one call per organisation is
  in flight, each under a 250 ms context; a call still running after 250 ms is abandoned (counted
  `timeout`) and the organisation is `busy` (no new call) until it returns, its result discarded.
  `serve` passes `nil` until #723: no entity has an owner.
- **The entities.** Before the group's first page: the incident's origin entity
  (`incidents.origin_entity_key`) and the alert entity (the `entity_id` of the earliest episode, by
  start then key, active at W, else of all). After it: only the entity the first page fixed
  (`notify_groups.routing_entity_key`, `''` for none).
- **The receiver.** With a view, the first entity whose owner's contact point uid is live
  (`RoutedSnapshot` by uid, under RLS: another organisation's uid is never found) pages it, else
  the fallback. Without one (an error, a timeout, busy), the recorded uid
  (`notify_groups.effective_ref`) is kept, else the fallback. At most three snapshots per deadline.
- **Owner change.** The group records the uid, the contact point and its receiver revision. When
  the pair (contact point, receiver revision) differs from the recorded one, the open lineage gets
  its reset row and is closed at W and **superseded** (`nflog_lineages.superseded_at`), and the new
  receiver's lineage starts with `first` and the current firing set, in the same fenced
  transaction. `@default` and the default's uid at the same revision are one receiver (no retire);
  an integration change bumps the revision (retire).
- **Freezing the entity.** A `first` row written while no entity is fixed fixes the one that
  resolved the owner (with the route's receiver: the origin, else the alert entity, else `''`). A
  group deleted and created again starts unfixed.
- **Lineage on owner work.** Every job and coalesced digest member of an owner group carries its
  lineage (`delivery_jobs.lineage_id`, `notify_digest_members.lineage_id`), which makes it gated
  and checked at the [send gate](alert-delivery.md#the-send-gate).

### The dispatch guard

Every write transaction of this dispatcher (ingest, flush, switch, prune) first runs
`SELECT set_config('pulsus.dispatcher', '3', true)` (`'2'` before #635; with `pulsus.dispatch_writer = 'sources_v1'` since #635 A1). The `pulsus_dispatch_guard` trigger on
`notify_groups`, `notify_alerts`, `nflog_lineages`, `nflog`, `dispatch_state`, on
`alert_events.consumed_at` (when it becomes set) and on deletes of `alert_events` and
`rule_pause_spans` refuses (P0001) any other write for an organisation that has saved a policy: a
leader of the previous release, which knows only the interim route, changes nothing of it during
a roll, its retention included. The previous release's marked writes (`'2'`) pass, except for an
organisation in a [chunked cut](#the-chunked-cut) (P0001); `inhibit_sources` and `cut_plan`
are guarded too. This release's mark also sets `pulsus.dispatch_writer = 'sources_v1'`: once an
organisation's inhibition sources are backfilled (`dispatch_state.sources_ready`), the sources
guard refuses (P0001) any episode write (`notify_alerts`) or event consumption
(`alert_events.consumed_at`) without it, so a previous-release leader can neither fold nor end its
episodes without their source versions. Its transaction rolls back and is retried; the
organisation waits for an upgraded leader, while organisations never routed by this release run
normally under the previous one. An unmarked write first takes the organisation's routing lock in
shared mode until it commits, and the first save takes it exclusively, so a previous-release
write either commits before the save can or waits for it and is refused. Its work is done late,
and once, by the upgraded leader.

## nflog and lineages

A **lineage** (`nflog_lineages`) is one receiver's run of notifications for one group, with a
**random** id. Its rows (`nflog`) are numbered 1, 2, 3 … (`seq`, from `last_seq`); at most one
lineage per receiver and group is open. A lineage is closed (with a `reset` row) when its group
empties, when its receiver stops being the default, when the default route or the rule's notify
setting changes, or when the rule stops notifying. The next notification then starts a new
lineage with a `first`.

| Column | Meaning |
|---|---|
| `firing`, `resolved` | the sent identities, `[{"k": hex(key), "s": state, "t": start ms, "n": notify revision}]`; `n` (the rule's `notify_revision` when sent) is written by the routed flush only and is not part of the identity |
| `firing_set_hash`, `resolved_set_hash` | `SetHash` of those members |
| `reason` | `first`, `new_alerts`, `unmuted`, `some_resolved`, `all_resolved`, `repeat`, `reset` |
| `jobs` | the jobs enqueued with the row (0 for `reset` and an unsent `all_resolved`) |
| `window_start` | the deadline W the row decided |
| `sent_at`, `fence` | the leader's clock at the flush and its fencing token |

**Keys** (ADR-0076):

| Key | Bytes |
|---|---|
| group key | `default:{rule="<uuid>"}`; `group_hash` = its SHA-256 |
| member | key (24 bytes) ‖ state code (1 firing, 2 nodata, 3 error) ‖ u64be(start, unix ms) |
| `SetHash` | SHA-256("s1" ‖ the members' bytes in ascending order) |
| nflog key | SHA-256("n1" ‖ org ‖ lineage ‖ u64be(seq)), unique per organisation |
| job key | `notify.JobKey(nflog key, integration index)`, the webhook's `Idempotency-Key` |

**Exactly once across failover.** The row, its jobs, the group's new deadline and the deleted
episodes commit together, fenced by the leader's token. A crash before COMMIT rolls everything
back; a deposed leader's next write fails its guard (`core.ErrFenced`); a commit whose reply was
lost is retried as a new transaction that finds the group's deadline already moved. A replayed
`(lineage, seq)` or key inserts nothing and rolls the transaction back. Delivery itself is
[ADR-0074](../../designs/adr/0074-delivery-claims-marks-and-stored-bodies.md), unchanged.

## Revisions and triggers

Two triggers make every writer's changes visible to the dispatcher, a schema-12 replica during a
rolling upgrade included:

| Trigger | On | Effect |
|---|---|---|
| `alert_rules_notify_revision` (`pulsus_notify_revision`) | `UPDATE OF head_version ON alert_rules`, before | when the new head's spec `notify` (default true) differs from the old head's: `notify_revision + 1` |
| `contact_points_route_revision` (`pulsus_route_revision`) | insert, update or delete on `contact_points`, after | for a row that is or was the live default: an insert, a delete, or a change of `is_default`, `deleted_at` or the integrations' `(uid, disabled)` list bumps `notify_route_state.revision` of its organisation |

Both run as the writer (`pulsus_app`) under its organisation binding. A group records the route
revision, the receiver and the rule's `notify_revision` of its last decision: turning `notify`
off and on, or the default off and on, between two deadlines still starts a fresh lineage.

## The payload

Each job carries a `notify.Notification` v1:

| Field | Value |
|---|---|
| `groupKey` | `default:{rule="<uuid>"}` |
| `routeId`, `routePath` | `default`, `["default"]` |
| `groupLabels` | `{"alertname": <rule title>}` |
| `reason`, `status` | from the decision |
| `alerts` | the active episodes (`firing`), then, with `sendResolved`, the resolved ones (`resolved`) |
| alert `labels` | the episode's labels, plus `alertname` (the title), `pulsus_rule_uid`, `alertstate=firing` and `pulsus_state` (`firing`, `nodata` or `error`), which override; `severity` from the rule unless the series has one |
| alert `annotations` | the head spec's annotations, raw (templates are #573) |
| `startsAt`, `endsAt` | the episode's start; a resolved alert's actual end |
| `runStart` | a firing alert's only, when it is earlier than `startsAt` (#783): the start of its unbroken run of firing, NoData and Error, found through the group's earlier episodes that end where the next one starts. The delivery worker reads it to tell a new alert from one that changed its state ([new alerts](alert-delivery.md#new-alerts)); no integration emits it |
| `unmutedAt` | a firing alert's only, when it was told again, or for the first time, at the end of a mute ([silences](#silences)): when that message was decided, by the database's clock. It is in that message and in every later one while the alert keeps its copy, so a [ticket](tickets.md#news) hears of it even when that message was replaced; no integration emits it |
| `carried` | the notification's, when not empty (#772): the alerts of the latest row that still fire but are muted, and so are not in `alerts`, each with `key`, `state` and `startsAt`. The worker lists one when the message that told it was passed before its delivery ([order](alert-delivery.md#order)); no integration emits it |
| `took`, `alone`, `groupFires` | never the dispatcher's: the delivery worker's own (#790), in the payload it stores with the body. `took` names the alerts of `alerts` that it took over from messages this one passed (`key`, `state`, `startsAt`, and the place and time of the message that told it, `seq` and `at`); `alone: true` marks a message that takes over nothing: a refused one's own part, sent again without them, and what is left of one that had [old news](alert-delivery.md#nothing-older-than-what-was-sent) ([order](alert-delivery.md#order)); no integration emits either. `groupFires: true` marks what is left of one while the newer news has an alert of the group as firing or muted: the webhook then says `firing` for the group |
| `collectedAt`, `seq` | a digest member's only: the database's time when it was collected (#789, [what a digest leaves out](#what-a-digest-leaves-out)), and its place among its group's messages, from the sequence of the jobs' `order_seq` ([the worker's check](alert-delivery.md#nothing-older-than-what-was-sent)); no integration emits either |
| `digest.sent`, `digest.short` | the delivery worker's own (#806): how many members the stored body has; and on a refused digest's short form the refusal ([short form](alert-delivery.md#rate-limits-and-digests)) |
| `generatorURL` | `server.public_url` + `/alerting/rules/<uid>`, empty without a public URL |
| `fingerprint` | 16 hex of the `labels_hash` |
| `commonLabels`, `commonAnnotations` | the pairs every alert shares |
| `incident` | an incident group's only (#694): `{"id": "INC-n"}`, set when the group key is an incident key, the incident is the organisation's and every alert of the payload is an episode of the group; absent otherwise. Nothing else of the incident (its title, other members, entities) is carried |

A job is `kind` `notification`, with `max_attempts` = the contact point's `retries` + 1, its
timeout, `alerting.delivery.job_lifetime` and the leader's token as `fencing`. The webhook renders
it as a v4-compatible body ([webhook](webhook.md)); `notificationReason` carries the reason.

## Rate limits and digests

The dispatcher is the admission side of the notification rate limits (#633, T16-015,
[T16 §4.9](../../designs/technical/T16-alert-evaluator.md)); the send side is the worker's
([delivery](alert-delivery.md#the-send-log-and-digests)). The limiter (`notify.Take`,
`notify.TakeAll`, `notify.Limits`, aliased in `dispatch/limit.go`) keeps a log of spent tokens per
limit in `notify_rate_buckets`: `Take` drops the tokens at least `Interval` old; with fewer than
`Count` left it appends now, else the next token returns at `out[len−Count] + Interval`. `TakeAll`
locks the logs in key order (missing rows inserted first; a row pruned in between is inserted
again once) and writes only when every log has a token; a probe writes nothing.

**Activation** (`activation.go`). Each pass starts with `Db.Activate`: `pending` or `deactivated`
becomes `active` once no live member (heartbeat within 15 s) lacks `rate_limits_v1` and the last
non-capable heartbeat (`delivery_activation.last_noncapable_at`) is older than 15 s + 100 s; it
never deactivates (a non-capable heartbeat's trigger does, in that heartbeat's transaction). The
state is read every pass: it sets `dash_alerting_rate_limits_active` (so the gauge follows a
deactivation by a heartbeat too), and a change logs `alerting_rate_limits_state`. Members that
exist at migration 22 count as non-capable from the migration's time. Every
admission, flush and mark transaction reads the row with `LimitsActive()` `FOR SHARE`, held to
COMMIT, so a deactivation waits for every transaction that decided to enforce.

**Admission** (`admit` in `digest.go`, called from `enqueue`). While active, each enabled
integration of a notification goes through the first row that matches:

| # | Condition | Result |
|---|---|---|
| 1 | email, its `digest` set and every alert's `severity` listed | coalesced `schedule`, due now + `intervalSeconds` |
| 2 | `host_limits` set and no `notify_integration_hosts` row at the contact point's version | coalesced `rate_limit` (row reason `host_unknown`), due now; `dash_alerting_host_unknown_total`, `alerting_host_unknown` |
| 3 | no limit (`delivery.rateLimit` absent, host not limited) | a job |
| 4 | a pending `rate_limit` digest of the integration or of its host (open, or sending with no body yet) | coalesced, due no earlier than it and the tokens' return (probe; no token taken) |
| 5 | `TakeAll` of the `a:` logs is ok | a job |
| 6 | otherwise | coalesced, due when the tokens return |

A notification that only tells alerts [after a mute](#new-alerts-first) goes the same way with half of each limit: it also needs a token of a log of its own (`a:m:…`, half the count, at least one), so
half stays for new alerts. Without one it goes into a digest of its own, cause `after_mute` (row reason `rate_limit`). It waits for a pending digest of either cause; a new alert's only for
one of `rate_limit`. `DueDigests` lists the `after_mute` ones last.

Coalescing adds the payload to the integration's unsealed digest of the cause (`notify_digests`,
opened with fresh ids and the row's due time, never before its sealed digests) as a member with
the job's key (`notify.JobKey`), and writes a `coalesced` attempt row (reason the cause or
`host_unknown`) naming the digest's job id; a key already a member adds nothing. A digest seals at
100 members. Test jobs and the watchdog's meta jobs never pass here.

**The digest phase** (`flushDigests`). After the cut-over block each pass reads, per
organisation, up to 32 digests by due time (`DueDigests`): the due ones, every open one while the
limits are not active, and those whose limits are gone (a deleted contact point; no `rateLimit` and
the host not limited; no `digest` left). Each is flushed in its own fenced transaction, until the
flush budget ends (at least a tenth of the budget): a digest with limits waits for its due time and
a token of every `a:` log (else `MoveDigest` to the tokens' return); then its job is enqueued with
`DigestDue` (`due_at` and `expires_at` `infinity`, `digest_due_at` now, `digest_lifetime` the job
lifetime), key `notify.JobKey(DigestKey(org, digest), idx)`, and the digest is marked `sending`,
pending until the worker freezes the job's body. Failures are `stage=digest`;
`alerting_digest_flushed` logs each job.

#### What a digest leaves out

A digest should not repeat what its receiver knows. So before it is flushed, `toldSince` in `digest.go` asks
the alert history which of its alerts a **later message told** (#789, `ToldSince`), and `dropTold` takes them out.
Such a message is:

- `delivered`, to the same contact point and integration uid, and of the same group key. A group that ends and fires again keeps
  its key, and its news is newer all the same. A digest has a key of its own, so it never counts;
- queued after the member was collected, and after the contact point's last change (`updated_at`): an earlier message
  may have gone to another address, or have been rendered by other templates. The member's payload has the
  time of collection (`collectedAt`, the database clock, under the group's lock);
- one that carried the alert (rule, `labels_hash` and state) and named it. The default texts name 10 alerts and count the
  rest, which the history has as carried too. So a mail, Slack or Teams message counts with at most 10 alerts, a push with one, a
  webhook with any number, and a message with the contact point's own text template with one.

| The digest says | Left out when the later message says |
|---|---|
| the alert fires, since S | that it fires or ended, with a start of S or later |
| the alert ended, since S | that it ended, with the start S; or anything with a later start: it fired again, and the old end would close a live alert |

An alert that none of this fits stays, so a wrong guess repeats an alert and never drops one that nobody told. A
notification with some alerts left has its status, `commonLabels` and `commonAnnotations` computed over them, and
`pauseCheckRules` without the rules of the dropped ones. One with none left is not in the digest, and a digest with no notification left
is deleted: no job and no token. The members' rows do not change, so a digest that waits for a token is checked
again.

The read has a transaction of its own and at most 1 second (900 ms for the statement). If it fails, the digest goes out
whole and `alerting_digest_told_failed` is logged; the pass's other digests then go out whole too, without a read of
their own. A digest also goes out whole when the contact point was saved since the read, and when one of its members has no `collectedAt`
(an older dispatcher collected it). A digest that is retried or held keeps its body: if the contact point is changed
then, the new address gets it without what the old one was told. Measured with 1 million
history rows: 5,000 alerts in 100 groups take 0.04 to 0.4 s, 20,000 alerts up to 0.5 s. A message that is delivered after
the read is seen by the worker, which checks each send for [older news](alert-delivery.md#nothing-older-than-what-was-sent); what is the same in both is told twice.

The digest payload is a `Notification` with group key `@digest|<contact point>|<integration>`,
route and reason `digest`, the union of the members' pause rules in `pauseCheckRules`, no
`thread`, and `digest` = `{cause, host, from, to, members, keys}`: every member's full payload and
key, by seq.

## Retention

Every replica's 24 h maintenance run calls `Prune`, whether `alerting.delivery.enabled` is true
or not (finished delivery jobs are pruned in the same run); it needs no lease. With
`cut = now − (RepeatInterval + 24 h)` — for a routed organisation, the longest RepeatInterval of
its routed version (at least 4 h) — it deletes, per organisation:

- at most 10,000 consumed events with `consumed_at` older than 7 days (unconsumed events stay,
  for a later enablement). A transition event goes only once the
  [incident grouper](incidents.md#the-outbox-prune-and-recovery) read it (its id at or below the
  grouper's cursor; none before the organisation's first grouper visit). First, the run waits for
  a grouper visit in flight and, when a consumed transition event above the cursor is older than
  14 days (the keep plus 7 days), marks the grouper failed (`alerting_incident_grouper_pruned`, at
  error) and prunes past the cursor; the grouper's next visit recovers;
- at most 10,000 `nflog` rows, one allowance shared in this order: the rows of open lineages but
  the latest, sent before `cut`; the rows but the latest of **dead** lineages (closed, or whose
  latest row is `all_resolved`, once that row or the close is older than `cut`); then dead
  lineages whose latest row is their only one, with it. A dead lineage's latest row stays until
  the lineage goes;
- at most 10,000 episodes of deleted groups;
- the rate logs not written for 24 hours, and the `sending` digests no longer pending (their job
  done, gone or frozen); an open digest is never pruned (#633);
- the incident routes' fallback records (`incident_route_fallbacks`) older than 7 days (#694);
- at most 10,000 inhibition source versions ended before the floor F: the least of now, every
  group's next and deferred deadline, and the visibility of every unconsumed event, so no undecided
  or future deadline loses a source it needs (#635);
- at most 10,000 `rule_routes` rows of rules deleted more than 30 days ago, or of route ids in
  neither the routed nor the head version not seen for 30 days;
- in transactions of their own, all marks of silenced alerts and all silences older than the organisation's alert history
  ([what stays](silences.md#what-people-see)).

It logs `dispatch state pruned` with the counts of rows actually deleted, or
`alerting_dispatch_prune_failed`.

## Metrics

Registered on the process registry and served on the [admin listener](alerting-status.md#the-admin-listener).
The outbox backlog gauges (`dash_alerting_outbox_pending`, `dash_alerting_outbox_oldest_pending_seconds`)
are measured on every process by the [backlog refresher](alerting-status.md#the-backlog-gauges), not
by the dispatcher:

| Metric | Type | Meaning |
|---|---|---|
| `dash_alerting_dispatch_groups` | gauge | aggregation groups |
| `dash_alerting_notifications_total` | counter; `reason` | nflog rows written |
| `dash_alerting_dispatch_jobs_total` | counter | delivery jobs enqueued |
| `dash_alerting_dispatch_skipped_total` | counter; `reason` (`no_receiver`, `no_integration`) | deadlines that would have notified but had nowhere to go |
| `dash_alerting_dispatch_deferred_total` | counter | deadlines waiting for their rule's events up to the cutoff |
| `dash_alerting_dispatch_failed_total` | counter; `stage` (`orgs`, `ingest`, `decode`, `due`, `flush`, `look`, `marks`, `stamp`, `gauges`, `cutover`) | failed steps |
| `dash_alerting_policy_pending_seconds` | gauge | how long the oldest saved policy not yet switched to has been seen pending by this leader term |
| `dash_alerting_policy_cutover_deferred_total` | counter | cuts dropped because a deadline before B was left (a failing or unreached group) |
| `dash_alerting_dispatch_cutover_total` | counter; `outcome` (`switched`, `waiting`, `deferred`, `failed`) | switch attempts |
| `dash_alerting_policy_cutover_chunks_total` | counter | chunks of chunked switches committed (#635) |
| `dash_alerting_policy_cut_frozen_seconds` | gauge | how long the organisation in a chunked switch has been frozen since its B (0 when none) |
| `dash_alerting_dispatch_flush_lag_seconds` | histogram | time from a deadline to its decision |
| `dash_alerting_coalesced_total` | counter; `cause` (`rate_limit`, `after_mute`, `schedule`) | notifications coalesced into digests (#633) |
| `dash_alerting_digest_jobs_total` | counter; `cause` | digest jobs enqueued |
| `dash_alerting_host_unknown_total` | counter | notifications coalesced for an unknown host |
| `dash_alerting_rate_limits_active` | gauge | 1 while the rate limits are active |
| `dash_alerting_incident_route_fallback_total` | counter; `reason` (`no_incident`, `hold_expired`) | episodes placed at an incident node in their rule's fallback group (#694) |
| `dash_alerting_incident_route_hold_seconds` | histogram | how long an organisation's ingest waited for the incident grouper, per wait |
| `dash_alerting_owner_receiver_total` | counter; `source` (`origin`, `alert_entity`, `frozen`, `route`, `kept`) | owner-of-origin deadlines by where their receiver came from (#703) |
| `dash_alerting_owner_view_unavailable_total` | counter; `reason` (`error`, `timeout`, `busy`) | ownership views not available to a pass (#703) |
| `dash_alerting_silences_active` | gauge | silences in effect, without those that can't be read |
| `dash_alerting_muted_alerts` | gauge; `by` (`silence`) | alerts that a silence covers now, each once |
| `dash_alerting_unmuted_total` | counter | alerts told after a silence held them back, for the first time or again; one that goes to two groups counts in each |
| `dash_alerting_silence_read_failed_total` | counter | deadlines and looks put off because the silences could not be read |
| `dash_alerting_silence_marks_failed_total` | counter | failed attempts to write the marks that people see |
| `dash_alerting_silences_unreadable` | gauge | active silences that this release can't read: they mute nothing |
| `dash_alerting_look_overdue_seconds` | gauge | how late the oldest look at a group with a silenced alert is (0 when none is due) |

The gauges read 0 whenever the term ends (the candidate calls `EndTerm` on every exit of a term,
`leader.Deps.OnTermEnd`) and when `serve` shuts down.

## Configuration

`alerting.delivery.enabled` (default `true`, `PULSUS_DASH_ALERTING_DELIVERY_ENABLED`) runs the
delivery worker and the dispatcher, and needs a KEK: `serve` and `config check --for serve` exit
2 without `kek.provider` (#617, T16-040). With `false` there is no worker and the dispatcher does
not run (its retention still does, and the integrations are still registered, so webhook
contact points can be created, read and updated), the outbox is left unconsumed, start-up logs `alerting delivery disabled: no notification is enqueued
or sent`, and a test send answers `409 delivery_disabled`. The dispatcher also uses
`server.public_url`, `alerting.delivery.job_lifetime` and `alerting.delivery.host_limits`
(#633; [operating](../operations/alerting.md#rate-limits-and-digests)).

## Tests

Owner of origin (#703): `TestResolveOwner`, `TestAlertEntityOf`, `TestOwnerCallerBounds` (unit);
`owner_itest_test.go` (`itest:route-owner-of-origin`: `TestOwnerOfOriginPagesOwnerOnce`,
`TestOwnerOfOriginOwnerChange`, `TestOwnerOfOriginNoOwner`, `TestOwnerOfOriginFallbackChain`,
`TestOwnerOfOriginMergeNoRepage`, `TestOwnerOfOriginUnavailable`, `TestOwnerEquivalentRefs`,
`TestOwnerOfOriginTenancy`) and `TestOwnerOfOriginFailover`; the send gate's tests are on the
[delivery page](alert-delivery.md#tests).

Unit (`go test ./internal/alerting/dispatch`): `TestKeysGolden` (the key vectors),
`TestFoldTable`, `TestParseEvent`, `TestParseHumanEvent`, `TestFoldHumanEventOld`, `TestWindowDecideTable`, `TestBuildPayload`; `TestSequence` in
`internal/alerting/leader`.

Itests (`make itest`, PG 15 and 16): `webhook_itest_test.go` (`itest:dispatch-webhook` is
`TestFiringThenResolvedToWebhook`; kind changes, resolved identities, repeat, send-resolved off,
notify and route transitions through schema-12 statements, the 200-iteration route switch,
recreated groups, disabled integrations, tenancy, metrics, no default and deleted rules) and
`failover_itest_test.go` (`itest:outbox-idempotency` is `TestOutboxToJobOnce`,
`itest:alert-ha-failover`'s dispatch part is `TestDispatchLeaderKilled`; takeovers, catch-up,
cutoffs, the first enablement, the `GroupWait` contract on the real evaluator, fairness and
retention, the shared prune allowance, a slow ingest beside a due group).
`TestIngestShrinksToFit` and `TestIngestSingletons` cover the batch shrinking to one;
`TestStalledGroupDoesNotStarve`, `TestStalledGroupsTakeTurns` and `TestRecoveredGroupUnderLoad`
(healthy groups using the whole budget on every pass) a group that keeps timing out;
`TestAckEventNotFolded` (`ack_itest_test.go`) an ack event committed after the deadline's cutoff;
`TestLoneSlowRecoveredGroup`, `TestSlowRecoveredGroupUnderLoad` (a 900 ms flush gets its job
within three turns) and `TestLeadingTurnIsOneDeadline` the leading turn's deadline and its single
flush; the unit test `TestStalledTurns` the turn bound. `TestNotifyOffThenNewDefault` interleaves a notify switch and a default switch inside a flush.
`TestPausedRuleHoldsNotifications` (no send while paused, a held episode resumed without a
duplicate, the resolution held until the resume), `TestPauseKeepsReceiverAndLineage` (a default
switch during the pause reconciled only after the resume), `TestResumeNoStaleRepeat` (no stale
repeat between the resume and the resumed evaluation), `TestResumeCatchUpNoStaleRepeat` (deadlines
from the pause caught up after the resumed evaluation), `TestResumeWithoutTickHeld` (no tick in
between), `TestResumeDampedOfflineUntilConfirmation` (offline until a damped confirmation),
`TestFlappingPauseHistoryOnly` (a pause tick with history only), `TestTwoPausesOneOutage` (two
pauses in one outage), `TestNoDefaultAndDeletedRule` (a paused rule deleted), `TestPausedOverdueDeadlineHeld` (an
overdue pre-pause deadline after a receiver switch during the pause), `TestDeletePausedRuleNoStaleRepeat`
(overdue repeats before a deletion), `TestPruneKeepsSpanForUnconsumedEvent` (retention before
ingestion), `TestPauseBetweenHoldAndSnapshot` (a pause committed between the span read and the
snapshot) and `TestPauseResumeEvaluator` (the routes'
service on the real evaluator) cover pausing (#616); the unit tests `TestFoldPaused` and
`TestParseEventPaused` the fold.
`TestRouteSnapshotOneStatement` (store), `TestServeFiringReachesWebhook`,
`TestServeRefusesDeliveryWithoutKEK`, `TestRetentionWithDeliveryDisabled`,
`TestDisabledDeliveryManagesWebhooks` (a fresh process: webhook contact points are created,
read and updated with delivery disabled) and
`TestSchema13OldBinary` (`make itest-old-binary`) run the server; `TestTermEndHook` (leader) the
term-end hook.

Routing (#575): the unit tests `TestFoldPlacedTable` and `TestDecideTableRouted`; the itests
`routing_itest_test.go` to `routing4_itest_test.go` (`TestFourteenAlertsOneNotification`,
`TestRouteGroupWaitImported`, `TestMergedRoutesTimings`, `TestOneAlertTwoSiblings`,
`TestKeptCopyRouteIdsRefreshed`, `TestShortIntervalBounded`, `TestCutCatchUpBeforeB`,
`itest:routing-parity` `TestRoutingParity`, `itest:routing-simulator-parity`
`TestSimulatorParity`, `TestSameEndpointTwoRefs`, `TestTwoRulesSameSeries`,
`TestMigrationNoRepage`, `TestEditTwoRoutesOneReceiver`, `TestRoutedNotifyOffOn`,
`TestRoutedRuleDeleted`, `TestDeletedBeforeSwitch`), `TestReceiverRevisionScopes`,
`cutover_itest_test.go` (`TestSaveHeldOpen`, `TestBoundaryBothSides`, `TestTakeoverMoveInOutbox`,
`TestCutoverStallDeferred`, `TestPruneUsesMaxRepeat`, and `itest:alert-ha-failover`'s routing part
`TestCutoverLeaderKilled`: 200 random firings, resolutions and policy edits with the leader killed
before and after the switch's commit and after an nflog row, and lost replies, decide exactly as
without kills) and `pause_routed_itest_test.go` (`TestRoutedPauseCatchUp`,
`TestRoutedHeldPartialResolve`, `TestHeldWithdrawn`, `TestHeldDisabledNotListed`);
`TestDispatchGuardOldLeaderOldBinary` and `TestOldReleaseDeleteInUseOldBinary`
(`make itest-old-binary`).

Routing by incident (#694, `itest:incident-routing`): `TestIncidentRouteOnePage`,
`TestIncidentRouteImportedWait`, `TestIncidentRouteRecordOnce`, `TestIncidentRouteGateAndExpiry`,
`TestIncidentRouteNoGrouperState`, `TestIncidentRouteAfterRecovery`, `TestIncidentPayloadScope`
and `TestIncidentPayloadFailClosed` (`routing_itest_test.go`, with the real grouper) and
`TestIncidentRouteFailover` (`failover_itest_test.go`); `e2e:one-page-per-incident` is in
`cmd/pulsus-dash` (`TestOnePagePerIncident*`, `TestFrontierLifecycle`); `TestIncidentRoutingOldBinary`
(`make itest-old-binary`).

Inhibition, rule routes and the chunked cut (#635): the unit test `TestWindowRoutedInhibited`
(W1 to W8); `inhibit_itest_test.go` (`TestInhibitionSuppresses`,
`TestInhibitSourceCleanedBeforeDeferred`, `TestInhibitSourceRelabel`,
`TestInhibitLegacyGroupCutoff`, `TestInhibitSourceRuleDeleted`, `TestInhibitSourceSameTick`,
`TestInhibitRuleSaveRace`, `TestInhibitSourceRuleEdits`, `TestCarriedResolve`);
`routing5_itest_test.go` (`TestSimulatorInhibitParity`, `TestSimulatorScopedSource`,
`TestInhibitRLS`, `TestRuleRoutesPrune`, `TestImportedTimingsDeliver`); `TestRoutingParity` runs the
inhibition fixtures; `chunk_itest_test.go` (`TestChunkedSwitch`, `TestChunkedSwitchRuleEdits`,
`itest:alert-ha-failover`'s `TestChunkedSwitchFailover`, and `bench:policy-cutover`'s
`TestChunkedCutoverBench`, run with `DASH_BENCH=1`: 20 000 and 100 000 open keys, each chunk at
most 1 s, the cut at most 20 s); `TestInhibitSourcesUpgradeOldBinary` and
`TestChunkedSwitchOldLeaderOldBinary` (`make itest-old-binary`).

Silences (ADR-0098): the unit tests `TestUnmutedDecision`, `TestInterimDecidesAsBefore`, `TestLookTime`, `TestInherit`, `TestHeldCopies`; `silence_itest_test.go`
(`itest:silence-decisions`: `TestSilenceDecisions` on both routes, `TestSilenceDecisionsPolicy`, `TestSilenceOverdueDeadline`, `TestSilenceSaveRace`,
`itest:silence-failover` `TestSilenceFailover`, `TestSilenceClocks`, `TestSilenceJobsArrive`, `itest:silence-not-meta` `TestSilenceNotMeta`,
`TestFlagEventKeepsEpisode`); `look_itest_test.go` (`TestLookPausedGroup`, `TestLookFailing`, `TestLookEndedAlert`, `TestLookHeldBackStamp`, `TestLookRecovers`, `TestLookAfterChange`, `TestLookAfterTwoChanges`,
`TestLookRetryInTime`); `silence_moves_itest_test.go` (`TestSilencedMove`, `TestSilencedMoveNeverTold`, `TestSilencedMoveUnheard`, `TestSilencedMoveOneCanTell`, `TestSilencedMoveFailover`,
`TestSilencedRunStart`); `TestSilenceNeverLoses` and, with moves between groups that are decided once a minute, `TestSilenceNeverLosesMoves`:
300 and 120 random runs with silences saved, extended, narrowed, ended and expiring, pauses, nodes that inhibit, edited contact points, policy switches and leaders
with clocks up to 30 s off, checked against a model of what a person must have been told (`DASH_SILENCE_RUNS` sets the runs per version of PostgreSQL, `DASH_SILENCE_FIRST` the first seed).
The model also compares the open marks with the silences after every pass, and at the end each mark with the windows. `silence_marks_itest_test.go` (`itest:silence-marks`): `TestSilenceMarks` (when marks begin and end),
`TestSilenceMarksFailing` (every message goes, and the times are right afterwards), `TestSilenceMovedAtDeadline`, `TestSilenceMovedAlreadyTold`, `TestSilencePrune`; `bench:silence-marks` (`TestSilenceMarksBench`, with `DASH_BENCH=1`): 10,000 alerts
are compared with 200 silences in 70 ms (budget 150 ms), and the end of a silence on all of them is written in 4 passes, on PostgreSQL 16 without a port forwarder between (one adds 0.4 s of waits).
`TestClockBehindKeepsIngest` covers a leader whose clock is behind the last one's. `bench:silence-deadline` (`TestSilenceDeadlineBench`, with `DASH_BENCH=1`): 2,000 groups,
200 active silences, and the end of a silence on all of them. Measured on PostgreSQL 16 in several runs: a deadline takes 4 to 6 ms at p95 without a silence and 4 to 11 ms with 200; the median
grows by 1 to 6 ms, so the budget of 5 ms more at p95 isn't always kept on a machine with other work; 2,000 firing groups are told again in 100 passes, 50 s (budget 90 s).

After a silence: the unit tests `TestTellsAfterMute`, `TestAfterMuteLimits` and `TestJiraAfterMute`; `silence_kinds_itest_test.go` (`itest:silence-kinds`: `TestSilenceKinds` with an integration of all
eight kinds, open, closed by a person and deleted there; `TestSilenceKindsReplaced`, `TestSilenceKindsJoined`, `TestSilenceKindsDigest`); `silence_burst_itest_test.go`
(`itest:silence-burst`: `TestAfterMuteMark`, `TestMuteEndOrder`, `TestBurstSlowReceiver`, `TestBurstRateLimited`, `TestBurstKeepsOrder`, `TestBurstKeepsPage`, `TestBurstDigest`, `TestBurstMoved`, `TestBurstNoStall`, `TestBurstPolicySave`); `silence_order_itest_test.go`
(`itest:silence-order`: `TestMovedWaits` with every form in which a message can wait, `TestBurstLastWord`, `TestBurstLaneThenDigest`, `TestBurstFrozenDigest`, `TestAskedMoves`); `TestSilenceNeverLosesDigests`, the random runs with rate limits (160), in which the messages after a silence wait for
some steps, every message waits for one of a few send tokens and may be tried in vain, for each kind that keeps an order. `modelWorker` stands for the worker, with its real check, and compares each message with what was heard before by a reckoning of its own; at the
worker `TestAfterMuteSlots`, `TestAfterMuteTokens`, `TestAfterMuteOtherLog`, `TestAfterMutePassed`, `TestAfterMuteOwnPart`; in the store `TestClaimAfterMute`, `TestAfterMuteBehindNew`, `TestClaimPassesMarked`. `bench:silences-2000`
(`TestSilences2000Bench`, with `DASH_BENCH=1`, about 9 minutes): the end of a silence on 2,000 groups, with a PagerDuty that takes 10 s for each message and with one limited to 30 a minute, while a
new page starts every 5 s. Measured on PostgreSQL 15 and 16: all groups are decided within 50 s (budget 90 s); a page is on the wire after 1.1 s at the median and 1.3 s at most, as without the burst
(budget 5 s more); a claim beside 5,000 waiting marked messages takes 1.9 ms at p95 (budget 20 ms).
