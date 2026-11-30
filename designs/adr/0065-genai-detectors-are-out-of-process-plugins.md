# ADR-0065: Safety and quality detectors run asynchronously behind one contract; third-party detectors are out of process

| | |
|---|---|
| **Status** | Proposed |
| **Amends** | none |
| **Source** | AI observability design ([17a](../product/17a-ai-observability-quality-and-intelligence.md) §7) |
| **See** | [T32](../technical/T32-ai-observability-content-evaluation-and-rca.md) §4.4, §8; [T18](../technical/T18-security.md) T18-021 |

## Context

Customers want prompt-injection, jailbreak, PII-leakage, secret and tool-domain detection, and
many already run their own classifiers. Running detectors inline would add latency to ingest;
loading customer code into the BFF would put untrusted code next to tenant data.

## Decision

1. Built-in and customer detectors implement one contract: redacted input in, findings out
   (category, score, path, redacted excerpt).
2. Detectors run sampled and asynchronously in the worker role, never on the ingest path.
3. Customer detectors are HTTPS or gRPC endpoints reached through the guarded egress client, with a
   timeout, budget and circuit breaker; their credentials are secrets (T18-019, #385). No customer
   code runs in the BFF process.
4. Findings are security events, aggregated per tenant and user and alertable as virtual series.

## Consequences

- Detection never slows ingest, at the cost of seconds to minutes of delay.
- Customer detectors see only redacted content.
- Sampling means a detector can miss single events; tool-domain checks default to 100 %.

## Alternatives considered

| Alternative | Why not |
|---|---|
| Inline, synchronous detection | Adds latency and failure modes to ingest |
| In-process plug-ins (Go plugins or WASM) | Untrusted code in the BFF; WASM sandboxing is reserved for vis modules (T18 §4.4) |
