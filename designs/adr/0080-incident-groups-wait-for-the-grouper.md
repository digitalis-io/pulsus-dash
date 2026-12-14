# ADR-0080: Incident groups wait for the grouper

| | |
|---|---|
| **Status** | Proposed |
| **Amends** | [ADR-0077](0077-policy-groups-by-receiver-and-label-set.md) §1 (a group of an incident node is keyed by the incident, decided once per reference); [T16](../technical/T16-alert-evaluator.md) §4.6.1, §4.8.1; [T11](../technical/T11-postgres-schema.md) §4.5, §4.13.1 |
| **Applies** | [ADR-0073](0073-leader-elected-alert-evaluation.md) (the fenced leader pass: evaluator, grouper, dispatcher), [ADR-0076](0076-notification-episodes-and-lineages.md) (episodes, placement at open, nflog keys) |
| **Source** | #694; its plan reviews r1 to r3 |
| **See** | [07](../product/07-alerting.md) ALR-074, SCN-006; [T05](../technical/T05-testing-and-performance.md) §7.1 `itest:incident-routing`, `e2e:one-page-per-incident` |

## Context

ALR-074 asks for one page per incident: 14 related alerts of several rules on one entity must be
one notification. Incidents are decided by the grouper (#678), a leader step between the evaluator
and the dispatcher that folds transition events in event-time order behind a 2-minute watermark L,
so arrival order never changes an incident. Routing by incident therefore has to answer four
questions:

- **When.** The dispatcher places an episode when it opens (ADR-0077 §3). If it places it before
  the grouper folded its event, the incident is unknown. Waiting for the watermark delays every
  page by L, which defeats a 10 s `group_wait`; a shorter L lets late decisions change incidents.
- **Which group.** An incident can gain members and, after a recovery, be cut and replaced; an
  episode placed earlier must not move (ADR-0077 §3: no re-page), and a later episode of the same
  incident must join the group its first episode chose, whichever leader places it.
- **What if the grouper stalls.** A page must never wait indefinitely for grouping.
- **What the payload may say.** An incident spans receivers whose data scopes differ.

## Decision

1. **A frontier, so the grouper keeps up.** The evaluator publishes, at the end of each pass and
   per organisation, a frontier F: every transition event timed strictly before F is committed (the
   earliest of the pass time, the ticks of jobs in flight and the due ticks, floored to the
   microsecond). The grouper settles an event when it is at or before its watermark **or before
   F**, and persists the frontier it used. The evaluator never dispatches a tick below its
   organisation's floor (the highest frontier it published or the grouper persisted): a due tick
   below it runs at the floor's next whole millisecond. So with no tick in flight an event folds in
   the pass that commits it; L is unchanged.
2. **Stamps.** The grouper stamps each state transition it folds with the incident it touched
   (`alert_transitions.incident_id`, written once, the app role's only UPDATE there) and keeps
   `alert_instances.incident_id` on the incident each alert is active in. A recovery stamps nothing
   and maps the instances to the incidents of their fresh Enters. An episode's incident is the
   newest stamp at or before its start (none after a Leave); without one at or after the recovery's
   `gap_until` (a recovery, or a transition a previous release folded unstamped), the one incident
   whose membership of the alert covers the episode's start, so an incident built before the
   upgrade routes as one; none or more than one is no incident (never a guess).
3. **The ingest waits for the grouper, bounded.** The dispatcher's ingest of an organisation whose
   routed version, or pending cut's target, has an incident node folds only the events before the
   first unconsumed transition event above G, the grouper's settled point (its cursor, or below
   its lowest held event), while that event is younger than `MaxHold` = L + 30 s. Past that, it
   ingests as usual. Events the grouper never folds (heartbeat, meta, flag) and other
   organisations never wait. A switch to a version with an incident node waits likewise for every
   transition up to E_B of an alert with an open episode, consumed or not.
4. **One group per (incident, reference), decided once.** An episode with an incident placed at an
   incident node of reference R joins the group recorded for (incident, R) in `incident_routes`;
   with none, the earliest fallback group of a member episode of that incident at R, else
   `r1|R|@incident=<id>`; the choice is recorded with `ON CONFLICT DO NOTHING` and read back. An
   episode without an incident goes to its rule's fallback group `r1|R|@rule=<id>`, recorded in
   `incident_route_fallbacks`. Placement stays sticky.
5. **The payload carries the number only.** An incident group's notification carries
   `incident: {id: "INC-n"}`, set only when the key is an incident key, the incident is the
   organisation's (read under its RLS) and every alert is an episode of the group. Templates see
   `.Incident.ID` and `.Incident.Title`, the routed alerts' common `alertname`. The incident's own
   title, members and entities are never read.
6. **Routes created in the policy editor group by incident** unless their `groupBy` is set;
   existing routes and the root are unchanged.

## Consequences

- With no tick in flight, a page goes at visible + `group_wait`; a tick in flight delays it by its
  remaining run (at most the query timeout, 30 s); with no progress published (a term starting, a
  grouper behind), by up to L. Only organisations with an incident node pay this.
- A grouper stalled past `MaxHold` turns new alerts into per-rule pages, noisier but never silent,
  counted in `dash_alerting_incident_route_fallback_total{reason="hold_expired"}`. Once grouped, the
  incident adopts the earliest such group, so it keeps one group per reference. A new member whose
  Enter was not grouped within `MaxHold` still pages in its rule's group though its incident has one
  (the residual).
- A takeover between the grouper's commit and the ingest re-reads the same stamps and records: the
  same group and the same nflog key, so one page (T16-013).
- A previous-release leader cannot load an `@incident` tree and routes nothing for that
  organisation until upgraded: such trees are saved after the roll.
- A rule deletion is not an evaluator event: one committed after the grouper's read but timed
  before the frontier is applied on a later visit, after events past it.

## Alternatives rejected

- **A shorter L.** Late decisions would change incidents after their pages.
- **Grouping in the dispatcher.** A second source of incidents, disagreeing with the grouper's.
- **Eager Enter folding** (fold each Enter at once, fix up later): arrival-order dependent.
- **Re-placing an episode when its incident changes.** Re-pages (ADR-0077 §3).
- **Capping the frontier by every rule's earliest tick, or lowering it in rule transactions.** A
  rule created after the publish is unseen; a safe cap is `now − max interval`, which loses the
  fast path; a lowered frontier cannot undo events already folded past it.
