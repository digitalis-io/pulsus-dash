# T32 — AI observability: content, evaluation, detection and RCA

| | |
|---|---|
| **Status** | Review |
| **Version** | 1.0-rc · 2026-11-30 |
| **Milestone** | M-UI8 (capture, evaluation, RCA, NL query) · M-UI9 (RAG quality, safety, sessions, MCP) |
| **Related ADRs** | [ADR-0062](../adr/0062-genai-content-vault-and-redaction-at-ingest.md), [ADR-0064](../adr/0064-evaluation-results-and-version-regression.md), [ADR-0065](../adr/0065-genai-detectors-are-out-of-process-plugins.md), [ADR-0012](../adr/0012-derived-state-in-postgres.md), [ADR-0009](../adr/0009-optional-object-storage.md) |
| **Source draft** | plans/ (not tracked) |

Ingest, data model, cost, correlation and views are in [T31](T31-ai-observability-ingest-model-and-cost.md).

## 1. Context & problem

Prompts and responses are the most sensitive telemetry a customer has: they carry personal data,
secrets and business content. The incumbent captures them opt-in per plugin, masks only system
prompts at read time, evaluates with one judge, and its assistant does not use GenAI evidence.
[17a](../product/17a-ai-observability-quality-and-intelligence.md) asks for capture with redaction
at ingest, a vault, audit and retention; several evaluator kinds with statistical regression; RAG
and safety detectors; and an RCA agent and NL query that know GenAI evidence.

## 2. Goals / non-goals

**Goals.** The content path and vault; the prompt registry and sandbox replay; the evaluation
pipeline and regression test; RAG quality and safety detectors with a plug-in contract; GenAI
evidence in RCA; NL query; sessions; MCP tools; the threat model.

**Non-goals.** The RCA orchestrator, card and evidence ledger (T15 (draft), [06](../product/06-ai-copilot.md));
the authorisation model (#391), identity and tokens (#392), enforcement points (#393), audit review
(#394) and secrets storage (#385), which this design consumes.

## 3. Satisfies

| Requirement | Satisfied by (§) | Verification (T05 gate) |
|---|---|---|
| AIO-040, AIO-041 | T32-001, T32-002 | `itest:aio-content-path`, `itest:aio-capture-ceiling` |
| AIO-042 | T32-003 | `unit:aio-redact-corpus`, `itest:aio-content-path` |
| AIO-043, AIO-044 | T32-004, T32-005 | `itest:aio-reveal-rbac`, `itest:aio-content-audit` |
| AIO-045 | T32-006 | `itest:aio-content-retention` |
| AIO-046, AIO-047 | §4.2 | `itest:aio-prompt-registry`, `e2e:aio-prompt-diff` |
| AIO-048, AIO-025 | T32-007 | `itest:aio-sandbox-replay` |
| AIO-050, AIO-051, AIO-055 | T32-008, T32-009, T32-011 | `itest:aio-evaluators`, `itest:aio-eval-events`, `itest:aio-eval-backpressure` |
| AIO-052, AIO-082 | T32-010 | `eval:aio-grounding` |
| AIO-053, AIO-054 | T32-012, T32-013 | `prop:aio-regression-power`, `prop:aio-regression-fpr`, `itest:aio-golden-on-deploy` |
| AIO-083 | T32-014 | `itest:aio-miss-precedes` |
| AIO-090, AIO-091, AIO-092 | T32-015, T32-016 | `eval:aio-safety-corpus`, `itest:aio-security-events`, `itest:aio-detector-plugin` |
| AIO-060, AIO-061 | T32-017, T32-018 | `eval:aio-rca-corpus`, `unit:aio-numeric-grounding` |
| AIO-062 | T32-019 | `eval:aio-nlq` |
| AIO-063 | T32-020 | `eval:prompt-injection-corpus` (GenAI cases), `itest:ai-audit-log` |
| AIO-120, AIO-121 | §4.7 | `e2e:aio-sessions` |
| AIO-130, AIO-131 | T32-021 | `itest:aio-mcp-tools` |

## 4. Design

### 4.1 Content capture, vault and retention

```
 SDK upload hook ──PUT content (ingest token)──┐
 Collector `genaicontent` processor ──PUT──────┤      (both are open OTel components, AIO-003)
                                               ▼
                                 BFF content ingest (serve role)
                     ceiling → parse (semconv JSON schemas) → detect + redact → store
                         │                         │                     │
                         │             redacted doc (object store,       │ originals of redacted spans
                         │             ADR-0009; else lo_blobs)          ▼ (if reversible) AES-256-GCM
                         ▼                                            genai_vault_items (T18-019)
                  ref returned: pxc:v1:<content_id>  ──► the span keeps only the ref (`*_ref`)
```

#### T32-001 — Two open paths, one ingest
**MUST** — Content reaches Dash only through `PUT /api/dash/v1/genai/content`, called by the
semconv upload hook (helpers for Python, TS, Go, Java published as OTel contrib-style packages) or
by the `genaicontent` collector processor, which lifts `gen_ai.input.messages`,
`gen_ai.output.messages`, `gen_ai.system_instructions`, `gen_ai.tool.definitions`,
`gen_ai.tool.call.arguments`, `gen_ai.tool.call.result`, `gen_ai.retrieval.documents` and the
`operation.details` event body, uploads them, and replaces each with its `*_ref`. The request is
authenticated by an ingest token (`api_tokens.kind = 'genai_ingest'`, permission
`genai.content.write` only, #392). Dash never forwards telemetry to PulsusDB.

#### T32-002 — Ceiling first
**MUST** — The tenant ceiling (`genai_content_policy.ceiling`: `none`, `redacted`, `full`) applies
before parsing. `none` stores nothing and returns a `withheld` ref; `redacted` stores the redacted
form only, with no vault; `full` stores the redacted form and, if `reversible`, the vault originals.
`content_id = HMAC-SHA256(org content key, canonical JSON)[:16]`, keyed per org, so deduplication
never confirms content across orgs.

#### T32-003 — Redaction at ingest
**MUST** — `redact(doc, policy)` runs on every upload, even when the processor already redacted:
the T18-024 detectors (deny-listed keys, PII with checksums, secret prefixes and entropy), locale
PII packs (national IDs per country), tenant regexes, then the allowlist. Each match becomes a
typed placeholder `⟦class#n⟧`, numbered per document so equal values share a number. Counts per
class are stored on the content row and become safety findings for outputs (T32-015). Redaction
p99 ≤ 20 ms per 32 KB document.

#### T32-004 — Reveal
**MUST** — `POST …/content/{ref}/reveal {reason, fields[]}` requires `genai.content.reveal` on the
call's data scope (the authorisation model of #391, enforced at the #393 points), decrypts only the
requested placeholders, returns them with `Cache-Control: no-store`, and never persists them in the
browser (T18-022). The RCA agent, evaluators and MCP clients never hold this permission.

#### T32-005 — Content access is audited
**MUST** — Every content read, reveal, export and replay writes an `audit_events` row (T11-017)
with actor kind (`user`, `ai`, `mcp`, `evaluator`, `detector`), `on_behalf_of`, reason, ref, fields
and revealed classes. Content reads are not sampled, unlike general data-access audit.

#### T32-006 — Content retention
**MUST** — Retention domain `genai_content` (classes 1, 7, **30**, 90, 365 days; per tenant, with a
per-service override that may only shorten). Redacted documents use object-store lifecycle rules
on the prefix `genai/<class>/<day>/`; vault items are a day-partitioned table dropped with the same
class. Originals MUST NOT outlive the redacted form. Expired refs answer `410` with "expired".

### 4.2 Prompt registry and diff

The worker records each `(prompt_name, version)` on first sight in `genai_prompt_versions` with
services, first and last seen and a template (pushed by `PUT …/prompts/{name}/versions/{v}`, or the
redacted `system_instructions` of the first call). Per-version calls, cost and scores are read from
the ledger and `genai_eval_results`. The diff is a line diff of template and parameters plus five
output pairs matched by input similarity (embedding cosine ≥ 0.9, redacted forms).

#### T32-007 — Sandbox replay
**MUST** — A replay job rebuilds the request from the **redacted** document (originals only when
the requester may reveal them and gives a reason, audited), sends it to a configured provider
through the AI provider abstraction (AI-044) and `dash-egress` (T18-021), serves tool calls from the
recorded `gen_ai.tool.call.result` refs (no live tool call is possible: the sandbox has no tool
executor), enforces the job's cost cap with the T31 catalogue before each call, and stores results
in `genai_replay_runs`. Model advice (AIO-025) is a batch of replays scored by the operation's
evaluators.

### 4.3 Evaluation pipeline

```mermaid
sequenceDiagram
  participant P as PulsusDB
  participant S as sampler (worker)
  participant Q as genai_eval_queue
  participant E as evaluator runner
  participant V as content vault
  participant J as judge provider (egress)
  participant R as genai_eval_results
  S->>P: GenAI calls in minute m (stratified by op × version)
  S->>Q: enqueue ≤ rate; drop + count when full
  P-->>R: mirror ingested gen_ai.evaluation.result events (R21)
  E->>Q: claim (SKIP LOCKED)
  E->>V: redacted input, output, retrieved docs
  alt judge
    E->>J: untrusted-data framed prompt (T18-023), cost-capped
    J-->>E: score, label, explanation
  else deterministic / embedding / human
    E->>E: evaluate locally
  end
  E->>R: result (evaluator, version, score, label, explanation, trace ref)
  E->>E: regression test at checkpoints (T32-012)
```

#### T32-008 — Evaluator contract
**MUST** — Every evaluator implements
`Evaluate(ctx, EvalInput) (EvalResult, Cost, error)` with `EvalInput{call SpanRef, op, prompt
version, redacted input, output, retrieved docs, reference?}` and `EvalResult{name, score float64?,
label string?, explanation, error.type?}`. Kinds: `judge` (any provider of AI-044; prompt template
versioned; per-evaluator daily cap), `deterministic` (JSON schema, regex, length, refusal),
`embedding` (cosine to a reference with the configured embedding model), `human` (API-posted).

#### T32-009 — Results are semconv events
**MUST** — `genai_eval_results` rows carry exactly the `gen_ai.evaluation.result` fields plus the
trace and span ids and producer. Ingested events are mirrored from PulsusDB by the worker; Dash-run
results are exportable as OTLP log records of that event, via the API and an optional OTLP sink
chosen by the operator through `dash-egress` ([ADR-0064](../adr/0064-evaluation-results-and-version-regression.md)).

#### T32-010 — Grounding
**MUST** — The grounding evaluator splits the answer into claims, checks each against the
retrieved documents of the same trace (from `gen_ai.retrieval.documents_ref`), and reports
supported share and unsupported claims; with no retrieval in the trace it returns label
`no_context` and no score. Chunk relevance and context use (AIO-082) are judge evaluators over the
same input.

#### T32-011 — Backpressure
**MUST** — The queue holds ≤ 10 000 rows per org; the sampler drops new samples when full and
increments `genai_eval_dropped_total`; the evaluation view shows the effective rate. Judges see
only redacted content and only when the tenant's AI policy allows it (AI-046).

#### T32-012 — Regression test
**MUST** — Per operation and evaluator, the baseline is the previous prompt or model version over
the 7 days before the marker, and the candidate the new version since the marker. Numeric scores:
one-sided Mann-Whitney U for a drop, effect as the mean difference with a 95 % bootstrap interval
(2 000 resamples). Boolean labels: Fisher's exact test below 30 per cell, else a two-proportion
z-test. Checks run at n = 100, 200, 400 and 800 per side with O'Brien-Fleming alpha spending (total
α = 0.05), and Benjamini-Hochberg at q = 0.05 across the evaluators and operations tested in a cycle.
Below 30 per side the verdict is "collecting". A regression writes an `entity_change_events` row of
kind `genai.eval_regression` (drawn on every chart of the operation) and sets the virtual series
`pulsus_genai_eval_regression{op,evaluator,version} = 1`.

#### T32-013 — Golden datasets
**MUST** — `genai_datasets` items (inputs and references stored in the vault) run through the
operation's evaluators by replay (T32-007) when a `genai.prompt_version` or `genai.model_version`
marker appears for the operation, or on `POST …/datasets/{id}/runs`; the result attaches to the
marker.

### 4.4 RAG quality and safety detectors

#### T32-014 — Misses before bad answers
**MUST** — Per trace, a *retrieval miss* is an empty result, a top score below the store's p10, or
context fill ≥ 0.9 with finish reason `length`. The worker joins misses to grounding and
hallucination results of the same trace and serves the share of low scores preceded by a miss.

#### T32-015 — Detector contract
**MUST** — Detectors implement `Detect(ctx, DetectInput) ([]Finding, error)` with
`DetectInput{call SpanRef, tenant, user (pseudonymised), redacted parts, redaction counts, tool
calls (name, server.address, url.domain)}` and `Finding{detector, category (injection, jailbreak,
pii_output, secret, tool_domain, custom), score, path, excerpt (redacted, ≤ 512 B)}`. Built-ins:
injection and jailbreak (classifier on an org-configured model endpoint (AI-044), else a
heuristic rule set flagged "heuristic"), PII and secrets (from T32-003 counts on outputs and
prompts), tool domains (allowlist per operation). Detectors run sampled (default 10 %, 100 % for
tool domains) and asynchronously, never on the ingest path.

#### T32-016 — Plug-ins are out of process
**MUST** — Customer detectors register an HTTPS or gRPC endpoint ([ADR-0065](../adr/0065-genai-detectors-are-out-of-process-plugins.md))
called through `dash-egress` with the same `DetectInput` (redacted only), a 2 s timeout, a per-org
call budget and a circuit breaker; credentials live in `secrets` (T18-019/T18-020, #385). Findings
go to `genai_security_events` and the virtual series
`pulsus_genai_security_events{category,detector,dim_*}` for alert rules.

### 4.5 GenAI-aware RCA

```mermaid
sequenceDiagram
  participant A as alert / incident
  participant S1 as stage 1 (deterministic)
  participant S2 as stage 2 agent
  participant T as read-only tools
  participant L as tool_call_log + audit
  A->>S1: scope (operation, model, window)
  S1->>T: GenAI detectors: eval regressions, version markers, 429 share, provider status, KV/queue, retrieval misses, cost shift
  S1-->>A: ranked candidates with evidence (< 5 s)
  A->>S2: candidates, budget (AI-006)
  loop hypotheses
    S2->>T: genai.* tools and PromQL/LogQL/TraceQL (principal's scope)
    T-->>S2: results as untrusted data blocks
    S2->>L: every call logged; content reads audited
  end
  S2->>S2: numeric grounding check (T32-018)
  S2-->>A: narrative, citations, confidence, counter-evidence | insufficient evidence
```

#### T32-017 — GenAI evidence in stage 1 and tools in stage 2
**MUST** — Stage 1 (AI-002) gains seven deterministic GenAI detectors, each scored on onset and
deviation like other candidates: evaluation regression (T32-012), version marker within 30 min
before onset, rate-limit share jump, provider status incident (VIZ-055 feeds), KV-cache or queue
saturation on joined instances (T31-018), retrieval-miss share jump, and cost shift by dimension
(compare of ledger groups). Stage 2 gains the read-only tools `genai.overview`,
`genai.cost_breakdown`, `genai.eval_regressions`, `genai.prompt_diff`, `genai.run_get`,
`genai.run_diff`, `genai.instance_correlation`, `genai.retrieval_quality`, `genai.security_events`
and `genai.content_get` (redacted form only, ≤ 2 KB per result).

#### T32-018 — Numeric grounding
**MUST** — Before a narrative is shown, every number in it is matched to a value in a cited tool
result (after unit normalisation, within the display rounding). A sentence with an unmatched number
is removed and logged as `unsupported_claim`. The result names counter-evidence (hypotheses
invalidated, AI-011) and ends as "insufficient evidence" when no hypothesis reaches the AI-006
threshold.

#### T32-019 — NL query
**MUST** — `POST /api/dash/v1/ai/nlq {question, window, context}` builds a schema context from the
principal's scoped metadata (metric names and help, label names, LogQL labels, TraceQL tags, the
GenAI attribute catalogue of the pinned semconv and the alias table), asks the configured model for
`{language, query, explanation}`, plans it through the language module (ADR-0021) and validates it
against PulsusDB; on error it repairs at most twice, else answers `unanswerable` with the reason.
The query is always returned for the editor (AI-031).

#### T32-020 — Guardrails
**MUST** — Captured prompts, outputs and tool results passed to any model (agent, judge,
detector, NL query) are wrapped as untrusted data (T18-023) and redacted (T18-024). No GenAI tool
mutates; actions such as "pin prompt to v13" are proposals through the action framework (T18-017).

### 4.6 MCP tools

#### T32-021 — GenAI tools over MCP
**MUST** — The MCP server (AI-048) exposes the stage-2 `genai.*` tools except `genai.content_get`,
which needs the token's `genai.content.read` and returns the redacted form only. Each answer
carries `links[]` to the same view (`/ai/cost?…`) for AIO-131. No action tool is listed (AI-049).

### 4.7 Agent sessions

Sessions are conversations found by `gen_ai.conversation.id` (R20), shown as a transcript from
content refs (under the viewer's redaction), with steps, tool calls, file diffs when tools report
them in `gen_ai.tool.call.result`, and compaction markers. Search uses an optional per-tenant
`tsvector` index over redacted content (`genai_content_index`), off by default. Cost per session is
summed from its calls (T31-009). A step whose tool span propagated trace context links to the
child traces; a deploy tool links to the deployed service's change events (R8) in the next 10 min.

## 5. Interfaces

| Route | Body | Permission |
|---|---|---|
| `PUT /api/dash/v1/genai/content` | semconv content JSON → `{ref, state, redactions}` | ingest token `genai.content.write` |
| `GET /api/dash/v1/genai/content/{ref}` | redacted document | `genai.content.read` |
| `POST /api/dash/v1/genai/content/{ref}/reveal` | `{reason, fields[]}` → originals, `no-store` | `genai.content.reveal` |
| `GET/PUT /api/dash/v1/genai/prompts[/{name}/versions/{v}]` | registry, template push | `genai.read` / `genai.prompts.write` |
| `POST /api/dash/v1/genai/prompts/diff` | `{name, a, b}` → `PromptDiff` | `genai.content.read` |
| `POST /api/dash/v1/genai/replays` | `{ref | dataset, target{model, prompt}, cap}` → job | `genai.replay` |
| `GET/POST/PUT /api/dash/v1/genai/evaluators[/{id}]` | `Evaluator` | `genai.eval.admin` |
| `POST /api/dash/v1/genai/eval/results/query` | filters → rows; `?format=otlp-json` | `genai.read` |
| `POST /api/dash/v1/genai/feedback` | `gen_ai.evaluation.result` shape, `evaluator=human` | `genai.feedback.write` |
| `GET /api/dash/v1/genai/regressions` | verdicts with test, p, effect, interval | `genai.read` |
| `GET/POST /api/dash/v1/genai/datasets[/{id}/runs]` | datasets and runs | `genai.eval.admin` |
| `GET/POST /api/dash/v1/genai/detectors[/{id}]` | registrations (secret refs only) | `genai.safety.admin` |
| `POST /api/dash/v1/genai/security-events/query` | filters → events | `genai.safety.read` |
| `POST /api/dash/v1/ai/nlq` | `{question, window, context}` → `{language, query, explanation}` or `unanswerable` | `query.read` |

## 6. Data & storage

```sql
CREATE TABLE genai_content_policy (org_id uuid PRIMARY KEY, ceiling text CHECK (ceiling IN
  ('none','redacted','full')), reversible bool NOT NULL DEFAULT false, rules jsonb, allowlist jsonb,
  search_index bool NOT NULL DEFAULT false, version int);
CREATE TABLE genai_content (org_id uuid, rclass smallint NOT NULL, day date NOT NULL, content_id bytea,
  kind text, artefact_id uuid, redactions jsonb, state text CHECK (state IN ('stored','withheld')),
  trace_id bytea, span_id bytea, PRIMARY KEY (org_id, rclass, day, content_id)) PARTITION BY LIST (rclass);
CREATE TABLE genai_vault_items (org_id uuid, rclass smallint NOT NULL, day date NOT NULL, content_id bytea,
  placeholder text, ciphertext bytea NOT NULL, nonce bytea NOT NULL, dek_id uuid NOT NULL,
  PRIMARY KEY (org_id, rclass, day, content_id, placeholder)) PARTITION BY LIST (rclass);
  -- AAD = org_id ‖ 'genai_vault_items' ‖ content_id ‖ placeholder (T18-019)
CREATE TABLE genai_prompt_versions (org_id uuid, prompt_name text, version text, template_ref bytea,
  params jsonb, services text[], first_seen timestamptz, last_seen timestamptz,
  PRIMARY KEY (org_id, prompt_name, version));
CREATE TABLE genai_evaluators (org_id uuid, id uuid, name text, kind text CHECK (kind IN
  ('judge','deterministic','embedding','human')), spec jsonb, applies jsonb, sample_rate real,
  daily_cap_micros bigint, version int, PRIMARY KEY (org_id, id));
CREATE TABLE genai_eval_results (org_id uuid, rclass smallint NOT NULL, at timestamptz NOT NULL, id uuid,
  evaluator text, producer text CHECK (producer IN ('ingested','dash','human','dataset')), op_id bytea,
  prompt_version text, model_key text, score double precision, label text, explanation text,
  error_type text, trace_id bytea, span_id bytea, response_id text,
  PRIMARY KEY (org_id, rclass, at, id)) PARTITION BY LIST (rclass);
CREATE TABLE genai_eval_queue (org_id uuid, id bigserial, call jsonb, evaluator_id uuid,
  enqueued_at timestamptz, PRIMARY KEY (org_id, id));
CREATE TABLE genai_regressions (org_id uuid, id uuid, op_id bytea, evaluator text, baseline text,
  candidate text, n_a int, n_b int, test text, p double precision, effect double precision,
  ci_low double precision, ci_high double precision, verdict text, at timestamptz, PRIMARY KEY (org_id, id));
CREATE TABLE genai_datasets (org_id uuid, id uuid, name text, op_id bytea, items int, PRIMARY KEY (org_id, id));
CREATE TABLE genai_dataset_items (org_id uuid, dataset_id uuid, n int, input_ref bytea, reference_ref bytea,
  PRIMARY KEY (org_id, dataset_id, n));
CREATE TABLE genai_replay_runs (org_id uuid, id uuid, requested_by uuid, source jsonb, target jsonb,
  cap_micros bigint, spent_micros bigint, status text, results jsonb, PRIMARY KEY (org_id, id));
CREATE TABLE genai_detectors (org_id uuid, id uuid, name text, kind text CHECK (kind IN ('builtin','http','grpc')),
  endpoint text, credential_ref uuid, categories text[], sample_rate real, budget jsonb, PRIMARY KEY (org_id, id));
CREATE TABLE genai_security_events (org_id uuid, rclass smallint NOT NULL, at timestamptz NOT NULL, id uuid,
  detector text, category text, score real, trace_id bytea, span_id bytea, dims_hash bytea, excerpt text,
  PRIMARY KEY (org_id, rclass, at, id)) PARTITION BY LIST (rclass);
```

Retention domains: `genai_content` (T32-006), `genai_eval` (`genai_eval_results`, 30, **90**, 400
days) and `genai_security` (90, **400** days).

## 7. Performance budget

| Path | Budget | Gate |
|---|---|---|
| Content PUT, 32 KB document | p99 ≤ 40 ms (redaction ≤ 20 ms) at 2 000 req/s per BFF replica | `bench:aio-content-put` |
| Reveal | p95 ≤ 150 ms incl. KMS-cached DEK | `bench:aio-reveal` |
| Evaluation lag (sampled call → result, judge) | p95 ≤ 2 min at the default rate | `bench:aio-eval-lag` |
| Stage-1 GenAI detectors | within AI-002's 5 s | `eval:aio-rca-corpus` |
| NL query | answer with query ≤ 6 s p90 | `eval:aio-nlq` |

## 8. Security: threat model for prompt content, PII and secrets

Assets: captured content, vault originals, data keys, ingest tokens, judge and detector payloads,
replay capability. Trust boundaries add ⑦ collector or SDK hook ↔ content ingest and ⑧ BFF ↔
detector plug-ins to [T18](T18-security.md) §4.1.

| | Threat | Control | Linked design |
|---|---|---|---|
| S | Stolen ingest token floods or poisons content | Token is write-only (`genai.content.write`), per tenant, CIDR-bound, rate-limited, revocable; content is never authoritative for cost | #392 |
| T | Tampered content passes as original | Content addressed by keyed HMAC; vault AAD binds row and field (T18-019); audit hash chain (T11-017) | #385 |
| R | "I never revealed that prompt" | Reveal needs a reason; every read audited, unsampled (T32-005) | #394 |
| I | PII or secrets stored in the clear | Ceiling first, redaction at ingest even after the processor, reversible only by policy (T32-002/003) | #385 |
| I | Cross-tenant content confirmation through dedup | Per-org HMAC key for `content_id` | — |
| I | Content leaks to a judge, detector or RCA model | Redacted form only; tenant AI policy; untrusted-data framing; detector endpoints via `dash-egress` | T18-021, T18-024 |
| I | Search index leaks redacted values | Index built from redacted form only, off by default | — |
| I | Reveal by a role outside the scope | `genai.content.reveal` checked on the call's data scope at the enforcement point | #391, #393 |
| D | Evaluation or detection slows ingest | Async, sampled, bounded queue (T32-011) | — |
| E | Injected prompt steers RCA, judge or NL query | T18-023 framing; read-only tools; proposals need a human (T18-017); judge scores outside [0,1] or with instructions in the explanation are discarded | AI-043 |
| E | Replay calls production tools or exfiltrates | Sandbox has no tool executor; recorded results only; egress allowlist; cost cap (T32-007) | T18-021 |

Secrets inside prompts are a T18-024 detector class; a secret found in content is redacted and,
when its prefix identifies a provider, raises a `secret` security event so the key can be rotated.

## 9. Failure modes & degradation

| Failure | Behaviour |
|---|---|
| Object store absent | Redacted documents in `lo_blobs` (T11-018) with the class capped at 30 days |
| KMS unavailable | Reveal returns 503; ingest continues storing redacted forms; vault writes queue ≤ 5 min, then drop originals (never store them in clear) |
| Judge provider down or cap reached | Evaluator status "paused"; deterministic evaluators continue |
| Detector plug-in times out | Circuit opens; finding count shows "detector unavailable" |
| R21 absent | Ingested evaluation events mirrored through LogQL JSON filters, slower; coverage says so |

## 10. Testing

| Gate | Checks |
|---|---|
| `itest:aio-content-path`, `itest:aio-capture-ceiling` | Both paths; PulsusDB holds refs only; each ceiling |
| `unit:aio-redact-corpus` | 2 000 seeded PII and secret cases: recall ≥ 99 % for checksum classes, ≥ 95 % others; placeholders stable |
| `itest:aio-reveal-rbac`, `itest:aio-content-audit`, `itest:aio-content-retention` | AIO-043–045 acceptance |
| `itest:aio-prompt-registry`, `e2e:aio-prompt-diff`, `itest:aio-sandbox-replay` | AIO-046–048, AIO-025 |
| `itest:aio-evaluators`, `itest:aio-eval-events`, `itest:aio-eval-backpressure`, `itest:aio-golden-on-deploy` | AIO-050, 051, 055, 054 |
| `prop:aio-regression-power`, `prop:aio-regression-fpr` | Power ≥ 0.8 at 0.05 drop with 400/side; FPR ≤ 5 % over 1 000 null trials |
| `eval:aio-grounding`, `eval:aio-safety-corpus`, `eval:aio-rca-corpus`, `eval:aio-nlq` | Grounding F1 ≥ 0.8; detector recall and ≤ 1 % FP; GenAI RCA top-1 ≥ 80 %; NL query execution-equivalent ≥ 85 % on 200 questions |
| `unit:aio-numeric-grounding` | Unmatched numbers removed; rounding tolerance |
| `itest:aio-miss-precedes`, `itest:aio-security-events`, `itest:aio-detector-plugin`, `itest:aio-mcp-tools`, `e2e:aio-sessions` | AIO-083, AIO-091, AIO-092, AIO-130/131, AIO-120/121 |

The incident replay corpus (AI-052) gains GenAI scenarios: prompt change with retrieval truncation
(INC-3107), provider rate-limit storm, KV-cache saturation after a traffic shift, model upgrade
quality drop, and a no-GenAI-cause control.

## 11. Rollout

Phase 2 (M-UI8): §4.1–§4.3, §4.5. Phase 3 (M-UI9): §4.4, §4.6, §4.7. Content capture ships only
after #385 (secrets storage) and #391/#393 (authorisation) are designed; until then the ceiling is
`none` for every tenant.

## 12. Alternatives considered

| Alternative | Why not |
|---|---|
| Keep content in span attributes in PulsusDB, mask at read | The incumbent's approach: raw PII in the trace store, masking easy to bypass |
| Redact only in the collector | Not every customer runs it; the BFF must enforce policy itself |
| A private evaluation record format | Locks results in; semconv `gen_ai.evaluation.result` is portable |
| t-test on scores | Scores are bounded and skewed; rank tests and bootstrap intervals are robust |
| In-process third-party detectors | Untrusted code in the BFF; out-of-process plug-ins isolate it (ADR-0065) |

## 13. Open questions

1. Whether the reversible vault is offered at all in regulated editions, or only redacted storage.
   Recommended: offered, off by default, per tenant.
2. The default injection classifier when no model endpoint is configured (heuristic only, or a
   bundled small model). Recommended: heuristic, labelled as such.

## 14. Change log

| Version | Date | Change |
|---|---|---|
| 1.0-rc | 2026-11-30 | New |
