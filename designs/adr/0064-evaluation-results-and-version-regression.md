# ADR-0064: Evaluation results use the semconv event shape; version regression is a sequential rank test

| | |
|---|---|
| **Status** | Proposed |
| **Amends** | [ADR-0012](0012-derived-state-in-postgres.md) decision 5: an operator MAY configure an OTLP sink for Dash-run evaluation results, as for the audit export |
| **Source** | AI observability design ([17a](../product/17a-ai-observability-quality-and-intelligence.md) §3) |
| **See** | [T32](../technical/T32-ai-observability-content-evaluation-and-rca.md) §4.3 |

## Context

Semantic conventions define `gen_ai.evaluation.result` (name, score value, label, explanation),
parented to the evaluated span. The incumbent stores judge results in a private record and has no
comparison between prompt or model versions. Comparing versions by eye on a mean chart invites
false alarms, and checking repeatedly as samples arrive inflates them further.

## Decision

1. Every evaluation result, ingested or Dash-run, has exactly the semconv fields plus trace and span
   ids and a producer, stored in Postgres (`genai_eval_results`). Ingested events stay in PulsusDB
   and are mirrored; Dash-run results are exportable as the semconv event through the API and an
   optional operator-chosen OTLP sink.
2. Regression between versions uses a one-sided Mann-Whitney U test on numeric scores (Fisher's
   exact test or a two-proportion z-test on labels), the mean difference with a bootstrap interval as
   the effect, checks at n = 100, 200, 400 and 800 with O'Brien-Fleming alpha spending, and
   Benjamini-Hochberg across evaluators and operations.
3. A regression is a change event on every chart of the operation and a 0/1 virtual series for
   alerting.

## Consequences

- Results are portable to and from any semconv-aware tool.
- False regressions stay ≤ 5 % by design and are tested (`prop:aio-regression-fpr`).
- Below 30 samples per side the verdict is "collecting", which users must wait for.

## Alternatives considered

| Alternative | Why not |
|---|---|
| A private result format | Not portable; the incumbent's gap |
| Welch t-test, checked continuously | Scores are bounded and skewed; continuous peeking inflates false alarms |
| Bayesian A/B with a fixed prior | Harder to explain and calibrate per evaluator; may be added later as a view |
