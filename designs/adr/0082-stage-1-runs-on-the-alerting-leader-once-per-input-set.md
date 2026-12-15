# ADR-0082: Stage 1 runs on the alerting leader once per input set

| | |
|---|---|
| **Status** | Proposed |
| **Amends** | [ADR-0081](0081-stage-1-origins-reach-the-grouper-as-timed-results.md) §1 (the clear, results written by the leader) and §3 (the onset checked at fold; reconciliation against the applied origin); [T16](../technical/T16-alert-evaluator.md) §4.6.2; [T11](../technical/T11-postgres-schema.md) §4.5 |
| **Applies** | [ADR-0073](0073-leader-elected-alert-evaluation.md) (the fenced leader term), [ADR-0012](0012-derived-state-in-postgres.md) |
| **Source** | #706; its plan reviews r1 to r5; owner decisions 2026-12-14 |
| **See** | [T15](../technical/T15-ai-rca-engine.md) §4.2, T15-001 to T15-007; [06](../product/06-ai-copilot.md) AI-001, AI-002, AI-039; [13](../product/13-core-flow-storyboard.md) SCN-006 |

## Context

ADR-0081 lets T15 stage 1 write origin results from any replica and the grouper fold them as timed
events. Building the writer (#706) raises the questions ADR-0081 left open:

- **Who runs stage 1, and when.** AI-001 asks for one run per incident and a re-run on new
  evidence only. Replicas would each have to discover new incidents and agree on who runs.
- **What a result may assert.** A result read now may be folded a pass later; by then the episode
  that made its origin may have ended, and an incident may merge on an origin that no longer holds.
- **How an origin goes away.** ADR-0081 has no way to remove an origin; an incident whose only
  onset ended keeps one, and keeps absorbing merges on its unit.
- **What "unchanged" means.** A run that skips writing because its inputs are equal must not hide a
  lost write, a clear a previous release deleted, or a result folded late.

## Decision

1. **Stage 1 runs on the alerting leader.** The grouper calls `OnCommit(w, org, incidents)` after
   each committed visit with the open, unmerged incidents it changed; the leader's last pass step
   sweeps every open incident (a page of 200 per organisation every 30 s, on a rotating cursor).
   A bounded, deduplicated queue feeds four workers, one job per incident at a time. `EndTerm`
   drops the queue and cancels the runs.
2. **A run writes in the queuing term's fenced transaction.** It reads its inputs in one read-only
   snapshot and writes one result and its run record (`incident_origin_runs`: inputs hash, engine
   version, degraded, unit, fence) fenced by the term that queued it (ADR-0073, T16-006), after the
   grouper's state row and the incident `FOR SHARE`. A re-read there whose hash differs ends the
   run as `stale` (queued again); it is an early-out, not the guarantee.
3. **Units are onset-qualified.** A unit names an entity and its episode's start
   (`e<n>:<key>@<onset>`, or a hash form past 200 characters), so incidents merge only on the same
   entity's current episode; an old incident never absorbs a new episode.
4. **Decision A: the onset is checked at fold.** A result carries its origin episode's start
   (`onset`). The grouper, in its visit's transaction, folds a due result only when an active
   member on its entity has a pending or firing instance with that `active_at` (anywhere in the
   organisation); otherwise it deletes the result, counts it obsolete and never merges on it. A
   result without an onset (a test writer) is not checked.
5. **The clear.** A run with no candidate writes a clear (unit `''`, no entity, nothing explained)
   when the incident has an origin or a result pending: the fold removes the origin and the roles
   and never merges; a clear for a merged incident is ignored.
6. **Decision B: `unchanged` reconciles against the applied state.** A run writes nothing only
   when its inputs hash equals the run record's, the incident's applied `origin_unit` equals the
   record's unit (null equals null) and no result is pending; otherwise it writes again. A lost
   write, a clear a previous release deleted and a result folded late are repaired by the next
   touch or sweep.
7. **The recovery deletes the run records** with the results, so the fresh incidents run afresh.

## Consequences

- AI-001 holds: one run per new incident and re-runs only when its inputs (scope, edges, onsets,
  window, degradation, engine version) change, or the applied state disagrees with the record.
- Until the T12 graph is wired (#720), `serve` runs every incident degraded on its own entities:
  same-entity incidents whose episode started within 60 minutes merge; nothing else changes.
- A new incident may page before it merges a pass later (the first notification does not wait for
  stage 1).
- During the roll a schema-35 leader deletes a clear as undecodable and folds a result without the
  onset check; once this release leads, decision B writes the clear again.
- The no-write-after-3 s rule bounds a run near 5 s on a best-effort basis; a commit whose outcome
  is unknown (`ambiguous`) is reconciled by decision B.

## Alternatives rejected

- **LISTEN for new incidents on every replica.** Every replica would discover and race for each
  incident; the leader already sees every commit.
- **Stage 1 inside the grouper's visit.** The fold stays pure (ADR-0081); a run reads more than the
  visit holds and has its own budget.
- **Unfenced writes.** A deposed leader's late write could land after a takeover.
- **Bare entity units.** An old incident would absorb every later episode of its entity.
- **Explaining neighbours with no onset.** An entity that is not anomalous explains nothing.
