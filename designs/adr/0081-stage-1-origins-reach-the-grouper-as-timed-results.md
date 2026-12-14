# ADR-0081: Stage-1 origins reach the grouper as timed results

| | |
|---|---|
| **Status** | Proposed |
| **Amends** | [T16](../technical/T16-alert-evaluator.md) §4.6 (origin term and merges), §4.6.1, §4.15; [T11](../technical/T11-postgres-schema.md) §4.5 (merges, origins, roles, the results table, the guard) |
| **Applies** | [ADR-0073](0073-leader-elected-alert-evaluation.md) (the fenced leader pass), [ADR-0077](0077-policy-groups-by-receiver-and-label-set.md) §3 (placement is sticky), [ADR-0080](0080-incident-groups-wait-for-the-grouper.md) (the frontier, stamps, one group per incident), [ADR-0012](0012-derived-state-in-postgres.md) |
| **Source** | #693 (part 1); its plan reviews r1 and r2 |
| **See** | [06](../product/06-ai-copilot.md) AI-039, [13](../product/13-core-flow-storyboard.md) SCN-006; [T05](../technical/T05-testing-and-performance.md) §7.1 `itest:incident-grouping`, `prop:incident-fold-batching` |

## Context

T16 §4.6 scores an alert against an incident with an **origin** term (T15 stage 1's top candidate
explains the alert's entity) and merges incidents whose stage-1 analyses share an origin unit. The
grouper (#678) folds transition events in event-time order, independent of arrival order and batch
splits, in one fenced transaction per organisation. Stage 1 is an AI call: slow, run on any
replica, and finishing at an arbitrary time after the incident opened. The questions:

- **How a result reaches the fold.** A synchronous stage-1 call inside the fold makes the fold
  impure and the leader's pass wait on an AI provider. A result read "as of now" by each visit makes
  the outcome depend on when the visit ran and on how events were batched around it.
- **When it applies.** A result must not land behind the grouper's committed bounds (the watermark
  and the frontier), or it would be a late decision that changes incidents already folded and
  routed.
- **What a merge may change.** Moving member rows loses history (and the app role has no DELETE on
  them); re-placing groups re-pages (ADR-0077 §3); a human's resolve or a sticky member is final.

## Decision

1. **Results are rows, written by stage 1, consumed by the grouper.** `incident_origin_results`
   (T11 §4.5) holds `(incident, unit, entity, explained)` with `created_at`, written from any
   replica after `ValidateOrigin` (unit 1 to 200 characters, entity ≤ 256, ≤ 500 explained
   entities of 1 to 256, sorted and unique). The grouper reads at most 1 000 per visit, folds the
   settled ones and deletes them in the same fenced transaction; the recovery deletes all.
2. **A result is an event, stamped once at its first read.** `at = max(created_at, w + 1 µs, f)`
   over the committed watermark w and frontier f, written to the row (the app role's only UPDATE
   on it). A fresh stamp is never settled under the bounds already committed, so a result is never
   late; it becomes an `Analysis` event at `at`, folded in event-time order (Cut < Delete < Leave
   < Analysis < Enter, then incident, then id) once the frontier or the watermark passes it. A held
   result never moves a full read's watermark. So the fold stays pure and batch-independent.
3. **An Analysis applies to an open, unmerged incident only.** It sets the incident's origin and
   its members' roles (`origin`, `victim`, `none`), and from then on the origin term scores alerts
   on the entities it explains.
4. **Merges are final and route nothing.** The merge set is the incident and every other open
   incident with the same origin unit, less those with a sticky member or resolved by a human. The
   lowest number survives (T16-042); each other member's interval is combined into the survivor's
   copy (active when either copy is), the loser resolves with `merged_into` naming the survivor,
   and path compression keeps every `merged_into` one hop to an unmerged incident. No member row is
   deleted, no group is re-placed and nothing is sent. The database guard freezes a merged incident
   and its members against any writer, its ack included; re-pointing is allowed, clearing never.
5. **Topology is a per-organisation seam.** `Options.Topology(ctx, org)` returns the visit's hops
   (`GraphHops` over the T12 graph); an error scores the same entity for the visit and is counted.

## Consequences

- Nothing changes a production decision until stage 1 writes a result: one topology hop scores
  0.31 < 0.45. The storyboard (SCN-006) groups through the seams with a test writer and a fixture
  graph, with no grouper change when stage 1 lands (#693 part 2).
- A result folds about one evaluator pass after it is read (with the frontier), else within L; a
  merge is decided at the result's time, so an incident may stay split for that long.
- A schema-34 binary on schema 35 never reads the results (they wait for this release); its
  re-entry of a merged incident is dropped by the guard, leaving that alert in no incident until its
  next Enter (the residual of #695's guard).
- A merged incident is never listed and its detail names the survivor; the backtest's history
  leaves it out. Splits are never automatic: a later result changing an incident's unit only
  changes roles and future merges.

## Alternatives rejected

- **A synchronous stage-1 call in the fold.** Not pure; the leader's pass would wait on an AI call.
- **Results read "as of now".** Arrival-order and batch dependent; a result could land behind the
  committed bounds.
- **Moving member rows on a merge.** No DELETE grant, and the merged incident's history is lost.
- **Re-placing groups on a merge.** Re-pages (ADR-0077 §3).
- **An interim origin heuristic before T15.** It also needs a graph, and would make decisions the
  real stage 1 might contradict.
