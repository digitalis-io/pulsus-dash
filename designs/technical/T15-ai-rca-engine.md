# T15 — AI RCA engine: stage 1

| | |
|---|---|
| **Status** | Review |
| **Version** | 1.1-rc · 2026-12-15 |
| **Milestone** | M-UI4 (stage 1 as built: own entities, onsets, fenced results) → M-UI4 later parts (the T12 graph, #720; health and edge series, origination, the change feed and compare) |
| **Related ADRs** | [ADR-0082](../adr/0082-stage-1-runs-on-the-alerting-leader-once-per-input-set.md), [ADR-0081](../adr/0081-stage-1-origins-reach-the-grouper-as-timed-results.md), [ADR-0073](../adr/0073-leader-elected-alert-evaluation.md), [ADR-0012](../adr/0012-derived-state-in-postgres.md), [ADR-0015](../adr/0015-go-bff.md) |
| **Source draft** | plans/tech/T15-ai-rca-mcp.md (not tracked); stage 2, the evidence ledger, calibration and MCP stay in the draft |

## 1. Context & problem

[06](../product/06-ai-copilot.md) commits to RCA in two stages: a deterministic, topology-aware
causal engine (stage 1, no model, under 5 s), then a tool-using agent (stage 2). The incident
grouper ([T16](T16-alert-evaluator.md) §4.6) needs stage 1's top origin to score alerts and merge
incidents that share an origin (AI-039, SCN-006); its side of that contract is built
([ADR-0081](../adr/0081-stage-1-origins-reach-the-grouper-as-timed-results.md), T16 §4.6.2). This
document promotes stage 1 from the draft: its target design (§4.1) and the part built in #706
(§4.2), which writes the grouper's origin results from the inputs that exist today and degrades
explicitly for the rest.

## 2. Goals / non-goals

**Goals**
- Ranked candidate origins for an incident, deterministic on their inputs, with no model call.
- One origin result per run for the grouper, fenced on the alerting leader and bound to its
  organisation; a run on unchanged inputs writes nothing.
- Runs on every new incident and on new evidence, within a 5 s budget.
- Explicit degradation for every missing input.

**Non-goals**
- Stage 2 (the agent), the evidence ledger, calibration, the causal sentence and MCP (the draft).
- The entity graph and its production wiring (T12, #720); edge units, health and edge series,
  origination, the change feed and compare (later parts).
- The first notification waiting for stage 1 (T16 §4.8).

## 3. Satisfies

| Requirement | Satisfied by (§) | Verification (T05 gate) |
|---|---|---|
| [AI-001](../product/06-ai-copilot.md#ai-001--rca-triggers) | §4.2 a run per new incident (the grouper's OnCommit) and on new evidence only (the inputs hash, T15-005) | `itest:rca-stage1` (`TestStage1WritesOrigin`, `TestStage1Rerun`) |
| [AI-002](../product/06-ai-copilot.md#ai-002--deterministic-stage-1-within-5-s) | §4.2 deterministic ranking with no model call (T15-001), the 5 s budget (T15-005); partial: own entities and onsets only, the rest degraded (T15-006) | `itest:rca-stage1` (`TestStage1Rerun`, `TestStage1Deadline`; its unit test `TestRankDeterministic` in `make test`) |
| [AI-039](../product/06-ai-copilot.md#ai-039--incident-grouping) | §4.2 the origin results the grouper scores and merges on | `itest:rca-stage1` (`TestStage1Storyboard`, `TestStage1SameEntityMerge`) |
| [SCN-006](../product/13-core-flow-storyboard.md#scn-006--one-incident-not-14-alerts) | §4.2 at the seam: real stage-1 results on a fixture graph; the production-wired replay is #720 | `itest:rca-stage1` (`TestStage1Storyboard`) |

## 4. Design

### 4.1 Stage 1 target

The target engine (from the draft) seeds a scope from the trigger's entities and expands it over
the entity graph (dependencies down 4 hops, up 2, runs-on hosts and co-tenants, managed
dependencies; at most 500 entities). For every entity's health series and every edge's call
series it estimates an onset (two-sided CUSUM against the T12 baseline), forms the anomalous
subgraph Gₐ, measures error origination per service, and scores every candidate (entity or edge)
on time, cover, depth, origination, edge jumps, adjacent changes, infrastructure saturation and an
"unchanged" signal, with weights fitted on the replay corpus and versioned with the engine. It
adds ruled-out evidence and a compare against the baseline. Its output is ranked candidates with
features and evidence, deterministic for an inputs hash over every query result.

### 4.2 As built (#706)

A package `internal/rca` holds the pure stage 1 and its runner; the runner runs on the alerting
leader ([ADR-0082](../adr/0082-stage-1-runs-on-the-alerting-leader-once-per-input-set.md)).

**Inputs.**

| Input | As built | Degradation |
|---|---|---|
| Scope | The incident's own member entities, then the graph's breadth-first search (T15-003) | No graph (`serve` today, #720): own entities only; `degraded` set |
| Onsets | Per entity in scope, the earliest `active_at` (truncated to the millisecond, the precision of the hash and the units; ties break by key) of an active member (of any incident of the organisation) whose instance is pending or firing, within W = [opened − 60 min, max(opened + 5 min, last onset)] | An entity with no current episode in W has no onset |
| Health and edge series, origination, change feed, compare | Not read | Constant for this engine version; units are entities, never edges |

**Ranking (T15-001, T15-002).** The anomalous entities Gₐ are those with an onset. For each
candidate c in Gₐ, Explained(c) is a breadth-first search from c over the scope's edges within
Gₐ, entering x only when onset(x) ≥ onset(c) − 30 s. Score = 0.5 · exp(−(onset(c) − min onset)/60 s)
+ 0.5 · |Explained(c)| / |Gₐ|; ties order by the earlier onset, then the entity key. The top
candidate's unit, entity, onset and Explained set are the result.

**Units (T15-004).** `e<n>:<key>@<onset>`, n the key's character count and the onset in UTC
milliseconds, when that is at most 200 characters; else `h:<40 hex of sha256(key)>@<onset>`. A unit
names one entity's one episode, so two incidents merge only on the same entity's current episode.

**A run (T15-005).** Within 5 s: the graph, then one read-only snapshot (the incident, its
entities, the onsets, its run record and its pending results). The run ends `unchanged` when the
inputs hash equals the run record's, the applied `origin_unit` equals the record's unit and no
result is pending. No write starts after 3 s. The write is the queuing term's fenced transaction:
the grouper's state row and the incident `FOR SHARE`, the inputs read again (changed: `stale`,
queued again), then one result (the top candidate, or a clear when there is none and the incident
has an origin or a result pending) and the run record. The grouper validates the origin episode at
fold ([T16](T16-alert-evaluator.md) §4.6.2).

**Triggers.** The grouper's `OnCommit` after each committed visit (the incidents it changed, open
and unmerged) and the leader's sweep (every 30 s, per organisation, a page of 200 open incidents
after a cursor). The sweep runs under a 2 s budget per pass (the organisation list, pool waits and
pages) plus 500 ms for a page's rollback (past it the connection is dropped and Postgres aborts the
transaction); a sweep the budget cut resumes with the organisations it did not page on the next
pass, the cut one moved to the back with its cursor, and is counted
(`dash_rca_stage1_sweep_cut_total`), so it never holds the leader pass or the lease's progress. A bounded queue (4 096) deduplicates by incident; four workers run one job per incident
at a time. The grouper scores the origin term only while the origin's episode is live and at most
an hour old (T16 §4.6.2).

#### T15-001 — Stage 1 is deterministic on its inputs
**MUST** — Stage 1 MUST rank the same candidates for the same inputs, whatever their order, and
MUST NOT call a model provider.

#### T15-002 — A candidate explains only later onsets
**MUST** — A candidate MUST explain only anomalous entities reached through the scope's edges
whose onsets are at most 30 s before its own.

#### T15-003 — The scope is bounded
**MUST** — The scope MUST be bounded at 4 hops, 500 entities and 10 000 visited entities, and a cut
scope MUST be marked capped.

#### T15-004 — Units are onset-qualified and unambiguous
**MUST** — An origin unit MUST name one entity and one episode start, be 1 to 200 characters, and
never equal the unit of another entity or episode.

#### T15-005 — One fenced result per run, validated at fold
**MUST** — A run MUST write at most one result, in a transaction fenced by the term that queued it
and bound to the incident's organisation; no write MAY start after 3 s; the grouper MUST discard a
result whose origin episode is no longer live; the run record MUST reconcile against the applied
origin (a run is unchanged only when its unit is the incident's applied origin unit and no result
is pending).

#### T15-006 — A missing input degrades explicitly
**MUST** — A run without an input (the graph today) MUST still rank on what it has and MUST record
that it was degraded; a failing graph MUST be counted.

#### T15-007 — No candidate clears an unsupported origin
**MUST** — A run with no candidate MUST clear an origin the incident holds, or one pending, by a
clear result (no unit, entity or explained entity), which never merges.

## 5. Interfaces

`internal/rca`: `Scope`, `Rank`, `Unit`, `Inputs.Hash`, `EngineVersion` (`s1-v2`); `Runner` with
`Enqueue` (the grouper's `incidents.Options.OnCommit`), `Work` (the leader's sweep step, last in
the pass), `EndTerm` (`OnTermEnd`), `Run` (the workers), `RunOne`, `Analyse` and `Drain` (tests).
Outcomes: `written`, `cleared`, `no_candidate`, `unchanged`, `stale`, `not_open`, `timeout`,
`fenced`, `ambiguous`, `error`.

## 6. Data & storage

`incident_origin_results` (ADR-0081) gains `onset`; a clear is unit `''` with no entity and nothing
explained. `incident_origin_runs` holds one row per incident: the inputs hash, engine version,
`degraded`, the unit (null: no candidate), the fence token and `ran_at`
([T11](T11-postgres-schema.md) §4.5, migration 36). The grouper's recovery deletes both.

## 7. Performance budget

A run has 5 s; no write starts after 3 s; the snapshot and the write are a few indexed statements
over the incident's members. Scheduling lag is `dash_job_lag_seconds{job="rca1"}` ([T06](T06-bff-architecture.md) §4.8); PRF-013's gate `load:rca-stage1-lag` holds its p99 ≤ 1 s ([T05](T05-testing-and-performance.md) §7.1).

## 8. Security, tenancy & RBAC

Every read and write is in an organisation-bound transaction (T11-003): RLS on both tables, a
composite foreign key to the incident, so a run never writes another organisation's incident. The
runner is leader-only and needs no user permission (it reads alert state, not tenant data).

## 9. Failure modes & degradation

| Failure | Behaviour |
|---|---|
| Graph error or none | Degraded run on the own entities; `dash_rca_stage1_graph_unavailable_total` |
| Slow analysis or a blocked write | `timeout`, nothing written; the next touch or sweep runs again |
| Term change | `fenced`; the new term's sweep runs it |
| COMMIT outcome unknown | `ambiguous`; the next run reconciles (T15-005) |
| Full queue | `dash_rca_stage1_dropped_total`; the sweep queues it again |
| A slow or blocked sweep | Cut at 2 s per pass, resumed on the next pass; `dash_rca_stage1_sweep_cut_total` |
| A schema-35 leader during the roll | Deletes clears as undecodable and skips the onset check; this release's next run writes the clear again |

## 10. Testing

`itest:rca-stage1` in [T05](T05-testing-and-performance.md) §7.1: stage 1 beside the grouper on
PostgreSQL 15 and 16, with its unit tests (the scope, ranking, units, hash and queue) in
`make test`; `TestStage1ClearOldBinary` under `make itest-old-binary`.

## 11. Rollout

Migration 36 is additive (T11-012). A schema-35 binary serves schema 36 with the roll residual
above.

## 12. Alternatives considered

See ADR-0082: LISTEN on every replica, stage 1 inside the grouper's visit, unfenced writes, bare
entity units and explaining neighbours with no onset.

## 13. Open questions

None.

## 14. Change log

| Version | Date | Change |
|---|---|---|
| 1.0-rc | 2026-12-15 | #706: promoted stage 1 from the draft; §4.1 the target; §4.2 as built (own entities and onsets, units, the fenced runner, the clear); T15-001 to T15-007; [ADR-0082](../adr/0082-stage-1-runs-on-the-alerting-leader-once-per-input-set.md) |
| 1.1-rc | 2026-12-15 | #721: §7 scheduling lag is `dash_job_lag_seconds{job="rca1"}` (T06 §4.8), held at p99 ≤ 1 s by `load:rca-stage1-lag` (T05 §7.1; interim, on the stage-1 lag corpus until #720) |
