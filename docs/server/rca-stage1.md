# RCA stage 1

**Stage 1** of the AI RCA (`internal/rca`, #706) works out where each open incident started, its
**origin**. It does this deterministically and calls no model. It runs on the alerting leader and
writes one **origin result** per run. The [incident grouper](incidents.md#origins-merges-and-roles-693)
folds these results into the incident's origin, its members' roles and merges. This page is for
developers and operators. Users see it in [Alerting](../user/alerting.md#origins-roles-and-merges),
and the runbook is [Operating alerting](../operations/alerting.md#incident-grouping).

Design: [T15](../../designs/technical/T15-ai-rca-engine.md) §4.2 (stage 1 as built, T15-001 to
T15-007), [ADR-0082](../../designs/adr/0082-stage-1-runs-on-the-alerting-leader-once-per-input-set.md)
(the leader-run writer, decisions A and B), which amends
[ADR-0081](../../designs/adr/0081-stage-1-origins-reach-the-grouper-as-timed-results.md);
[T16](../../designs/technical/T16-alert-evaluator.md) §4.6.2 (the grouper's side), T16-006
(fenced writes); [T11](../../designs/technical/T11-postgres-schema.md) §4.5 (migration 36),
T11-003; [ADR-0073](../../designs/adr/0073-leader-elected-alert-evaluation.md);
[T06](../../designs/technical/T06-bff-architecture.md) §4.8 and §7 (the job-lag histogram and the
stage-1 kick-off budget). Requirements: AI-001 (a run per new incident, re-runs on new evidence),
AI-002 (deterministic, no model, 5 s; partial), PRF-013 (its lag gate, interim until #720),
AI-039 and SCN-006 (at the seam).

## What it reads

| Input | As built | When it is missing |
|---|---|---|
| Scope | The incident's member entities (at most 500; a key over 256 characters is dropped). With a graph, a breadth-first search over it, up to 4 hops, 500 entities and 10 000 visited entities, each hop in key order | `serve` has no graph yet (#720): the scope is the incident's own entities and every run is **degraded** |
| Onsets | Truncated to the millisecond (the precision of the hash, the units and the grouper's checks; ties break by key). For each entity in scope, the earliest `active_at` of an alert that is active in any incident of the organisation and whose instance is `pending` or `firing`, within W = [opened − 60 min, max(opened + 5 min, last onset)] | An entity with no current episode in W has no onset and is not anomalous |
| Health and edge series, error origination, the change feed, compare | Not read in this release | Constant for the engine version (`s1-v2`); a candidate is always an entity, never an edge |

`active_at` is the start of an instance's current episode (it is cleared when the episode ends), so
an ended episode gives no onset.

## How it ranks

The anomalous entities are those with an onset. For each candidate c:

- **Explained(c)** is a breadth-first search from c over the scope's edges, within the anomalous
  entities, entering x only when onset(x) ≥ onset(c) − 30 s. It always contains c.
- **Score** = 0.5 · exp(−(onset(c) − earliest onset) / 60 s) + 0.5 · |Explained(c)| / |anomalous|.
- Order: score descending, then the earlier onset, then the entity key.

The result does not depend on the inputs' order (`TestRankDeterministic`). With no graph, every
candidate explains only itself and the earliest onset wins.

## Units

The top candidate's **unit** names its entity and its episode's start:

| Form | When |
|---|---|
| `e<n>:<key>@<onset>`, for example `e7:psp-api@2026-12-01T12:19:40.000Z` | the unit is at most 200 characters (a key of at most 170): n is the key's character count, the onset is UTC to the millisecond |
| `h:<the first 40 hex digits of sha256(key)>@<onset>` | longer keys |

The two prefixes are disjoint and the count marks where the key ends, so two units are equal only
for the same entity's same episode. Incidents merge on equal units, so they merge only on one
entity's current episode. An incident opened more than 60 minutes after that episode started does
not see it.

## One run

`Runner.RunOne` has a 5 s budget:

1. The organisation's graph, if one is configured (none in `serve`).
2. One read-only snapshot (`REPEATABLE READ`) reads the incident, its entities, the onsets, its run
   record and its pending results. An absent, resolved or merged incident ends as `not_open`. If
   the inputs hash equals the run record's, the incident's applied `origin_unit` equals the
   record's unit (null equals null) and no result is pending, the run ends as `unchanged` and writes
   nothing (decision B).
3. No write starts after 3 s (`timeout`).
4. The write runs in the **queuing term's** fenced transaction (`leader.Writer.Write`). It takes the
   grouper's state row `FOR SHARE`, which waits for a visit in flight (no row: `not_open`), then
   the incident `FOR SHARE` (`not_open` if no longer open). It reads the inputs again and, if their
   hash changed, ends as `stale`: nothing is written and the job is queued again. Then it writes
   **one** result and the run record:
   - a top candidate: its unit, entity, Explained set and onset (`written`);
   - no candidate, and the incident has an origin or a result is pending: a **clear**, unit `''`
     with no entity and nothing explained (`cleared`);
   - no candidate and nothing to clear: the run record only (`no_candidate`).
5. If the write fails, the run ends as `fenced` (the term ended), `ambiguous` (COMMIT was issued and
   failed, so it may have committed), `timeout` (a deadline, a statement or lock timeout) or `error`.

The grouper checks every result again at fold. A result whose origin episode ended in the meantime
is discarded as **obsolete** (decision A, [incident grouping](incidents.md#origin-results-adr-0081)).
An applied origin scores the join's origin term only while its episode is live and started at most
an hour before the alert; the episode is compared to the millisecond its unit names.
A lost or ambiguous write, a clear deleted by a previous release, or a result folded late is
repaired by the next run: `unchanged` needs the applied origin to match.

The inputs hash is the SHA-256 of the engine version and a canonical form of the inputs:
degradation, the scope cap, the window (milliseconds), the scope (sorted), the edges (sorted
pairs) and the onsets (by key, milliseconds).

## When it runs

| Trigger | What |
|---|---|
| The grouper's `OnCommit` | After each committed visit: the incidents it changed that are open and not merged, with the pass's writer (new incidents, joins, leaves, re-entries, folded results) |
| The sweep (`Runner.Work`) | The leader pass's last step, at most every 30 s: per organisation, the next 200 open, unmerged incidents after a cursor (by number). The cursor moves to the last one queued; a full queue stops the page there; a short page queued whole wraps to 0. The cursors reset at a term's start. A sweep has 2 s per pass (`SweepBudget`) for the organisation list, pool waits and pages, and each page's rollback another 500 ms at most (past it the connection is dropped and Postgres aborts the transaction), so a sweep ends within 2.5 s. When the budget runs out the sweep stops, counts `dash_rca_stage1_sweep_cut_total` and logs `rca_stage1_sweep_cut` (info). The next pass resumes with the organisations not paged yet; the one cut goes to the back with its cursor kept, so a blocked organisation never starves the others; a cut organisation list is read again on the next pass. A slow database never holds the leader pass or its lease |
| `stale` | The job is queued again |

The queue holds at most 4 096 jobs and keeps one per incident. A full queue drops the rest and
counts them; the sweep queues them again. Every open incident is queued within ⌈open / 200⌉ sweeps,
plus one sweep per drop. Four workers run the jobs for the process lifetime, one job per incident at
a time. Each run is bound to its term: `EndTerm` (the leader's `OnTermEnd`) drops the queue and the
cursors and cancels the runs in flight. A job queued by an older term is dropped.

A job's **lag** is the time from its entering the queue to a worker starting its run, observed
once per run in `dash_job_lag_seconds{job="rca1"}`; an incident queued again while it waits keeps
its first stamp.

## Configuration

Nothing to configure. `rca.Options` fixes Workers 4, Queue 4 096, Sweep 30 s and Page 200, and
`Graph` nil (no graph until #720). The constants are in `internal/rca/stage1.go`: `MaxDepth` 4,
`MaxScope` 500, `MaxVisited` 10 000, `OnsetSlack` 30 s, `TimeScale` 60 s, `Before` 60 min,
`After` 5 min, `Budget` 5 s, `WriteFrom` 3 s, `SweepBudget` 2 s, `EngineVersion` `s1-v2`.

## Tables

- `incident_origin_results` ([migration 36](database.md#schema-migration-36)) gains `onset`. A
  clear has unit `''`, no entity and nothing explained. The grouper deletes each result when it
  folds it.
- `incident_origin_runs` holds one row per incident: `inputs_hash`, `engine_version`, `degraded`,
  `unit` (null: no candidate), `fencing` (the run's term) and `ran_at`. RLS and a composite foreign
  key keep it in the incident's organisation. The grouper's recovery deletes all of them, together
  with the results.

## Metrics and logs

| Metric | Type | Meaning |
|---|---|---|
| `dash_rca_stage1_runs_total{outcome}` | counter | runs by outcome: `written`, `cleared`, `no_candidate`, `unchanged`, `stale`, `not_open`, `timeout`, `fenced`, `ambiguous`, `error` |
| `dash_rca_stage1_duration_seconds` | histogram | run durations, buckets from 0.01 s to 8 s |
| `dash_rca_stage1_dropped_total` | counter | jobs not queued because the queue was full |
| `dash_rca_stage1_graph_unavailable_total` | counter | runs whose graph failed (they ran degraded) |
| `dash_rca_stage1_sweep_cut_total` | counter | sweeps stopped by their 2 s budget (resumed on the next pass) |
| `dash_job_lag_seconds{job="rca1"}` | histogram | per run, the time from the job entering the queue (`OnCommit`, the sweep, a `stale` re-queue; an incident queued again keeps its first stamp) to its run starting; buckets from 5 ms to 30 s with 1 s exactly among them. The vec is shared by the process's job kinds (T06 §4.8); `serve` registers it, and the series is exported at 0 from start-up |
| `dash_alerting_incident_origin_obsolete_total` | counter | results the grouper discarded at fold ([incident grouping](incidents.md#metrics-and-logs)) |

Logs: `rca_stage1_failed` (warn: `org`, `incident`, `outcome` (`timeout`, `ambiguous` or
`error`), `duration_ms`, `error`), `rca_stage1_ran` (debug: `org`, `incident`, `outcome`,
`duration_ms`, `unit`), `rca_stage1_graph_unavailable` (warn: `org`, `error`) and
`rca_stage1_sweep_failed` (warn: `stage`, `org`, `error`) and `rca_stage1_sweep_cut` (info: `stage`,
`org`, `budget_ms`).

## Limits

- Without a graph (`serve` until #720), stage 1 explains only an incident's own entities. Two
  incidents merge only when their earliest onsets are the same entity's same episode, started
  within the 60 minutes before the later incident opened.
- 500 entities per scope (marked capped). 5 s per run on a best-effort basis: no write starts after
  3 s, and the fenced transaction has 2 s.
- A new incident may page before it merges, a few seconds later. The first notification does not
  wait for stage 1.
- PRF-013's gate `load:rca-stage1-lag` runs on the stage-1 lag corpus (12 storyboard scenarios,
  fixture graph); it moves to the replay corpus with #720
  ([build and CI](../development/build-and-ci.md#load-rca-stage1-lag)).
- A stalled queue is invisible to `dash_job_lag_seconds`: a job is observed only when its run
  starts, so a backed-up or stuck queue shows no lag until jobs start. Watch the rate of
  `dash_rca_stage1_runs_total` next to it ([operating alerting](../operations/alerting.md#incident-grouping)).

## The roll (schema 35 to 36)

A schema-35 leader does not run stage 1. It deletes a clear as undecodable (`decode`) and folds a
result without the onset check. Once this release leads, decision B writes the clear again on the
next touch or sweep (`TestStage1ClearOldBinary`).

## Tests

Unit (`make test`): `TestScope`, `TestRankStoryboard`, `TestRankOnsetSlack`,
`TestRankOnsetSlackTies`, `TestRankDeterministic`, `TestUnit`, `TestInputsHash` and
`TestRunnerQueue`, `TestJobLagObserved`, `TestJobLagEndTermUnobserved` and `TestJobLagShared`
(`internal/rca`); `TestNewJobLag` and `TestJobLagWithin` (`internal/telemetry`); `TestFoldOriginClear` and the clears in
`prop:incident-fold-batching` (`internal/alerting/incidents`).

`itest:rca-stage1` (PostgreSQL 15 and 16, `internal/rca`, beside the grouper on a settable clock):
`TestStage1WritesOrigin`, `TestStage1Rerun`, `TestStage1ReentryEpisode`,
`TestStage1SameEntityMerge`, `TestStage1OldEpisodeNoMerge`, `TestStage1NotOpen`,
`TestUnchangedNeedsUnit`, `TestStage1StaleSnapshot`, `TestFoldValidatesOrigin`,
`TestPendingThenNoCandidate`, `TestClearRacesMerge`, `TestStage1StaleInputs`, `TestStage1Clear`,
`TestStage1Takeover`, `TestStage1Deadline`, `TestStage1Sweep`, `TestStage1SweepBudget` (a sweep blocked on a lock or the pool returns within 2 s and resumes), `TestStage1SweepSlowRollback` (a stalled rollback: within 2.5 s), `TestStage1SweepRotatesCut` (a blocked organisation does not starve the next; a cut list is retried), `TestStage1OnsetMillisecondSwap` and `TestStage1Storyboard` (SCN-006 at
the seam: the storyboard's 14 alerts on a fixture graph end as INC-1 with three incidents merged
into it, 14 active alerts, 3 origin and 11 victim roles, and one job-lag observation per run); `TestMigration36`,
`TestSchemaConventions` and `TestRLSCrossOrg` (`internal/store`); `TestRecoveryDropsOriginRuns`
(`internal/alerting/dispatch`); `TestGrouperOnCommit` (`itest:incident-grouping`);
`TestServeGroupsWithoutDelivery` (stage 1 sets the origin in `serve`, and its runs reach `dash_job_lag_seconds{job="rca1"}` on the admin listener, #721); and
`TestServeSweepBlockedKeepsLease` (a sweep blocked on every page keeps the lease renewed and the passes going); `TestFoldOriginJoinAgeAndLiveness` and `TestGrouperOriginUnsupportedNoJoin` (the origin term); and `TestStage1ClearOldBinary` (`make itest-old-binary`).

`load:rca-stage1-lag` (`make load-rca-stage1-lag`, no `-race`): `TestStage1LagLoad` replays the
lag corpus with the production runner and holds `dash_job_lag_seconds{job="rca1"}` at p99 ≤ 1 s
([build and CI](../development/build-and-ci.md#load-rca-stage1-lag)).
