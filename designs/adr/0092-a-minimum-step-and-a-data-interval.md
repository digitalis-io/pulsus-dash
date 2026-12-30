# ADR-0092: A minimum step is a step of the ladder, one per panel; a data interval sets the rate window

| | |
|---|---|
| **Status** | Proposed |
| **Amends** | [ADR-0087](0087-range-requests-of-one-length-per-step.md) (the range store's identity: at one step, two rate windows give other values), [ADR-0021](0021-query-planning-is-server-side.md) §1 (`S` is a request member, not 15 s for every query) |
| **Source** | #888 part A3 |
| **See** | [T07](../technical/T07-scene-query-planner.md) T07-003; [T11](../technical/T11-postgres-schema.md) T11-001, T11-015; [T16](../technical/T16-alert-evaluator.md) T16-010, T16-031 |

## Context

The step of a chart follows its width, and the rate window follows the step as if all data arrived every
15 s. For data that arrives once a minute a chart of one hour asks for a step of 15 s and rates over 1 min:
most windows hold one sample, and the chart is empty or in pieces. Boards of other tools carry the interval
of such data per query, and often a least step per panel. Boards made by hand need both as well.

## Decision

1. **Two settings.** A query's *data interval* says how often its data arrives. The step is never finer, and
   its rate windows span at least four of it. A panel's *minimum step* only says that the step is never finer.
   Both are 15 s to 1 d.
2. **Every step stays on the ladder.** The step is the least step of the ladder that is at least the width's
   and at least every interval and minimum of the panel. So ADR-0087's lengths hold: a step has one length and
   one pad, whatever it was chosen for. A minimum of 45 s gives 60 s.
3. **One step per panel.** Series on different grids can't be stacked or joined.
4. **The window is the query's own:** `max(step + S, 4 × S)` with `S` the query's data interval, else 15 s, for
   `$__rate_interval` and for the rate of a bare counter or histogram. An expression's `S` is the largest of its
   inputs'. `$__interval` stays the step and `$__range` the window.
5. **The server plans, the client names `S`.** `scrape_ms` is a member of the PromQL range and instant requests
   and of the LogQL range request. The LogQL range request, whose step comes from the width, also takes
   `min_step_ms`. The log volume has neither.
6. **Identity.** `S` is part of the range store's identity and family key, left out at 15 s: two windows at one
   step never share an entry, and every entry of before keeps its key.
7. **An alert rule keeps it** as `scrapeMs` beside `planStepMs`, and may on an expression too.
   An expression without one takes the largest of the queries it names, through expressions too: the planner decides
   it, so the editor, the API, a document, the preview, the backtest and the evaluator agree. Its own comes first.
   A query copied from a panel into a rule by a re-sync brings its interval, also in place of another text unless the rule's own is longer, and a chart made from a rule has the rule's.
   A re-sync raises the interval an expression has of its own to the largest of its inputs', and never lowers it.
   A variable that the rule doesn't bind refuses the re-sync: without the interval the rule could stay silent. Only a query with an interval of its own keeps that, and Compare says so. A rule made on a panel binds the variable. [T16](../technical/T16-alert-evaluator.md) §4.17 has the whole rule.
8. **A document gets a new version only if it needs it.** A rule with `scrapeMs` is stored at spec version 2, any
   other at 1 with its bytes and hash of before. A server of the previous release therefore reads, saves and
   evaluates every rule without the field during an upgrade. It can't evaluate one with it, so no client writes the
   field before every server knows it.
9. **A rule that a server can't evaluate is counted** on that server: `dash_alerting_rules_skipped{reason}`, set at
   every refresh of the rule cache, leading or not. So it shows before that server leads.

## Consequences

- Boards, requests and rules without the settings are what they were: step, window, keys, bytes.
- The server's part (5, 7 to 9) runs on every server before the boards' part (1 to 3, 6) is released.
- While a rule has version 2, a server of the previous release lists it, but answers a read or write of the
  rule itself (all but its list of versions), and an export that holds it, with 503; if it leads, it leaves the rule out. A roll back past version 2 waits until no rule's head has it.
- **Limits.** A page loaded before the upgrade doesn't know the field, and its save of a rule drops it without a word:
  open pages are loaded again before the first interval is set. An interval below 15 s isn't offered: the ladder starts there. Changing a panel's data interval is no
  drift for a linked rule, as with the plan step (T16-032's hash stays).

## Alternatives considered

| Alternative | Rejected because |
|---|---|
| The exact minimum as the step | A step off the ladder has no length and no pad (ADR-0087), and shares nothing in the range store |
| A step per query | Stacks, joins and tables over time need one grid |
| The data interval from the data source | The API doesn't name it, and it differs by metric within one source (T07 open question 10) |
| Version 2 for every rule | During an upgrade a leader of the previous release would skip every rule that is saved |
| A mark on the skipped rules in the list | The server that skips the rule is the one that doesn't know the mark, and the newer one would need stored state |
