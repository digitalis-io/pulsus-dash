# ADR-0077: Policy groups by receiver and label set; dispatcher-assigned cutover

| | |
|---|---|
| **Status** | Proposed (2026-12-04; amended 2026-12-16 by #635: §2 the chunked cut, new §8 inhibition; §8 by [ADR-0098](0098-silences-are-decided-at-the-deadline.md): silenced alerts are sources; amended 2026-12-30: §8 a muted alert that runs on is never told as ended) |
| **Amends** | [ADR-0076](0076-notification-episodes-and-lineages.md) §1 (an episode has a copy per group), §2 (a routed group decides once at its latest due deadline), §3 (cutoffs bounded by E_B, re-taken when the held rules change), §4 (withdrawn and held members; `all_resolved` only with an empty firing set), §6 and §8 (revision scopes, per-rule notify, the interim route as version 0) |
| **Applies** | [ADR-0073](0073-leader-elected-alert-evaluation.md) (the fenced leader), [ADR-0074](0074-delivery-claims-marks-and-stored-bodies.md) (delivery, unchanged), [ADR-0012](0012-derived-state-in-postgres.md) |
| **Source** | #575 part A (notification policy routing and grouping) and its plan reviews r1 to r5; #635 (part B: inhibition, used-by, YAML import, the chunked cut) and its plan reviews r1 to r6 |
| **See** | [07](../product/07-alerting.md) ALR-072, ALR-074; [11](../product/11-enterprise.md) ENT-029; [T16](../technical/T16-alert-evaluator.md) §4.8, T16-013, T16-025, T16-029; [T11](../technical/T11-postgres-schema.md) §4.6 |

## Context

ADR-0076 routes every notification of an organisation to its default contact point, one group per
rule. A notification policy tree (#575) routes an alert to receivers matched on its labels, groups
alerts across rules by label values, and gives each route its timings. Building it on ADR-0076's
durable episodes raises questions the episode model alone does not answer:

- **What is a group?** A key that includes the route that matched changes when a route is edited
  (its matchers, its position), so every edit would re-page receivers that still get the same
  alerts.
- **When does an edit apply?** A save that stamps its own boundary races the dispatcher: an event
  committed before the save but ingested after it, or a deadline decided while the save is open,
  is routed by the wrong version.
- **What moves?** Re-placing an alert whenever its labels change, or retiring every group at a
  switch, re-pages; routing at flush time loses the groups' deadlines.
- **What of the previous release?** During a roll its leader knows only the interim route and
  would keep notifying a routed organisation by it.
- **Shared groups and per-rule state.** A group holds several rules: a rule's `notify` toggled or a
  rule paused cannot retire or hold the whole group.

## Decision

### 1. A group is a receiver and a label set

A routed group is the pair **(receiver reference, group labels)**: the reference is the matched
node's inherited contact point uid, or `@default` for the organisation's default; the labels are
the node's `groupBy` labels present on the alert (all routing labels for `["..."]`). Its key is
`r1|<ref>|{k="v",…}` (sorted, quoted), its hash SHA-256("g2\0" ‖ key). The route is not in the key:
a route edit that keeps the reference and the labels keeps the group, its lineage and its key. An
episode has one **copy** in each group it is placed in, with `route_ids`, every route of the
routed version placing it there. The interim route is version 0; its groups are reference
`@default`, so a first save that still sends to the default moves nothing.

### 2. The dispatcher assigns the boundary

A save writes a new head version only. At the start of a pass the leader gives an organisation
whose head is ahead of its routed version a boundary **B** (its clock) and **E_B** (its newest
event id; only this leader's evaluator commits events). Until the switch, ingest folds only events
up to E_B and flushes decide only deadlines before B, under the routed version, with cutoffs at
most E_B. Then one fenced transaction locks the dispatch state and every group (hash order),
re-checks both conditions, ends deleted rules' open copies (keeping their placement), re-places
every open episode, clears the cutoffs and records the new version with `switched_at = B`. When a
pass ends with a deadline before B left (a failing or unreached group), B is dropped and the
organisation's normal pass runs; a fresh B comes next pass, so one stalled group never blocks the
others. A failed switch transaction is handled the same way: B, E_B and the target are dropped, the
normal pass runs under the durable routed version, and the next pass re-reads the head and the
routed version. The head and routed version are read in each organisation's own ingest turn, not
in an up-front scan. A crash rolls back; a new term picks its own B.

**The chunked cut (#635).** Over 2 000 open alert keys the switch is a durable cut: its first
fenced transaction records P, B and E_B in the organisation's dispatch state; the whole switch is
then planned from one repeatable-read snapshot (placement with the rule heads then, incident
resolution with each incident's route decided once, the grouper gate, first deadlines) into a
persisted plan, written in fenced batches the last of which marks it planned; each chunk applies
the plan rows of the next 2 000 keys (in key order), recomputing nothing, and advances a cursor; the
last clears the cutoffs, records P with `switched_at = B`, ends the cut and deletes the plan. The
organisation is frozen meanwhile: no ingest but its heartbeat ticks, no flush (each flush reads the
durable cut first), no progress stamp (a stuck cut raises `dispatch_stalled`); its target stays P.
A new leader replans a cut not yet planned and resumes a planned one at its cursor, so the result
is the atomic switch's at the plan's snapshot. The previous release's dispatcher is refused for an
organisation in a cut, and, once this release has backfilled an organisation's inhibition sources,
for any fold or episode write there (the sources guard).

### 3. Placement changes only at open and switch

An episode is placed when it opens (every match of the routed version for its routing labels) and
at a switch: per reference of the new version's matches, a copy in a group of that reference is
kept (its `route_ids` recomputed), otherwise copies are added in the matched groups; copies in
groups of references no longer routed to are **withdrawn** (deleted, silently: no resolved). A
label change inside an open episode moves nothing; a `groupBy` edit applies to new episodes.

### 4. Merged timings and catch-up

A group's interval and repeat are the shortest over every route in every present copy's
`route_ids`; a new group is undecided until its first decision, and each new copy lowers its first
deadline to that copy's wait. Durations are `<int><unit>` terms (`y` = 365 d, `w`, `d`, `h`, `m`,
`s`, `ms`), exact and stored as written, each at most 365 days, with `groupInterval` ≥ 1 s and
`repeatInterval` ≥ `groupInterval`. A routed group overdue by several intervals decides **once**,
at W* = the latest due deadline (strictly before B during a cut); the same W* drives the hold, the
decision and the next deadline. Version 0 keeps ADR-0076 §2's per-deadline replay.

### 5. Per-rule state in shared groups

Each nflog member records its rule's `notify_revision` as `n`. A latest member whose rule's
revision differs (a legacy member without `n` reads the group's `notify_revision`) is fresh:
neither kept nor resolved, and when active the decision is a `first` in the group's lineage. No
lineage is retired for notify. A rule whose pause span holds W* is held: its members stay firing
(H) when its copy is still in the group, it is still notifying and its `n` is current; only when
every contributing rule is held is nothing decided. The cutoff is organisation-wide for a routed
group and stores the held rules it was taken with; it is re-taken when they change. A deleted
rule's open copies end at its deletion and stay eligible. `all_resolved` is decided only with an
empty firing set (no active member, H empty).

### 6. Revision scopes and identities

A `@default` group compares the organisation's route revision (ADR-0076 §6); an explicit
reference compares the contact point's own `receiver_revision`, bumped by a trigger when its
deletion or integrations change (not `is_default`). The wire fingerprint of a routed alert is 16
hex of SHA-256("fp1" ‖ rule ‖ labels hash), so two rules with the same series labels differ;
legacy groups keep theirs. Contact points named by a version in [routed, head] or by a group's
reference cannot be deleted (a trigger, any writer).

### 7. The previous release is fenced out per organisation

Every write transaction of this dispatcher (and its prune) sets `pulsus.dispatcher = 2`. A trigger
on the dispatcher's tables, on the outbox consumption and on the retention deletes of events and
pause spans refuses any other write for an organisation that has saved a policy, so a
previous-release leader changes nothing of it; the upgraded leader does that work late, once. An
unmarked write takes the organisation's routing lock in shared mode until it commits and the save
takes it exclusively, so the check cannot race the first save.

### 8. Inhibition rules are part of the versioned document (#635)

Inhibition rules live in the policy document (`inhibitRules`): one save, audit, import and switch
covers them, and the dispatcher and the simulator share one `Compiled.Inhibits`. A target matching
a rule's target side is not paged while a **source** (an episode of the organisation active at the
deadline W, in any group) matches its source side with the target's values of the `equal` labels;
a target matching both sides is not inhibited by sources that also match the target side, and the
first inhibiting rule wins. To decide exactly as of W:

- the routed ingest versions every episode's instance labels and state in `inhibit_sources` over
  `[effective_from, effective_to)` (a same-tick restatement updates in place), retained until the
  prune floor (the least of now, every group's deadline and every unconsumed event's visibility)
  passes their end; an upgrade backfills them once;
- with inhibition every group, a legacy one too, takes the organisation-wide cutoff;
- a deadline reads the versions in effect at W, holds their rules' rows `FOR SHARE` (uid order),
  drops rules deleted at W and labels each source with its rule's head in effect at W (row
  triggers stamp a version's `effective_at`, a deletion and a restore after the rule row's lock, so
  a racing edit is seen or stamped after W);
- a sent member whose alert (rule and labels) runs at W, inhibited, is **carried** in `nflog` (kept as sent,
  not listed as firing) until the alert ends, when it resolves; `all_resolved` needs nothing carried. The
  alert may run on in another episode (Firing became NoData or Error) and in another group (a route by
  state, a policy save): `inhibit_sources` names it. So the group stays, and no receiver
  hears of an end before there is one. A rule that was deleted, or set not to notify, is a person's word and carries nothing;
- a lineage whose contact point or revision changed is not retired while it has such a member and nothing else
  of the group is active. With something active it is; the new lineage then takes the carried members over
  if the contact point is the same one, and else tells them when they are no longer inhibited.

A silenced alert is a source like any other ([ADR-0098](0098-silences-are-decided-at-the-deadline.md) §10). A simulation for a caller who does not read every rule uses only
the sources of the rules it reads (T16-036).

## Consequences

- An edit never re-pages a receiver that keeps an alert with the same grouping; a moved alert is
  withdrawn silently from the old receiver and paged as `first` at the new one. An inhibited one leaves
  the old receiver only when it ends or is no longer inhibited.
- The simulator and the dispatcher share one compiled tree, so the simulator is exact for the
  routed and head versions.
- A switch locks every group of the organisation for one transaction up to 2 000 open keys;
  beyond, the chunked cut freezes the organisation for the cut's duration instead
  (`bench:policy-cutover`: each chunk at most 1 s, 100 000 keys in at most 20 s).
- Inhibition costs a read of the sources in effect at each deadline of a version with rules, and
  one source version per episode change.
- During a roll after a first save, notifications of that organisation wait for an upgraded
  leader.
- Sticky placement keeps an alert in its group after a `groupBy` edit until it resolves.

## Alternatives considered

| Option | Rejected because |
|---|---|
| The route id in the group key | every route edit re-pages its receivers |
| Carrying lineages across a switch | complex, and a moved alert still pages once at its new receiver |
| A boundary stamped by the save | races ingest and flush: an open save, an event committed before it and ingested after |
| Re-placing on label changes | an alert flapping a label re-pages |
| Retiring every group at a switch | re-pages every receiver on every edit |
| Routing at flush time | groups and deadlines move under decisions already taken |
| Positional route ids | inserting a route renames its siblings |
| An `inhibition_rules` table | a second versioned object, saved, audited and switched apart from the tree it applies to |
| Per-pass source snapshots | a deferred deadline would see the sources of a later pass, not of its W |
| Blocking rule edits during a chunked cut | a cut of many chunks would stall rule authoring; the plan's snapshot gives the same result |
| Placing each chunk against current state | a grouper advance or rule edit between chunks would split the result from the atomic switch's |
| Merging an import into the head | ambiguous for reordered routes; an import replaces the tree as a save does |
