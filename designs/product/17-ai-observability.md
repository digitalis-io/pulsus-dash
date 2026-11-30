# 17 — AI observability

| | |
|---|---|
| **Status** | Review |
| **Version** | 1.0-rc · 2026-11-30 |
| **Requirement area** | `AIO` (this doc: personas, journeys, surfaces, phase 1; [17a](17a-ai-observability-quality-and-intelligence.md): phases 2 and 3) |
| **Source draft** | plans/ (not tracked): competitive analysis and OpenTelemetry GenAI notes |
| **Depends on** | [01a](01a-audiences-and-perspectives.md), [04](04-surfaces.md), [05](05-visualisation-catalogue.md), [06](06-ai-copilot.md), [07](07-alerting.md), [09](09-performance-contract.md), [11](11-enterprise.md) |
| **Decisions applied** | [ADR-0012](../adr/0012-derived-state-in-postgres.md), [ADR-0061](../adr/0061-genai-telemetry-is-standard-otlp.md), [ADR-0063](../adr/0063-genai-price-catalogue-and-cost-ledger.md), [ADR-0066](../adr/0066-ai-observability-views-on-the-engine.md) |
| **Technical designs** | [T31](../technical/T31-ai-observability-ingest-model-and-cost.md), [T32](../technical/T32-ai-observability-content-evaluation-and-rca.md) |
| **Mockups** | [44 GenAI overview](../mockups/44-genai-overview.svg) ([light](../mockups/44-genai-overview-light.svg)) · [45 Agent run](../mockups/45-agent-run-tree.svg) ([light](../mockups/45-agent-run-tree-light.svg)) · [46 Cost governance](../mockups/46-cost-governance.svg) ([light](../mockups/46-cost-governance-light.svg)) · [47 Evaluation regression](../mockups/47-eval-regression.svg) ([light](../mockups/47-eval-regression-light.svg)) · [48 3D model fleet](../mockups/48-model-fleet-3d.svg) ([light](../mockups/48-model-fleet-3d-light.svg)) |

## 1. Purpose & scope

Teams now run language models, agents and retrieval pipelines in production, and they need the
same answers they get for any other service: is it up, is it fast, what does it cost, is it right,
and why did it change. The incumbent APM models a provider as a service and a model as an instance,
draws standard RED charts plus tokens, and stops there: no per-operation, tenant or team view, a
static price file, judge-only evaluation, no agent call tree for production agents, no GPU or
KV-cache link, and a generic assistant that does not know GenAI evidence.

PulsusIX makes AI observability a first-class pillar with three differentiators:

1. **Open standards first.** Everything is read from OpenTelemetry GenAI semantic conventions over
   OTLP. There is no proprietary agent or SDK ([ADR-0061](../adr/0061-genai-telemetry-is-standard-otlp.md)).
2. **GPU-rendered 2D↔3D views** on the existing engine and 3D workspace (D16,
   [T27](../technical/T27-time-series-style-axes-and-overlays.md),
   [T29](../technical/T29-3d-forms-of-the-metrics-kinds.md)): cost and latency surfaces, the 3D
   model fleet (the bubble panel of #481) and token-flow rivers, each with an exact 2D twin.
3. **GenAI-aware root cause analysis** that reasons over judge scores, prompt and model versions,
   rate limits, retrieval misses and KV-cache pressure, extending the RCA pillar of
   [06](06-ai-copilot.md).

This doc covers personas, jobs, surfaces, the core journey, success metrics, phasing and the
phase 1 requirements (capabilities ranked 1–4). [17a](17a-ai-observability-quality-and-intelligence.md)
holds the requirements for ranks 5–14.

## 2. Definitions

| Term | Meaning |
|---|---|
| **GenAI call** | One span with a `gen_ai.operation.name` of an inference, embeddings or realtime kind: the unit of tokens, latency and cost |
| **Provider / model** | `gen_ai.provider.name`; the model is `gen_ai.response.model`, else `gen_ai.request.model`, unified by the alias table (AIO-002) |
| **Model instance** | One serving replica of a self-hosted model (pod or host plus port), the join point for inference-server and GPU metrics (AIO-071) |
| **Operation** | What the caller is doing: `service.name` × `gen_ai.agent.name` (else the parent span name) × `gen_ai.prompt.name`. The incumbent has no such level |
| **Prompt version** | `gen_ai.prompt.name` @ `gen_ai.prompt.version`, registered on first sight (AIO-046) |
| **Agent run** | The tree under one `invoke_agent` span: plan, inference, tool, retrieval, memory and MCP steps, possibly across services |
| **Cost dimension** | A resource or span attribute (team, feature, route, tenant, `enduser.id`, baggage key) chosen for cost attribution (AIO-021) |
| **Price catalogue** | Versioned prices per provider, model, token class and service tier, with effective dates and currency (AIO-020) |
| **Content ref** | A `*_ref` attribute pointing at captured prompt or response content in the content vault ([17a](17a-ai-observability-quality-and-intelligence.md) AIO-041) |
| **Conformance score** | The share of required and recommended semconv attributes present per service and signal (AIO-004) |

### 2.1 Personas

Short names extend the audience list of [01a](01a-audiences-and-perspectives.md).

| Persona (short name) | Goal | Top questions | Primary surface |
|---|---|---|---|
| SRE (`SRE`) | Keep AI features inside their SLOs | Is the assistant slow or failing? Is it the provider, our GPUs or our code? | GenAI overview, Alert Lens, RCA card |
| ML platform engineer (`ML`) | Run self-hosted models efficiently and roll out model and prompt versions safely | Is the KV cache saturated? Did v14 regress quality? Which model is cheapest at equal quality? | Model fleet, evaluation view, inference fleet |
| Product engineer (`Engineer`) | Ship and debug an agent feature | Why did this run take 40 s? Which step burnt the tokens? What did the prompt look like? | Agent run, prompt registry |
| Finance / FinOps (`FinOps`) | Know and control AI spend | Who spends what? Will we exceed budget? Does our bill match the provider's? | Cost governance |
| Security (`Security`) | Keep prompts, outputs and tools safe | Is anyone injecting prompts? Is PII leaking? Who read captured content? | Safety view, vault audit |

## 3. Jobs to be done

| # | When… | I want to… | So that… | Requirements |
|---|---|---|---|---|
| J1 | I instrument any app with an OTel GenAI SDK | see it with no extra agent, and know what is missing | onboarding takes minutes, in any language | AIO-001 to AIO-006 |
| J2 | a call is slow | see where the time went (queue, first chunk, generation, tools) | I fix the right layer | AIO-010 to AIO-014 |
| J3 | spend moves | see it by team, feature, tenant and user against budget and forecast | nobody is surprised by the bill | AIO-020 to AIO-026 |
| J4 | an agent misbehaves | read its run as a tree with token flow, and diff it with a good run | I find the step that went wrong | AIO-030 to AIO-035 |
| J5 | an alert fires on cost or quality | go from the alert to the operation, tenant, run, prompt version and GPU in one path | I find the cause in minutes | AIO-037, AIO-060 |
| J6 | I must look at a prompt | see it redacted, reveal only what my role allows, with an audit trail | privacy holds | AIO-040 to AIO-045 |
| J7 | I change a prompt or model | know, statistically, whether quality dropped | regressions do not ship silently | AIO-050 to AIO-055 |
| J8 | I serve my own models | join spans to GPU, KV cache and batch metrics | capacity and latency are explained together | AIO-070 to AIO-072 |
| J9 | answers are wrong | see whether retrieval missed | I fix the index, not the prompt | AIO-080 to AIO-083 |
| J10 | someone attacks the assistant | see injection, jailbreak, leakage and odd tool calls per tenant | I respond before harm | AIO-090 to AIO-092 |
| J11 | I scan a fleet | see every model at once in 3D, then read it exactly in 2D | outliers stand out | AIO-100 to AIO-103 |
| J12 | I use an external agent | ask about cost and regressions over MCP, read-only | my tools share one source of truth | AIO-130, AIO-131 |

Requirements AIO-040 and above are in [17a](17a-ai-observability-quality-and-intelligence.md).

## 4. Surfaces

All surfaces sit under a new sidebar group **AI** (IA-016 shell), with the GenAI overview as its
landing page. Each chart is a normal board panel, so it can be pinned, compared and inspected.

| Surface | Contents | Mockup |
|---|---|---|
| **GenAI overview** | Calls, error rate, TTFC and tokens/s, cost per hour against budget, quality score, safety events; by provider, model and operation; latency vs input tokens density; markers for deploys and prompt or model versions | [44](../mockups/44-genai-overview.svg) |
| **Operation lens** | One operation: latency anatomy, finish reasons, 429s and retries, cost per call, prompt versions in use, top tenants | — (Lens template, [04](04-surfaces.md)) |
| **Agent run** | Collapsible call tree, step timeline with retry ghosts, token-flow river, run diff, the content of each step under its redaction | [45](../mockups/45-agent-run-tree.svg) |
| **Cost governance** | Spend by dimension, budgets with burn rates, 30-day forecast, reconciliation, model advice frontier | [46](../mockups/46-cost-governance.svg) |
| **Prompt registry** | Prompt names and versions, first and last seen, diff of template and outputs, sandbox replay | — |
| **Evaluation** | Scores by evaluator and version, regression verdicts with effect size, examples linked to traces, golden datasets | [47](../mockups/47-eval-regression.svg) |
| **Inference fleet** | Model instances with GPU utilisation, memory, KV cache, batch, queue and preemptions beside span latency; the 3D model fleet | [48](../mockups/48-model-fleet-3d.svg) |
| **RAG and Safety** | Retrieval quality and context fill; detector events by tenant and user | — |

### 4.1 Core journey: alert → cost or quality drop → agent run → prompt version → GPU

Scenario INC-3107. `support-assistant` answers tickets with the `triage` agent. Prompt `triage`
v14 is rolled out at 13:52; it raises retrieval `top_k` from 4 to 12. Calls to the self-hosted
`oss-70b` (vLLM on pool `gpu-eu-1/h100`) grow 2.7× in input tokens.

| Step | Time | What the user sees | Gesture |
|---|---|---|---|
| 1 | 14:06 | Alert "triage faithfulness regression (p < 0.001)" grouped with "support budget burn 6× (1 h)" into INC-3107; the RCA card has stage-1 candidates in < 10 s ([06](06-ai-copilot.md) AI-003) | Open the Alert Lens |
| 2 | 14:06 | GenAI overview filtered to the incident: cost per hour up 2.6×, faithfulness down 0.91 → 0.74, TTFC p95 0.8 → 6.1 s on `oss-70b` only; the ⚙ v14 marker at 13:52 on every chart | Click the cost spike → breakdown |
| 3 | 14:07 | Breakdown by operation and tenant: `answer_ticket` × `acme-retail` carries 71 % of the rise | Click the slowest exemplar run |
| 4 | 14:07 | Agent run: retrieval returned 12 chunks; context fill 94 %; the `chat oss-70b` step waited 6.1 s in queue; the river shows input tokens swelling at retrieval | "Diff with a good run" → v13 run |
| 5 | 14:08 | Prompt diff v13 → v14: `top_k: 4 → 12` and one added instruction | Pivot "Serving instance" |
| 6 | 14:08 | Inference fleet: KV cache 97 %, 38 preemptions/min, batch at max on `vllm-oss70b-*` since 13:53 | — |
| 7 | 14:09 | RCA card (GenAI-aware): narrative with cited figures, counter-evidence (`hosted-a` unaffected), confidence High; proposed action "pin prompt `triage` to v13" for a human to confirm | Confirm, or open INV-3107 |

## 5. Phase 1 requirements (ranks 1–4)

### 5.1 Open standards, zero agents (rank 1)

#### AIO-001 — Standard GenAI signals, in full
**MUST** · M-UI7 · SRE, ML, Engineer

PulsusIX MUST read OpenTelemetry GenAI semantic conventions at a pinned version (v0.1.0 at this
revision) from OTLP: inference, embeddings, agent (`create_agent`, `invoke_agent`, `plan`, memory),
`execute_tool`, `retrieval`, realtime and MCP spans; every `gen_ai.client.*`, `gen_ai.server.*` and
`mcp.*` metric; and the `gen_ai.evaluation.result`, `gen_ai.client.inference.operation.details`
and exception events.

*Acceptance:* Given the conformance fixture with one example of every span, metric and event of the
pinned version, when it is ingested, then every one appears in the GenAI overview, the agent run or
the evaluation view, and the conformance report lists 0 unrecognised GenAI names.

#### AIO-002 — Legacy names through one alias table
**MUST** · M-UI7 · SRE, ML

A versioned alias table MUST map legacy names to the pinned ones at read time: `gen_ai.system` →
`gen_ai.provider.name`, `gen_ai.client.token.usage` with `gen_ai.token.type` → the usage counters,
`gen_ai.server.time_to_first_token` in ms → seconds, `gen_ai.client.operation.time_to_first_chunk`
→ `gen_ai.client.inference.time_to_first_chunk`, and provider value renames between
semconv versions. Requested and response model names of one deployment MUST resolve to one model.

*Acceptance:* Given one service on a legacy SDK and one on v0.1.0 calling the same model, when the
overview groups by provider and model, then there is one row whose token and TTFC totals equal the
sum of both, and failed calls (request model only) are in the same row.

#### AIO-003 — No proprietary agent
**MUST** · M-UI7 · SRE, ML, Admin

Every AI observability feature MUST work from standard OTLP sent by any OpenTelemetry SDK or
collector. PulsusIX MUST NOT require its own agent, SDK, sidecar or wire format; optional helpers
(collector processor, content upload hook) MUST be open-source OpenTelemetry components.

*Acceptance:* Given apps in Python, TypeScript, Go and Java using only upstream OTel GenAI
instrumentation and a stock collector, when the phase 1 suite runs, then every phase 1 acceptance
criterion passes.

#### AIO-004 — Conformance report with fixes
**MUST** · M-UI7 · ML, Engineer

Per service and signal, PulsusIX MUST report the share of required, conditionally required and
recommended attributes present over a window, the legacy names in use, the features each gap
disables ("no `gen_ai.prompt.version`: prompt regression off"), and a copy-ready fix snippet for
the Python, TypeScript, Go and Java SDKs.

*Acceptance:* Given a service whose spans lack `gen_ai.usage.cache_read.input_tokens` and
`gen_ai.prompt.version`, when its report opens, then it shows the recommended share (for example
"78 % of recommended present"), names both attributes with the disabled features, and shows a
snippet per language.

#### AIO-005 — Tokens and cost are never double-counted
**MUST** · M-UI7 · FinOps, SRE

Token and cost totals MUST count only GenAI calls. Agent, workflow, plan, tool, retrieval, memory,
`fetch_response` and `create_agent` spans MUST NOT add tokens; their totals are the sum of their
descendant calls. A call's retries are one logical call with N attempts. When both spans and the
`gen_ai.client.inference.usage.*` counters arrive, one source MUST be chosen per service.

*Acceptance:* Given an agent run with one `invoke_agent` span reporting 9 000 input tokens over
three inference calls of 3 000 each, plus the matching counters, when totals are read, then the run
totals 9 000, not 18 000 or 27 000.

#### AIO-006 — Content is off unless enabled
**MUST** · M-UI7 · Security, Admin

PulsusIX MUST work fully, except content views, with `OTEL_INSTRUMENTATION_GENAI_CAPTURE_CONTENT`
at its default `NO_CONTENT`, and MUST show which services send content inline in spans, flagging
inline content as a conformance finding.

*Acceptance:* Given a tenant with no content capture, when the phase 1 suite runs, then everything
except content views passes; given a service with inline `gen_ai.input.messages`, its report shows
"content inline in trace store".

### 5.2 Latency anatomy (rank 2)

#### AIO-010 — Each call split into phases
**MUST** · M-UI7 · SRE, ML, Engineer

Each GenAI call MUST be split into queue (when the server reports it), time to first chunk (TTFC),
generation and, for agent steps, tool waits, shown as one stacked bar per call and as percentiles
per operation. Missing phases MUST be shown as unknown, not zero.

*Acceptance:* Given a streaming call of 4.0 s with TTFC 1.2 s and a server queue time of 0.7 s,
when its anatomy opens, then it shows queue 0.7 s, first chunk 0.5 s and generation 2.8 s; a
non-streaming call shows one "total" phase with "TTFC not reported".

#### AIO-011 — Tokens per second
**MUST** · M-UI7 · SRE, ML

Output tokens per second MUST be computed per call as output tokens ÷ (duration − TTFC) for
streaming calls, and offered as a percentile series per model and operation.

*Acceptance:* Given a call with 560 output tokens, duration 4.0 s and TTFC 1.2 s, then its rate is
200 tokens/s; and a non-streaming call is excluded from the series and counted in its coverage.

#### AIO-012 — Rate limits, retries, finish reasons and tier
**MUST** · M-UI7 · SRE, Engineer

Per provider, model and operation, PulsusIX MUST show the 429 and rate-limit share, retries per
logical call, the `gen_ai.response.finish_reasons` mix (with `length` called out as truncation) and
the service tier mix.

*Acceptance:* Given 1 000 calls of which 40 had one 429 and a retry, when the operation lens
opens, then it shows 4.0 % rate-limited, 1.04 attempts per call, and the finish-reason bar with its
`length` share.

#### AIO-013 — Compare providers at equal prompt size
**MUST** · M-UI7 · ML, Engineer

A latency against input tokens density plot, drawn by the GPU engine, MUST compare models and
providers, with a "bucketed" mode that compares percentiles in equal input-token buckets.

*Acceptance:* Given 10⁶ calls over two models, when the plot opens, then it renders within the
[09](09-performance-contract.md) scatter budget, and bucketed mode shows p50 and p95 per model in
each of at least 8 log-spaced buckets.

#### AIO-014 — Alert on throughput regression
**MUST** · M-UI7 · SRE, ML

Alert rules MUST be able to target tokens/s, TTFC, rate-limit share and retries per call per model
and operation, with the same rule editor and backtest as every rule ([07](07-alerting.md)).

*Acceptance:* Given a rule "p50 tokens/s of `oss-70b` < 70 % of its 7-day baseline for 10 m",
when the backtest runs over a week with one slowdown, then it fires once at the slowdown.

### 5.3 Cost governance (rank 3)

#### AIO-020 — Versioned price catalogue
**MUST** · M-UI7 · FinOps, Admin

Prices MUST come from a versioned catalogue with effective-from dates, per provider, model, service
tier and token class (input, output, cache read, cache write, reasoning, per modality, batch), with
a currency per entry. Cost MUST be computed with the price in effect at call time, and a price
change MUST NOT rewrite past cost unless an admin re-prices a window, which is audited.

*Acceptance:* Given a model whose output price drops on 1 December, when November and December
cost is read, then each month uses its own price; after an audited re-price of November, November
changes and the audit log records who, when and the delta.

#### AIO-021 — Attribution by any attribute
**MUST** · M-UI7 · FinOps, Engineer

Cost and tokens MUST be attributable by any resource or span attribute or baggage key an admin
names as a cost dimension (team, feature, route, tenant, `enduser.id`), up to 6 dimensions,
with an "unattributed" bucket shown, never dropped.

*Acceptance:* Given dimensions `team` and `tenant`, when cost is grouped by them, then the groups
plus "unattributed" sum to the total within 0.1 %.

#### AIO-022 — Budgets with burn-rate alerts
**MUST** · M-UI7 · FinOps, SRE

A budget MUST set an amount per period on any dimension filter, and alert on multi-window burn
rates (default 1 h at 14.4× and 6 h at 6× of the even burn) and on the forecast crossing the
amount, through the normal alerting pipeline.

*Acceptance:* Given a budget of €18 000 per month for team `support`, when spend runs at 6× the
even rate for 6 h, then one alert fires through its route, and the budget card shows burn and
remaining days.

#### AIO-023 — Thirty-day forecast
**MUST** · M-UI7 · FinOps

Each budget and dimension MUST show a 30-day forecast with an 80 % interval, from at least 7 days of
history, and say "not enough history" below that.

*Acceptance:* Given 28 days of seeded weekly-seasonal spend, when the forecast is backtested on
the last 7 days, then the actual lies inside the 80 % interval on at least 5 days.

#### AIO-024 — Reconcile with provider usage
**SHOULD** · M-UI7 · FinOps

PulsusIX SHOULD import a provider's usage or billing export (CSV or API, per provider adapter) and
show estimated against billed cost per day, model and token class, with the delta explained
(unobserved services, price mismatch, batch discounts).

*Acceptance:* Given a billing export for 30 days, when reconciliation runs, then each day shows
both figures, and a seeded missing-price model is named as the cause of its delta.

#### AIO-025 — Quality-aware model advice
**SHOULD** · M-UI8 · FinOps, ML

For an operation, PulsusIX SHOULD replay a sample of captured requests through candidate models
offline (sandbox, cost-capped, AIO-048), score them with the operation's evaluators, and show cost,
latency and quality as a trade-off frontier with the current model marked.

*Acceptance:* Given 200 sampled requests and two candidates, when advice runs under a €20 cap,
then it stops at the cap or the end, and the frontier plots each model's mean score, p95 latency
and cost per 1 000 calls with intervals.

#### AIO-026 — Cost of a run, a session and a user
**MUST** · M-UI7 · FinOps, Engineer

Every agent run, conversation (`gen_ai.conversation.id`) and user MUST show its cost and tokens by
token class, and the costliest runs MUST be listable per operation.

*Acceptance:* Given an operation, when "costliest runs" opens, then the top 20 runs list cost,
tokens by class and duration, and each opens its agent run.

### 5.4 Agent runs (rank 4)

#### AIO-030 — Agent call tree
**MUST** · M-UI7 · Engineer, SRE

PulsusIX MUST build an agent run as a collapsible tree from `invoke_agent`, `plan`, inference,
`execute_tool`, `retrieval`, memory and MCP spans, showing per node its kind, model or tool,
duration, tokens, cost, status and evaluation scores, and MUST stay responsive at 10 000 steps.

*Acceptance:* Given a run of 1 200 steps, when it opens, then the tree is interactive within the
[09](09-performance-contract.md) surface budget and each node shows the listed fields.

#### AIO-031 — Step timeline with retry ghosts
**MUST** · M-UI7 · Engineer

A step timeline MUST draw each step as a bar on time, with failed attempts of a retried call as
ghost bars and tool waits as hatched gaps, linked to the tree on hover and selection.

*Acceptance:* Given a call retried twice after 429s, then the timeline shows two ghosts and one
solid bar on one row, and hovering a ghost highlights its tree node.

#### AIO-032 — Token flow
**MUST** · M-UI7 · Engineer, FinOps

The run MUST show a token-flow river (Sankey on the GPU engine): input, cache read, cache write,
reasoning and output tokens through each step, with width as tokens and a cost colour mode.

*Acceptance:* Given a run, when the river opens, then the widths per step equal the step's token
counts, and the sum of outflows equals the run totals of AIO-005.

#### AIO-033 — 3D run spiral for long runs
**SHOULD** · M-UI9 · Engineer

For runs of 1 000 steps or more, a 3D spiral SHOULD place time on the axis, depth as radius and
cost as thickness, on the 3D workspace, morphing to the 2D timeline on `T`.

*Acceptance:* Given a 5 000-step run, when 3D opens, then it holds the [09](09-performance-contract.md)
3D frame budget, and `T` lands on the 2D timeline at the same selection.

#### AIO-034 — Diff two runs
**MUST** · M-UI7 · Engineer, ML

Two runs of the same agent MUST be diffable step by step: steps aligned by kind and name, with added,
removed and changed steps, and per-step deltas of tokens, cost, duration and prompt version.

*Acceptance:* Given a v13 run and a v14 run of `triage`, when diffed, then the retrieval step shows
`top_k` 4 → 12 and the next inference step shows +2.7× input tokens.

#### AIO-035 — Runs across services and MCP
**MUST** · M-UI7 · Engineer, SRE

A run MUST join steps across services through W3C trace context, including MCP calls that carry
`traceparent` in `params._meta`, and MUST mark a step whose remote half is missing.

*Acceptance:* Given an agent calling an MCP server in another service, when the run opens, then the
server's spans are children of the tool step; with propagation off, the step shows "remote not
joined".

### 5.5 Overview and drill path

#### AIO-036 — GenAI overview
**MUST** · M-UI7 · SRE, ML, FinOps, Engineer

The GenAI overview MUST show, for the Context window and scope: calls, errors, TTFC, tokens/s,
tokens by class, cost against budget, quality score and safety events, by provider, model and
operation, with deploy, model-version and prompt-version markers on every time chart.

*Acceptance:* Given the INC-3107 scenario, when the overview opens at 14:06, then each listed
signal is present and the v14 marker at 13:52 shows on every time chart.

#### AIO-037 — One path from alert to cause
**MUST** · M-UI7 · SRE, FinOps

From a GenAI alert, each step of §4.1 (breakdown, run, prompt diff, serving instance) MUST be one
gesture, and each step MUST keep the window and filters of the previous one.

*Acceptance:* Given the INC-3107 alert, when a user follows §4.1, then it takes at most 6 clicks
from the Alert Lens to the serving instance, and every page shows the incident window.

## 6. Success metrics

| Metric | Target | Measured by |
|---|---|---|
| Time from a GenAI alert to the identified cause | ≤ 5 min median on the GenAI replay corpus | Usability runs on the corpus ([06](06-ai-copilot.md) AI-052) |
| GenAI spans classified with provider, model and operation | ≥ 99 % | Conformance fixture and pilot tenants |
| Estimated vs billed cost | within 2 % per month once priced | Reconciliation (AIO-024) |
| Version regression detection | power ≥ 0.8 at a 0.05-point mean drop with 400 scores per side; false alarm ≤ 5 % | `eval:` gates in [T32](../technical/T32-ai-observability-content-evaluation-and-rca.md) |
| GenAI RCA top-1 accuracy | ≥ 80 % on GenAI corpus scenarios | AI-053 harness |
| 3D views | 60 fps at 10⁵ marks on the reference GPU | `bench:` gates in [T31](../technical/T31-ai-observability-ingest-model-and-cost.md) |
| Unaudited content views | 0 | Audit reconciliation |

## 7. Phasing

Phases follow the build order of the competitive analysis. Milestones M-UI7 to M-UI9 are the AI
observability track ([12](12-roadmap.md)); they are design only until the owner schedules them.

| Phase | Ranks | Capabilities | Milestone | Issues (epic #497) |
|---|---|---|---|---|
| 1 | 1–4 | Standards ingest and conformance, latency anatomy, cost governance, agent runs, overview | M-UI7 | #498–#504 |
| 2 | 5–8 | Privacy-safe capture and prompt registry, evaluation and regression, GenAI-aware RCA and NL query, GPU and inference-server correlation; model advice (AIO-025) | M-UI8 | #505–#510 |
| 3 and continuous | 9–14 | RAG, safety, the 2D↔3D GPU views (each as its data lands), AIOps, agent sessions, MCP tools | M-UI9 | #511–#518 |

## 8. Requirements summary

| ID | Title | Priority | Milestone |
|---|---|---|---|
| [AIO-001](#aio-001--standard-genai-signals-in-full) | Standard GenAI signals, in full | MUST | M-UI7 |
| [AIO-002](#aio-002--legacy-names-through-one-alias-table) | Legacy names through one alias table | MUST | M-UI7 |
| [AIO-003](#aio-003--no-proprietary-agent) | No proprietary agent | MUST | M-UI7 |
| [AIO-004](#aio-004--conformance-report-with-fixes) | Conformance report with fixes | MUST | M-UI7 |
| [AIO-005](#aio-005--tokens-and-cost-are-never-double-counted) | Tokens and cost are never double-counted | MUST | M-UI7 |
| [AIO-006](#aio-006--content-is-off-unless-enabled) | Content is off unless enabled | MUST | M-UI7 |
| [AIO-010](#aio-010--each-call-split-into-phases) | Each call split into phases | MUST | M-UI7 |
| [AIO-011](#aio-011--tokens-per-second) | Tokens per second | MUST | M-UI7 |
| [AIO-012](#aio-012--rate-limits-retries-finish-reasons-and-tier) | Rate limits, retries, finish reasons and tier | MUST | M-UI7 |
| [AIO-013](#aio-013--compare-providers-at-equal-prompt-size) | Compare providers at equal prompt size | MUST | M-UI7 |
| [AIO-014](#aio-014--alert-on-throughput-regression) | Alert on throughput regression | MUST | M-UI7 |
| [AIO-020](#aio-020--versioned-price-catalogue) | Versioned price catalogue | MUST | M-UI7 |
| [AIO-021](#aio-021--attribution-by-any-attribute) | Attribution by any attribute | MUST | M-UI7 |
| [AIO-022](#aio-022--budgets-with-burn-rate-alerts) | Budgets with burn-rate alerts | MUST | M-UI7 |
| [AIO-023](#aio-023--thirty-day-forecast) | Thirty-day forecast | MUST | M-UI7 |
| [AIO-024](#aio-024--reconcile-with-provider-usage) | Reconcile with provider usage | SHOULD | M-UI7 |
| [AIO-025](#aio-025--quality-aware-model-advice) | Quality-aware model advice | SHOULD | M-UI8 |
| [AIO-026](#aio-026--cost-of-a-run-a-session-and-a-user) | Cost of a run, a session and a user | MUST | M-UI7 |
| [AIO-030](#aio-030--agent-call-tree) | Agent call tree | MUST | M-UI7 |
| [AIO-031](#aio-031--step-timeline-with-retry-ghosts) | Step timeline with retry ghosts | MUST | M-UI7 |
| [AIO-032](#aio-032--token-flow) | Token flow | MUST | M-UI7 |
| [AIO-033](#aio-033--3d-run-spiral-for-long-runs) | 3D run spiral for long runs | SHOULD | M-UI9 |
| [AIO-034](#aio-034--diff-two-runs) | Diff two runs | MUST | M-UI7 |
| [AIO-035](#aio-035--runs-across-services-and-mcp) | Runs across services and MCP | MUST | M-UI7 |
| [AIO-036](#aio-036--genai-overview) | GenAI overview | MUST | M-UI7 |
| [AIO-037](#aio-037--one-path-from-alert-to-cause) | One path from alert to cause | MUST | M-UI7 |

## 9. Change log

| Version | Date | Change |
|---|---|---|
| 1.0-rc | 2026-11-30 | New: AI observability personas, jobs, surfaces, core journey, success metrics, phasing and phase 1 requirements |
