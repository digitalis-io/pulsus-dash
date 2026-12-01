# ADR-0062: GenAI content lives in a Dash content vault, redacted at ingest and referenced by `*_ref`

| | |
|---|---|
| **Status** | Proposed |
| **Amends** | [ADR-0009](0009-optional-object-storage.md) (a new artefact class); applies [ADR-0012](0012-derived-state-in-postgres.md) |
| **Source** | AI observability design ([17a](../product/17a-ai-observability-quality-and-intelligence.md) §2) |
| **See** | [T32](../technical/T32-ai-observability-content-evaluation-and-rca.md) §4.1, §8; [T18](../technical/T18-security.md) T18-019, T18-024 |

## Context

Prompts, responses, tool arguments and retrieved documents carry personal data, secrets and
business content. Semantic conventions default to no content, allow content inline in spans or
events, and define an external-storage pattern: an upload hook stores the content and the span keeps
a `*_ref`. The incumbent stores content inline when enabled and masks only system prompts and tool
schemas at read time.

## Decision

1. Content is never stored by Dash in the trace store. It reaches Dash through one authenticated
   content endpoint, from the semconv upload hook or an open `genaicontent` collector processor
   that lifts inline content and replaces it with `*_ref` before export.
2. A per-tenant ceiling (`none`, `redacted`, `full`) applies first. Redaction runs at ingest on
   every document, whatever the client did: deny-lists, PII with checksums, locale packs, secret
   detectors, tenant regexes and an allowlist, producing typed placeholders.
3. Redacted documents are artefacts in the optional object store (ADR-0009), else Postgres large
   objects with a 30-day cap. Originals of redacted values are kept only when the tenant enables
   reversibility, encrypted per value under the org's data keys (T18-019).
4. Reveal is a separate permission on the call's data scope with a stated reason. Every read,
   reveal, export and replay is audited without sampling. AI components never hold reveal.
5. Content has its own retention classes; originals never outlive the redacted form.

## Consequences

- No raw prompt reaches PulsusDB when the processor or hook is used; inline content sent directly is
  reported as a conformance finding.
- Capture depends on the secrets (#385) and authorisation (#391, #393) designs; until they land the
  ceiling is `none`.
- One more retention domain and object-store prefix to operate.

## Alternatives considered

| Alternative | Why not |
|---|---|
| Inline content in spans, masked at read | Raw PII in the trace store; masking is bypassable by any direct reader |
| Redact only in the collector | Not every customer runs a collector; the server must enforce policy |
| Store originals always, encrypted | Keeps data the customer did not ask to keep; reversibility is opt-in |
