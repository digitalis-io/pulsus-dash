# ADR-0061: GenAI telemetry is standard OTLP under a pinned semconv version, with no proprietary agent

| | |
|---|---|
| **Status** | Proposed |
| **Amends** | none; applies [ADR-0006](0006-pulsusdb-and-postgres.md) and [ADR-0012](0012-derived-state-in-postgres.md) to GenAI telemetry |
| **Source** | AI observability design ([17](../product/17-ai-observability.md), [T31](../technical/T31-ai-observability-ingest-model-and-cost.md)) |
| **See** | [T31](../technical/T31-ai-observability-ingest-model-and-cost.md) §4.2 |

## Context

GenAI telemetry is defined by the OpenTelemetry GenAI semantic conventions, now a standalone
repository whose first release is v0.1.0 (2026-11-21). Every attribute, span and metric is still
*Development* status, and renames continue (`gen_ai.system` → `gen_ai.provider.name`,
`gen_ai.client.token.usage` removed, TTFC units changed). The incumbent APM gets its native depth
from one framework plugin in one language; everything else must arrive as OTLP anyway.

## Decision

1. PulsusIX reads GenAI spans, metrics and events only as standard OTLP stored in PulsusDB. It ships
   no agent, SDK, sidecar or wire format of its own. Optional helpers (a collector processor and
   upload-hook packages for content, [ADR-0062](0062-genai-content-vault-and-redaction-at-ingest.md))
   are open OpenTelemetry components.
2. The BFF pins one semconv-genai version and generates constants from its model. Legacy names are
   mapped **at read time** by a versioned alias table, so data written under an old name stays
   readable after an upgrade.
3. Dash adds no OTLP receiver for GenAI spans, metrics or logs, and writes nothing to customer
   telemetry. Derived GenAI state (ledger, registry, conformance, evaluation results) is Postgres
   state served by virtual sources (ADR-0012).
4. Each service gets a conformance report that names missing attributes and the features they
   disable, with fix snippets per SDK.

## Consequences

- Any language and framework with upstream OTel GenAI instrumentation works on day one.
- Read-time aliasing costs planning work (both names in queries) and BFF folding; it avoids
  rewriting stored telemetry.
- A semconv bump is a routine, tested change (`itest:aio-semconv-fixture`).
- Features that need attributes an SDK does not send degrade visibly, through the conformance report.

## Alternatives considered

| Alternative | Why not |
|---|---|
| Our own agents or SDK wrappers | Lock-in, per-language maintenance, and the incumbent's gap repeated |
| Normalise names at ingest in a Dash receiver | Puts Dash in the ingest path and writes customer telemetry (ADR-0012) |
| Track semconv `main` instead of releases | Breaking renames land weekly; a pin plus aliases is predictable |
