# ADR-0063: GenAI cost comes from a versioned price catalogue and a minute ledger in Postgres

| | |
|---|---|
| **Status** | Proposed |
| **Amends** | none; applies [ADR-0012](0012-derived-state-in-postgres.md) |
| **Source** | AI observability design ([17](../product/17-ai-observability.md) §5.3) |
| **See** | [T31](../technical/T31-ai-observability-ingest-model-and-cost.md) §4.5, §6 |

## Context

The incumbent estimates cost from a hand-edited price file with input and output prices per
million tokens. It has no cache, reasoning, batch or tier prices, no currency, no versions, and no
attribution, budgets or forecasts. Prices change often, and finance needs history that does not
move when a price changes.

## Decision

1. Prices live in an immutable, versioned catalogue in Postgres: entries per model, service tier and
   token class (input, output, cache read, cache write, reasoning, per modality, batch, per call),
   each with a currency and an effective-from time.
2. Cost is never stamped on spans. A worker job reads closed minutes from PulsusDB and writes a
   **minute ledger** (calls, attempts, tokens by class, cost, price version) keyed by model, tier,
   operation and a hashed tuple of up to six cost dimensions; hourly rollups serve long ranges.
3. Past cost changes only by an explicit, audited re-price of a window.
4. The ledger is served as virtual series (`pulsus_genai_cost`, `_tokens`, `_calls`), so budgets
   are managed alert rules with multi-window burn rates, and forecasts and reconciliation read it.

## Consequences

- Budgets, burn-rate alerts and 30-day forecasts work like any alert or chart.
- Postgres grows with dimension cardinality; a per-hour cap folds the tail into `__other__` so sums
  stay exact.
- Unpriced models show as unpriced, not free.

## Alternatives considered

| Alternative | Why not |
|---|---|
| Stamp `cost` on spans at ingest | Rewrites telemetry on every price change; needs Dash in the ingest path |
| Compute cost only at query time | No budgets, forecasts or burn alerts; long ranges would scan spans |
| A static price file | No versions, tiers, cache classes or currency |
