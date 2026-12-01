# ADR-0070: Stable top-k is selected in the BFF over the whole window

| | |
|---|---|
| **Status** | Proposed |
| **Amends** | [ADR-0021](0021-query-planning-is-server-side.md) §1, the closed list of planning rewrites (it gains the stable top-k unwrap); [T07](../technical/T07-scene-query-planner.md) T07-002 |
| **Source** | Owner decision of 2026-12-01 (#543): `topk` and `bottomk` in range queries select one set over the visible range; owner scope follow-up of 2026-12-01 (#549): the reducing kinds rank by their reducer |
| **See** | [04](../product/04-surfaces.md) SRF-079; [T07](../technical/T07-scene-query-planner.md) §4.15, T07-032; [T27](../technical/T27-time-series-style-axes-and-overlays.md) T27-015; [ADR-0038](0038-page-range-store-and-scope-lease.md), [ADR-0039](0039-data-crossfade-on-the-seam.md), [ADR-0048](0048-board-refresh-follow-glides-together.md) |

## Context

PromQL evaluates `topk` and `bottomk` at every step of a range query. A chart of `topk(10, X)` over
6 h draws many series as broken fragments, not ten continuous lines. The user means "the k series
highest over the visible range, in full". The query text must stay as the user wrote it (ADR-0021:
the browser sends inputs, the server plans), and the alert evaluator must keep PromQL's meaning.

Measured on the development PulsusDB (2026-12-01), with `X` = `sum by (namespace, pod)
(rate(container_cpu_usage_seconds_total[5m]))`: over 6 h at 60 s, the per-step `topk(10, X)` took
1.25 s and `X` alone 1.52 s (217 series, 2.7 MB); an `@ end()` subquery that ranks once took 2.6 to
3.5 s. Over 7 d at 600 s: 7.4 s and 4.7 s (577 series, 11 MB); the subquery failed with a 502 after
10.5 s.

## Decision

1. **The request asks for it.** A PromQL range request may carry `rank` (`mean`, `max`, `p95`,
   `last`). Absent, the text runs as written (PromQL's own, per step). Boards and Explore send it
   for a range chart whose text may hold a top-k, mean by default; the board spec stores a query's
   `rankBy` (v28), where `step` keeps the per-step behaviour. Alerts and backtests never send it.
   Follow-up (#549, 2026-12-01): a board panel that reduces each series to one value (bar chart,
   pie, bullet, gauge, bar gauge, a range stat or table) sends it too, from its own reducer (`last`,
   `mean` or `max`; any other reducer `last`) unless `rankBy` is set, so it shows exactly k items.
   It also sends `rank_finite`: the statistic then reads finite samples only (NaN and ±Inf
   skipped, a series with none ranks last), as its reducer does, so the k kept are the k with the
   highest values shown. Range charts and an explicit `rankBy` keep decision 3's statistics.
2. **The planner sends the inner expression.** `prom.Plan` reads a spine from the root of the text
   (parentheses, `sort`, `sort_desc`, unary minus, `+ - * /` with a number literal) down to a
   `topk` or `bottomk` with an integer `k` from 1 to 1000, and sends the exact bytes of its inner
   expression `X`. This is the one rewrite added to ADR-0021's closed list: composition around the
   text is never added, and no part of `X` is re-printed.
3. **The BFF selects and applies.** The route reads all of `X`, keeps the k best series per group by
   the statistic over the window (mean as `avg_over_time`, max, p95 as `quantile_over_time`, last),
   applies the outer operations locally with PromQL's semantics (its same-labelset error included),
   then streams JSON or DSF. A read of `X` that is cut is never ranked: the route sends the text as
   written instead, within the same timeout.
4. **The plan says what ran.** `planned.rank` reports the set kept (`applied`, `op`, `k`,
   `grouped`, `by`) or why the text ran per step (`k`, `shape`, `too_many`), and the panel shows it.

## Consequences

- One read of `X` costs about what the per-step query costs, and far less than a subquery at long
  ranges; the first byte comes after all of `X` is read, and memory holds at most k series per
  group.
- A fallback after a capped read pays both reads within one `timeout_ms`.
- The cache and the range store key on the rank: a ranked answer is never a per-step one, and a
  ranked run is not cut into the store's buckets (its set depends on the whole window).
- A chart-bound rule backtests per step, which can differ from the ranked chart it was made from.
- An auto vis that resolves to a bar chart shows the ranked set.
- A reducing panel's items are the k it ranks by the value it shows (#549); before, every series in
  the top k at any step survived the reduction (14 bars for a top 10 over 7 d).

## Alternatives considered

| Alternative | Why not |
|---|---|
| A subquery `topk(k, avg_over_time((X)[range:step] @ end()))` to pick the set, then `X` filtered to it | Two to three times the cost; failed outright at 7 d |
| A two-phase instant query for the set, then the range query | The same subquery cost |
| Ranking in the browser | Sends all of `X` (11 MB at 7 d) to the browser, against ADR-0021's server-side planning |
| Sending `X` with the outer arithmetic still around it | `X + 1` can collide upstream before the set is chosen; the wraps run on the kept set instead |
