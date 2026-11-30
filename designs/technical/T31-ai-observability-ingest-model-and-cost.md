# T31 — AI observability: ingest, data model, cost and views

| | |
|---|---|
| **Status** | Review |
| **Version** | 1.0-rc · 2026-11-30 |
| **Milestone** | M-UI7 (phase 1) · M-UI8 (correlation) · M-UI9 (views, AIOps) |
| **Related ADRs** | [ADR-0061](../adr/0061-genai-telemetry-is-standard-otlp.md), [ADR-0063](../adr/0063-genai-price-catalogue-and-cost-ledger.md), [ADR-0066](../adr/0066-ai-observability-views-on-the-engine.md), [ADR-0012](../adr/0012-derived-state-in-postgres.md), [ADR-0040](../adr/0040-service-map-api-snapshot-and-stream.md) |
| **Source draft** | plans/ (not tracked) |

Content capture, evaluation, detectors, RCA, NL query and the threat model are in
[T32](T32-ai-observability-content-evaluation-and-rca.md).

## 1. Context & problem

[17](../product/17-ai-observability.md) asks for GenAI telemetry read from OpenTelemetry semantic
conventions with no agent, per-operation and per-dimension cost from a versioned catalogue, agent
call trees, GPU correlation and GPU-rendered 2D↔3D views. The conventions are all *Development*
status and rename often, so ingest must pin a version and alias the rest. Dash never writes
customer telemetry ([ADR-0012](../adr/0012-derived-state-in-postgres.md)); everything Dash derives
(cost ledger, registry, conformance) is Postgres state served through virtual sources.

## 2. Goals / non-goals

**Goals.** The ingest path and alias table; classification and counting rules; the data model;
the cost ledger, budgets, forecasts and reconciliation; agent-run assembly; GPU correlation; the
views on the engine; AIOps reuse; APIs; budgets and gates.

**Non-goals.** A Dash OTLP receiver for spans, metrics or logs (customers send OTLP to PulsusDB,
[ADR-0061](../adr/0061-genai-telemetry-is-standard-otlp.md)); content, evaluation and safety (T32);
the bubble panel's general design (#481), which this design only presets.

## 3. Satisfies

| Requirement | Satisfied by (§) | Verification (T05 gate) |
|---|---|---|
| AIO-001, AIO-003 | §4.2, T31-001, T31-002 | `itest:aio-semconv-fixture`, `itest:aio-upstream-sdks` |
| AIO-002 | T31-003, T31-005 | `unit:aio-alias-table`, `itest:aio-semconv-fixture` |
| AIO-004, AIO-006 | T31-006 | `itest:aio-conformance` |
| AIO-005 | T31-004 | `prop:aio-no-double-count` |
| AIO-010, AIO-011, AIO-012 | T31-007, T31-008 | `unit:aio-anatomy`, `unit:aio-logical-call` |
| AIO-013 | §4.9 | `bench:aio-density` |
| AIO-014, AIO-022 | T31-012, T31-013 | `itest:aio-burn-rate`, `itest:aio-rule-backtest` |
| AIO-020 | T31-009, T31-010 | `itest:aio-price-versions` |
| AIO-021, AIO-026 | T31-011 | `prop:aio-attribution-sum`, `itest:aio-costliest-runs` |
| AIO-023 | T31-014 | `unit:aio-forecast-backtest` |
| AIO-024 | §4.5 | `itest:aio-reconcile` |
| AIO-030, AIO-031, AIO-034, AIO-035 | T31-015, T31-016 | `unit:aio-run-tree`, `unit:aio-run-diff`, `e2e:aio-agent-run`, `bench:aio-run-10k` |
| AIO-032, AIO-102 | T31-020 | `unit:aio-river-widths`, `golden:aio-views` |
| AIO-033, AIO-100, AIO-101, AIO-103 | T31-020, T31-021 | `golden:aio-views`, `e2e:aio-morph`, `bench:aio-fleet-3d` |
| AIO-036, AIO-037 | §4.8 | `e2e:aio-drill-path` |
| AIO-070, AIO-071 | T31-017, T31-018 | `unit:aio-server-normalise`, `itest:aio-instance-join` |
| AIO-072 | T31-019 | `itest:aio-markers` |
| AIO-080, AIO-081 | §4.3 table | `unit:aio-rag-metrics` |
| AIO-110, AIO-111, AIO-112, AIO-113 | T31-022 | `unit:aio-change-point`, `itest:aio-grouping` |

## 4. Design

### 4.1 Components and data flow

```
 App (any OTel GenAI SDK, any language)        Inference servers (/metrics)   DCGM exporter
   │ OTLP spans, metrics, events                 │ Prometheus scrape             │
   ▼                                             ▼                               ▼
 OpenTelemetry Collector (stock) ── optional `genaicontent` processor (T32) ──► content PUT ─┐
   │ OTLP (refs, never content)                                                              │
   ▼                                                                                         ▼
 PulsusDB  traces · metrics · logs/events ◄──── read (TraceQL, PromQL, LogQL) ────  BFF (Go)
                                                                                 ├─ serve: /api/dash/v1/genai/*, genai language module, virtual sources
                                                                                 ├─ worker: genai-deriver, conformance, registry, markers,
                                                                                 │          forecast, reconcile, evaluators + detectors (T32)
                                                                                 └─ Postgres: catalogue, ledger, budgets, registry, results
 Browser (TS/React) ◄── JSON + Arrow frames ── BFF ──► WASM engine: density, river, surface, bubble fleet, spiral
```

| Owner | Owns | Never does |
|---|---|---|
| Customer collector | OTLP export to PulsusDB; optional content lift (T32) | — |
| PulsusDB | Raw spans, metrics, events | Store Dash state |
| BFF `serve` | Reads, joins, alias mapping, API | Write to PulsusDB (T06-017) |
| BFF `worker` (lease per org, `job_leases`) | Minute ledger, conformance, registry, markers, forecasts, reconciliation | Block ingest; it only reads |
| Postgres | Derived GenAI state under RLS (T11-003) | — |

### 4.2 Ingest and the alias table

```mermaid
sequenceDiagram
  participant A as App (OTel GenAI SDK)
  participant K as Collector (+ genaicontent, optional)
  participant V as BFF content ingest (T32)
  participant P as PulsusDB
  participant W as BFF worker
  A->>K: OTLP span chat m-large-2 (usage, prompt name@version, content per mode)
  opt content captured
    K->>V: PUT content (redacted at source, re-redacted at V)
    V-->>K: gen_ai.input.messages_ref, …_ref
  end
  K->>P: OTLP spans, metrics, events (refs only)
  W->>P: read minute m (TraceQL metrics / search), alias-mapped
  W->>W: classify (T31-004), model identity (T31-005), price (T31-009)
  W->>W: ledger, registry, markers, conformance (Postgres)
```

#### T31-001 — One pinned semconv version
**MUST** — The GenAI language module (Go, `internal/genai`, beside the ADR-0018 modules) MUST
declare one pinned semconv-genai version (`v0.1.0`) as generated constants from the upstream YAML
model. A version bump is one PR that regenerates constants and the alias table and re-runs
`itest:aio-semconv-fixture`.

#### T31-002 — No Dash receiver, no agent
**MUST** — GenAI spans, metrics and events reach PulsusDB through the customer's standard OTLP
path. Dash MUST NOT add an OTLP endpoint for them; the only Dash ingest endpoints are the content
upload (T32) and billing imports (§4.5).

#### T31-003 — Aliases apply at read
**MUST** — `genai.Alias` maps legacy names at read time, so old data stays readable after a rename.
Queries are planned with both names (`span.gen_ai.provider.name` ∪ `span.gen_ai.system`) and
results are folded in the BFF.

| Legacy | Pinned | Transform |
|---|---|---|
| `gen_ai.system` | `gen_ai.provider.name` | value map of renamed provider ids |
| `gen_ai.client.token.usage` + `gen_ai.token.type` | `gen_ai.client.inference.usage.{input,output}_tokens` | split by type |
| `gen_ai.server.time_to_first_token` (ms tag) | `gen_ai.response.time_to_first_chunk` | ÷ 1 000 |
| `gen_ai.client.operation.time_to_first_chunk` | `gen_ai.client.inference.time_to_first_chunk` | rename |
| `gen_ai.client.operation.duration` (inference ops) | `gen_ai.client.inference.duration` | rename |
| `gen_ai.retrieval.client` span | `retrieval` operation | rename |
| provider-specific `<provider>.*.service_tier` | `gen_ai.{request,response}.service_tier` | rename |
| `gen_ai.workflow.name` | `gen_ai.agent.name` | rename |

#### T31-004 — Classification and counting
**MUST** — Each span is classified by `gen_ai.operation.name` (alias-mapped): **call** (`chat`,
`text_completion`, `generate_content`, `embeddings`, `realtime_inference`), **container**
(`invoke_agent`, `invoke_workflow`, `invoke_runner`, `invoke_*`, `create_agent`, `plan`,
`fetch_response`, `user_speech`) or **step** (`execute_tool`, `retrieval`, memory operations, MCP).
Only calls contribute tokens and cost; containers and steps report the sum of descendant calls.
Per service and minute, the source is spans when GenAI call spans exist, else the usage counters;
both are never added.

#### T31-005 — Model identity
**MUST** — `model_key = provider ‖ "/" ‖ canonical`. `canonical` is `gen_ai.response.model`; a
request model is mapped to the response model most often returned for it by that service in the
last 24 h (`genai_model_aliases`), so failed calls (request model only) land on the same key.

#### T31-006 — Conformance scan
**MUST** — Every hour per service, the worker samples ≤ 2 000 GenAI spans and the GenAI metric
names, computes presence per attribute level (required, conditionally required with its condition
evaluated, recommended), legacy names in use, inline content attributes, and the features each gap
disables (table `genai_feature_needs`), and stores the result in `genai_conformance`. Fix snippets
are static templates per SDK and attribute, shipped with the pinned version.

### 4.3 Data model

```mermaid
erDiagram
  PROVIDER ||--o{ MODEL : offers
  MODEL ||--o{ MODEL_INSTANCE : "served by (self-hosted)"
  MODEL_INSTANCE }o--o{ GPU : uses
  MODEL ||--o{ PRICE_ENTRY : priced_by
  PRICE_VERSION ||--o{ PRICE_ENTRY : contains
  OPERATION ||--o{ PROMPT_VERSION : uses
  OPERATION ||--o{ AGENT_RUN : runs
  AGENT_RUN ||--o{ STEP : contains
  STEP }o--|| MODEL : "calls (call steps)"
  STEP }o--o| PROMPT_VERSION : renders
  STEP ||--o{ EVALUATION_RESULT : scored_by
  STEP ||--o{ CONTENT_REF : captures
  OPERATION ||--o{ COST_MINUTE : accrues
  COST_MINUTE }o--|| DIM_SET : attributed_to
  COST_MINUTE }o--|| PRICE_VERSION : priced_with
  BUDGET }o--|| DIM_SET : "filters by"
```

| Entity | Where | Key | Notes |
|---|---|---|---|
| Provider, model | Postgres `genai_models` | `(org_id, model_key)` | Context limit, modality, first/last seen |
| Model instance, GPU | Entity catalogue ([T12](T12-entity-catalogue.md)) kinds `genai.model_instance`, `gpu` | entity id | `runs-on` edges to pod and node (T31-018) |
| Operation | `genai_operations` | `(org_id, op_id)`; `op_id = sha256(service ‖ agent-or-parent-name ‖ prompt-name)[:16]` | Display name, first/last seen |
| Prompt version | `genai_prompt_versions` (T32) | `(org_id, prompt_name, version)` | |
| Agent run, step | PulsusDB spans, assembled on read (T31-015) | `(trace_id, span_id)` of the root | Not stored |
| Evaluation result | `genai_eval_results` (T32) | | |
| Cost minute | `genai_cost_minutes` | see §6 | Ledger |
| Dim set | `genai_dim_sets` | `(org_id, dims_hash)` | The attribution tuple |

**Derived per-call measures** (computed in the BFF from span attributes):

| Measure | Rule |
|---|---|
| TTFC | `gen_ai.response.time_to_first_chunk` (s), else aliased; absent → unknown |
| Generation | duration − TTFC − queue (streaming only) |
| Tokens/s | output tokens ÷ (duration − TTFC); streaming only |
| Context fill | (input + cache read tokens) ÷ model context limit (catalogue) |
| Retrieval | from `retrieval` spans: `top_k`, documents count, scores, duration; empty = 0 documents |

### 4.4 Latency anatomy and logical calls

#### T31-007 — Phases
**MUST** — Queue is known only from a server-side span of the same call (instrumented self-hosted
server: server span start to its first-token event) or a mapped provider attribute; otherwise it
is `unknown`. Tool wait is the sum of `execute_tool` durations between two calls of one agent.
Unknown phases render hatched (VL-005 unknown) and count in coverage.

#### T31-008 — Logical calls
**MUST** — Call spans with the same parent, model and operation form one logical call when they
carry `http.request.resend_count` > 0, or when an earlier sibling ended with `error.type` in
{`429`, `rate_limit`, `timeout`, `5xx`} and the next began ≤ 60 s later. Attempts are counted; the
last attempt's tokens count (T31-004).

### 4.5 Cost: catalogue, ledger, budgets, forecast, reconciliation

```mermaid
sequenceDiagram
  participant W as worker genai-deriver (lease)
  participant P as PulsusDB
  participant C as price catalogue (Postgres)
  participant L as genai_cost_minutes
  participant E as T16 evaluator
  loop every 60 s per org
    W->>P: TraceQL metrics (R19) sum of usage by model, tier, op, dims for minute m−2
    alt R19 absent
      W->>P: paged TraceQL search, select(usage, dims), cap 50k calls/min
    end
    W->>C: price_at(model, tier, class, m)
    W->>L: UPSERT minute rows (idempotent on key, carries price_version)
  end
  E->>L: rules over virtual series pulsus_genai_cost / _tokens
  E-->>E: burn-rate and forecast budget alerts
```

#### T31-009 — Price at call time
**MUST** — `price_at(model_key, tier, token_class, t)` returns the entry of the newest catalogue
version whose `effective_from ≤ t` for that key. An unpriced key yields cost `NULL` and the
"unpriced" flag, never 0. Entries carry a currency; the ledger stores cost in the entry currency
and the view converts with `genai_fx_rates` at the day's rate.

#### T31-010 — Re-pricing is explicit
**MUST** — New catalogue versions apply only from their `effective_from`. A re-price of a past
window is an admin job (`genai.prices.admin`) that rewrites ledger rows for the window with the
new `price_version` and writes one audit event with the before and after totals.

#### T31-011 — Attribution
**MUST** — An org configures ≤ 6 cost dimensions (`genai_cost_dims`), each a resource attribute,
span attribute, or baggage key copied to spans. The deriver forms `dims_hash` from the dimension
values (missing → `∅`). Per org and hour, at most 10 000 distinct dim sets are kept; beyond that
the least-spending sets fold into `__other__`, flagged in coverage, so sums stay exact.

#### T31-012 — Virtual series
**MUST** — The ledger is served as `pulsus_genai_cost{model,provider,tier,op,dim_*}`,
`pulsus_genai_tokens{class,…}` and `pulsus_genai_calls{…}` through the [T07](T07-scene-query-planner.md)
virtual sources, like `pulsus_anomaly_score` ([ADR-0012](../adr/0012-derived-state-in-postgres.md)).
Latency anatomy series (TTFC, tokens/s, rate-limit share, attempts) are TraceQL metrics, or the
SDK metrics when present.

#### T31-013 — Budgets are managed rules
**MUST** — A budget (`genai_budgets`) generates managed alert rules (T11-019) for its dimension
filter: burn over 1 h > 14.4× and over 5 m > 14.4× (page), over 6 h > 6× and 30 m > 6× (ticket),
and forecast end-of-period > amount. Even burn = amount ÷ period seconds.

#### T31-014 — Forecast
**MUST** — Daily totals per budget and dimension, additive Holt-Winters with weekly seasonality
when ≥ 14 days of history, damped trend only for 7–13 days, none below 7 days. The 80 % interval
comes from 500 residual bootstrap paths. Refit nightly; stored in `genai_forecasts`.

**Reconciliation.** Billing exports arrive by `POST …/billing/imports` (CSV with a column mapping
per provider adapter) or a scheduled adapter call through `dash-egress` (T18-021), into
`genai_billing_lines`. The daily view joins billed and estimated per model and class; the delta is
explained in order: unpriced keys, price version mismatch, batch or tier discounts, unobserved
services (billed model with no spans).

### 4.6 Agent runs

#### T31-015 — Assembly on read
**MUST** — A run is assembled by the BFF from its trace (`/api/traces/v1/trace/{id}`); runs whose
MCP or A2A calls continue in other traces are joined through span links and through
`gen_ai.conversation.id` search (R20). Nodes keep span kind, operation class (T31-004), tokens,
cost (T31-009), status and evaluation results (T32). Steps > 100 000 are truncated with coverage.
The timeline and river are Arrow columns; the tree is JSON with lazy children beyond depth 3.

#### T31-016 — Run diff
**MUST** — Two runs are aligned by longest common subsequence over step signatures
`(class, name, depth)`; matched steps carry deltas of tokens, cost, duration, prompt version and
request parameters; unmatched steps are added or removed.

### 4.7 Correlation for self-hosted models

#### T31-017 — Server metric normalisation
**MUST** — A versioned table maps each server's metric names to the normal measures:

| Measure | vLLM | TGI | Triton | SGLang | DCGM |
|---|---|---|---|---|---|
| KV-cache usage | `vllm:kv_cache_usage_perc` (`vllm:gpu_cache_usage_perc` older) | — | — | `sglang:token_usage` | — |
| Running / waiting | `vllm:num_requests_running` / `_waiting` | `tgi_batch_current_size` / `tgi_queue_size` | `nv_inference_pending_request_count` | `sglang:num_running_reqs` / `sglang:num_queue_reqs` | — |
| Preemptions | `vllm:num_preemptions_total` | — | — | — | — |
| Queue time | `vllm:request_queue_time_seconds` | `tgi_request_queue_duration` | `nv_inference_queue_duration_us` | — | — |
| GPU util / memory | — | — | `nv_gpu_utilization` | — | `DCGM_FI_DEV_GPU_UTIL` / `DCGM_FI_DEV_FB_USED` |

A measure a server does not expose is "not exposed", never zero.

#### T31-018 — Join keys
**MUST** — A call is joined to a model instance by, in order: (1) the server span in the same trace
(its resource `k8s.pod.name`); (2) `server.address:server.port` resolved through the entity graph
(Kubernetes Service → endpoints → pods, time-ranged); (3) host and port. Instances join GPUs by the
DCGM labels `pod`, `namespace`, `Hostname` and `UUID`. More than one candidate yields "join
ambiguous" with all candidates.

#### T31-019 — Markers
**MUST** — The worker emits change events ([T11](T11-postgres-schema.md) `entity_change_events`)
of kinds `genai.model_version` (a new response model for a key, or a serving image change on the
instance), `genai.prompt_version` (first sight of a version) and deploys (R8), drawn as INT-031
markers on every GenAI chart.

### 4.8 Surfaces and drill path

The overview, lens and cost views are board specs shipped as a template set (`aio-*`), so they are
ordinary boards. The drill path of [17](../product/17-ai-observability.md) §4.1 uses the Inspector
pivots ([T25](T25-inspector-and-pivots.md)) with new targets: *Breakdown* (cost by dimensions), *Run*
(exemplar run), *Prompt diff*, *Serving instance*; each carries the window and filters.

### 4.9 GPU 2D↔3D views ([ADR-0066](../adr/0066-ai-observability-views-on-the-engine.md))

| View | 2D form | 3D form | Engine kind | Data |
|---|---|---|---|---|
| Latency vs input tokens | Density scatter, bucketed percentiles | Point cloud with model on Z | `scatter` (VIZ-008) | per-call columns |
| Cost or latency surface | Heatmap model × hour | Surface mesh, contours (VIZ-079) | `heatmap` ↔ `surface` | ledger / TraceQL metrics |
| Model fleet | 2D bubble (size, colour kept) | Bubble fleet with time scrub (#481) | `bubble` | 5 joined series |
| Token-flow river | Sankey per step | Lanes in depth per step | `sankey` (new) | run columns |
| Run spiral | Step timeline | Helix: time on axis, depth radius, cost thickness | `spiral` (new) | run columns |

#### T31-020 — Equal data in both forms
**MUST** — Each 3D form and its 2D form are built from one frame; the morph is the T27-012 camera
morph with T29-002 pose classes. River band widths are exact token counts in both forms.

#### T31-021 — Fallbacks
**MUST** — Each kind renders on WebGPU, WebGL2 and, in its 2D form, Canvas 2D; the 3D form on
Canvas 2D shows the 2D form with "3D needs WebGL2". Each has a table mirror (VIZ-066).

### 4.10 AIOps reuse

#### T31-022 — Baselines, change points and grouping
**MUST** — GenAI virtual series join the anomaly sweep (AI-037, `anomaly_baselines`) with the same
seasonal robust model. Change points run on 5-minute aggregates of cost, tokens and mean scores with
a CUSUM detector (threshold 5σ of the robust residual, minimum segment 30 min) and are stored as
`entity_change_events` kind `level_shift`, naming the nearest marker within ±15 min. Incident
grouping (AI-039) gains the edges operation → model instance → node.

## 5. Interfaces

Routes are added to `api/openapi.yaml` (ADR-0015), `?tenant=` on each, JSON unless noted.

| Route | Body | Permission |
|---|---|---|
| `POST /api/dash/v1/genai/overview` | `{window, filters, group_by[]}` → frames (calls, errors, TTFC, tokens/s, tokens by class, cost, score, safety) | `genai.read` |
| `GET /api/dash/v1/genai/{providers,models,operations}` | lists with first/last seen | `genai.read` |
| `GET /api/dash/v1/genai/calls/{trace_id}/{span_id}/anatomy` | `CallAnatomy` | `genai.read` |
| `GET /api/dash/v1/genai/runs/{trace_id}/{span_id}` | `AgentRun`; Arrow (`application/vnd.apache.arrow.stream`) for `?part=timeline,river` | `genai.read` |
| `POST /api/dash/v1/genai/runs/diff` | `{a, b}` → `RunDiff` | `genai.read` |
| `GET /api/dash/v1/genai/conformance` | `?service=` → `ConformanceReport` | `genai.read` |
| `POST /api/dash/v1/genai/cost/query` | `{window, step, dims[], filters}` → frames + coverage | `genai.cost.read` |
| `GET/POST /api/dash/v1/genai/prices` | catalogue versions; POST creates a version | `genai.prices.admin` |
| `POST /api/dash/v1/genai/prices/reprice` | `{from, to, version}` → job | `genai.prices.admin` |
| `GET/POST/PUT/DELETE /api/dash/v1/genai/budgets[/{id}]` | `Budget` with optimistic `version` (T11-005) | `genai.budget.write` (GET: `genai.cost.read`) |
| `GET /api/dash/v1/genai/budgets/{id}/forecast` | `Forecast` | `genai.cost.read` |
| `POST /api/dash/v1/genai/billing/imports` | CSV + mapping → `ImportJob` (dry run first, T11-020) | `genai.cost.admin` |
| `GET /api/dash/v1/genai/instances/{entity_id}/correlation` | `{window}` → normalised series + spans | `genai.read` |

```yaml
AgentRun:
  type: object
  required: [root, steps, totals, coverage]
  properties:
    root: {$ref: '#/components/schemas/SpanRef'}
    totals: {$ref: '#/components/schemas/TokenCost'}   # by class; cost may be null (unpriced)
    steps:
      type: array
      items:
        type: object
        required: [id, parent, class, name, start_ns, duration_ns, status]
        properties:
          class: {enum: [call, container, step]}
          name: {type: string}            # model_key, tool name, agent name
          attempts: {type: integer}       # logical call (T31-008)
          tokens: {$ref: '#/components/schemas/TokenCost'}
          prompt: {type: string}          # name@version
          content_refs: {type: array, items: {type: string}}   # T32
          scores: {type: array, items: {$ref: '#/components/schemas/EvalScore'}}
    coverage: {$ref: '#/components/schemas/Completeness'}
```

Permissions are placeholders in the `genai.*` family until the authorisation model (#391, #393)
names them; until D12 ends they resolve to the fixed local principal.

## 6. Data & storage

All tables: `org_id` first (T11-002), RLS (T11-003), expand-only migrations (T11-012).

```sql
CREATE TABLE genai_models (org_id uuid, model_key text, provider text, canonical text,
  context_limit int, modalities text[], first_seen timestamptz, last_seen timestamptz,
  PRIMARY KEY (org_id, model_key));
CREATE TABLE genai_model_aliases (org_id uuid, service text, request_model text, model_key text,
  seen_at timestamptz, PRIMARY KEY (org_id, service, request_model));
CREATE TABLE genai_operations (org_id uuid, op_id bytea, service text, agent text, prompt_name text,
  first_seen timestamptz, last_seen timestamptz, PRIMARY KEY (org_id, op_id));
CREATE TABLE genai_price_versions (org_id uuid, version int, created_by uuid, created_at timestamptz,
  source text, note text, PRIMARY KEY (org_id, version));         -- immutable (T11-006)
CREATE TABLE genai_price_entries (org_id uuid, version int, model_key text, tier text,
  token_class text CHECK (token_class IN ('input','output','cache_read','cache_write','reasoning',
    'input_image','input_audio','output_image','output_audio','batch_input','batch_output','call')),
  currency char(3) NOT NULL, per_million numeric(18,6) NOT NULL, effective_from timestamptz NOT NULL,
  PRIMARY KEY (org_id, version, model_key, tier, token_class, effective_from));
CREATE TABLE genai_fx_rates (org_id uuid, currency char(3), day date, rate numeric(18,8),
  PRIMARY KEY (org_id, currency, day));
CREATE TABLE genai_cost_dims (org_id uuid, slot smallint CHECK (slot BETWEEN 1 AND 6), source text
  CHECK (source IN ('resource','span','baggage')), key text, PRIMARY KEY (org_id, slot));
CREATE TABLE genai_dim_sets (org_id uuid, dims_hash bytea, dims jsonb, PRIMARY KEY (org_id, dims_hash));
CREATE TABLE genai_cost_minutes (org_id uuid, rclass smallint NOT NULL, minute timestamptz NOT NULL,
  model_key text, tier text, op_id bytea, dims_hash bytea, calls int, errors int, attempts int,
  tokens jsonb NOT NULL,                       -- {class: count}
  cost_micros bigint, currency char(3), price_version int, unpriced bool NOT NULL DEFAULT false,
  source text CHECK (source IN ('spans','metrics','sampled')),
  PRIMARY KEY (org_id, rclass, minute, model_key, tier, op_id, dims_hash)) PARTITION BY LIST (rclass);
CREATE TABLE genai_budgets (org_id uuid, id uuid, name text, filter jsonb, amount numeric(18,2),
  currency char(3), period text CHECK (period IN ('day','week','month','quarter')), version int,
  PRIMARY KEY (org_id, id));
CREATE TABLE genai_forecasts (org_id uuid, budget_id uuid, fitted_at timestamptz, forecast jsonb,
  PRIMARY KEY (org_id, budget_id));
CREATE TABLE genai_billing_lines (org_id uuid, import_id uuid, day date, provider text, model text,
  token_class text, quantity numeric, amount numeric(18,6), currency char(3),
  PRIMARY KEY (org_id, import_id, day, provider, model, token_class));
CREATE TABLE genai_conformance (org_id uuid, service text, scanned_at timestamptz, report jsonb,
  PRIMARY KEY (org_id, service));
```

**Retention domain** `genai_cost` (Table 4.11a): minute rows in day partitions, classes 7, **35**,
90 days; an hourly rollup `genai_cost_hours` (same shape) in month partitions, classes 13, **25**,
37 months, so a year-on-year budget view never reads minutes. Sizing: 100 models × 50 operations
× 200 dim sets active per minute ≈ 1.4 M rows/day at ≈ 160 B → ≈ 225 MB/day before compression.

## 7. Performance budget

| Path | Budget | Gate |
|---|---|---|
| Overview, 24 h, 100 models | first frame ≤ 1.5 s p95 (PRF surface budget) | `bench:aio-overview` |
| Deriver lag (minute closed → ledger) | ≤ 3 min p99 at 5 000 calls/s per org | `bench:aio-deriver` |
| Run assembly, 10 000 steps | ≤ 800 ms BFF, tree interactive ≤ 1.5 s | `bench:aio-run-10k` |
| Density scatter, 10⁶ calls | PRF-017 scatter budget | `bench:aio-density` |
| 3D fleet, 10⁵ bubbles | 60 fps on reference (b), morph ≤ 400 ms | `bench:aio-fleet-3d` |
| Cost query, 30 d × 6 dims | ≤ 1 s p95 from hourly rollup | `bench:aio-cost-query` |

## 8. Security, tenancy & RBAC

Every table is tenant-scoped under RLS. Data scopes (T10 (draft), ADR-0013) apply to GenAI reads
like any trace or metric read; ledger rows carry `service` through `op_id`, so scope filters on
`service.name` apply to cost. Cost dimensions such as `enduser.id` are personal data: they are
pseudonymised (keyed HMAC) in `genai_dim_sets` unless the org enables clear values, and access is
behind `genai.cost.read`. The authorisation model (#391), enforcement points (#393) and identity
(#392) design issues own the final permission names. The threat model is in T32 §8.

## 9. Failure modes & degradation

| Failure | Behaviour |
|---|---|
| R19 absent | Paged search fallback, capped; above cap the minute is `sampled` and scaled, shown in coverage |
| PulsusDB slow or down | Deriver retries the minute window up to 15 min late, then marks gaps; views show "ledger behind by N min" |
| Unpriced model | Cost `NULL`, "unpriced" chip, admin prompt to price it |
| Semconv rename upstream | Unknown names counted in conformance as "unrecognised"; alias PR adds them |
| Join ambiguous | All candidates shown; no silent pick |
| WebGPU absent | WebGL2; 3D absent → 2D form with notice (T31-021) |

## 10. Testing

| Gate | Checks |
|---|---|
| `itest:aio-semconv-fixture` | Every span, metric and event of the pinned version, plus legacy fixtures, ingested into `pulsus-fake`; each surfaces; 0 unrecognised |
| `itest:aio-upstream-sdks` | Python, TS, Go and Java upstream instrumentation through a stock collector; phase 1 assertions |
| `unit:aio-alias-table` | Each alias row both ways; folded totals equal the sum |
| `prop:aio-no-double-count` | Random agent trees with counters: totals equal the sum of call leaves |
| `unit:aio-anatomy`, `unit:aio-logical-call` | AIO-010–012 examples; retry heuristics incl. 61 s gap (not merged) |
| `itest:aio-price-versions`, `itest:aio-burn-rate`, `itest:aio-rule-backtest` | AIO-020, AIO-022 and AIO-014 acceptance |
| `prop:aio-attribution-sum` | Groups + unattributed + `__other__` = total within 0.1 % |
| `unit:aio-forecast-backtest` | Seeded series: actual in 80 % band ≥ 5 of 7 days |
| `itest:aio-reconcile`, `itest:aio-costliest-runs`, `itest:aio-conformance`, `itest:aio-markers`, `itest:aio-instance-join`, `itest:aio-grouping` | Acceptance of AIO-024, AIO-026, AIO-004/006, AIO-072, AIO-071, AIO-112 |
| `unit:aio-run-tree`, `unit:aio-run-diff`, `unit:aio-river-widths`, `unit:aio-server-normalise`, `unit:aio-rag-metrics`, `unit:aio-change-point` | Rules T31-015–T31-017, T31-020, T31-022 |
| `e2e:aio-agent-run`, `e2e:aio-drill-path`, `e2e:aio-morph` | AIO-030/031, AIO-037 (≤ 6 clicks), the morph on each view |
| `golden:aio-views` | Each view, 2D and 3D, dark and light |

## 11. Rollout

Phase 1 (M-UI7): T31-001–T31-016, §4.8, density scatter and 2D river. Phase 2 (M-UI8): §4.7.
Phase 3 (M-UI9): 3D forms, spiral, AIOps. Every phase is behind the org flag `aio` until its gates
pass. Child issues of the AI observability epic carry the order.

## 12. Alternatives considered

| Alternative | Why not |
|---|---|
| A Dash OTLP receiver that rewrites GenAI spans before PulsusDB | Puts Dash in the ingest path and writes customer telemetry, against ADR-0012 and ALR-087 |
| Stamp cost on spans at ingest | Price changes would need rewriting telemetry; read-time pricing keeps history correct (ADR-0063) |
| Cost computed only at query time | No budgets, forecasts or burn alerts without a ledger; attribution over months would scan spans |
| A static price file | The incumbent's gap: no versions, tiers, cache or currency |
| Provider = service, model = instance | Loses operation, tenant and team; the incumbent's model |

## 13. Open questions

1. Bundled price packs: ship a signed community price pack per release, or start empty? Recommended:
   ship one, opt-in import, admin-owned after import.
2. Whether PulsusDB can promote GenAI attributes onto span metrics natively (R19) in time for M-UI7.

## 14. Change log

| Version | Date | Change |
|---|---|---|
| 1.0-rc | 2026-11-30 | New |
