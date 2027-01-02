# T07 — Scene query planner

| | |
|---|---|
| **Status** | Review |
| **Version** | 1.55-rc · 2027-01-02 |
| **Milestone** | M-UI1 (metrics, step/level, dedupe, cancel, passes P0–P4, human budgets, expressions) → M-UI2 (all signals, R2/R9 fallbacks, fusion, approach prefetch) → M-UI3 (local placement, R5/R6 fallbacks, Postgres fallback pyramids, level-split) → M-UI4 (virtual sources, BFF joins, agent budgets) → M-UI5 (Board variables, 200 viewports) |
| **Related ADRs** | [ADR-0015](../adr/0015-go-bff.md), [ADR-0014](../adr/0014-typescript-react-web-client.md) (supersede ADR-0001), [ADR-0005](../adr/0005-arrow-wire-format.md), [ADR-0006](../adr/0006-pulsusdb-and-postgres.md), [ADR-0012](../adr/0012-derived-state-in-postgres.md), [ADR-0013](../adr/0013-metrics-data-scopes.md), [ADR-0021](../adr/0021-query-planning-is-server-side.md), [ADR-0070](../adr/0070-stable-top-k-in-the-bff.md) |
| **Source draft** | plans/tech/T07-scene-query-planner.md (not tracked) |

## 0. Applicability under ADR-0015 and ADR-0014 (2026-11-19)

The planner runs in the Go BFF ([ADR-0015](../adr/0015-go-bff.md)); the browser is a TS application
with the chart engine later ([ADR-0014](../adr/0014-typescript-react-web-client.md)). The pipeline,
the rules T07-001 to T07-032 and the budgets stand, except that every rule or structure that needs a
parsed query applies only from the later parser design (table below). Rust specifics map as follows:

| Was | Now |
|---|---|
| `dash-planner` crate | Go package `internal/planner` |
| `pulsus-plan` IR shared with the browser (WASM) | **Not shared.** §5.2 is authoritative as a data shape (the **v1 IR** of §5.2 now; the parsed IR of §5.2 from the parser design), implemented as Go types in `internal/planner/ir` and used in-process by T15 and T16. T13 (draft), the browser's local engine, receives `LogicalQuery` in the JSON form published in `api/openapi.yaml` and is held to the same semantics by fixtures in `wire/fixtures/plan/`; T13 is revised before M-UI3 |
| Parser crates in §4.2 | PromQL is parsed in `internal/pulsusdb/prom` with the upstream Go PromQL parser, **for the planning shape only** ([ADR-0021](../adr/0021-query-planning-is-server-side.md)). LogQL is read by the in-house selector reader of `internal/pulsusdb/logs`, for Classify only; TraceQL stays opaque |
| `dash-vsrc`, `pulsus-colexec` (virtual sources, M-UI4) | Go packages `internal/vsrc` and `internal/colexec`; T07-021 stands |
| Rust code blocks (§5) | Normative as data shapes; the wire form is the OpenAPI schema |
| Frames to the browser | JSON frames until the engine (#68), then Arrow ([T04](T04-wire-format-and-data-plane.md) §0) |
| Hidden tab via the shim | `document.visibilityState` in the TS application |

**v1: queries are opaque except for the planning rewrites.** No part of the planner normalises,
fuses or re-prints query text. The only rewrites are the closed list of
[ADR-0021](../adr/0021-query-planning-is-server-side.md): variable and macro substitution, the
PromQL counter and histogram rate wraps of the exact source bytes, and (from
[ADR-0070](../adr/0070-stable-top-k-in-the-bff.md), T07-032) the stable top-k unwrap of a ranked
range query, which sends the exact bytes of the top-k's inner expression. `LogicalKey` hashes the
planned text and the request's rank. Where a source doesn't give all series of a text, T07-043 puts a choice of the highest round its exact bytes. A query is the **v1 IR** of §5.2: an `OpaqueQuery{lang, kind, text}` whose `text` is sent to
PulsusDB byte-for-byte as planned (after substitution by the language module, M-UI1, ADR-0021).

| Planner feature | v1 behaviour (no parse) | From the parser design |
|---|---|---|
| Identity (§4.2) | `LogicalKey = xxh3_128(signal, lang, kind, text bytes, shape, rank)` on the **exact** text: no trimming, no whitespace or comment normalisation; `rank` is the stable top-k statistic of the request (T07-032), empty for none, so a ranked and a per-step answer of one text are two keys | Canonical printing (§4.2) |
| Stable top-k (T07-032, #543) | A range request with `rank` and a top-k on the spine of §4.15 sends the inner expression and keeps one set in the BFF; anything else runs as written and says why | — |
| Planning rewrites | `prom.Plan` / `logs.Plan` (ADR-0021) | unchanged |
| Step, level, alignment (§4.3, T07-003, T07-004) | Unchanged: they depend on the viewport range and width, not on the text | — |
| Exactness prediction (§4.3, T07-005) | `Predicted{level}` from the range→level rule alone (`predict_exactness(level)`); `RawExact` only when the level is `None` | Per-function rollup eligibility |
| Dedupe (§4.4, T07-007) | Identity, range union and display derivation on the exact-text key | — |
| Classification (§4.11.2) | Always `SourceClass::PulsusDb` | `Virtual`, `Mixed` |
| Reserved names (T07-020) | Text containing `ALERTS`, `ALERTS_FOR_STATE` or `pulsus_anomaly_score` as a whole word, or the bytes `source="pulsus-dash"`, is refused with `virtual_unsupported` by the `VirtualGuardLayer` byte match before dispatch. This may refuse a query that only mentions the name inside a string; the refusal says so. The v1 guard also screens the editor-completion inputs (`match[]`, `metric`) with the same byte match (#62). LogQL (#121): `logs.Prepare` refuses a `#` outside strings with 400 `query.invalid` (positioned at the `#`) before the reserved-selector check, so a text such as `# {source="pulsus-dash"}` LF `{app="x"}` gets `query.invalid`, not `virtual_unsupported`. Either refusal comes before any upstream request, so the guarantee that nothing reserved is dispatched holds. Every reserved selector in a text that row 9b does not refuse is still refused with `virtual_unsupported`, by Classify or by the byte match | Virtual resolution |
| Fusion (§4.4, T07-006), virtual sources and joins (§4.11, T07-021 to T07-023), selector-based estimates (§4.8), metrics-family scopes (T07-015) | Not available | All of these |
| Expressions (§4.14, T07-030) | v1 form in §4.14: the client sends the expanded expression as one query text | Operand reuse (T07-030) |
| Log volume (#65) | The BFF wraps the text byte for byte as the single operand of a fixed template, `sum by (level, detected_level) (count_over_time(` + text + newline + `\| drop __error__ [<step>s]))`, with a newline before the suffix as in §4.14. The template is applied by `logs.Plan` (`KindVolume`, #116); `planned.query` is the composed text. Nothing is parsed or rewritten inside the text; an error position inside the text maps back into it, and one inside the template has no position (ADR-0021 §3) | — |
| Scope rewrite (§4.7, T07-014) | The v1 `ScopeRewriter` returns the text unchanged with a full-tenant `ScopeProof` for an unrestricted principal and refuses every restricted principal with `scope_denied` (T07-002) | T10 (draft), M-UI6 |
| Native operations (§4.12: R2, R4, R5, R6, R9; from M-UI2) | Built by text composition from structured inputs Dash holds (catalogue, Context, templates), never from parsing user text. An operation that would need a selector *extracted from* a user query is unavailable | Selector extraction |
| Validation | PulsusDB's parse error, at the position PulsusDB returns or on the whole query, mapped to the error envelope ([T09](T09-query-editors.md) §0) | — |

Test: `unit:planner-opaque-key`: the planned texts ``up # note`` + newline + ``+ up`` and
``up # note + up`` get different `LogicalKey`s; byte-identical planned texts share one physical
query; the `query` parameter sent to `pulsus-fake` equals the planned text (`planned.query`)
byte-for-byte; a restricted principal gets
`scope_denied` and no request.

The **later parser design** is decided before the first milestone that needs one of the features
above (fusion, M-UI2). The candidates are the browser's WASM build of PulsusDB's parser crates
([ADR-0014](../adr/0014-typescript-react-web-client.md) §2) supplying a parsed form with the query,
or a server-side parser; a server-side parser needs a new ADR that amends ADR-0015.

## 1. Context & problem

A panel in a classic dashboard tool issues its own query. A Pulsus **scene** ([02 §2](../product/02-information-architecture.md)),
whether Atlas, Lens, Board or workbench, contains up to 200 viewports (PRF-022). Their data needs
overlap heavily: a Lens shows the same RED series as a sparkline, a main chart and a pod strip, and a
Board's variables fan the same template across entities. The camera moves continuously, so the set of
needed data changes 60 times a second.

The planner turns "what is visible, at what pixel resolution, and what is the camera approaching"
into the smallest set of requests that fills it, in passes (cached → local → coarse → fine →
prefetch). It cancels whatever the camera has left behind. It is the main reason Dash can hold the
[09](../product/09-performance-contract.md) latency targets without overloading PulsusDB.

Since decision D2 ([ADR-0012](../adr/0012-derived-state-in-postgres.md)), the planner has a second
backend. Dash-derived state (alert history, alert state, anomaly scores, Dash change events) lives in
Postgres and is queried through the **same interface** as telemetry: the reserved selectors
`ALERTS`, `ALERTS_FOR_STATE`, `pulsus_anomaly_score` and `{source="pulsus-dash"}` resolve to
Postgres-backed **virtual sources**, evaluated in the BFF and joinable with PulsusDB series within
documented limits (§4.11). Fallback pyramids for a PulsusDB without R4 are Postgres Arrow tiles
(§4.12).

The planner runs in the Go BFF ([T06](T06-bff-architecture.md) §4.1, `internal/planner`). Its IR
(§5.2) is Go types; the browser's local engine (T13 (draft)) receives the same logical plan in its
JSON form and is held to the same semantics by shared fixtures (§0).

## 2. Goals / non-goals

**Goals**
- Step from pixel width, aligned to PulsusDB's rollup levels and grids, so answers are exact where
  possible and cache-friendly everywhere.
- Deduplicate and merge across all viewports of a scene, and across sessions through singleflight
  ([T06](T06-bff-architecture.md) §4.4).
- Progressive passes with explicit exactness labels (⚡ local · ☁ server · ✓ exact,
  [09 §6](../product/09-performance-contract.md)).
- Cancel on supersede within one frame of the browser's intent changing.
- Per-user and per-agent budgets, enforced before execution using R14-fallback estimates.
- One authoritative insertion point for RBAC rewriting (T10 (draft)).
- Postgres-backed virtual sources and BFF joins, behind the same query interface.
- A concrete fallback plan for each PulsusDB gap: R2, R4, R5, R6, R9, R13 and R14.
- An explain view that shows the whole plan.

**Non-goals**
- PulsusDB query-language semantics. PulsusDB evaluates PromQL, LogQL and TraceQL; the planner only
  sets parameters and, from the parser design (§0), rewrites selectors (scope, grouping fusion). The exception is the documented PromQL
  and LogQL subset the BFF evaluates over virtual sources and joins (§4.11).
- Wire framing ([T04](T04-wire-format-and-data-plane.md)), the local executor (T13 (draft)), query
  editors ([T09](T09-query-editors.md)).
- Alert evaluation semantics ([T16](T16-alert-evaluator.md)); the evaluator submits
  `Purpose::Alert` queries through this planner.

## 3. Satisfies

| Requirement | Satisfied by (§) | Verification (T05 gate) |
|---|---|---|
| [PRF-006](../product/09-performance-contract.md#prf-006--no-interaction-waits-on-the-network) | §4.5, §4.6 (P0/P1 placements; refinement never blocks) | `e2e:network-zero-after-paint`: with the network throttled to 0 B/s after first paint, scripted pan/zoom/scrub issue no blocking request; restoring the network refines without interrupting input |
| [PRF-026](../product/09-performance-contract.md#prf-026--show-cached-marked-stale) | §4.5 (held-tile bloom), §4.6 (P0 cached) | `e2e:reopen-cached-hatched`: re-opening a scene with a 2 s network delay paints IndexedDB tiles hatched in the first frame; `itest:planner-held-tiles` (only missing tiles are physicalised) |
| [PRF-027](../product/09-performance-contract.md#prf-027--coarse-first) | §4.3 (`resolve`, coarse = width/4), T07-003 | `prop:planner-resolve`: for every (range, px, level table), the P2 step ≈ range / (px / 4) within one rollup level, is a multiple of the level width, and is ≤ the interval cap; fixture 1 200 px × 1 h gives 12–15 s |
| [PRF-028](../product/09-performance-contract.md#prf-028--refine-and-pre-fetch-neighbours) | §4.6 (P3 fine, P4 flank ±1 window) | `itest:planner-flank`: after full refinement, panning one window left/right issues no new physical query and paints full resolution in the first frame; v1: `e2e:board-context` (at most coarse + fine per line text until the context gate opens; after it, a one-window pan sends no request at the view's step for the revealed window) |
| [PRF-030](../product/09-performance-contract.md#prf-030--cancel-superseded-requests) | §4.6 (generations, supersede, linger), T07-009, T07-010 | `itest:planner-cancel`: 10 window changes in 1 s against seeded PulsusDB give 9 cancelled physical queries and only the last window's frames painted; `replay:no-stale-paint` (generation invariant) |
| [PRF-031](../product/09-performance-contract.md#prf-031--truncation-honesty) | §4.13, T07-027 | `itest:422-narrow-hint`: a seeded `422` surfaces a "too broad" error with a narrowing hint that re-issues a narrower query; seeded `truncated=true` sets the partial-data badge |
| [PRF-024](../product/09-performance-contract.md#prf-024--graceful-degradation-under-memory-pressure) | §4.13 (memory-pressure replan), T07-029 | `e2e:memory-pressure-rollup`: induced pressure sends `Pressure{level}`; affected viewports are re-planned to rollup data within 1 s and their source badge changes (T01/T04 co-own) |
| [AUD-041](../product/01a-audiences-and-perspectives.md#aud-041--show-data-trust) | §4.6 (Completeness per viewport, `data_age_ms`) | `itest:completeness-trailer` (T06 co-owns) |
| [VIZ-027](../product/05-visualisation-catalogue.md#viz-027--coverage-meter-on-every-viewport) | §4.6, §4.11, §4.12, T07-024 | `itest:coverage-labels`: each fallback (R2, R5, R6, R9, Postgres pyramids, virtual sources, withheld families) produces a non-empty coverage label; a complete result reports 100 % |
| [SRF-028](../product/04-surfaces.md#srf-028--query-explain) | §4.10 (plan explain, on-demand PulsusDB explain) | `itest:explain-matches-headers`: for a seeded 7-day query, the explain view's rollup, rows read and server time equal the PulsusDB explain response |
| [SRF-079](../product/04-surfaces.md#srf-079--stable-top-k-over-the-visible-range) | §4.15, T07-032, §4.14 (sources not ranked) | `unit:stable-topk-detect`, `unit:stable-topk-select`, `itest:stable-topk`, `itest:stable-topk-collide`, `itest:stable-topk-cap`, `itest:stable-topk-decline`, `itest:plan-authority` (ranked and fallback), `bench:stable-topk-select` |
| [VIZ-153](../product/05-visualisation-catalogue.md#viz-153--a-chart-of-many-series-says-how-many-it-shows) | T07-043, T07-044 | `unit:top-rest`, `itest:top-rest`, `unit:panel-shown`, `unit:panel-shown-menu`, `unit:prom-shown`, `unit:shown-field`, `e2e:series-shown` |
| [SRF-030](../product/04-surfaces.md#srf-030--metrics-auto-vis-and-multiple-queries) | §4.14 (multi-query expressions), T07-030; §4.16, T07-043 | `itest:planner-expressions`: queries A and B plus `A / B` return three result sets; in v1 (§0) from three physical queries with the expression sent as expanded text (§4.14), including `unit:expr-expand-line-comment`, and from two once T07-030 applies; the expression equals PulsusDB's own `A / B` within float tolerance |
| [INT-028](../product/03-interaction-model.md#int-028--live-mode) | §4.13 (LIVE head refresh), T07-028 | `itest:planner-live-refresh`: in LIVE, only the head tile is re-fetched each step, by delta; a hidden tab suspends refresh |
| [INT-030](../product/03-interaction-model.md#int-030--comparison-baseline-ghost) | §4.1 (Context baseline), §4.4 | `itest:planner-baseline`: toggling the baseline ghost plans one extra physical query per series query (shifted range), served from cache when already held |
| [IA-002](../product/02-information-architecture.md#ia-002--context-is-the-one-state-every-view-reads) | §5.1 (`Context` in every plan) | `itest:planner-context`: changing any Context member re-plans every viewport that reads it and no other |
| [PRF-010](../product/09-performance-contract.md#prf-010--warm-navigation-to-first-coarse-lens-data) | §4.6, §4.9, §7 | `load:synthetic-lens` p75 first coarse < 300 ms on seeded PulsusDB |
| [PRF-011](../product/09-performance-contract.md#prf-011--lens-fully-refined) | §4.6, §7 | `load:synthetic-lens` p75 fully refined < 1.5 s |
| [PRF-034](../product/09-performance-contract.md#prf-034--synthetic-lens-load) | §10 | `load:synthetic-lens` runs in CI and fails on PRF-010/PRF-011 regressions (T05 owns the harness) |
| [SRF-009](../product/04-surfaces.md#srf-009--lens-first-paint-and-refinement) | §4.6, §4.9, §7 | `load:synthetic-lens` (p95 targets as written in SRF-009; see §13 Q6) |
| [PRF-029](../product/09-performance-contract.md#prf-029--approach-pre-fetch) | §4.9, T07-019 | `replay:approach-prefetch`: a 300 ms dwell issues the coarse Lens plan; the dive paints coarse data in the first frame; prefetch hit rate ≥ 70 % |
| [INT-022](../product/03-interaction-model.md#int-022--pre-fetch-on-approach) | §4.9 | `replay:approach-prefetch` |
| [PRF-022](../product/09-performance-contract.md#prf-022--200-viewports-per-board) | §4.6 (visibility), T07-012 | `itest:planner-offscreen`: a 200-viewport board plan issues 0 physical queries for viewports beyond 1 viewport-height off-screen |
| [SRF-016](../product/04-surfaces.md#srf-016--lazy-collapsed-sections) | §4.6, T07-012 | `itest:planner-collapsed`: a collapsed section of 10 viewports issues no physical query |
| [SRF-017](../product/04-surfaces.md#srf-017--variables) | §4.1 (variable dependency index), T07-013, T07-031 | `itest:planner-variables`: changing `$region` on a 30-viewport board where 5 use it re-plans exactly 5 (owed); v1 (#289): `unit:board-variables-run`, `unit:var-render`, `unit:regex-probe-guard`, `itest:variable-values` |
| [SRF-080](../product/04-surfaces.md#srf-080--titles-show-the-picked-values) | T07-013 (a pick in a title asks for nothing), `client/src/boards/shownTitle.ts` | `unit:shown-title`, `unit:board-titles`, `e2e:board-variables` |
| [PRF-025](../product/09-performance-contract.md#prf-025--local-first-analytics) | §4.5 (local placement), §4.12 (Postgres fallback pyramids) | `itest:planner-local-first` (Exact answerability issues no remote query; server refinement uses the same `LogicalQuery`); `itest:no-pulsusdb-writes` |
| [EST-043](../product/15-estate-navigation.md#est-043--fetch-plan-budgets-and-timing) | §4.1, §4.8 (Background and Prefetch budgets per level) | `itest:fetch-plan-levels` ([T12](T12-entity-catalogue.md) co-owns Table 15-6) |
| [SRF-044](../product/04-surfaces.md#srf-044--traceql-metrics-and-service-graph-slice), [SRF-087](../product/04-surfaces.md#srf-087--a-map-of-calls) | §4.16, T07-039 | `unit:calls`: calls between the values of the chosen attribute, from a sample that is named |
| [SRF-041](../product/04-surfaces.md#srf-041--selection-vs-baseline-compare) | §4.12 (R6), §4.16, T07-039 | `unit:compare-requests`: a value that one inner step carries counts for its request<br>`itest:compare-native-and-r6` |
| [SRF-034](../product/04-surfaces.md#srf-034--patterns-as-the-default-for-large-results) | §4.12 (R9 pattern diff, NEW verification) | `itest:pattern-diff-verify` |
| [SRF-035](../product/04-surfaces.md#srf-035--detected-fields) | §4.16, T07-033 (the server part) | `unit:log-fields`: made-up lines give each field its source, parser, type and values, with the sample they are of |
| [SRF-081](../product/04-surfaces.md#srf-081--one-box-for-words-fields-and-queries) (the places to begin with) | §4.16, T07-035, T07-042 | `unit:log-places`: each service has its lines and errors, or is said to be too big or not counted; whatever is too big, one read is enough in the end<br>`itest:log-begin`: a query of everything runs, and says what it leaves out |
| [SRF-091](../product/04-surfaces.md#srf-091--lists-of-any-size) | §4.16, T07-041 (the server part) | `itest:lists-metrics`: of a million metrics the largest stand there at once, and a whole name is found though the source refuses to search<br>`e2e:lists-large` (owed) |
| [SRF-031](../product/04-surfaces.md#srf-031--metric-browser-and-series-table) (type, series, labels and values) | §4.16, T07-036 to T07-038 (the server part) | `itest:prom-start`: the metrics that shared boards use most come first, each with its type and number of series<br>`itest:prom-facets`: the values of a label come with their numbers of series under the other labels' matchers |
| [SRF-032](../product/04-surfaces.md#srf-032--cardinality-explorer) | §4.16, T07-034 (the server part) | `unit:cardinality`: a metric's labels come with their number of values and of series, the largest first |
| [ALR-085](../product/07-alerting.md#alr-085--history-queryable-as-telemetry) | §4.11, T07-020, T07-021, T07-022 | `itest:vsrc-alerts-per-team`: `sum by (team) (count_over_time(ALERTS{alertstate="firing"}[1w]))` over a seeded week matches the transition table; `{source="pulsus-dash", kind="alert_transition"}` rows match; the PulsusDB query log shows neither |
| [ALR-086](../product/07-alerting.md#alr-086--prometheus-compatible-read-api-for-history) | §4.11 (pure-virtual evaluation reused by T06 §4.13) | `itest:prom-read-alerts` (T06 co-owns) |
| [ENT-006](../product/11-enterprise.md#ent-006--scoped-users-see-no-out-of-scope-data) | §4.7, §4.11 (scope on virtual sources), T07-014, T07-016, T07-023 | `prop:scope-every-physical`: every physical query in the golden-plan corpus, including planner-generated ones, carries a `ScopeProof`; `itest:scope-paths` (T10 (draft) co-owns) |
| [ENT-007](../product/11-enterprise.md#ent-007--metrics-scopes-on-labels-fail-closed-per-family-o1-pending) | §4.7, T07-015 (O1 pending, ADR-0013 option B) | `itest:scope-family-fail-closed`: scope `k8s.namespace.name=payments`; a family with `k8s_namespace_name` returns payments series only; a family without it returns none and `Completeness.withheld` names it with the collector fix |
| [ENT-009](../product/11-enterprise.md#ent-009--out-of-scope-entities-in-the-atlas) | §4.7 (`filter_response` for native ops) | `itest:scope-native-anonymise` (T10 (draft) co-owns policy) |
| [AI-047](../product/06-ai-copilot.md#ai-047--budgets-and-caps) | §4.8, T07-018 | `prop:agent-budget`: simulated agent loops never exceed 300 cost-s, 200 physical queries or 4 concurrent |
| [AI-051](../product/06-ai-copilot.md#ai-051--coverage-aware-primitives) | §4.12, T07-024 | `itest:coverage-labels` (agent evidence carries the approximation) |

## 4. Design

### 4.1 Pipeline

```
 browser (scene state, cameras)                              BFF dash-planner
 ─────────────────────────────                              ──────────────────────────────────────────────────────────
 ScenePlanRequest{gen, viewports, context, hints} ─WS──►  0 Bind       templates/{{entity}} → raw text + $vars (catalogue); language module
                                                                         Prepare: $vars substituted, step macros as placeholder durations
                                                          1a Classify  source, signal, selectors and floors from the substituted text (§4.3)
                                                          1b Resolve   step from range, px, pass and floor; level prediction, grid alignment (§4.3)
 Replan{viewport deltas}  (≤ 1 per frame, coalesced)       2 Plan       language module Plan with the resolved step: step macros, rate rewrites
 Cancel{viewport|plan}                                                   and the rate window → planned text
 ApproachHint{entity, level, dist, dwell}                  3 Lower      planned text → LogicalQuery (v1: OpaqueQuery, exact-text hash
                                                                         of the planned text, §0; classify PulsusDB | Virtual | Mixed, §4.11)
 Pressure{level}                                           4 Merge      session-local dedupe, range-union, derivation, fusion (§4.4)
                                                           5 Place⚡     local answerability per logical query (§4.5)
                                                           6 Physicalise→ PhysicalQuery[] + VirtualQuery[] + Combine DAG (§4.11, §4.12)
                                                           7 Scope      v1: identity / refuse restricted (§0); later T10 scope::rewrite (§4.7)
                                                           8 Place▣     cache tiles by scoped key; singleflight (§4.5)
                                                           9 Admit      budget check, priority, deadline (§4.8)
                                                          10 Execute    pulsusdb-client | dash-vsrc, streams → Combine → frames (JSON, Arrow from the engine)
 ◄── frames{plan, viewport, pass, gen, exactness} ─────────11 Stream     per pass; Completeness trailer per viewport
```

- **Bind** (0) runs first. It reads the scene's `Context` (entity set, window, filters, baseline;
  IA-002) and the Board's variable values, expands templates and `{{entity}}` bindings from the
  catalogue into raw text plus variable values, and hands them to the language module's `Prepare`
  (ADR-0021), which substitutes the `$vars`. Only the macros wait: the step-dependent ones
  (`$__interval`, `$__rate_interval`) stay placeholder durations until Resolve has the step, and
  the range macros (`$__range`, `$__range_s`, `$__range_ms`, #291) stay placeholders (`1s`, `1`,
  `1`) until Plan writes them from the window. So any
  selector that a template, an `{{entity}}` binding or a variable introduces reaches Classify, and
  its floor reaches Resolve (plan #112 §4.8). Bind keeps a **dependency index** `(context member |
  $var) → Vec<ViewportId>`, so a change re-binds only the viewports that read it (T07-013).
- **Classify** (1a) is a cheap classification of the source and the signal, which
  yields the signal's capabilities (`SignalCaps`) and every virtual-source floor (15 s for `ALERTS`
  and `ALERTS_FOR_STATE`, 300 s for `pulsus_anomaly_score`; §4.3). It runs on the query after the
  language module's variable substitution, with the step-dependent macros (`$__interval`,
  `$__rate_interval`) left as placeholder durations and the range macros as their placeholders.
  Macros never change selectors, so the step is
  not needed to classify and there is no circularity; selectors that a variable value introduces are
  seen. It reads the metric names and selectors from that text with the same upstream parser that
  `prom.Plan` uses (ADR-0021), and finds every reserved or virtual selector and its floor. A text the
  parser rejects is classified as a PulsusDB query; the `VirtualGuardLayer` byte match still applies
  (T07-020). In v1 nothing resolves to a virtual source (§0), so Classify yields the signal's
  capabilities alone. PromQL Classify is `prom.Prepare` (#112). LogQL Classify is `logs.Prepare`
  (#116): stream selectors with the equality matcher `source="pulsus-dash"`, read by the in-house
  selector reader on the substituted text, and again on the planned text (the authoritative
  check); the T07-020 byte guard stays as the backstop. PulsusDB's LogQL has no comments, so
  `logs.Prepare` and `Plan` refuse a `#` outside strings before any I/O (#121), and the selector
  reader skips no text. The cases are in
  [PulsusDB client and the query routes](../../docs/server/pulsusdb.md#logql-planning).
- **Resolve** (1b) computes the step from the viewport's range, width and pass and the floor from
  Classify (§4.3; the §0 table: step, level and alignment do not depend on the text). The step is
  therefore final before any text is planned. Exactness that depends on the query's functions (from
  the parser design) is attached at Lower.
- **Plan** (2) calls the prepared query's `Plan` (ADR-0021) with the final step from Resolve, which
  substitutes the step macros (`$__interval`, `$__rate_interval`) at that step and applies the rate
  rewrites and the rate window. It also substitutes the range macros (`$__range`, `$__range_s`,
  `$__range_ms`, #291) from the request window `to − from`, which Bind has and the step does not
  change: `$__range` is the window rounded to the nearest whole second (half up, at least 1 s) as a
  duration, `$__range_s` those seconds and `$__range_ms` the window in milliseconds. Like the step
  macros they are placeholders in `Prepare` and count towards the processing cap and the
  planned-text limit at their values. The PromQL instant route takes its window as `range_ms`, the
  panel's `to − from` (#563); a request without a window (an instant request without `range_ms`,
  an alert rule's query) is refused with `query.no_window` before any I/O. **Lower** builds the `LogicalQuery` from the planned text, and
  `LogicalKey` hashes those bytes.
- **Follow-up gate `unit:bind-classify-template`** (required of the issue that implements scene Bind
  and templates; #112 has no templates and covers the order with variables, `unit:plan-classify`
  V1–V5): a template whose `{{entity}}` binding expands to
  `pulsus_anomaly_score{service="checkout",signal="latency"}`, in a 6 h window at 1 600 CSS px (fine
  pass), gives Classify `virtual`, reserved `[pulsus_anomaly_score]`, floor 300 000 ms; no rollup
  level; final step 300 000 ms (§4.3's virtual row, `max(13.5 s, 300 s)`); and `Plan` is called
  with 300 000 ms.
- The baseline (comparison ghost, A/B) is bound as a second `TimeRange` on the `LogicalQuery`
  (`baseline: Some(..)`), which physicalises to a shifted query with the same step grid.

#### T07-001 — Planning is pure and fast
**MUST** — Steps 1–9 MUST be pure and synchronous over immutable snapshots (catalogue, rollup table,
cache index, variable values). Steps 1–8 MUST complete in ≤ 2 ms p99 for a 200-viewport Board, and an
incremental replan of one viewport in ≤ 0.2 ms, so a full replan per camera change is affordable.

### 4.2 Normalisation and identity

**v1:** every query is an `OpaqueQuery` keyed on its exact text bytes (§0); no normalisation of any
kind, so whitespace and comments keep their meaning. **From the parser design**, a parsed query is
printed canonically (matchers sorted, whitespace and duration literals canonical (`1m0s`→`1m`),
redundant parentheses removed, comments dropped by the parser) and
`LogicalKey = xxh3_128(signal, canonical_text, shape)`.

#### T07-002 — Opaque text is sent unchanged and fails closed
**MUST** — *(Revised 1.5-rc, ADR-0021.)* Query text the planner holds only in planned form MUST be
sent to PulsusDB byte-for-byte as `Plan` returned it, keyed on those bytes, with no fusion, no
virtual-source resolution and no rewrite beyond ADR-0021's list. Because its scope cannot be proven, it MUST be refused with
`scope_denied` unless the principal's scope is unrestricted. *(2026-11-21, #65.)* The log volume
template of §0 embeds the text as its single operand, byte for byte; it is composition around the
text, not a rewrite of it, and the reserved-name guard runs on the user's text first. *(#116.)* The
template is composed by the planner (`logs.Plan`), and the core sends the planned text unchanged.
*(#543, [ADR-0070](../adr/0070-stable-top-k-in-the-bff.md).)* The list gains the stable top-k
unwrap (T07-032): a ranked range request sends the exact bytes of its top-k's inner expression; the
selection and the outer operations run in the BFF on the answer, never on the text. *(T07-039.)* It gains what the planner of
TraceQL adds: the filters of a board in every `{ … }`, and `| select(status)` at the end of a search that doesn't select it, by which an answer says whether a step failed.

### 4.3 Resolution: step from pixel width, and rollup level selection

**PulsusDB picks the rollup level from the range `end − start`, not from the step** (api.md §3.6).
With the default `PULSUS_ROLLUP_LEVELS=60,720,7200,86400` and
`PULSUS_ROLLUP_RANGES=3600,86400,604800,7776000`:

| Range | Level read | Planner consequence |
|---|---|---|
| < 1 h | raw | step ≥ the scrape interval (from catalogue, default 15 s) |
| 1 h – < 24 h | 60 s | step is a multiple of 60 s; a finer step only repeats bucket values |
| 24 h – < 7 d | 720 s | step is a multiple of 720 s |
| 7 d – < 90 d | 7200 s | step is a multiple of 7200 s |
| ≥ 90 d | 86400 s | step is a multiple of 86400 s |

PulsusDB documents that when `start` and `step` are whole buckets of the level, each point is
evaluated at its own time. Otherwise points take their bucket's value. Range functions are rounded up
to whole buckets, with at least 5 buckets for `rate`/`increase` below 12 minutes.

**v1 note (#811, [ADR-0087](../adr/0087-range-requests-of-one-length-per-step.md)).** The
web client does not predict the level. The switch points are settings, they also move with the function
and its window, and the answer does not name the level. It gives every range request of a step one
length, so all parts of a chart have one level whatever the switch points are. The lengths are chosen
so that the defaults above give a level that fits the step.

`resolve` is pipeline step 1b. Its `sig` comes from step 1a (Classify), which reads the substituted
text with macro placeholders (§4.1): `sig.source` is the source it found (`PulsusDb`, `Virtual` or
`Mixed`), and `sig.min_step` is the largest of every operand's `min_step` and every virtual floor
it found (below).
Step 2 (Plan) passes the resulting `step` to the language module's `Plan`. Resolution depends on the
source that Classify found:

- **PulsusDB source:** predict the rollup level from the range (table above), then
  `step = max(rollup-derived step, sig.min_step)`.
- **Virtual source:** no rollup prediction at all; a virtual source has no rollup level.
  `step = max(base step from range, width and pass, virtual floor)`.
- **Mixed expression** (one logical query with PulsusDB and virtual operands, §4.11.2): the whole
  logical query has one shared step, `step = max(PulsusDB rollup-derived step, every operand's
  min_step, every virtual floor)`. Join operands always share that step.
- **Mixed scenes:** each logical query resolves its own step from its own source. A PulsusDB
  viewport and a virtual viewport in the same scene can therefore get different steps for the same
  window.

So:

```rust
pub fn resolve(range: TimeRange, px: u32, pass: Pass, sig: &SignalCaps, roll: &RollupTable) -> Resolved {
    let px_per_point = match pass { Pass::Coarse => 4.0, _ => 1.0 };        // PRF-027: coarse ≈ width/4
    let raw_step     = range.len() / (px as f64 / px_per_point);            // CSS px, not device px
    let level        = match sig.source {                                   // from step 1a (Classify)
        Source::Virtual  => None,                                           // virtual sources have no rollup level
        Source::PulsusDb | Source::Mixed => roll.predict(range.len()),      // table above; None = raw (the PulsusDB operands' level)
    };
    let floor        = level.map_or(sig.min_step, |l| l.width.max(sig.min_step)); // sig.min_step: max of operand floors and virtual floors
    let step         = NICE.nearest_multiple_of(raw_step.max(floor), floor); // ladder below, multiple of floor (#303)
    let step         = step.max(range.len() / sig.max_intervals);           // 11 000 PromQL/LogQL, 10 000 TraceQL metrics
    let start        = range.start.floor_to(step);                          // grid alignment: PulsusDB read cache + our tiles
    let end          = range.end.ceil_to(step);
    let exactness    = match sig.source {
        Source::Virtual  => Exactness::RawExact,                            // with source: Virtual{table} (§4.11.2)
        Source::PulsusDb | Source::Mixed => predict_exactness(level, &expr_fns), // v1: predict_exactness(level), §0; Mixed: weakest operand (§4.11.3)
    };
    Resolved { start, end, step, level, exactness }
}
// NICE = 1s 2s 5s 10s 15s 30s 1m 2m 5m 10m 12m 15m 30m 1h 2h 3h 6h 12h 1d 2d 7d
```

Examples (1 600 CSS-px viewport, fine pass):

| Window | px step | Level | Step chosen | Points |
|---|---|---|---|---|
| 1 h | 2.25 s | raw | 15 s (scrape) | 240 |
| 6 h | 13.5 s | 60 s | 60 s | 360 |
| 2 d | 108 s | 720 s | 12 m | 240 |
| 30 d | 27 min | 7200 s | 2 h | 360 |
| 6 h, `pulsus_anomaly_score` (virtual) | 13.5 s | none (a PulsusDB query would read 60 s) | 5 m (virtual floor 300 s) | 72 |

The last row is the case where the rollup width a PulsusDB query would get (60 s at 6 h) is below
the virtual floor (300 s). The virtual source skips rollup prediction, so the 60 s width never
applies: the step is `max(13.5 s, 300 s)` = 300 s, already on the `NICE` ladder (5 m).

**Mixed worked case** (6 h, 1 600 CSS px, fine pass):
`sum by (service) (rate(http_requests_total[$__rate_interval])) and on(service) pulsus_anomaly_score{signal="latency"} > 0.8`.
Classify finds a PulsusDB operand (scrape floor 15 s) and a `pulsus_anomaly_score` operand (virtual
floor 300 s), so `sig.source` is `Mixed` and `sig.min_step` = 300 s. The PulsusDB operand's
predicted level is 60 s. The step is `max(13.5 s, 60 s, 15 s, 300 s)` = 300 s, applied to both
operands (72 points); 300 s is a whole multiple of the 60 s level, so the PulsusDB operand stays on
its grid. `Plan` receives 300 s, so `$__rate_interval` is planned from that step.

**Exactness of virtual and mixed results.** `resolve` returns `RawExact` for a virtual source, and
the result carries `Completeness{exactness: RawExact, source: Virtual{table}}` (§4.11.2). For a
mixed join, the weakest-operand rule (§4.11.3) applies unchanged: in the case above, the join is
`Predicted{60 s}` from its PulsusDB operand.

For PRF-027's example (1 200 px, 1 h, coarse), `raw_step` = 12 s, raised to the 15 s scrape floor:
within the ±1 level tolerance of the acceptance.

#### T07-003 — Step from pixels, aligned to the level grid
**MUST** — The coarse pass (P2) MUST use a step of about range / (CSS px / 4) and the fine pass (P3)
about range / CSS px, each raised to the larger of the predicted level width and the signal floor
(a virtual source has no level and uses its virtual floor alone), rounded to the nearest `NICE`
entry that is a multiple of that floor (of the two entries around it, the larger from their
midpoint up), and raised further to respect the signal's interval cap. `start` MUST be floored and
`end` ceiled to the step. *(#303: the rounding was "rounded up to the `NICE` ladder", which at
6 h on 560 px gave 60 s, about 0.6 points per pixel.)*

*v1 (#303).* The PromQL range route plans the fine pass only, with no level prediction
(`pulsusdb.PromGrid`): the `NICE` entries from the 15 s scrape floor up to 1 d, the nearest to
range / CSS px by the midpoint rule, raised to the next entry while the grid would pass 11 000
steps; 0.7 to 1.75 points per pixel, 30 s at 6 h on 560 px. The rate window at a step, of
`$__rate_interval` and of the rate rewrite alike, is `max(step + S, 4 × S)` with `S` the scrape
interval (15 s until a per-binding one exists, open question 10): one scrape longer than the step
and at least four scrapes. It was `max(4 × step, step + S, 4 × S)`, which averaged a 60 s step
over 4 min and hid short peaks. The log routes keep #62's grid (`pulsusdb.LogGrid`, the first of
1 s … 1 d at least range / CSS px) until a log-step change of their own.

*v1, two points per CSS px.* Boards and Explore ask `PromGrid` for 2 × CSS px points (the client's
`sampleWidthPx`; the coarse pass a quarter of that, range / (CSS px / 2)) and send the step as
`step_ms`, checked by `PromGridStep`; `PromGrid` and its fixture are unchanged, and `width_px`
alone still gives one point per px. At one per px a quarter-width panel over 6 h got 60 s and a
75 s rate window, which averaged bursts shorter than a minute away; at two it gets 30 s. The
renderers keep each pixel column's min and max, so the extra points cost no peak.

*v1, a data interval and a least step (#888, [ADR-0092](../adr/0092-a-minimum-step-and-a-data-interval.md)).* A query may name how often
its data arrives: `scrape_ms` (15 s to 1 d) on the PromQL range and instant routes and the LogQL range route.
It is the `S` of the rate window above, for `$__rate_interval` and the rate rewrite alike, so the window spans at
least four of it; absent, `S` is 15 s as before. It changes no step. The LogQL range route, whose step comes from
the width, also takes `min_step_ms`: the first entry of its ladder that is wide enough and not below it
(`pulsusdb.LogGridMin`). A PromQL step is the client's (`step_ms`). The volume route has neither member.
On a board they are a query's `dataInterval` and a panel's `minStep` (board spec v37). The panel has one step: the least
ladder entry at least the width's and at least each of them, for the baseline, the ladder and the coarse pass too. An
expression's `S` is the largest of its inputs'.

*v1, bars over time (#849).* A bar can't be reduced so: two steps on one px are one value too many. A query whose
windows all grow with the step (`$__interval`, `$__rate_interval`) and are read whole, and the log volume, asks for at most one step per 4 CSS
px of plot, taken as the chart's width less 100 px for the value labels (`barSteps`): the first ladder entry at least range /
that number, for PromQL sent as `step_ms`, for LogQL as `width_px`. So a rate over 24 h on 500 px has a 15 min step, 96 bars,
where a line has 1 min, and its window covers all of it. The zoom-out ladder of Explore's bars has the same rule; they have no coarse pass.

Any other query (a gauge, `[5m]`, `[$__range]`) would be read at a few instants only, and a short peak between them lost: 93 % of
the 1 min peaks in that panel. It asks for a line's steps, and the chart keeps the highest of those in each bar and says so ([T02](T02-vis-engine.md)
§4.4). `perStep` decides by the query's text, before anything is sent; in doubt it takes a line's steps: a variable outside a
string, a plain selector beside a rate, a subquery, a function that isn't on its list of those that take in every sample of their window
(`irate`, `idelta`, `last_over_time` and `first_over_time` read one or two, `delta` compares the ends), and a bare counter, as only the answer says whether the server applied a rate.
A panel's queries have one step: a line's as soon as one of them needs it.

**Level-split refine.** At 2 d, the level caps the chart at 240 points across 1 600 px. When the
viewport is **focused** and budget allows, the fine pass splits the range into chunks that each fall
under the next switch point (for 2 d: 4 × 12 h, each read at 60 s with a 2 m step, 1 440 points). It
then concatenates them (`Combine::ConcatTime`). This costs ~4× the reads, is charged to the budget,
and is never used for prefetch. The same trick with chunks under 1 h reads raw, which is how a zoomed
6 h window reaches raw resolution. The explain view labels it "split ×4 → 60 s". It relies on the
documented range→level rule; drift is caught by explain sampling ([T06](T06-bff-architecture.md)
§4.9).

#### T07-004 — Level-split is focused-only
**MUST** — Level-split MUST be used only for the focused viewport, only in P3, only when more than
50 % of the principal's interactive budget remains, and never for prefetch, agents or alert
evaluation.

**Exactness prediction.** *(v1, §0: `RawExact` if the level is `None`, otherwise `Rollup{level}` predicted from the range alone; the function check below applies from the parser design.)* `RawExact` if the level is `None`. `Rollup{level}` if a selector's
function is in PulsusDB's rollup-eligible list (`rate`, `increase`, `*_over_time`
min/max/sum/avg/last, instant selector…). `RawExact` (read raw) otherwise.

#### T07-005 — Predicted exactness is labelled as predicted
**MUST** — A predicted exactness MUST be reported as `Predicted{level}` in the Completeness block
until a PulsusDB explain or R10 confirms it; it MUST NOT be shown as ✓ exact.

**Per-signal resolution.**
- **LogQL metric** queries use the same formula, with floor 5 s (the 5 s log rollup).
- **`patterns`** has a floor of 10 s (PulsusDB floors to the 10 s bucket).
- **TraceQL metrics** has no documented rollup. The floor is 1 s and PulsusDB snaps the window
  outward to step multiples, so aligned requests are exact.
- **Profiles** `select_series` uses floor 10 s, and `merge` windows are capped at 24 h (PulsusDB's
  `PULSUS_PROFILES_MAX_QUERY_LENGTH`).
- **Heatmaps** choose a y-bucket count of `px_h / 4`.
- **Scatter** asks `max_points = px_w × px_h / 8` (cap 10⁷, PRF-017).
- **Virtual sources** (§4.11): floor 15 s for `ALERTS`/`ALERTS_FOR_STATE` (the minimum evaluation
  interval), 300 s for `pulsus_anomaly_score` (its stored resolution); no rollup level. Step 1a
  (Classify) sets the floor, so Resolve (1b) applies it before `Plan` runs; Lower's full
  classification (§4.11.2) follows.

### 4.4 Dedupe and merge across viewports

Four mechanisms are applied in order, each recorded in the plan:

1. **Identity.** The same `PhysKey` (scoped query text: exact bytes in v1, canonical from the parser design; step, aligned range, level) is one
   physical query with N subscribers.
2. **Range union.** For the same query and step with overlapping or adjacent ranges, one fetch covers
   the union when `len(union) ≤ 1.25 × Σ len(parts)`. Typical cases are split views, the ±1 window
   prefetch and the baseline ghost when it overlaps the window.
3. **Display derivation.** When viewport B needs the same query at a coarser step than A, and A's
   range covers B's, B subscribes to A's data. The GPU decimates it (min/max per pixel column,
   [T02](T02-vis-engine.md)), so a Lens sparkline costs nothing extra.
4. **Template fusion** *(from the parser design, §0)*. Lens templates mark repeated tiles as `foreach(label)`, for example the pod
   small-multiples strip. N bindings `f(sel{pod="a"})…f(sel{pod="z"})` become one grouped query
   `f(sel{service="checkout"}) by (pod)`, split client-side by label (`Combine::SplitBy`). Caps:
   PromQL `limit=` set to bindings + 10 %; LogQL metric results above 500 series are an error in
   PulsusDB, so fusion splits into groups of ≤ 400; TraceQL `by()` is capped at 1 000 series, so
   fusion splits into groups of ≤ 800.

#### T07-006 — Fusion is declared, never inferred
**MUST** (from the parser design, §0) — Template fusion MUST be applied only where the template author declared `fusable_by`
(T11 schema). The planner MUST NOT infer grouping or common sub-expressions from arbitrary PromQL,
because the rewrite is not semantics-preserving in general (`topk`, `absent`, binary-op matching).

#### T07-007 — Merges never lose coverage
**MUST** — Range union MUST only be applied when `len(union) ≤ 1.25 × Σ len(parts)`, and display
derivation only when A's range covers B's and A has ≤ 8× B's point count. Every merge MUST be
recorded in the plan so the explain view can show it.

Across sessions, the identity dedupe is extended by T06's singleflight and the L1/L2 tiles. A NOC
wall of 50 viewers on one board issues each physical query once.

### 4.5 Placement: local, cache or remote

For each logical query, the placer asks in order:
1. **Local** (T13 (draft)): `LocalEngine::answerability(&LogicalQuery)` returns `Exact`,
   `Approx{coverage}` or `No`. Health, RED and USE over entities answer from pyramids. Re-facets and
   Compare answer over loaded chunks. When the answer is `Exact`, no remote query is issued.
2. **Tiles:** the browser reports the tile keys it holds in IndexedDB (a bloom filter in
   `ScenePlanRequest`, T04). The BFF checks L1/L2. Only missing tiles are physicalised, so a pan
   fetches one new tile, not the window. Held tiles are painted immediately as P0, hatched as stale
   until refreshed (PRF-026).
3. **Remote:** physicalise to PulsusDB, to a virtual source (§4.11), or to both with a BFF join;
   fallbacks in §4.12.

This is how "local first, show cached" ([09 §6](../product/09-performance-contract.md)) becomes
mechanical: the local and cached passes are placements that complete in < 16 ms.

#### T07-008 — Placement order
**MUST** — The placer MUST try local answerability, then held and server tiles, before issuing any
remote query, and MUST physicalise only the tiles that are missing.

### 4.6 Passes, progressive refinement and cancellation

**v1 note (#304).** The passes are planned in the client's range store over the server's grid: P2
coarse is a separate request at width / 4 for a cold line view (skipped when equal to the fine
step), P3 fine follows when the view has been unchanged for 120 ms (T07-011), P4 is the flank
prefetch and the zoom-out ladder a P5-like Background pass. A view change cancels every job with no
wanted bucket at once; there is no linger (T07-010's 150 ms is a may-keep). The scheduler holds at
most 6 board range requests in flight over HTTP/1.1 or an unknown protocol, and the bootstrap's
`http2_limits` (default 16, config `client.http2_in_flight`) over HTTP/2 or HTTP/3 (ADR-0038
decision 9, #554).

**v1 note (#811, [ADR-0087](../adr/0087-range-requests-of-one-length-per-step.md)).** P2 is also
skipped when it takes two or more requests and no fewer than P3: the newest P3 request then goes at
P2's priority, the others follow as P3 after the 120 ms. A P5 ladder level that takes more than 3
requests is not prefetched.

**v1 note (#562, [ADR-0075](../adr/0075-board-context-waits-for-the-foreground.md)).** P4 (the
flanks) and the ladder are the context. On the page they are queued but not started while any panel
or Explore query is fetching, and start once none has for 1 s (a page-wide gate). The ladder is
fetched only once armed: a pointer press or zoom wheel inside a chart, a window key, or 5 s of an
open gate. At most ⌊L / 2⌋ context requests are in flight (2 over HTTP/1.1, 5 at the HTTP/2
default). Preemption takes only the newest context request; Refine (P3) is never preempted, so a new
Interactive request at the cap waits for one response. Held context reserves no slot. A panel
released while its P2 or P3 response is already answering lets it finish into the store (a
returning panel reuses it); one with no response yet is cancelled as before. A cold line
text costs at most P2 + P3 until the page is quiet.

```
 pass:   P0 cached ──► P1 local ⚡ ──► P2 coarse ☁ ──► P3 fine ✓/☁ ──► P4 flank (±1 window) ──► P5 approach
 prio:   —            —             Interactive      Refine           Prefetch                Prefetch
 skip if:              No           est(P3) < 80 ms   —                budget < 30 %           no hint
         or P3 tiles all cached
```

- Each frame carries `(plan_id, viewport_id, pass, generation, exactness)`. The browser paints a
  higher pass over a lower one with the crossfade ("sharpens, never jumps"; VL-015, no spinners) and
  drops frames whose `generation` is older than the viewport's current one.
- **Supersede.** Every viewport has a generation counter. A replan that changes a viewport's
  `PhysKey` set unsubscribes it from the old keys. A physical query with zero subscribers is
  cancelled ([T06](T06-bff-architecture.md) §4.3) unless (a) it is > 80 % delivered, in which case
  it finishes into the cache, or (b) it is within a **linger** window of 150 ms. Linger absorbs
  pan-back jitter at the end of an inertial flick ([03](../product/03-interaction-model.md),
  "interruptible instantly").
- **Debounce.** During continuous camera motion the browser sends at most one `Replan` per frame.
  The planner issues P3 for a viewport only after its x-domain has been stable for 120 ms. P2 and P1
  run immediately.
- **Flank.** After P3 completes for a time viewport, P4 fetches one window width either side at the
  P3 step (PRF-028), so `[`/`]` steps and one-window pans need no new request.
- **Off-screen** viewports (Boards) are planned with `Visibility::OffScreen{distance}`. At ≤ 1
  viewport-height away, P2 runs as prefetch; further away, nothing runs. Collapsed Board sections
  never query (SRF-016); their anomaly strip reads the local pyramid.

#### T07-009 — No stale paint
**MUST** — Every frame MUST carry the viewport generation it was planned for, and the browser MUST
drop any frame older than the viewport's current generation, so a stale response never paints over
fresh intent, even if a cancel races.

#### T07-010 — Supersede cancels
**MUST** — A physical query with zero subscribers MUST be cancelled within one frame of the replan
that orphaned it, unless it is > 80 % delivered (finish into the cache) or within the 150 ms linger
window.

#### T07-011 — Fine pass waits for stability
**MUST** — P3 MUST NOT be issued for a viewport until its x-domain has been stable for 120 ms; P1 and
P2 MUST NOT be delayed by this debounce.

#### T07-012 — Off-screen and collapsed viewports do not query
**MUST** — Viewports more than one viewport-height off-screen, and viewports in collapsed sections,
MUST NOT produce physical queries. Off-screen viewports within one viewport-height MAY run P2 at
Prefetch priority only.

*v1 (#64 Part A):* board panels share one `IntersectionObserver` per board (root the viewport,
`rootMargin` 0): a panel queries only while it intersects the viewport or is at full screen, and no
Prefetch pass runs. Collapsed sections unmount their panels, so they mount no query. A cached panel
result is reused only within its window epoch: the board marks every panel query of the tenant
stale (without refetching) when it opens and whenever the resolved window changes, so a time change
re-queries the visible panels once, a return to an earlier window included, and the others when
they scroll in (IA-020).

*v1 (#304, [ADR-0038](../adr/0038-page-range-store-and-scope-lease.md)):* a visible line panel
prefetches one window either side (P4, Prefetch priority) once its visible run is fresh, and, after
them, a zoom-out ladder of 3× and 9× the window at their own steps (a P5-like Background pass).
Store-backed panels are fresh per bucket, not per window epoch: a return to an earlier window is
painted from held data without a query; a relative refresh refetches only the volatile buckets;
Refresh now refetches every held bucket.

*v1 (refresh churn, 2026-12-01):* a relative refresh refetches only the volatile buckets of the
visible run. The flanks and the ladder keep a volatile bucket fetched under the same refresh epoch
for up to 2 min past its anchor (`PREFETCH_MAX_AGE_MS`): an auto-refresh tick sends one request per
line panel, and the flanks and ladder levels are fetched again when they are older, or when a pan or
zoom makes them the visible run; Refresh now always moves the refresh epoch, a relative window
included, so it refetches every held bucket. An auto-refresh tick cancels nothing: a panel with a
request in flight keeps its window across it, and every request is bounded by a 60 s client timeout ([02](../product/02-information-architecture.md) IA-020);
panels that send the same non-store request at the same time share one fetch, keyed by the full
request, the tenant's scope and the refresh epoch (only requests in flight are shared).

*v1 (#562, [ADR-0075](../adr/0075-board-context-waits-for-the-foreground.md)):* the flanks wait
until no panel or Explore query has fetched for 1 s, and the ladder until it is armed (a gesture in
a chart, a window key, or 5 s of an open gate); a flank or ladder request in flight under the same
refresh epoch, at an anchor up to 2 min older, covers its buckets, so a refresh tick neither
resubmits nor cancels it. Context requests are capped at ⌊L / 2⌋ and Refine is never preempted.

*v1 (#652):* a panel more than one viewport-height off-screen does not render either: its grid cell
shows a placeholder (the card and its title, at the panel's size, so the layout does not shift)
until a second observer (`rootMargin` `100% 0px`, whose vertical percentages resolve against the
viewport's height: one viewport-height above and below, #656) reports it near; it then
renders and stays rendered. The panels in view render with the grid's first render, placed from the
grid's box and their rows, so their queries go out before the near ones render. Without an
`IntersectionObserver`, or with no box to place them against, every panel renders. Querying is
unchanged: a rendered panel still queries only while it intersects the viewport.

#### T07-013 — Changes re-plan only dependents
**MUST** — A change to a Context member or a Board variable MUST re-bind only the viewports the
dependency index lists for it. Other viewports keep their generation and their data.

*v1 (#64 Part A):* a panel's query key carries only the Board variables its text references (their
URL values, sorted by name), so changing a variable re-queries only the panels that use it.

*v1 (#289):* a board's defined variables resolve on the client (address over the saved default,
over the first listed value); the key carries each referenced variable's `VarValue`
(`{values: […]}` or `{all: regex}`) as `[name, value]` pairs, so a pick re-queries only the panels
whose pairs change. A variable query references only earlier variables, so the lists load in spec
order and a dependent's list is fetched again when a value it uses changes.

*v1 (refresh churn, 2026-12-01):* a `timeChange` list is fetched again on every change of the
time range (`from`, `to` or the zone, a return to an earlier range included), not on an auto-refresh tick or Refresh now, which move a relative
window under the same range. While a list loads for a new window only, the variable keeps its
newest list, and the lists are compared by content, so a variable whose values do not change
re-binds no viewport.

#### T07-031 — Structured values render only in allowlisted contexts
**MUST** — A structured variable value (the literal picks or the All of a defined Board variable,
board spec v9) MUST be written into a query only in a context the planner recognises, and every
other reference MUST be refused (`variable.unrepresentable`, naming the place) before any upstream
request. The contexts: a matcher value inside `{…}` after `=`, `!=` (equality) or `=~`, `!~`
(regex); in LogQL also a line filter (`|=`, `!=` / `|~`, `!~`) and a label-filter comparison whose
stage is a label name; in PromQL a reference outside strings and comments (top level). Every other
place is refused: the LogQL stages `json`, `logfmt`, `regexp`, `pattern`, `unpack`, `line_format`,
`label_format`, `unwrap`, `drop`, `keep`, `decolorize`, `distinct`, an `or` filter, a pattern
filter, a function argument, a comment, and the LogQL top level. Writing, before the string
encoding:

| Value | Regex | Equality | PromQL top level | Elsewhere |
|---|---|---|---|---|
| a plain string (an undefined variable) | itself | itself | itself | itself |
| one picked value `a` | `(?-i:(?:QM(a)))` | `a` | `a` only if it is an unsigned number or a duration | refused |
| several picked values | `(?-i:(?:QM(a)\|QM(b)…))`, in order | refused | refused | refused |
| All `X` | `X` | refused | refused | refused |

QM is `regexp.QuoteMeta`. Each structured value is one non-capturing group, so a following
quantifier, `|` or anchor cannot broaden it, and the `(?-i:…)` wrapper keeps the template's `(?i)`
off it: **picked values match exactly, including case**. No other flag needs resetting (quoted text
holds no `^`, `$`, `.` or quantifier). In a regex a structured reference MUST also be refused inside
a character class or a quantifier brace, right after an unconsumed regex `\`, and inside `\Q…\E`;
the scanner reads the regex as the string decodes it. A **probe guard** on the server fails closed:
each regex string holding a structured reference is rendered again with that reference as a probe
literal and parsed with `regexp/syntax` (Perl); the reference is kept only if a literal node outside
any class, without case folding, holds the probe as one run, with neither the wrapper's text nor a
brace beside it. The guard's parsing is bounded per query. The value route (`POST
/variables/values`) plans its selector by the same rules. The client's stub mirrors the contexts and
the position rules, not the guard. Gates: `unit:var-render`, `unit:regex-probe-guard`,
`FuzzMultiRegexRoundTrip`, `unit:plan-parity` (cases M, R, L, H), `itest:plan-authority`,
`itest:logql-planned`, `itest:variable-values`.

*A typed text (#888, SRF-017).* The text of a text variable is one picked value, or, as a regular expression `X`, All with `(?:X)`. The client MUST send `X` only as such a
closed group, and only where `X` is an expression of its own: its groups, classes and escapes end in it, and it holds nothing that engines read apart (`\Q`, lookarounds, the flag
`x`, a bare `[` in a class). So no text joins the expression around it, and the server needs no rule of its own. Gate: `unit:text-variable-plan`: hostile and random texts in every
place of both languages give the same query by the client's mirror, the planners, the panel routes and an alert rule, and change nothing but the string that names the variable.

*Alert rule fan-out (#570, T16-034).* The planners' `RegexVars` input lists an alert rule's fan-out
variable; panels never set it. A listed variable MUST be the whole value of a positive selector
matcher, `l="$v"` or `l=~"$v"` (also `${v}`), in a PromQL selector or a LogQL stream selector; any
other use (surrounding text, `!=`, `!~`, line filters, label-filter stages, function arguments, the
top level) is refused with `rule.fanout.partialUse`. With several values or All, `l="$v"` is written
`l=~"<the regex rendering above>"`; the added `~` has no source position. One value keeps `=`.
`VarUses` (Go) and `varUses` (the TS mirror) list a variable's uses by the same scan for the rule
validators. Gates: `unit:plan-parity` (rule vars cases), `unit:rule-spec-links`.

### 4.7 RBAC rewrite insertion point

*v1 (§0): the rewriter is the identity for unrestricted principals and refuses restricted ones; the
text rewrite below applies from the parser design.* The scope rewrite happens at **step 7: after physicalisation (step, window, fusion, fallback and
virtual-query generation are all decided) and before any cross-session cache key, singleflight or
dispatch**. This matches T10 (draft)'s contract: "rewrite after planning, before dispatch".
Rewriting the final *physical* text, rather than the logical query, means that queries the planner
itself generates (fusion `by (pod)`, the R6 `count by (k)` fan-out, the R9 verification query,
level-split chunks, the PulsusDB operand of a BFF join) pass the same gate as user text.

```rust
// T10 (draft) `pulsus-dash-scope`, wrapped by the T06 ScopeRewriter trait
let r: Rewritten = scope::rewrite(&phys.text, phys.signal, &cx.scope.matchers(phys.signal), &cx.scope.fields)?;
phys.text  = r.query;
phys.proof = ScopeProof { scope_fp: r.scope_fp, tenant_binding: cx.tenant.binding_id, rewriter_version };
completeness.withheld.extend(r.withheld);   // metric families failed closed (T07-015)
```

- Steps 1–6 run under one principal inside one session, so their dedupe is safe before the rewrite.
  Everything shared **across** sessions (L1/L2 tiles, singleflight) is keyed after it, on
  `(tenant_binding_id, scope_fp, scoped text hash, …)`. Cache sharing is then exactly as wide as
  scope sharing.
- Local answers (step 5) need no rewrite, because everything the browser holds was scope-filtered
  when it was served. Pyramid tiles are served per `scope_fp` (T13 (draft)).
- When [R12](pulsusdb-requirements.md) lands, the rewriter emits a header instead of rewritten text
  for signals PulsusDB covers. Keys still include `scope_fp`.

#### T07-014 — Every physical query is scope-rewritten
**MUST** — Every physical PulsusDB query and every virtual query MUST pass through
`ScopeRewriter::rewrite` at step 7 and carry a `ScopeProof`; `ScopeError` MUST fail the viewport
closed. No cache key or singleflight key MAY be computed before step 7.

**Metrics scopes (open decision O1).** PulsusDB does not promote resource attributes onto metric
series (§0.1 of the [PulsusDB requirements](pulsusdb-requirements.md), R16). Pending the product
owner's decision on [ADR-0013](../adr/0013-metrics-data-scopes.md), the planner follows **option B**:

1. For each metric family referenced by a physical PromQL query, the rewriter looks up the family's
   label set (L1 metadata, from `/api/v1/series?match[]={__name__="fam"}` with a 60 s TTL).
2. If every scope attribute is present as a label (under the tenant's label ⇄ attribute mapping,
   e.g. `k8s.namespace.name` → `k8s_namespace_name`), the scope matchers are injected into every
   selector of that family.
3. If any scope attribute is absent, every selector of that family is replaced by a **provably empty
   selector** (the scope label with an unsatisfiable matcher pair `L="v", L!="v"`), which keeps the
   expression valid and returns no series. The family is added to `Completeness.withheld` with the
   missing labels and the collector-side fix (OTel `resource_to_telemetry_conversion`, or a PulsusDB
   promotion list per R16), which the coverage meter shows (ENT-007).
4. A `target_info` join is never used for enforcement. It MAY be used for display only (e.g. entity
   derivation, [T12](T12-entity-catalogue.md)).

#### T07-015 — Metrics scopes fail closed per family (O1 pending)
**MUST** (from the parser design and M-UI6; in v1 restricted principals are refused, T07-002) — Until O1 is decided, the planner MUST enforce metrics data scopes on metric labels per
ADR-0013 option B: families carrying every scope label are filtered by the scope; families missing
any scope label MUST return no series to the scoped principal and MUST be reported in
`Completeness.withheld`. A `target_info` join MUST NOT be used to enforce a scope. If O1 is decided
otherwise, this rule is revised; T07-014 holds under every option.

#### T07-016 — Native operations are filtered on the way out
**MUST** — Native operations with no selector to rewrite (service graph, compare, inventory) MUST
have their results passed through `ScopeRewriter::filter_response`: edges and entities outside scope
are removed or anonymised per org policy ([15](../product/15-estate-navigation.md)), and totals are
adjusted or shown as "+N restricted".

### 4.8 Budgets (per user, per AI agent) and R14 fallback

Budget unit: **cost-seconds**, the estimated backend wall time (PulsusDB or Postgres). Estimates are
made before execution and calibrated afterwards.

**v1 estimate (no parse, §0):** `est = max(prior(signal, kind, level) × points, ewma(LogicalKey))`,
where `points = range / step`, `prior` is a per-(signal, kind, level) cost per point calibrated from
observed latencies, and `ewma` is the observed cost of the same exact-text key (absent on first
use). The selector-based heuristics in the table below apply from the parser design.

| Signal | Heuristic estimate (R14 fallback) | Inputs (all cheap, cached ≤ 60 s) |
|---|---|---|
| PromQL | Σ over selectors of `series(sel) × points_read × c_level` | `series` from `/api/v1/status/tsdb` `seriesCountByMetricName` (answered from PulsusDB's resident label cache, zero ClickHouse), scaled by matcher selectivity from cached label-value counts. `points_read = range / (level width or scrape)` |
| LogQL | `bytes(selector, window) / scan_rate` | `volume` (served from the 5 s rollup, zero body reads), cached per (stream selector, hour) |
| TraceQL | `span_rate(service) × window × selectivity / span_scan_rate` | Span rate from RED pyramids or service-graph `calls` |
| Profiles | `profiles(service) × window` | `select_series` totals at a coarse step |
| Virtual sources | `rows(table, window, matchers) / pg_scan_rate` + join cost `points(L) + points(R)` / `join_rate` | Partition row estimates (`pg_class.reltuples`) × index selectivity |

`c_level` and the scan rates are an EWMA of observed `latency / estimate` per (cluster, route,
level), which corrects the heuristics continuously. When R14 lands, `X-Pulsus-Explain: estimate`
replaces the estimate column for PromQL.

| Principal | Budget (defaults; per-tenant overrides in runtime settings) | On exhaustion |
|---|---|---|
| Human, interactive | Token bucket of 30 cost-s per 10 s, burst 60. Prefetch ≤ 15 % of it. Level-split only when > 50 % remains | The focused viewport always gets P2. Others degrade to coarse, then to cached only, with the coverage note "budget: coarse" |
| AI agent (per investigation) | 300 cost-s total, ≤ 200 physical queries, ≤ 4 concurrent, wall clock ≤ 90 s for stage 2 (PRF-014) | The tool call returns `budget_exhausted{remaining}`. The agent must rank its next queries. Cost is shown on the RCA card ([06](../product/06-ai-copilot.md)) |
| External agent (MCP token, T15 (draft) class `external_agent`) | Per token: 60 cost-s per minute, ≤ 2 concurrent | `budget_exhausted` + `429` on the MCP route |
| Alert evaluation ([T16](T16-alert-evaluator.md) class `alerting`) | Not budget-limited. Above Interactive: its own per-binding lane, never shed (T16-010, [T06](T06-bff-architecture.md) §4.10); capacity is the T16 alerting leader's, sharded when [ADR-0073](../adr/0073-leader-elected-alert-evaluation.md) §12 triggers | The evaluator reports lag and never silently skips |
| Alert backtest ([T16](T16-alert-evaluator.md) class `backtest`) | Charged to the author's human budget at Refine priority | Coarser backtest step |
| Background jobs (`Budget::background(tenant)`: catalogue harvest [T12](T12-entity-catalogue.md), sweeps, fallback pyramid builder) | Per-tenant share of the Background class ([T06](T06-bff-architecture.md) §4.10) | Sweep cadence stretches, and stale age shows in the Atlas header |
| Tenant | Σ of the above ≤ the tenant quota | Fair-share across users (DRR) |

The agent caps are in physical queries and cost. T15 (draft) separately caps *tool calls* (40 per
auto-RCA). One tool call may expand into several physical queries, and whichever cap is reached first
applies.

#### T07-017 — Budgets are enforced before execution
**MUST** — Every physical and virtual query MUST be admitted against its principal's budget at step
9, using the estimate. A single query estimated at > 60 cost-s MUST be refused before execution with
a narrowing hint (a high-cardinality label to pin, or a shorter window), surfaced like a PulsusDB
`422`.

#### T07-018 — Agent caps
**MUST** — An AI-agent investigation MUST NOT exceed 300 cost-s, 200 physical queries or 4
concurrent queries; an external-agent token MUST NOT exceed 60 cost-s per minute or 2 concurrent
queries. Exhaustion MUST be returned to the caller as `budget_exhausted{remaining}`, never as a
silent truncation.

### 4.9 Prefetch on approach (semantic zoom)

The browser's camera controller emits `ApproachHint{entity, target_level, screen_px, dwell_ms,
velocity}` when an entity's projected size crosses 0.6 × the expansion threshold (~120 px,
[15](../product/15-estate-navigation.md)), or when the pointer dwells on it for > 300 ms
([03](../product/03-interaction-model.md), INT-022).

1. The planner resolves the target scene the dive would open: the entity's Lens template, the L2
   cluster grid or the L3 node packing ([15](../product/15-estate-navigation.md)).
2. It plans that scene at **P2 coarse only**, with the target's typical viewport sizes from the
   template, at Prefetch priority, into the cache, without streaming to the browser except for the
   header tiles that the morph animation needs (the node becomes the Lens header).
3. On dive, the real plan finds P2 already in L1 (or in flight, so it subscribes) and only P3 is new.
   That is how the Lens reaches "first coarse < 300 ms" (PRF-010) as the camera arrives.

#### T07-019 — Approach prefetch caps
**MUST** — A session MUST have at most 3 concurrent approach targets, ranked by `1/distance × dwell`.
A hint that recedes (velocity away, or the entity leaves the frustum) MUST cancel its queries after
the 150 ms linger. Approach prefetch MUST run at Prefetch priority, coarse only.

### 4.10 Plan explain view

The Inspector's "Query ▸" row ([03](../product/03-interaction-model.md)) and the workbench explain
action (SRF-028) open **Plan**, which is also the AI's "How I got here" source
([06](../product/06-ai-copilot.md)):

```
┌ Plan · Lens checkout · gen 14 · 23 viewports → 9 logical → 7 physical (3 cached) ── 412 ms · 6.1 cost-s ┐
│ ▾ p99 latency (vp 4)          ⚡ P1 local 3 ms → ☁ P2 coarse 88 ms → ✓ P3 fine 240 ms                  │
│    logical  histogram_quantile(0.99, sum by (le)(rate(http_server_duration_bucket{svc="checkout"}[5m]))) │
│    scope    + {k8s_namespace_name=~"payments|core"}   (team: payments, rewriter v3)                    │
│    resolve  6h @1600px → level 60s → step 60s · start aligned −00:00:40 · exactness: rollup (predicted)│
│    shared   with vp 1 (sparkline, display-derived), vp 9 (identity)                                    │
│    physical GET /api/v1/query_range … step=60 timeout=9.9                                              │
│             X-Pulsus-Query-Id 3f9c…e1 · read-cache hit (through 13:02:00) · 240 ms · 12 batches        │
│ ▸ pod strip ×24 (vp 10–33)    fused → sum by (k8s_pod_name) … · SplitBy · 1 physical                   │
│ ▸ span scatter (vp 6)         R2 fallback: heatmap + 3 stratified searches (sampled 1:14)              │
│ ▸ alerts per team (vp 7)      virtual: ALERTS (Postgres alert_transitions) · BFF eval · 18 ms          │
│ [Run PulsusDB explain] (re-executes with X-Pulsus-Explain: 1, bypasses read cache, 0.8 cost-s)          │
└──────────────────────────────────────────────────────────────────────────────────────────────────────────┘
```

The `PlanExplain` tree is produced from the `Plan` (§5.2) with no extra queries. "Run PulsusDB
explain" is on demand only, because explain requests bypass PulsusDB's read cache. It shows the
generated SQL, rows read, server time and the `rollup_route`/`rollup_piece` stages, and confirms or
corrects the predicted exactness. Virtual-source nodes show the Postgres table, the pushed-down
predicates and the BFF evaluation time.

### 4.11 Postgres-backed virtual sources

*From the parser design (§0; M-UI4). Classification, push-down, evaluation and joins all need a
parsed query. In v1 reserved names are refused by the byte match of §0.*

[ADR-0012](../adr/0012-derived-state-in-postgres.md) decision 3: the BFF exposes Dash-derived state
through the same query interface as telemetry. The planner owns the semantics; `dash-vsrc`
([T06](T06-bff-architecture.md) §4.12) executes them against the Postgres tables of
[T11](T11-postgres-schema.md) and [T16](T16-alert-evaluator.md).

#### 4.11.1 Reserved selectors

| Selector | Signal | Backing table (T11) | Series / stream shape |
|---|---|---|---|
| `ALERTS` | PromQL | `alert_transitions` (time-partitioned, 13 months) + `alert_instances` (current) | Labels `alertname`, `alertstate`, `severity`, `rule_uid`, flags `acked`/`silenced`/`in_maintenance` (`"true"`/`"false"`), plus the rule's labels. Value 1 at each step where the instance is in that state. `alertstate` ∈ `pending`, `firing`, `nodata`, `error`; Normal, Resolved and Paused produce no series (Prometheus semantics, extended with the Table 3.2 states of [07](../product/07-alerting.md)) |
| `ALERTS_FOR_STATE` | PromQL | same | Labels as `ALERTS` without `alertstate`; value = Unix seconds the instance became active (Pending entry), while Pending or Firing |
| `pulsus_anomaly_score` | PromQL | `anomaly_scores` (5-minute resolution, 30 days) | Labels `entity_ref`, `entity_type`, `signal`, plus entity identity labels from the catalogue; value = score |
| `{source="pulsus-dash"}` | LogQL | `alert_transitions`, `notification_attempts`, `entity_change_events` | Stream labels `source`, `kind` (`alert_transition`, `notification_attempt`; `change_event` from M-UI3 with [T12](T12-entity-catalogue.md)), `alertname`, `severity`, `entity_ref`; line = the row as JSON; structured fields for every column |

#### T07-020 — Reserved selectors resolve to Postgres, never to PulsusDB
**MUST** — *(v1: the refusal of §0 applies and nothing resolves to Postgres.)* From the parser design, at step 3 (Lower) the planner MUST classify every selector whose metric name equals `ALERTS`,
`ALERTS_FOR_STATE` or `pulsus_anomaly_score`, and every LogQL stream selector with the equality
matcher `source="pulsus-dash"`, as virtual. A query containing a virtual selector MUST NOT be sent to
PulsusDB; `pulsusdb-client`'s `VirtualGuardLayer` refuses any request text that still contains one.
Reserved names shadow any PulsusDB series of the same name for Dash users (documented limit; §13 Q7).
Only exact-name selection is virtual: a `__name__` regex or a `source=~` matcher is not resolved
against Postgres and never matches virtual series.

#### 4.11.2 Classification and evaluation

Step 3 (Lower) classifies each `LogicalQuery`:

| Class | Example | Execution |
|---|---|---|
| **PulsusDB** | `rate(http_requests_total[5m])` | Normal path |
| **Virtual** | `sum by (team) (count_over_time(ALERTS{alertstate="firing"}[1w]))` | Entirely in `dash-vsrc` |
| **Mixed** | `sum by (service) (rate(http_requests_total{code=~"5.."}[5m])) and on(service) ALERTS{alertstate="firing"}` | PulsusDB operand physicalised normally; virtual operand in `dash-vsrc`; join in the BFF (§4.11.3) |

Virtual evaluation:
1. **Push-down.** `dash-vsrc` generates SQL against the partitioned tables under RLS: the time window
   (partition pruning, widened by the largest range-vector duration and the 5-minute lookback),
   equality matchers on indexed columns (`alertname`, `alertstate`, `severity`, `rule_uid`,
   `entity_ref`, `kind`), and equality label matchers on `labels jsonb` with `@>`. Regex matchers are
   evaluated in the BFF with `pulsus-re2` (the same RE2 semantics as PulsusDB).
2. **Materialise.** Rows become Arrow state intervals `(series_id, from, to, value)`, which
   `pulsus-colexec` samples on the step grid to series (Prometheus staleness semantics: a series ends
   at its last interval).
3. **Evaluate.** The PromQL or LogQL expression above the selectors is evaluated by `pulsus-colexec`
   over those series, using the lowering in `dash-vsrc` (one Go implementation, shared with the BFF
   join kernel).
4. **Stream.** Results leave as Arrow frames with `Completeness{exactness: RawExact, source:
   Virtual{table}}`, through the same Combine, cache (T06-013 virtual horizon) and frame path.

**Supported subset over virtual series** (anything else returns `virtual_unsupported{construct}`,
shown in the viewport and in the editor diagnostics):

| Area | Supported |
|---|---|
| PromQL range functions | `rate`, `irate`, `increase`, `delta`, `changes`, `resets`, `count_over_time`, `sum_over_time`, `avg_over_time`, `min_over_time`, `max_over_time`, `last_over_time`, `present_over_time`, `absent_over_time` |
| PromQL aggregations | `sum`, `avg`, `min`, `max`, `count`, `count_values`, `topk`, `bottomk`, `group`, with `by`/`without` |
| PromQL other | instant-vector functions (`abs`, `clamp*`, `ceil`, `floor`, `round`, `label_replace`, `label_join`, `absent`, `timestamp`, `time`, `vector`, `scalar`), arithmetic, comparison (incl. `bool`) and set operators, `offset`, `@` |
| Not supported in v1 | subqueries, `histogram_quantile` and native histograms, `predict_linear`, `holt_winters`, `quantile_over_time`, `stddev*` |
| LogQL | stream selector, line filters (`|=`, `!=`, `|~`, `!~`), label filters, `| json`, `| line_format`; metric queries `count_over_time`, `rate`, `bytes_over_time`, with `sum`/`count`/`topk` by labels |

#### T07-021 — Virtual PromQL is evaluated in the BFF with a documented subset
**MUST** (from the parser design, §0) — PromQL and LogQL over virtual selectors MUST be evaluated in the BFF by `dash-vsrc` and
`pulsus-colexec`, covering at least the supported subset above. A construct outside the subset MUST
return `virtual_unsupported{construct}`; it MUST NOT be approximated silently or forwarded to
PulsusDB.

#### 4.11.3 Binary-op joins with PulsusDB series

ADR-0012 allows virtual sources in PromQL "only as whole-selector operands joined in the BFF". The
planner splits the AST at the **mixed spine**: the set of nodes whose subtree contains both virtual
and PulsusDB selectors.

- Every maximal **pure** subtree below the spine is an operand. PulsusDB operands are physicalised
  as ordinary queries (same step, aligned `start`/`end`, scope-rewritten at step 7, cached and
  deduplicated like any other); virtual operands are evaluated as above.
- Spine nodes are evaluated in the BFF by `Combine::Kernel(binop)` per step, with Prometheus vector
  matching (`on`, `ignoring`, `group_left`, `group_right`), arithmetic, comparison (`bool`) and set
  operators (`and`, `or`, `unless`), and also aggregations and instant-vector functions applied above
  a join.
- **Not allowed on the spine:** range-vector functions and subqueries whose argument contains a mixed
  node (they would need a range of a joined result). These return
  `virtual_unsupported{mixed_range}` with the hint "move the range function inside each operand".

**Join limits** (per-tenant overridable downwards only):

| Limit | Default | On breach |
|---|---|---|
| Series per operand | 10 000 | `too_broad` with the operand's top cardinality label as hint |
| Result series | 10 000 | `too_broad` |
| Points per join (Σ operand points) | 5 × 10⁶ | Step coarsened ×2 (coverage "join: coarsened"), then `too_broad` |
| Many-to-many match | — | Error, as Prometheus ("many-to-many matching not allowed") |
| Mixed spine depth | 8 nodes | `virtual_unsupported{depth}` |
| Join compute | charged to the budget (§4.8) | As any budget exhaustion |

The join's exactness is the weakest of its operands (a rollup or predicted PulsusDB operand makes the
result `Rollup`/`Predicted`), so the coverage meter stays honest.

#### T07-022 — BFF joins are bounded and honest
**MUST** (from the parser design, §0) — A mixed expression MUST be split at the mixed spine; operands MUST be whole pure subtrees;
spine nodes MUST be evaluated in the BFF with Prometheus vector-matching semantics within the join
limits above. A range function or subquery over a mixed node MUST be refused. The result's
exactness MUST be the weakest of its operands.

Outside PromQL, virtual sources mix into scenes the ordinary way: a viewport bound to
`{source="pulsus-dash", kind="alert_transition"}` and a viewport bound to a PulsusDB log query share
the scene, the Context, the cursor and the compare tools, because both return the same Arrow shapes
through the same planner (ALR-085).

#### T07-023 — Virtual sources honour tenancy and scope
**MUST** — Virtual queries MUST run under Postgres RLS for the request's tenant and MUST additionally
apply the principal's data scope: scope matchers on labels become SQL predicates on the rule labels
and entity identity columns, and rows whose entity is out of scope are removed. Derived state is
"data" for ENT-006 and MUST NOT leak out-of-scope alert names, labels or counts.

### 4.12 PulsusDB fallbacks (concrete plans)

*From M-UI2. Each operation below composes query text from structured inputs Dash holds (catalogue,
Context, template fields, PulsusDB responses), never by parsing user text (§0). Where `<sel>` or
`{sel}` stands for a selector, it is that structured selector; an operation started from an arbitrary
user query needs the parser design.*

#### T07-024 — Approximations are labelled
**MUST** — Whenever a fallback in this section is used, the planner MUST set
`Completeness.approximation` (and `exactness` where applicable) to name it, so the coverage meter and
agent evidence state it (VIZ-027, AI-051). A fallback MUST NOT be presented as exact.

**R2: span scatter** (until `/api/traces/v1/points` exists). `LogicalOp::SpanPoints` becomes:
1. **Density (P2):** `GET /api/traces/v1/metrics/query_range?q={<filter>} | histogram_over_time(duration)&step=<px step>`.
   This returns power-of-two duration buckets (api.md §4.4.1) and is drawn as a heatmap. It is exact
   for counts. Its coverage is labelled "density: log₂ buckets".
2. **Points (P3), stratified:** using the bucket counts from step 1, issue K ≤ 4 searches over
   duration bands, from the slowest band down:
   `GET /api/traces/v1/search?q={<filter> && duration >= <lo> && duration < <hi>} | select(span:duration, status, resource.service.name)&start&end&limit=<n_k>&spss=100`.
   `n_k` is proportional to the band's count, and the **top band is always fetched in full** up to
   20 000 traces, so outliers survive. `limit` ≤ 262 144 and `spss` ≤ 100 are PulsusDB's caps. The
   search's own ordering decides which traces are kept within a band. Combine is `StratifiedUnion`,
   and each point carries a weight `count_band / fetched_band`. Coverage reads "sampled 1:14,
   outliers complete".
3. **Brush (Lens/Traces workbench):** a brushed region re-issues step 2 restricted to that region's
   time and duration bounds. In the storyboard ([13](../product/13-core-flow-storyboard.md)) this is
   what makes the 2.0 s line crisp.

**R4: entity health pyramids** (until PulsusDB serves span-derived RED rollups or a supported rule
pack). `LogicalOp::Health` is placed in this order:
1. **PulsusDB rollups** when the recording-rule pack is registered and the PulsusDB ruler is enabled
   (R4 fallback (a) in the [PulsusDB requirements](pulsusdb-requirements.md)): ordinary PromQL over
   the recorded series at the rollup levels.
2. **Postgres fallback tiles** otherwise ("self-ruler"): the worker's fallback pyramid builder
   ([T06](T06-bff-architecture.md) §4.6) evaluates the same rule pack with ordinary PulsusDB reads at
   Background priority and stores the results as **compressed Arrow tiles** in Postgres
   (`pyramid_tiles`: one row per entity × signal × level × tile, zstd Arrow IPC `bytea`, 7-day default
   retention; ADR-0012 decision 4). The planner reads tiles by key from Postgres (through
   `dash-vsrc`, scope-filtered per `scope_fp`), serves them on `/api/dash/v1/pyramids/…`, and the
   browser engine (T13 (draft)) answers locally.
3. **Regenerate on demand:** a tile that is missing or beyond retention is planned as a coarse
   PulsusDB query at Refine priority for display now, and enqueued for the builder, which writes it
   back to Postgres. Coverage reads "health: computed by Dash".

#### T07-025 — Fallback pyramids are Postgres tiles
**MUST** — When PulsusDB cannot serve health rollups, pyramid tiles MUST be stored in and read from
Postgres as compressed Arrow tiles keyed by entity × signal × level × tile, with retention enforced
by partition drop (default 7 days), and regenerated on demand. They MUST NOT be written to PulsusDB.

**R5: service graph over time and at scale.** Under assumption **A1** (PulsusDB raises the
`service_graph` edge cap to ≥ 50 000; [design README](../README.md#3-assumptions)), the Atlas edge set
is one call.
- **Over time:** `ServiceGraph{step}` becomes N calls
  `GET /api/traces/v1/service_graph?start=t_i&end=t_i+step`, with `step` ≥ 1 m and aligned to whole
  minutes (PulsusDB stores per-minute edge totals). Caps are N ≤ 60 per plan (wider requests coarsen
  the step), with parallelism 6 at Prefetch/Refine priority. Combine is `WindowSeries` into per-edge
  Arrow series of calls, failed, p50/p95/p99. Each call counts only calls whose two halves start
  inside the window, so edges undercount slightly at window boundaries; exactness is labelled
  "windowed". Windows older than the finalisation horizon (end of their 5-minute interval + 3 min + 1
  min run cadence) are cached as immutable tiles, so replaying the same incident twice costs nothing.
  If the collector's service-graph connector metrics exist as PromQL series (detected by the
  catalogue), the planner prefers one `query_range` over them.
- **Degradation path (A1 false or cap reached):** when a `service_graph` response is `truncated`,
  the planner switches that scene to the **partitioned fallback**: edges are derived from TraceQL
  metrics grouped by client and server service
  (`{ kind = client } | rate() by (resource.service.name, span.peer.service)` and the server-side
  equivalent), partitioned by service set so each `by()` stays under the 1 000-series cap, at
  Refine priority, and the coverage meter shows "edges: truncated at N, partitioned (approximate)".
  The edge-count coverage meter shows the truncation until the full set is assembled.

#### T07-026 — Service-graph truncation is never silent
**MUST** — The planner MUST plan the service graph as a single call under A1, and MUST switch to the
partitioned TraceQL-metrics fallback when a response is `truncated`, labelling the result as
truncated or approximate until the partitioned edge set is complete.

**R6: Compare for logs and metric labels.** Traces use TraceQL `compare()` natively (SRF-041). Logs:
1. Candidate keys: `detected_labels` and `detected_fields` over the selection window, keeping keys
   with cardinality 2–500, ≤ 20 keys.
2. For each key k and side ∈ {S, B}, an instant query:
   `sum by (k) (count_over_time({sel} <| parser if field> <| selection filter for S> [W_side]))` at
   `time=end_side`. That is 2 × 20 = 40 queries, parallel 8, Refine priority.
3. Totals: `sum(count_over_time({sel}[W_side]))`, two queries.
4. `Combine::Kernel(compare)` runs the same divergence kernel as the browser (T13 (draft)), and
   outputs Different, Unchanged and Coverage.

Metrics: for each label k, `count by (k) (last_over_time(<sel>[W_S]))` and the same over `W_B`. If
the selection is a condition (for example "series above threshold"), S becomes
`count by (k) (max_over_time(<sel>[W_S]) > <T>)`. Each query has `limit` so the PromQL series cap
truncates honestly. Coverage lists keys excluded by the cardinality cap.

**R9: pattern diff.** `PatternDiff{selector, a, b}` becomes two
`GET /api/logs/v1/patterns?query=<selector>&start&end&step=<same>` calls with an identical step
(≥ 10 s), diffed by `(pattern, level)`, with counts normalised by window length: NEW, GONE, ↑↓ (ratio
≥ 2 and |Δ| ≥ 20 lines). PulsusDB keeps the top 1 000 per call, so a "NEW" pattern may only have
dropped out of B's top 1 000. For the top 10 NEW candidates the planner verifies with
`sum(count_over_time({sel} |= "<longest literal fragment of the template>" [W_B]))`. A non-zero count
downgrades the pattern to ↑. Coverage reads "top 1 000 patterns per window; 10 NEW verified".

**R13: batch.** Until `POST /api/v1/batch` exists, a plan's physical queries for one cluster are
issued concurrently over the pooled connections (HTTP/2 multiplexed where negotiated,
[T06](T06-bff-architecture.md) §4.3). They share one deadline and a priority, and are tagged with
their `PhysKey`, which the frames carry as the stream id. When R13 lands, queries with the same
`(start, end)` and kind are grouped into batch bodies of ≤ 50 entries. The browser-facing protocol is
unchanged.

**R14: estimates.** §4.8.

R3/R7/R8 fallbacks belong to the catalogue and change feed ([T12](T12-entity-catalogue.md)).

### 4.13 Degradation, LIVE mode and memory pressure

| Trigger | Planner behaviour |
|---|---|
| `Overloaded{class}` from T06 §4.10 | Drop P4/P5, skip P3, step ×2; coverage "server busy: coarse view" |
| Budget exhausted | Coarse, then cached only; the focused viewport is protected |
| `422` too broad | Retry once at coarse ×4 if it is a resolution problem, otherwise surface it with the hint |
| `Pressure{level}` from the browser (T01/T04 memory monitor) | Re-plan affected viewports at the next coarser rollup level, drop P4/P5 and held raw chunks are released by the browser; source badge reflects the rollup |
| LIVE (`L`) | Each viewport's head tile is re-planned every `max(step, 1 s)` as a delta query `[last_ts, now]`; immutable tiles are untouched; a hidden tab (`document.visibilityState`) suspends live refresh |

#### T07-027 — Truncation and too-broad answers are surfaced
**MUST** — A PulsusDB `truncated` flag, a `422` or a planner refusal MUST reach the viewport as a
Completeness flag or error with a machine-readable narrowing hint. The planner MUST NOT drop such a
result silently or replace it with partial data presented as complete.

#### T07-028 — LIVE refreshes only the head
**MUST** — In LIVE mode the planner MUST refresh only the head tile of each visible time viewport by
delta, at most every `max(step, 1 s)`, and MUST suspend live refresh for hidden tabs.

#### T07-029 — Memory pressure degrades to rollups
**MUST** — On `Pressure{level}` the planner MUST re-plan the affected viewports to rollup data within
one plan cycle and MUST NOT issue P4/P5 for them until pressure clears.

### 4.14 Expressions across queries (workbench A, B, …)

The Metrics workbench supports queries A, B, … and expressions over them, such as `A / B`
(SRF-030). An expression viewport binds `Binding::Expression{refs: [A, B], expr}`. Each referenced
query is planned normally (shared with its own viewport by identity dedupe), and the expression is a
`Combine::Kernel(expr)` node evaluated in the BFF with the same kernel as §4.11.3, on the common step
grid (the coarser of the referenced steps). Expressions that PulsusDB can evaluate as one PromQL
query are not rewritten into one: keeping A and B separate lets their viewports and the expression
share fetches.

**v1 form (no BFF parse, §0).** The client expands the expression into one PromQL query by replacing
each reference token (`A`, `B`, …, the only tokens it recognises) with `"(" + text + "\n)"`: the
referenced query's exact text, then a newline, then the closing parenthesis. The newline ends any
`#` line comment at the end of the operand, so the generated `)` and the rest of the expression are
never commented out. The viewport is bound as an ordinary `Binding::Query`. The BFF plans it as an opaque
query, so `A / B` beside A and B costs three physical queries; PulsusDB evaluates the expression and
reports its errors. The `Combine::Kernel` form above and T07-030 apply from the parser design.

Test: `unit:expr-expand-line-comment` (client, Vitest): with A = `up # note` and B = `up`, `A / B`
expands to `(up # note` + newline + `) / (up` + newline + `)`; against `pulsus-fake` it returns
the same series as `up / up`, and an operand without a comment expands with the same newline.

**Board panels (#204).** A board panel holds refs A–D in `queries` (board spec v15,
[T22](T22-value-categorical-and-table-panels.md) §6.6); a ref of language `expression` is expanded
by the same v1 rule (`client/src/boards/panelQueries.ts`). A reference is `A`–`D` as a whole word
(not next to `[A-Za-z0-9_:]`), outside string literals and `#` comments. An expression that names
a ref the panel lacks, another expression (no chaining in v1) or no ref is not sent. Each ref is
one ordinary query, planned and keyed on its own (one result set per ref); the cases are shared in
`wire/fixtures/expressions/expand.json`, which `itest:planner-expressions`
(`server/internal/gateway/expressions_test.go`, three physical queries against `pulsus-fake`, the
expression sent byte for byte, equal to A / B within 1e-12) also reads.

**Expression sources are not ranked (#543).** A data ref that an expression ref names runs per
step, with no `rank` (T07-032), as the expression's expansion does: the expression is then computed
over the series the panel shows for the source. When the source would otherwise rank, the panel's
note says `{ref}: Per step: used by expression {expr}`. The expression itself never sends `rank`.
Ranking expression inputs is a follow-up.

#### T07-030 — Expressions reuse operand fetches
**MUST** (from the parser design, §0; v1 uses the expanded form above) — An expression over workbench queries MUST be evaluated from its operands' results on a
common step grid, without issuing additional physical queries for the operands, and MUST apply the
join limits of §4.11.3.

### 4.15 Stable top-k over the window (#543, ADR-0070)

PromQL evaluates `topk` and `bottomk` at every step, so a range chart of `topk(10, X)` draws many
broken fragments. A range request may carry `rank` (`mean`, `max`, `p95` or `last`); absent, the
text runs as written (PromQL's own, per step). Alerts and backtests never send `rank`
([T16](T16-alert-evaluator.md) §4.5).

**Who sends it** (client, #543 and #549). A board panel's range run sends `rank` when its text may
hold a top-k, its query's `rankBy` is not `step`, and its kind either draws a range (`auto`, `line`,
`bars`, `heatmap`, `stateTimeline`: `rankBy`, mean when absent) or reduces each series to one value
(`barchart`, `pie`, `bullet`, `gauge`, `bargauge`, `stat`, `table`: `rankBy` when set, else from the
panel's reducer, a table's first reducer: `last` → `last`, `mean` → `mean`, `max` → `max`, any other
→ `last`), with `rank_finite`: the statistic then skips NaN and ±Inf as the reducer does (the
last finite value, the mean and max of the finite values; a series with none ranks as NaN). So a
reducing panel shows exactly the k items it ranks, by the values it shows; its `mean` reducer
uses the same compensated arithmetic as the selection's mean. Explore sends it for the
range-drawing kinds only; an instant run and an expression ref never send it (§4.14).

**Spine.** `prom.Plan` parses the filtered text (after the rate switch) and descends from its root
through parentheses, `sort` and `sort_desc`, unary minus (unary plus is a no-op), and `+ - * /` with
a number literal on one side, to a `topk` or `bottomk`. Its `k` must be a number literal, an integer
from 1 to 1000. The sent text is the exact bytes of the top-k's inner expression `X` (one segment,
so an error position maps back by its offset); `Expanded` keeps the full text, and the 65 536-byte
limit applies to `X`. Variables are substituted first: `topk($k, X)` with `k=5` ranks 5.

| Raw | Sent | Planned |
|---|---|---|
| `topk(10, x)` | `x` | topk 10 |
| `sort_desc(bottomk(3, x))` | `x` | bottomk 3, then sort_desc |
| `1 - topk(5, a / b)` | `a / b` | then `1 - v` |
| `-1 * topk by (ns) (2, x)` | `x` | per `ns`, then `-1 * v` |
| `topk(1001, x)`, `topk(scalar(y), x)`, `topk(2.5, x)` | as written | declined: `k` |
| `sum(topk(5, x))`, `topk(5, x) > 3`, `topk(5, x) or y` | as written | declined: `shape` |

**Selection.** The route reads all of `X`, computes each series' statistic over its present
points, keeps the best k per group (the `by` labels, or every label but the `without` labels and
`__name__`), then applies the outer operations with PromQL's semantics and streams the kept series
in upstream order (or in statistic order under `sort` / `sort_desc`):

| Statistic | Value |
|---|---|
| mean | as `avg_over_time`: any NaN, or +Inf with −Inf, is NaN; else an infinity wins; else a Kahan-compensated mean that never overflows |
| max | the largest value, NaN skipped |
| p95 | as `quantile_over_time(0.95)`, NaN skipped |
| last | the last value, NaN skipped |

A NaN statistic (no value included) is never kept before a number; ties go to the label set that
sorts first. An outer arithmetic operation or negation drops `__name__`; two kept series that then
share a label set merge, unless both have a point at one step, which is PromQL's error (422
`too_broad`, "vector cannot contain metrics with the same labelset").

**Fallback.** A read of `X` that is cut (`MaxPoints`, or any truncation) is never ranked: the route
closes it, plans the text without `rank` and sends it as written, within the same `timeout_ms`. An
error while reading `X`, or a collision, answers the full error envelope with `planned`; nothing is
streamed before the read ends.

**The plan says what ran.** `planned.rank` is present iff the request ranked and the text has a
`topk` or `bottomk` anywhere: `{applied: true, op, k, grouped, by}`, or `{applied: false, by,
reason}` with `reason` `k`, `shape` or `too_many` (with `series`, the count read before the cap).
`planned.query` is what was sent last: `X`, or the fallback text.

#### T07-032 — Stable top-k is selected once over the window
**MUST** — A PromQL range request with `rank` whose text has a `topk` or `bottomk` on the spine of
§4.15, with an integer `k` from 1 to 1000, MUST send that top-k's inner expression and MUST stream
exactly the k series of each group that rank best by the statistic over the whole window, with the
outer operations applied as PromQL applies them. Any other shape, a capped read, or a request
without `rank` MUST run the text as written, and `planned.rank` MUST say which happened and why. A
board panel that reduces each series to one value MUST send the statistic its reducer names with
`rank_finite` (§4.15, "Who sends it"; #549), and a request with `rank_finite` MUST rank on finite
samples only.

### 4.16 Looking at data before the query is written

PulsusDB's own list of detected fields comes from a sample it doesn't describe and has no counts of
values, and its number of series per metric knows no selector. The BFF therefore counts log fields itself, over lines it
read, and reads the number of series as the database keeps it. It also knows which services are too big to be counted, which every browser would have to find out for itself.

#### T07-033 — Log fields are counted over one bounded, described sample
**MUST** — The fields of log lines, their most frequent values and what differs between two stretches
of time MUST be counted over at most 1,000 lines of each stretch, and each answer MUST say how many
lines that were, how many there are when that is known, whether these were all, and how many of them were not
read completely. Counts MUST NOT be called exact when a part, a line's fields or the database's answer was cut. When there are
more lines than are read, they MUST be read from four equal parts of the stretch, from each in
proportion to its lines. A field MUST carry where a query finds it: a label, structured metadata, the query's own
stages, or the line with its parser, under the name LogQL gives it. Which field holds the
level MUST be answered from the values found, not assumed. Exact counts MAY replace those of the
sample by one metric query of at most 6 s, and MUST NOT be tried for a field most lines have a value of their own for, or
when over 500,000 lines had to be parsed. A difference MUST NOT be reported with fewer than 30 lines
on a side, 10 lines with the value, 5 points of share or 4 standard errors, nor for a field that one side left uncounted; shares of fields in the text
are of the lines read completely, and the answer MUST say when these are too few to compare such fields. Only a query for lines is taken.
People who open the log page MUST be able to share one count of the fields, and one of the kinds of line (T26-042): the times go out to a grid of 1 minute, or 5 when they are over 6 hours apart, and the answer says its window.
What was counted MAY then be kept as long as a step of that grid: names, types, numbers, the values that are shown or, of fields whose values many lines share, can be looked for, and the texts of the kinds, after redaction, in memory, by tenant binding, data scope, kind of access, planned text, window
and what the redactor takes out. A line, or the sample, MUST NOT be kept. So is a count that was too slow or refused, so that it isn't tried again at once. The kinds that are new since a baseline MUST NOT be looked up before somebody asks. Panels on boards don't share.

Tests: `unit:log-fields`, `unit:log-compare`, `itest:logs-opened`.

#### T07-034 — The number of series is read from the index and kept for a minute
**MUST** — The number of series in total and per metric MUST come from the database's index, or for a
selector from one instant query; the values of a metric's labels from at most 50,000 series and 32 MiB,
counted as they arrive, and an answer that was cut MUST say so. These answers are of now and MUST carry
their time. They MAY be kept for a minute per tenant binding and data scope. Of log lines only what T07-033 names may be kept.

Test: `unit:cardinality`.

#### T07-035 — The lines of each service are counted once for everybody
**MUST** — The lines and errors of every value of a label MUST be counted by the server, with one query where the
database takes it, over a day at most. Values that the database refuses for their number of streams MUST be found by halving, following a refused
half first, with at most 10 counts in a run, one at a time. What was learned MUST be kept for hours, so that
the next run goes on from there, and once all are found a count takes one query whatever their number. The counts MUST be kept for a minute. Both MUST be kept per tenant
binding, data scope and filters, bounded in number, and answered only after the permission and the scope of the asker were checked. Errors MUST be
those of the log volume. An answer MUST tell apart a value without lines, one that is too big and one that wasn't looked at.

Test: `unit:log-places`.

#### T07-036 — Every list of the PromQL page is read one way
**MUST** — Every list of metrics, labels and values that the page offers MUST be read by one path: the permission and the data scope of the
asker, an answer that is kept, one run for identical reads, a place of the quarter below, and only then the database. A read MUST end when nobody waits for it. Times MUST
go to a grid of 5 minutes or more, so that people who come seconds apart share a read. Kept answers MUST be bounded in number and bytes, for
each tenant binding by itself, and MUST NOT cross a tenant binding, a data scope or the kind of access. What comes first MUST be read from the data: from the queries of the
organisation's shared boards, never from a Personal board, not even its owner's, and from a sample of the series; no label is named in the code but those of
the language. The metrics MUST NOT wait for the labels. Their first answers MAY be up to an hour old while they are read anew, which needs nobody who waits. A list that was
cut MUST say so, and MUST NOT be taken as proof that a value isn't there. An entry of type gauge with neither help nor unit MUST count as a type that isn't said, for these lists and small charts only:
the family or the ending of the name decides first. A label's own matchers MUST NOT narrow its values.
A search over all labels MUST go in steps of bounded work, kept lists included; that work MUST take a place and merge as a read does, and a pattern MUST be
worked out once for a request. An answer that the source calls a part MUST say so and be kept for seconds only.

Tests: `itest:prom-start`, `itest:prom-start-bare-gauge`, `itest:prom-start-private`, `itest:prom-lists`, `itest:prom-label-heads`, `itest:prom-values`, `itest:prom-read-key`,
`itest:prom-browse-budget`, `itest:prom-browse-checks`.

#### T07-037 — A metric's series are read once and counted in memory
**MUST** — The labels and values of one metric under matchers, their numbers of series, and which labels pair two metrics MUST be worked out from its series, read once by the
way of T07-036 (at most 50,000 and 32 MiB, of the last 24 hours at most) and kept within bounds of their own for each tenant binding. Other matchers MUST cost the database nothing while they are kept. What was cut MUST say so.
Trying patterns MUST have a bounded time, and all this work MUST take a place, merge and end as a read does. A label's own matchers MUST NOT count for its values; the number of matched series MUST be under all matchers as they were sent.

Two metrics MUST be paired only by labels with values in common. Which these are MUST be told by all series of both, so that matchers and filters never change them. A label MUST NOT be left out to pair more series. It MAY be left out only when all of this holds: under 10 % of the series on the left have
a value of it that is on the right; it has one single value on the right; a label stays that reaches 10 % or more by at least two shared values; and nothing gets ambiguous. What was left out, what differs and how many series have no partner MUST be said.
Labels to be brought over MUST have one value for the same pairing labels, also among series without a partner, since the source refuses the query otherwise; one that only fails there MUST be answered apart, with the reason. They MUST be unknown rather than guessed when a table was cut. A metric that was named MUST be answered, whatever is wrong with the pair. Only metrics by the naming convention `_info` are proposed
to lend a label, and only where the pairing labels tell their series apart.

Tests: `itest:prom-facets`, `itest:prom-joins`, `itest:prom-joins-few-lenders`, `itest:prom-joins-on`, `itest:prom-joins-brings`, `itest:prom-joins-matchers`, `itest:prom-joins-clash`.

#### T07-038 — Small charts are read together, by concrete names
**MUST** — Small charts of metrics MUST be read at most 12 in a query, each by its concrete name and never by a pattern of names, for at most the last 24 hours, once a minute for everybody, a failure included. A metric with over 3,000 series, or whose number
of series can't be learned, MUST NOT be read. A chart that isn't there MUST say why. A reserved name (§0) among them MUST cost its own chart alone.

Tests: `unit:prom-preview-query`, `itest:prom-previews`.

#### T07-041 — A list is bounded, says what it leaves out, and has a way on
**MUST** — A list of names or values on a query page MUST be answered in pages of at most 200 entries and 256 KB, whatever the size of the source, and searched on the server
([ADR-0103](../adr/0103-lists-of-any-size-stay-on-the-server.md)). It MUST say whether it is everything that fits in the time it names, and if not, why, where that is known: too many, still being read, late, refused. A number MUST be exact, or be
called about or at least, or be missing. Metrics MAY be asked for by their types, so that the number of those that a function fits is known without reading them all; while the types aren't known to their end that number MUST NOT be called exact, nor count a type that is only guessed. What is known only from boards, or only of now, MUST be marked as not checked; it MUST go once a read has shown that it isn't there, and boards MUST count only for who may read them, and never a Personal one.
The pages behind the first MUST be of the same list as it where that is kept, so that none repeats an entry or leaves one out, whatever was read anew meanwhile. Where it isn't, as at another server, a page MUST go on behind the last entry, and MUST say so if the list is another one.

Times of metrics MUST go out to whole hours, over 7 days to whole days. A list is kept for 5 minutes, 30 when its read took over 2 s, and then given for up to an hour while it is read anew; the one of the hour before stands in for a new hour, marked as being read.
Only a read that was too slow for its time, or that the source called too broad, makes a pause: 1 minute for the same question, then twice as long up to an hour. A good read ends it, and a person MAY end it once a minute for everybody. A lost connection,
a busy source or a read that nobody waited for MUST NOT make one, and the last whole list stays.
The names of all metrics or labels MAY go on by themselves for up to a minute once they took 10 s, one such read at a time for a tenant, metrics first, and not while a person's search waits or where there is one place for long reads; who waits is told. A search among the values of a label MAY take 20 s and runs to its end. Together these long reads have at most half of the places of T07-036, at least one.
One `page` of a person or token has one such search at a time, or one step of a search through all labels, and only its newest text waits; nobody else's is ever replaced. Two texts that were too slow MUST close their label to further ones for a while, as a pause does. A search through all labels goes through those first that shared boards use, and last through those with very many values. Every other read but that of the sample ends with the last who waits for it. One who leaves, is late or asks for something else MUST NOT change what others get.

A label is read for up to 1,000 values. One that has more MUST be said to have too many, and isn't read again for 6 hours for the same filters, but in a time range that may differ it is. Where a list isn't whole, examples come from a sample of series that fit the filters, and MUST be told from values of boards. A sample that was made before the names of all metrics were read, and needed them, MUST be made anew once they are there. A number that nobody asked for isn't read: numbers come one after the other, and stop when one took over a second; a slow label rests by itself, and all only after a second one. `as_of` MUST be that of the oldest part, and what is older than five minutes is read anew when it is asked for. All of it goes the way of T07-036.

**Of logs** the lists are the labels of the streams of a query, the fields found in the sample of T07-033, and the values of both, on the grids of T07-036 and T07-033 in place of whole hours. A number of a value is that of lines of the query without what it asks of that label or field alone, so that a chosen value MUST leave the others their numbers.
It is exact after one count of all lines of at most 6 s, which gives the 500 values with the most lines at most, and MUST NOT be tried for a label with over 1,000 values, nor where T07-033 forbids it, unless only values that were named or looked for are counted; the level in a label or metadata is always counted. Otherwise it is about, in proportion to the sample; at least what was seen, when it isn't known how many lines there are; or missing.
The answer MUST say why. What was late or refused rests whatever minute the time of the next question ends in, but only for the same question and text and for times of about the same length that end about now, or on the same day: what one person asks for MUST NOT take it from others who ask for something else.

**Traces.** The attributes, and the values of one without a query, are of all the time that the source keeps, and MUST say so (`window: null`). Under a query the steps of each value are counted in exactly the time asked for, not in whole hours, so that the numbers are those of T07-039 beside them; what the query asks of the attribute itself is left out. The source's own list of values under a query ends at the newest steps without a word: it MAY stand in where there are too many values to count, and MUST then be called that of the newest, never whole, its values not checked if the query has conditions.
A count that stopped early, one of the attributes of events, and a search for a text that may be a part of a number MUST NOT be called whole. What was late or refused rests as for logs. What is asked for by name MUST come whole in one answer, a number too; one that no query can name MUST NOT be said to be missing.

Tests: `itest:lists-logs`, `itest:lists-traces`, `itest:lists-metrics`, `itest:lists-time`, `itest:lists-back-off`, `itest:lists-pages`, `itest:lists-scope`, `itest:lists-press`, `itest:lists-find`, `itest:lists-labels`, `itest:lists-numbers`, `itest:lists-boards-unchecked`, `itest:lists-names-first`, `itest:lists-typing`, `itest:lists-late-label`, `itest:lists-fifty`, `itest:lists-honest`, `itest:lists-filters`, `itest:lists-numbers-slow`, `itest:lists-as-of`, `itest:lists-only`, `itest:lists-crowd`, over the made-up sources of `unit:listgen`.

#### T07-042 — A query of everything says what it leaves out
**MUST** — LogQL needs a label with a value, and PulsusDB may refuse a query of too many streams, whatever its time. The server MUST offer a query for the lines of everything, without reading a line: `{L=~".+"}` for the label L whose
streams have the most bytes by the source's own sizes, over the last day of the time range. At most 5 labels of at most 1,000 values are measured: first one that shared boards ask for, or with the fewest values, then in turn the one that has least
of the data seen so far and the one that has most of it. Where the source refuses so many streams, the values to blame MUST be found by halving (T07-035), or, if there are only too many together, be those with the most data; the query is
`{L=~".+", L!~"…"}`. It leaves out at most 5 values and half of them all; otherwise there is none, and the answer says why.

What is left out MUST be said: each value, with its share of the bytes where that can be read, and whether there are lines without L. That all lines have L MUST NOT be said, since none of the source's answers can prove it. The query MUST NOT wait for this: it follows, and `pending` says so.
What was found for one time, a query or that there is none, MUST NOT decide for people who ask about another. Ranges of about one length that end now are one time, for a day (UTC); of ranges that ended before only the same are.

One look takes at most 25 reads, one after the other, and 10 s, and then gives the best that was found. A source that is late twice, or once after something was measured, MUST NOT be asked further in that look; what was late or refused rests as in T07-041.
The choice is kept for 6 hours (10 minutes when the look couldn't see all), by tenant binding, data scope, kind of access, filters, time and what the redactor takes out; after an hour it is given while it is looked at again. A look that finds no query, or couldn't see all, MUST leave a kept one in place, unless the source refuses that by now. All who ask at once share one look, which goes on to its end when one doesn't wait. The queries of boards only order the labels, and nothing of them is in the answer.

Tests: `itest:log-begin`, `itest:logs-opened`.

#### T07-043 — An answer with too many series has its highest, and says of how many
**MUST** — A range request MAY say how many series it wants at most, and by which statistic of T07-032. The server MUST then give the highest over the whole range, the same at each step, and say how many there were; the query's text MUST NOT change by it, and nothing MUST be added up that
nobody asked for. All series MUST NOT be sent to the browser for this. An answer that is whole says nothing. A request MAY name the series to keep instead, so that another time is that of the same lines; beside an answer that is whole it MUST NOT, or lines that are gone now would be missed.

Where the source doesn't give all series, the highest MUST NOT be taken from those it gives. It is asked to choose them itself, over the range before one moment, `(X) and topk(k, avg_over_time(((X) <= +Inf)[range:step] @ moment))`, with time of its own; the answer says that there are at least so many, and which moment it was.
A client MUST ask for the same moment again until its range has moved on by a good part, so that no line comes or goes meanwhile, and a source that is known not to give all series MUST NOT be asked for them at each refresh. That is for as long as the same range moves on; asked by hand, or for another time, it is asked anew. Where it refuses that choice, those of each moment are given and called so: all of them, or those that were chosen the most often, and then of how many. They MUST NOT be cut by an average over the range, and neither a top of the text that is chosen at each moment.
A moment without a number doesn't count in the average, and a bottom of the text is cut at its own end. An answer that was given whole MUST go on in parts like any other (§4.2), however long its range, and so MUST a range that the source refuses as too much at once; no part of more than 1,000 series goes to the browser.

A histogram sent as its rate, and a heatmap, also one that is drawn by itself, MUST NOT be cut: some of its buckets are no picture of it. Its bounds are those of any range read (§4.2, the limits of the answer).

Tests: `unit:top-select`, `unit:top-texts`, `unit:cut`, `unit:top-cases`, `itest:top`, `itest:top-many`, `itest:top-each`, `itest:top-own`, `itest:top-buckets`, `itest:top-time`, `unit:prom-top`.

#### T07-044 — What a cut leaves out is still known
**MUST** — A request that is cut (T07-043) MAY ask what else is given of the series that are left out (`rest`). `sum`: one more series, the
last and without labels, what they add up to at each step, so that a stack keeps its total. `range`: in place of any series three, with
the label `range`: the highest, the average and the lowest of all at each step, of however few series. A step that no series has isn't there; a
moment without a number counts for nothing beside one.

The sum MUST NOT be given where the source gave only a part of all series. A range then MUST be worked out by the source itself, by one query
round the text, with the number of series beside it. `planned.top` says which of the two the answer has.

What the browser holds whole it MUST cut in the same way, and ask for nothing: every panel of a board, whose queries ask for no cut; on the
PromQL page an answer that was whole, and fewer of the same highest. An alert MUST NOT take any of it.

Tests: `unit:top-rest`, `itest:top-rest`, `unit:cut`, `unit:made-up`, `unit:panel-shown`, `unit:prom-shown`.

#### T07-039 — What is worked out from a sample of traces says so
**MUST** — What the source can count, it counts: requests by duration, numbers by attribute. What it can't is worked out from traces that are read: which attribute splits them (200 traces), what tells the selected from the others (200 requests of each), who held them over time (20 a slice), and who calls whom (up to 1,000). Each
such answer MUST say from how many, and a sample MUST be spread over the time that was asked about. A part that isn't there when the time is over MUST be marked as missing. A finished slice of time MAY be kept, for its tenant and scope alone, from 5 minutes after its end.

A query of two steps of one request can be searched but not counted: the routes that count MUST refuse it with `traces.two_steps`, and one with an operator between steps (`>>`, `>`, `~`) with `traces.by_hand`. The lists of the find page (which attribute splits, groups, the comparison) take the steps of a query from its `{ … }`: stages that only make something of them (`select`, a function of numbers, `topk`)
are left out, and a query that chooses steps by any other stage is refused with `traces.by_hand`.

| List | From | Rule |
|---|---|---|
| What splits | the 200 most recent traces, up to 100 steps of each; the attributes there are from ten of them that are read whole | T23-041 over all calls of them together. The one to take is first; the name of the steps, when none has a score above 0. An answer MAY be kept for 10 minutes for the same query and length of time, unless it is without traces or a read failed, was too slow or stopped early. A first choice from fewer traces MAY be asked for; it MUST NOT be given to who asks for the whole one |
| Groups | all steps of the time asked for, not of a grid around it | Counted once by the attributes and the status. A day before is not there where that time has no such step, and it is said when it couldn't be read. At most 500, those with the most steps, within the source's limit of 1,000 series a read. A day before or a line that the source didn't count to its end is left out, and the day before also when the count of now wasn't |
| What is different | the source's comparison of steps names 12 attributes; then all steps of up to 200 requests of each side | A share is of requests: one has a value if a step of it has. Listed from 5 of 100 on, at most 12, first one of each set of values that the same requests have. A request that couldn't be read isn't in the sample. The candidates are of the steps that meet the query's conditions, but for "first step"; with others it is said that more may differ |
| Who held it | the steps of up to 50 traces by one search; up to ten that it doesn't answer as they are, of 5,000 steps at most, read whole, 3 s each | The path and the naming of T23-040 and T23-045. What was worked out from a part of the steps is marked "about"; so is every trace of a search that stopped early and that wasn't read whole |
| Who held them over time | 20 traces of each slice, the most recent ones, up to 100 steps of each by search | Medians by value over the traces of the slice, of the path of T23-040; 0 for a trace that the value didn't hold. A trace of which it is in doubt who held it (T23-045), or whose first step has no length, is left out and said. Slices are whole ones of a round length, at multiples of it, but for one or two, which are the time as asked |
| Who calls whom | up to 1,000 traces, the most recent of each quarter of the time, up to 100 steps of each by search; the numbers of the values from the source, now and a day before | See below |

When the source did fewer jobs for a read than it planned, the list MUST say that it isn't complete. A step without a usable id or beginning MUST NOT fail a list: it is left out and counted, and its trace is "about".

**Calls.** A step takes a call if it has another value than the one above it, or is a server or consumer step under a client or producer step. Both sides are one call, each attempt is one, a step that came twice counts once. It failed if one of its sides did; the side that sent may be further up, above inner steps of the same place. Where both sides have one id, what is below belongs to the side in its own place, or else to the one that took the call. A step that sends, with nothing below it that was taken or sends, made a call that nobody recorded taking; only a trace that
was answered whole tells that, and none of a read that the source stopped early.
Such a call MUST NOT be drawn to a value without one of two proofs. (a) One of its texts has the value's own name in it, and nearly all recorded calls with it went there. (b) Recorded calls of the same name from the same value went there, and only there, with the same texts, or with the same text of an attribute that tells those calls apart; and no more such calls lack a taker than have one. Neither holds if a text that was seen on calls that didn't fail never led there; (b) doesn't either if the calls have a text that the others lack, or the other way round, or if what names calls couldn't be read.
An attribute that only failed steps have, recorded ones among them, says what went wrong and counts for nothing. Any other call is drawn to a box named by an attribute of the step that sent, if that can't just as well say what went wrong, or else to one box without a name. Then the answer MUST say how many those are and how many failed, and each value to which they may have gone MUST carry their number (`untold`): it may look better than it is. The same holds for calls to a box whose text no call was ever answered by, if values that were called so have other texts of that attribute: it may be a new address of one of them.
The attributes that may name are texts of at most 24 values that steps which send have and others lack, in the order of T23-041, those with a single value last. One whose texts each stand for calls to several values that did record MUST NOT name anything, nor may a text with which a value that records was reached.
The numbers of a value are of all its steps that took a call or began a request, as the source counts them, only where the query itself proves that it leaves out no step of its requests: it has no condition, or only for the first step or about the whole trace (its duration, id, or the name of its first step). No look at some traces proves that for the others. Else they are of the sample, MUST be marked, and are compared with a sample of a day before. A rate that can't be told is null.

A kept slice is known by who may read what of which source, the query with its filters as it is sent, and what splits; it is kept for a day at most, 32 MB a server. One of which a read stopped early or didn't find a trace again MUST NOT be kept. When time runs out the slices that were read are the answer, those missing are said, and the next request goes on from there. A slice whose read failed or ran out of time is read alone, and after all others, also at the next request. A read MAY be given up before the time is over only while other slices wait for it, and never one of two that run at once, nor a slice that is tried again: that one MUST have all the time that is left, and isn't tried in the same request if that is less than it had. So a slice that hangs keeps no other away, and a source that is only slow gets further at each request.

A value of an attribute MUST be answered with its type (`TraceValue`), since TraceQL tells `"1"` from `1`: a page makes a condition from what is pressed as it is. The source leaves out the label of an attribute that a step lacks, so labels MUST be read by their keys, never by their places; a missing one is null. For some attributes it answers the text `nil` instead: that is taken as missing unless labels of the same attribute are left out as well. The documents say so; an answer needn't. A series keeps the types of its labels (`types`), and they are part of its key. Where no step was, a percentile, an average,
the least and the greatest have no value, while a count is 0. The source may leave out the value of such a measure that is 0, too; so for all but durations an answer with a missing value MUST say that it was 0 or had no step. The API calls the scope of the instrumentation `scope`; in a query the source takes only `instrumentation.x`.

A filter of a board is added to every `{ … }` as `.name = "value"`: the attribute of just this name, on the step or its resource, with the value as text. All routes that take a query take filters. A name isn't translated, so `a_b` doesn't meet `a.b`; a panel MUST show the filters it follows.
A filter MUST hold for all that is found: with filters, a query whose brackets, braces or quotes don't close as they open, with a part that has no `{ … }` of its own (a number doesn't stand for one), or with `'` or `/*` outside its strings, MUST be refused with `traces.filters_open`.

Whether a step failed MUST be told only from the status that the query asks for, never from another attribute of that name; else it is unknown.

Tests: `unit:traces-plan`, `unit:splits-parity`, `unit:held-parity`, `unit:compare-requests`, `unit:held-range`, `unit:calls`.

**Known limits of the comparison (2026-12-29).** Its findings are hints from two samples, and a page MUST word them so. The standard errors
assume lines that come one by one; a burst can pass them.

- The largest findings are not checked again with exact counts. The page offers `field-values` for that.
- The spread of numbers is not compared: that durations rose goes unreported, since hardly two lines have the same one.
- An empty list therefore does not mean that nothing changed, and MUST NOT be worded so.
- A finding has no path into the line; `fields` and `field-values` have it.

**Budget of these.** The reads take at most a quarter of the tenant's interactive places together (at least one), each
beside its ordinary place (T06 §4.10), and one run at most half of these (at least one). Reads of one run wait for each other until it ends; for the
places of others a read waits 7 s, then the answer is `budget_exhausted`. Identical requests at the same
time are one run, which ends when the last of them has gone. A run has 20 s.

## 5. Interfaces

### 5.1 Browser ⇄ planner messages (logical; T04 frames them)

```rust
pub enum ClientMsg {
    Plan    { plan_gen: u64, scene: SceneRef, context: Context, vars: VarMap, viewports: Vec<ViewportSpec>, held_tiles: Bloom },
    Replan  { plan_gen: u64, upserts: Vec<ViewportSpec>, removes: Vec<ViewportId>, context: Option<Context>, vars: Option<VarMap> },
    Cancel  { target: CancelTarget /* Viewport(id) | Plan(gen) | All */ },
    Approach(ApproachHint),
    Pressure { level: PressureLevel /* Moderate | Critical */, viewports: Vec<ViewportId> },
    Live    { on: bool },
    Visibility { hidden: bool },
    Explain { viewport: ViewportId, run_pulsusdb: bool },
}
pub struct ViewportSpec {
    pub id: ViewportId, pub gen: u32,
    pub binding: Binding,                 // Query{lang,text} | Template{tpl, entity} | Native(NativeOp) | Expression{refs, expr}
    pub need: DataNeed,                   // Series | Heatmap{y} | Points{max} | Table{rows} | Flame{nodes} | Patterns | Graph | Health
    pub px: PixelExtent,                  // css w,h + dpr
    pub x: TimeDomain,                    // absolute ms; A/B and baseline via Context
    pub visibility: Visibility,           // OnScreen | OffScreen{distance_vh: f32} | Collapsed
    pub focus: bool,
}
pub enum ServerMsg { Frame{/* T04 */}, Completeness{viewport, pass, c: Completeness}, Budget{remaining, class}, Explain(PlanExplain), Error{viewport, e} }
```

### 5.2 Planner IR (authoritative; shared with T13, T15 and T16)

**v1 IR (no parse, §0).** Everything the v1 planner holds about a query:

```rust
pub enum QueryLang { PromQL, LogQL, TraceQL }
pub enum QueryKind { Range, Instant, LogStreams, LogVolume }      // TraceQL kinds from M-UI2
pub struct OpaqueQuery { pub lang: QueryLang, pub kind: QueryKind, pub text: String } // exact bytes, never parsed
pub struct LogicalQuery {                             // v1
    pub key: LogicalKey,                               // xxh3_128(signal, lang, kind, text bytes, shape)
    pub signal: Signal, pub class: SourceClass,        // class is always PulsusDb in v1
    pub op: LogicalOp, pub range: TimeRange, pub baseline: Option<TimeRange>,
    pub resolution: Resolution, pub shape: ResultShape, pub purpose: Purpose,
}
pub enum LogicalOp { Text(OpaqueQuery) }              // v1: the only variant
// PhysicalQuery and Plan as below; Combine is Identity | ConcatTime in v1; no VirtualQuery
```

**Parsed IR (from the parser design, §0).** The variants carrying parsed expressions
(`promql::Expr`, `logql::Expr`, `traceql::Expr`, `logql::Selector`, `Selector`), `VirtualQuery`,
`Combine::Kernel` and `Local` exist only once the parser design is accepted; `Text(OpaqueQuery)`
stays for text the planner does not hold in parsed form (T07-002).

```rust
pub struct LogicalQuery {
    pub key: LogicalKey, pub signal: Signal,          // Metrics | Logs | Traces | Profiles | Entities | Dash
    pub class: SourceClass,                            // PulsusDb | Virtual | Mixed (§4.11.2)
    pub op: LogicalOp, pub range: TimeRange, pub baseline: Option<TimeRange>,
    pub resolution: Resolution,                        // Auto{px} | Step(ms) | Points(n)
    pub shape: ResultShape,                            // Series | Matrix2D | Points | Table | Flame | Edges | Distribution
    pub purpose: Purpose,                              // Display | Compare | Alert | Agent | Prefetch
}
pub enum LogicalOp {
    PromQL(promql::Expr), LogQL(logql::Expr), TraceQL(traceql::Expr), Profile(ProfileSelect),
    ServiceGraph { step: Option<Duration> },                          // R5
    SpanPoints { filter: traceql::Expr, fields: Vec<Attr>, max: u32 },// R2
    Compare { signal: Signal, selector: Selector, selection: Selection, baseline: Selection, dims: DimSpec }, // R6 / TraceQL compare()
    PatternDiff { selector: logql::Selector, a: TimeRange, b: TimeRange },                                    // R9
    Health { pyramid: PyramidId, entities: EntityFilter, metrics: Vec<HealthMetric> },                       // R4 / T13
    Expression { refs: Vec<LogicalKey>, expr: promql::Expr },                                                 // §4.14
    Local(colexec::Plan),                                             // runs only in T13 engine
}
pub struct PhysicalQuery {
    pub key: PhysKey, pub route: Route, pub params: SmallVec<[(Cow<'static, str>, String); 8]>,
    pub level: Option<RollupLevel>, pub exactness: Exactness, pub est: CostEstimate,
    pub pass: Pass, pub priority: Priority, pub deadline: Instant, pub proof: ScopeProof,
    pub serves: SmallVec<[LogicalKey; 4]>,
}
pub struct VirtualQuery {                             // executed by dash-vsrc (T06 §4.12)
    pub key: PhysKey, pub source: VirtualSourceId,    // Alerts | AlertsForState | AnomalyScore | DashEvents | PyramidTiles
    pub pushdown: SqlPredicates, pub residual: colexec::Plan,
    pub step: Option<Duration>, pub range: TimeRange, pub est: CostEstimate, pub proof: ScopeProof,
}
pub enum Combine { Identity, ConcatTime(Vec<PhysKey>), SplitBy(Label), Diff{a: PhysKey, b: PhysKey},
                   StratifiedUnion(Vec<PhysKey>), WindowSeries(Vec<PhysKey>), Kernel(colexec::Plan) }
pub struct Plan { pub id: PlanId, pub gen: u64, pub logical: Vec<LogicalQuery>, pub physical: Vec<PhysicalQuery>,
                  pub virtual_: Vec<VirtualQuery>, pub dag: Vec<(LogicalKey, Combine)>,
                  pub bindings: HashMap<ViewportId, Vec<LogicalKey>> }
```

### 5.3 Cross-doc interfaces

| Interface | Direction | Contract |
|---|---|---|
| Planner IR (§5.2: v1 IR now, parsed IR from the parser design) | **Defined here** | T13 executes `LogicalQuery` locally. T15 agent tools submit `LogicalQuery` with `Purpose::Agent`. T16 uses `Purpose::Alert` (no passes, no budgets beyond the evaluator's) |
| `ClientMsg`/`ServerMsg` (§5.1) | Defined here, framed by T04 | T04 adds stream ids, resume, compression |
| `ScopeRewriter` (wraps T10 `scope::rewrite` / `filter_response`) | Defined in T06, implemented by T10 (draft) | Runs at step 7 on every physical and virtual query; keys use `scope_fp`; returns `withheld` families (T07-015) |
| `VirtualSource` / `dash-vsrc` | Trait in T06; semantics here (§4.11) | Tables `alert_transitions`, `alert_instances`, `notification_attempts`, `anomaly_scores`, `entity_change_events`, `pyramid_tiles` defined by T11/T16 |
| `LocalEngine::answerability` | Defined by T13 (draft) | Pure, ≤ 0.1 ms |
| Templates with `foreach(label)` fusion | **Assumed from T11/T12** | The Lens template schema carries `fusable_by` |
| Catalogue snapshot (scrape interval, cardinalities, Lens resolution, label ⇄ attribute map) | Assumed from [T12](T12-entity-catalogue.md) | Read-only snapshot, ≤ 5 ms resolve |
| Camera approach hints, memory pressure | Assumed from [T02](T02-vis-engine.md)/[T03](T03-browser-runtime.md) camera controller and T01 memory monitor | `ApproachHint` at most every 100 ms per entity |
| `VisHint` | From [T09](T09-query-editors.md) | Planner confirms or overrides on result shape (series count > 50 → band) |

## 6. Data & storage

The planner itself is stateless apart from per-session plan state (in memory on the api replica that
holds the WS session). It reads:

| Data | Where |
|---|---|
| Rollup table, interval caps | `runtimeinfo` + `rollup_ranges_s` config (T06 §4.9) |
| Catalogue snapshot, label ⇄ attribute map | [T12](T12-entity-catalogue.md) snapshot (Redis/Postgres) |
| Cost EWMA calibration | In memory per replica; persisted hourly to runtime settings for warm start |
| Virtual sources | Postgres (§4.11.1), via `dash-vsrc` |
| Fallback pyramid tiles | Postgres `pyramid_tiles` (§4.12) |
| Result tiles | T06 caches |

## 7. Performance budget

| Item | Budget | Tie | Measured |
|---|---|---|---|
| Plan steps 1–8 for a 200-viewport Board | ≤ 2 ms p99 (incremental replan of 1 viewport ≤ 0.2 ms) | PRF-005, PRF-022 | `bench:planner-plan` (criterion), span `planner.plan` |
| `Replan` round trip (WS in → first P1/P2 frame out, cached) | ≤ 20 ms | PRF-006 | RUM + span |
| Lens first coarse | ≤ 300 ms (P2 for a typical service); ≤ 50 ms with an approach-prefetch hit | PRF-010 | `load:synthetic-lens` |
| Lens fully refined | ≤ 1.5 s (P3) | PRF-011 | same |
| Cancel → PulsusDB stream reset | ≤ 1 frame after `Cancel` arrives | PRF-030 | span events; `itest:planner-cancel` |
| Physical queries per Lens (16 tiles) | ≤ 8 after fusion and derivation | — | `dash_planner_physical_total / plans` |
| Virtual query (1 week `ALERTS`, ≤ 1 000 series) | p95 ≤ 150 ms incl. evaluation | ALR-085 | `bench:vsrc-alerts-week` |
| BFF join (2 × 1 000 series × 1 000 steps) | ≤ 40 ms | ALR-085 | `bench:bff-join` |

## 8. Security, tenancy & RBAC

The rewrite insertion point is §4.7 (T07-014). Opaque queries (in v1, every query) are refused for
scoped principals (T07-002). Metrics scopes fail closed per family pending O1 (T07-015). Virtual sources run
under RLS plus scope predicates (T07-023). AI agents plan as the user, with `Purpose::Agent`, under
their own budget, and every physical query appears in the investigation's tool-call log with its
`X-Pulsus-Query-Id`. Budgets and singleflight are keyed per tenant ([T06](T06-bff-architecture.md)
§4.7).

## 9. Failure modes & degradation

| Condition | Planner behaviour | User sees |
|---|---|---|
| PulsusDB `422` too broad | §4.13 | "Too broad" with a narrowing chip |
| Budget exhausted | Coarse, then cached only. The focused viewport is protected | Coverage "budget: coarse" |
| Overload (`Overloaded{class}`) | Drop P4/P5, skip P3, step ×2 | "Server busy: coarse view" |
| Fallback in use (R2/R4/R5/R6/R9) | Normal | Coverage line names the approximation (sampled, windowed, partitioned, top-1000, computed by Dash) |
| Rollup prediction mismatch | Label switches to the confirmed exactness on the next explain sample. Metric raised | Badge corrects itself |
| Template binding fails (entity gone) | That viewport only | NoData with "entity last seen 12:03" ([15](../product/15-estate-navigation.md) ephemeral) |
| Postgres unreachable | Virtual and mixed viewports fail; PulsusDB-only viewports unaffected | "Alert history unavailable" on the affected viewports |
| Virtual construct unsupported | That viewport only | `virtual_unsupported` with the construct named |
| Metric family withheld by scope | Selector replaced by an empty one | Coverage meter names the family and the collector fix |

## 10. Testing

- **Property tests** (`prop:planner-resolve`): `resolve()` never exceeds interval caps, always
  aligns start to step, the step is always a multiple of the predicted level width, and P2 ≈ width/4.
  Union and derivation never lose coverage (`prop:planner-merge`).
- **Golden plans:** recorded scenes (Lens, 80-viewport Board, Atlas L0→L2 dive, alert-history Board)
  → snapshot of `PlanExplain`, diffed in CI (`golden:plan-explain`).
- **Differential:** fusion output equals the unfused per-binding results on seeded PulsusDB.
  Level-split concatenation equals single-request results within PulsusDB's documented rollup
  distances. Virtual PromQL equals Prometheus evaluation of the same expression over the same
  samples exported as a TSDB block (`diff:vsrc-promql`); BFF joins equal PulsusDB evaluation when the
  virtual operand is replaced by an equivalent ingested series in a test-only tenant
  (`diff:bff-join`).
- **Never sent:** the ALR-085 acceptance run asserts the PulsusDB query log contains no reserved
  selector (`itest:vsrc-alerts-per-team`), and a fuzzer over mixed expressions asserts
  `dash_virtual_leak_total` stays 0.
- **Replay:** deterministic camera recordings ([T01](T01-frontend-architecture.md)) check the cancel
  counts, the "no stale paint" invariant (generation checks) and the prefetch hit rate (target ≥ 70 %
  of dives) (`replay:no-stale-paint`, `replay:approach-prefetch`).
- **Budget:** simulated agent loops cannot exceed their caps; starvation tests run across tenants
  (`prop:agent-budget`, `sim:tenant-fairness`).
- **Load:** `load:synthetic-lens` (PRF-034), owned by T05.
- **Stable top-k (#543):** `unit:stable-topk-detect` (the spine, the rewrite, the declines),
  `unit:stable-topk-select` (the statistics, groups, extremes, outer operations and collision),
  `itest:stable-topk`, `itest:stable-topk-collide`, `itest:stable-topk-cap` and
  `itest:stable-topk-decline` against `pulsus-fake`, and `bench:stable-topk-select` (577 series ×
  1 008 points, p95, ≤ 30 ms).

## 11. Rollout

| Milestone | Ships |
|---|---|
| M-UI1 | **First:** a per-viewport subset (T07-003 step, T07-010 cancel, T07-012 off-screen) over HTTP `/query` ([T04](T04-wire-format-and-data-plane.md) §5.2), for metrics and the LogQL stream and volume plan kinds (`logql_streams`, `log_volume`). **Then:** the WS scene session (§5.1), merge, passes and budgets. Metrics; steps 1–4 and 6–11; identity/union/derivation; P0/P2/P3/P4; cancellation; human budgets; plan explain; multi-query expressions in the v1 form (§4.14); all query text opaque (§0); LIVE head refresh; memory-pressure replan |
| M-UI2 | Traces/profiles; remaining logs plan kinds (patterns, detected fields, tail); R2/R9; the parser design (§0) and then fusion; approach prefetch (PRF-029) |
| M-UI3 | Local placement (T13); R5 windowed + partitioned fallback; R6; level-split; R4 Postgres fallback pyramids |
| M-UI4 | Virtual sources and BFF joins (ALR-085); agent budgets; explain in "How I got here" |
| M-UI5 | Board variables dependency index (SRF-017); 200-viewport boards (PRF-022) |
| M-UI6 | Scope enforcement on all signals (ENT-006/ENT-007, after O1) |

R13/R14 paths are flag-gated per cluster as PulsusDB ships them.

## 12. Alternatives considered

| Option | Why not |
|---|---|
| Per-viewport queries planned in the browser | Loses cross-session singleflight and server-side scope rewriting, and doubles the work when the BFF must re-plan anyway |
| Fixed step = range / 250 (a common query-UI default) | Wastes rollup levels (finer than bucket) or under-resolves wide viewports, and misses grid alignment |
| General PromQL CSE and grouping inference | Not semantics-preserving in general (`topk`, `absent`, binary-op matching). Template-declared fusion gets most of the win safely |
| Sending explain on every query for exact labels | Bypasses PulsusDB's read cache, so performance would be worse |
| Writing derived series into PulsusDB so PulsusDB evaluates them (ADR-0010) | Rejected by D2 / ADR-0012 |
| Reusing `pulsus-promql`'s evaluator over a Postgres storage adapter for virtual sources | Attractive for parity (licence-compatible under D3), but couples Dash to PulsusDB's internal storage traits; revisit if its storage API becomes public (§13 Q8) |
| `target_info` join to enforce metrics scopes | Not safe for enforcement (ADR-0013 option C) |

## 13. Open questions

1. Can PulsusDB expose `PULSUS_ROLLUP_RANGES` in `runtimeinfo`, so Dash need not mirror it? (Small ask, in R10.)
2. Is level-split acceptable to PulsusDB engineering? It circumvents the range-based level choice, which is partly a cost guard.
3. Does the TraceQL search ordering contract give a usable "slowest first" within a duration band (R2 step 2)?
4. Fusion caps vs `reader.traceql_max_series` (1 000) for TraceQL `by()`, for example per-operation strips.
5. Should approach prefetch be learned (per-user dive likelihood) rather than distance and dwell only?
6. PRF-010/PRF-011 gate at p75 while SRF-009 states p95 for the same Lens targets; the gate runs both percentiles until the product spec reconciles them.
7. Reserved names shadow PulsusDB series named `ALERTS` (e.g. from Prometheus remote-write). Is an escape hatch needed (a per-tenant prefix for the virtual names)?
8. Virtual PromQL: own `pulsus-colexec` lowering (chosen) vs `pulsus-promql`'s evaluator behind an adapter.
9. O1: if the product owner picks an option other than B, §4.7 and T07-015 are revised.
10. `S` per binding (scrape interval) for the rate window: from the catalogue or runtimeinfo. A query can name its own since #888 (T07-003).

## 14. Change log

| Version | Date | Change |
|---|---|---|
| 1.0-rc | 2026-11-18 | Promoted from plans/ draft. Restructured to the template; rules T07-001…T07-030. **D2 / ADR-0012:** added Postgres-backed virtual sources (§4.11: `ALERTS`, `ALERTS_FOR_STATE`, `pulsus_anomaly_score`, `{source="pulsus-dash"}`), BFF evaluation subset, mixed-spine binary-op joins with limits, `VirtualQuery` IR and `SourceClass`; R4 fallback pyramids stored as Postgres Arrow tiles (§4.12). **A1:** service graph planned as one call; partitioned TraceQL-metrics fallback kept as the degradation path on `truncated`. **O1:** metrics scopes follow ADR-0013 option B pending decision (T07-015). Added flank pass P4 wording for PRF-028, LIVE head refresh, memory-pressure replan, Board variable dependency index, multi-query expressions (SRF-030), `Pressure`/`Live`/`Visibility` client messages |
| 1.0-rc | 2026-11-19 | Roadmap D5 ([12](../product/12-roadmap.md#21-delivery-order-2026-11-19) §2.1): §11 M-UI1 starts with a per-viewport subset over HTTP `/query`; the WS scene session, merge, passes and budgets follow later in M-UI1; LogQL stream and volume plan kinds move to M-UI1 |
| 1.1-rc | 2026-11-19 | [ADR-0015](../adr/0015-go-bff.md), [ADR-0014](../adr/0014-typescript-react-web-client.md): new §0; the planner is Go (`internal/planner`); the shared `pulsus-plan` IR is dropped in favour of Go types plus a JSON form and fixtures for T13; §4.2 parses PromQL with a Go PromQL parser and treats LogQL and TraceQL as opaque in v1 (T07-002) |
| 1.2-rc | 2026-11-19 | ADR-0015 "Query validation": the BFF parses no query language in v1. §0 gains the v1 opaque-planning table and the later parser design (decided before fusion in M-UI2; a server-side parser needs a new ADR); §4.2 no longer uses a Go PromQL parser; §4.14 v1 expression form (client-expanded text) with T07-030 deferred to the parser design; SRF-030 test and §11 updated |
| 1.3-rc | 2026-11-19 | Code review r2 of #56: §0 v1 table made complete (no parse, lex or rewrite anywhere in v1; exact-text `LogicalKey` with `unit:planner-opaque-key`; v1 `ScopeRewriter`; byte-match reserved-name refusal; native operations built from structured inputs); T07-002 revised so it does not depend on parsing; §5.2 gains the v1 IR (`OpaqueQuery`, `LogicalOp::Text`) and marks the parsed IR as the later parser design; §4.2, §4.3, §4.4, §4.7, §4.8 (v1 estimate), §4.11, §4.12, T07-006, T07-015, T07-020 to T07-022 marked accordingly |
| 1.4-rc | 2026-11-19 | Code review r3 of #56: §4.14 v1 expansion puts a newline before each generated closing parenthesis so an operand ending in a `#` comment cannot comment out the rest; test `unit:expr-expand-line-comment`; SRF-030 row updated; review r8: §4.1 pipeline steps 7 and 10 state v1 scope handling and JSON frames until the engine |
| 1.5-rc | 2026-11-21 | [ADR-0021](../adr/0021-query-planning-is-server-side.md): PromQL is parsed in `internal/pulsusdb/prom` for the planning shape only (§0 table); v1 queries are opaque except for ADR-0021's closed list of planning rewrites, and `LogicalKey` hashes the planned text; new §0 row "Planning rewrites"; §4.1 Bind substitutes through the language module's `Plan`; T07-002 revised; open question 10 |
| 1.5-rc | 2026-11-21 | Design review r1 of the ADR-0021 PR: §4.1 pipeline runs Resolve before Bind, so `Plan` gets the width-dependent step, and Lower keys the planned text (classification is now step 3); `unit:planner-opaque-key` compares the upstream query with the planned text |
| 1.5-rc | 2026-11-21 | Design review r2 of the ADR-0021 PR: §4.1 step 1 splits into 1a Classify (source and signal from the binding and the source kind: `SignalCaps` and the virtual-source floor, 15 s alerts, 300 s anomaly scores) and 1b Resolve (step from range, width, pass and that floor), so Bind calls `Plan` with the final step; §4.3 `resolve` and the virtual-source floor reference the stages |
| 1.5-rc | 2026-11-21 | Design review r3 of the ADR-0021 PR: §4.3 `resolve` branches on the source from Classify: a PulsusDB source predicts the rollup level and takes `max(level width, sig.min_step)`; a virtual source skips rollup prediction and takes `max(base step, virtual floor)`, with `Exactness::Virtual`; in a mixed scene each logical query resolves its own step; worked case 6 h anomaly score gives 300 s, not 60 s; T07-003 wording aligned |
| 1.5-rc | 2026-11-21 | Design review r4 of the ADR-0021 PR: §4.1 Classify runs on the substituted text with step-dependent macros as placeholder durations, reading selectors with the upstream parser to find every reserved selector and floor; §4.3 a mixed expression has one shared step (max of the PulsusDB rollup-derived step, every operand's `min_step` and every virtual floor), with a worked case (anomaly score joined with a rate, 300 s for both operands); `Exactness::Virtual` removed: a virtual source resolves to `RawExact` with `source: Virtual{table}`, and the weakest-operand rule applies to mixed joins |
| 1.6-rc | 2026-11-21 | #62: §0 v1 reserved-name refusal also screens the completion inputs (`match[]`, `metric`) |
| 1.7-rc | 2026-11-21 | #112: §4.1 Classify names its PromQL implementation (`prom.Prepare`) and the LogQL interim (the T07-020 byte guard until `logs.Plan`) |
| 1.8-rc | 2026-11-22 | #112 code review r1: §4.1 pipeline puts Bind (templates, `{{entity}}`, `$vars` through the language module's `Prepare`) before Classify and leaves only the step macros to Plan (step 2) after Resolve (plan #112 §4.8); the follow-up gate `unit:bind-classify-template` and its assertions; the LogQL Classify contract pointer |
| 1.9-rc | 2026-11-22 | #65 Part A: §0 v1 table row "Log volume (#65)" (byte-for-byte embedding in a fixed template, newline before the suffix, positions mapped back); T07-002 note |
| 1.10-rc | 2026-11-22 | #64 Part A: T07-012 v1 note (one shared IntersectionObserver per board, `rootMargin` 0, no Prefetch pass; collapsed sections unmount; panel results reused only within their window epoch); T07-013 v1 note (the key carries only the referenced variables) |
| 1.11-rc | 2026-11-22 | #116: §0 "Parser crates" row (LogQL read by the in-house selector reader for Classify only); §0 "Log volume (#65)" row (the template applied by `logs.Plan`, no position inside it, ADR-0021 §3); §4.1 Classify names the LogQL implementation (`logs.Prepare`), replacing the interim; T07-002 note (the template is composed by the planner) |
| 1.12-rc | 2026-11-23 | #121: §0 Reserved names row: the LogQL `#` refusal (`query.invalid`) precedes the reserved-selector check, and the no-dispatch guarantee is unchanged; §4.1 Classify: LogQL has no comments, and the selector reader skips no text |
| 1.13-rc | 2026-11-27 | #291: §4.1 Bind and Classify leave the range macros as placeholders; Plan substitutes the range macros (`$__range`, `$__range_s`, `$__range_ms`) from the request window, with the rounding rule; a request without a window refuses them (`query.no_window`) |
| 1.14-rc | 2026-11-27 | #303: T07-003 rounds the step to the nearest `NICE` entry (midpoint rule) instead of up, and §4.3 `resolve` with it; T07-003 v1 note: the PromQL range grid (`PromGrid`: fine pass, 15 s scrape floor, no level prediction) and the rate window `max(step + S, 4 × S)` (was `max(4 × step, step + S, 4 × S)`); the log routes keep #62's grid |
| 1.15-rc | 2026-11-27 | #289: new T07-031 (structured variable values render only in allowlisted contexts: the context table, the `(?-i:(?:…))` group, the regex position rules and the probe guard that fails closed); T07-013 v1 note (defined variables, `VarValue` pairs in the key, lists in spec order); SRF-017 row |
| 1.16-rc | 2026-11-27 | #304 ([ADR-0038](../adr/0038-page-range-store-and-scope-lease.md)): T07-012 v1 (line panels prefetch one window either side, then the 3×/9× zoom-out ladder; store-backed freshness per bucket); §4.6 v1 note (P2 coarse at width / 4, P3 fine after 120 ms, P4 flanks, the ladder as P5, no linger, cap 6) |
| 1.17-rc | 2026-11-29 | #204: §4.14 board panels use the v1 expression form over refs A–D (board spec v15, T22 §6.6): the reference token rule, no expression over an expression, one planned query per ref; the expansion cases and the `itest:planner-expressions` case shared in `wire/fixtures/expressions/expand.json` |
| 1.18-rc | 2026-12-01 | #543 ([ADR-0070](../adr/0070-stable-top-k-in-the-bff.md)): §0 the stable top-k unwrap joins the planning rewrites and `LogicalKey` gains the request's rank; new §4.15 and T07-032 (a ranked range top-k is selected once over the window in the BFF: the spine, the statistics, groups, outer operations, declines and the capped-read fallback); §4.14 expression sources are not ranked; §10 tests; SRF-079 row |
| 1.19-rc | 2026-12-01 | #549 (owner scope follow-up 2026-12-01): §4.15 "Who sends it" and T07-032: the reducing kinds (bar chart, pie, bullet, gauge, bar gauge, a range stat or table) send `rank` from their reducer, with `rank_finite` (finite samples only, as the reducer) |
| 1.20-rc | 2026-12-01 | Refresh churn: T07-012 v1 note (a relative refresh refetches only the visible run's volatile buckets; flanks and the ladder keep theirs up to 2 min; an auto-refresh tick never cancels a panel's request in flight; identical non-store requests in flight share one fetch); T07-013 v1 note (`timeChange` lists follow a time-range change, not an auto-refresh tick; a reloading list keeps its values) |
| 1.21-rc | 2026-12-02 | #554: §4.6 v1 note: the scheduler's cap is 6 over HTTP/1.1 or an unknown protocol and the bootstrap's `http2_limits` (default 16) over HTTP/2 or HTTP/3 |
| 1.22-rc | 2026-12-02 | [ADR-0073](../adr/0073-leader-elected-alert-evaluation.md): the alert evaluation budget row names the T16 alerting leader as the capacity unit, sharded per ADR-0073 §12 |
| 1.24-rc | 2026-12-03 | #562 ([ADR-0075](../adr/0075-board-context-waits-for-the-foreground.md)): §4.6 and T07-012 v1 notes: the flanks wait for 1 s with no panel or Explore query fetching, the ladder until armed (a gesture, a window key or 5 s of an open gate), context capped at ⌊L / 2⌋, Refine never preempted, flank and ladder requests cover their buckets across refresh ticks; §3 PRF-028 row: `e2e:board-context` |
| 1.25-rc | 2026-12-08 | #652: T07-012 v1 note: a board panel more than one viewport-height off-screen renders a placeholder until it nears the viewport; the panels in view render first |
| 1.26-rc | 2026-12-15 | #563: §4.1 Plan: the PromQL instant route takes the range macros' window as `range_ms` (the panel's `to − from`); only a request without one is refused `query.no_window` |
| 1.27-rc | 2026-12-22 | #811 ([ADR-0087](../adr/0087-range-requests-of-one-length-per-step.md)): §4.3 the documented default switch points (1 h, 24 h, 7 d, 90 d; it had 3 h and 16 h), v1 note: one request length per step instead of a predicted level; §4.6 v1 note: when the coarse pass is skipped, the ladder's cap |
| 1.23-rc | 2026-12-03 | #570: §4.8 the alert evaluation row: above Interactive, its own per-binding lane, never shed (it said "after Interactive", contradicting T16-010); T07-031 note: `RegexVars` for an alert rule's fan-out (the whole-value rule, `rule.fanout.partialUse`, `=` written `=~` with several values or All) and `VarUses` |
| 1.29-rc | 2026-12-27 | #888 part A3d ([ADR-0092](../adr/0092-a-minimum-step-and-a-data-interval.md)): T07-003 v1 note: `scrape_ms`, the data interval of a query, sets its rate window, and `min_step_ms`, a least step of the LogQL range route |
| 1.28-rc | 2026-12-25 | #849: §4.3 v1 note: bars over time of queries whose window grows with the step, and the log volume, ask for at most one step per 4 CSS px of plot; other queries for a line's steps |
| 1.31-rc | 2026-12-28 | #888 part A3e ([ADR-0092](../adr/0092-a-minimum-step-and-a-data-interval.md)): T07-003 v1 note: a board panel's one step from its minimum and its queries' data intervals |
| 1.30-rc | 2026-12-28 | #888 part A3c: Satisfies row SRF-080 (variables in titles) |
| 1.36-rc | 2026-12-30 | T07-036: a gauge without help and unit is a type that isn't said |
| 1.37-rc | 2026-12-31 | T07-038: a reserved name costs its own small chart alone |
| 1.35-rc | 2026-12-30 | §4.16, T07-037, T07-038: facets, joins and small charts of the PromQL page |
| 1.34-rc | 2026-12-30 | §4.16, T07-036: one way for every list of the PromQL page; Satisfies row SRF-031 |
| 1.33-rc | 2026-12-29 | §4.16, T07-035: the lines and errors of each service, counted once for everybody; Satisfies row SRF-081 |
| 1.32-rc | 2026-12-29 | §4.16, T07-033, T07-034: the fields of log lines, what differs between two stretches, and the number of series; Satisfies rows SRF-032 and SRF-035 |
| 1.33-rc | 2026-12-29 | #888 part D5: T07-031 what a typed text is sent as |
| 1.39-rc | 2026-12-31 | T07-039, T07-002: what is sent for a query about traces; labels with types; no value where no step was or it was 0; filters hold for every text, or it is refused; `failed` is of the status alone |
| 1.38-rc | 2026-12-31 | New T07-039: what is worked out from a sample of traces says so; Satisfies SRF-041, SRF-044, SRF-087. Values have their type, labels are read by key, filters of a board |
| 1.40-rc | 2026-12-31 | T07-039: the four lists of the find page, from what and by which rule; the text `nil` for a missing attribute |
| 1.43-rc | 2027-01-01 | New T07-041: lists of any size ([ADR-0103](../adr/0103-lists-of-any-size-stay-on-the-server.md)); Satisfies SRF-091 |
| 1.44-rc | 2027-01-01 | T07-039: who held requests over time and who calls whom: slices that are kept, how long their reads may take, what a call is, who was called when nobody recorded it, what names those that record nothing, when the numbers are the source's |
| 1.45-rc | 2027-01-01 | T07-041: labels and values, long searches by page and label ([ADR-0103](../adr/0103-lists-of-any-size-stay-on-the-server.md)) |
| 1.46-rc | 2027-01-01 | New T07-042: a query of everything; T07-033, T07-034: what was counted of log lines may be kept for minutes, lines never; Satisfies row SRF-081 |
| 1.47-rc | 2027-01-01 | T07-041: labels, fields and values of logs, with their lines |
| 1.48-rc | 2027-01-01 | T07-041: metrics of some types; the sample is made anew once the names are there |
| 1.49-rc | 2027-01-01 | T07-041: attributes of traces and their values; T07-039: an answer needn't say that the text `nil` was taken for a missing attribute |
| 1.50-rc | 2027-01-01 | T07-041: the order of a search through all labels |
| 1.51-rc | 2027-01-01 | T07-039: a first choice of what splits from fewer traces |
| 1.52-rc | 2027-01-02 | New T07-043: of too many series the highest, and of how many they are; Satisfies row SRF-030 |
| 1.53-rc | 2027-01-02 | T07-043: a top for each moment, moments without a number, ranges that grow or are refused, buckets |
| 1.54-rc | 2027-01-02 | T07-043: the lines of another time beside a whole answer |
| 1.55-rc | 2027-01-02 | New T07-044: what a cut leaves out as a sum, and the range of all series; Satisfies row VIZ-153 |
