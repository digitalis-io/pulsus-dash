# Alert query source

The alert query source (`internal/alerting/pdbsource`) answers the
[evaluator](alert-evaluator.md) for each rule tick. It plans the rule's condition query with the
same planners the board panels use, then sends it to PulsusDB as an instant query at the tick.
Every `serve` process builds it on the gateway's PulsusDB client, so there is one set of
per-binding lanes per process. Rule ticks run in their own **alerting lane**, so they never wait
behind board queries.

The source only reads. It calls the instant query routes and, when a plan needs metric types, the
metadata route. It never calls a PulsusDB write path.

Design: [T16](../../designs/technical/T16-alert-evaluator.md) §4.2, T16-003, T16-008, T16-010,
T16-023 and T16-034; [T07](../../designs/technical/T07-scene-query-planner.md) §4.8, §4.14 and
T07-031; [T06](../../designs/technical/T06-bff-architecture.md) §4.10;
[ADR-0073](../../designs/adr/0073-leader-elected-alert-evaluation.md) §3;
[ADR-0021](../../designs/adr/0021-query-planning-is-server-side.md);
[ADR-0069](../../designs/adr/0069-alert-rules-own-their-queries-and-links.md); ALR-004, ALR-087,
ALR-088 and ALR-098 in [07](../../designs/product/07-alerting.md).

## What a tick sends

The source plans the query that the rule's `condition.ref` names:

| Step | Rule |
|---|---|
| Text | A `promql` or `logql` ref is sent as written. An `expression` ref is expanded first, as the client expands it (T07 §4.14 v1): each ref token becomes `(` + that query's text + newline + `)`. `C = A / B` sends `(<A>\n) / (<B>\n)` |
| Language | The rule's data language, which is the language of its first data query |
| Step | `planStepMs` of the ref when set, else the rule's `interval` (T16-010). A rule made from a panel stores the panel's step, so the rule sends the panel's text byte for byte |
| Rate (PromQL) | `rate` absent or `auto` rates a bare counter as a panel does. `off` does not. Any other value is refused (`rule.rate.invalid`) |
| Variables | Described in [Variables, fan-out and All](#variables-fan-out-and-all) |
| Filters | Each `filters` entry is added to every selector as an equality matcher, as on the panels |
| Metric types | Read only when the plan depends on them, through the source's own per-binding cache (60 s). The read runs in the alerting lane. If it fails, the tick fails (`ErrTypesUnavailable`): a rule is never planned without them |
| Checks | The panels' refusals apply: a reserved selector (`query.reserved`), `$__range` and its variants (`query.no_window`, because an instant query has no window), the size limits, and a variable value that cannot be written where it is referenced (`variable.unrepresentable`) |

PromQL goes to `POST /api/v1/query` with `query` and `time`. LogQL goes to
`GET /api/logs/v1/query` with `query`, `time` in nanoseconds, `limit=1000` and
`direction=backward`. Both send the deadline-derived `timeout` parameter
([PulsusDB client](pulsusdb.md#upstream-requests)).

A `change` condition also queries `t − over`, at the same time as the main query. A series' `Past`
is its value there, matched by label set. A series that has no past value gets `nil`, and the
change condition does not hold for it.

Each request runs under the rule's organisation and its tenant binding. It uses the local actor
and principal (D12) and the owner's data scope (the full tenant until T10). It has the alerting
priority and the request id `alert/<uid>/<tick ms>`. If the binding belongs to another
organisation, the rule is refused (`rule.binding.org`). A scope other than the full tenant is
refused before any request (`scope_denied`, fail closed).

## Variables, fan-out and All

A rule stores its board's variable selection the way the board sends it (T16 §5.3):

| Spec | Sent as |
|---|---|
| `vars.service: ["a", "b"]` | the literal values `{values: ["a", "b"]}`. `$__all` in a list is a literal value too |
| `vars.service: []` with `varAll.service: "prod-.+"` | All, `{all: "prod-.+"}`: the regex the board's All sends (the variable's `allValue`, else `.*`) |
| `fanOut: {variable, label, values: ["a", "b", "c"]}` | those literal values in place of the variable's |
| `fanOut: {…, values: [], allValue: "prod-.+"}` | All, with that regex (the board variable's `allValue`, else `.+`) |

A bound variable is written exactly as on a panel. Several values or All need a regex matcher,
`l=~"$v"`. Those values in `l="$v"` are refused as on the panel route.

The fan-out variable is different (T16-034). It must be the **whole value** of a positive selector
matcher, `l="$v"` or `l=~"$v"` (also `${v}`), in a PromQL selector or a LogQL stream selector.
Then:

- `{service="$service"}` over `[a, b, c]` is sent as `{service=~"(?-i:(?:a|b|c))"}`. This is the
  group a panel sends for `=~"$service"`, so one query answers every value.
- Over All it is sent as `{service=~"prod-.+"}`, every tick. A label value that appears later
  matches as soon as the regex matches it.
- With one value, `=` is kept.

Any other use of the fan-out variable is refused with `rule.fanout.partialUse`, both when the rule
is saved (the [rule validator](alert-rules-api.md), Go and TS) and again when it is planned. This
covers surrounding text (`"prod.$service"`), `!=` and `!~`, line filters, label-filter stages,
function arguments and the top level. Evaluation reads only the spec, never the board.

## Results

| PulsusDB answer | Answer to the evaluator |
|---|---|
| vector of n ≥ 1 | one series per element, labels sorted (`__name__` kept), the value as given (NaN and ±Inf kept); series sorted by label set |
| empty vector | no series: NoData per the rule's policy |
| scalar | one series without labels |
| matrix, string, log streams | error `ErrResultType` |
| truncated (by PulsusDB or the client's points cut) | error `ErrTruncated`: missing instances would otherwise read as gone |
| native-histogram samples skipped in any series | error `ErrHistogramUnsupported` (`query.histogramUnsupported`): never an empty or partial answer |
| two elements with the same label set | error `ErrDuplicateSeries` |

An error is a rule-level error. It becomes the Error state from the second one in a row, under
policy `alert` ([evaluator core](alert-core.md)).

## Errors

| Error | When | Effect |
|---|---|---|
| `*PlanError{Ref, Key, Message}` | the plan is refused: a planner key (`variable.unrepresentable`, `query.no_window`, `rule.fanout.partialUse`, …), `queries.expression.*`, `rule.rate.invalid`, `query.reserved`, `rule.binding.org` | no request is sent; the same error at every tick until a new version |
| `*QueryError{Ref, At, Err}` | a query failed; `At` is the tick or `t − over` (the main query's error wins); `Err` is a `*pulsusdb.Error` (`unavailable`, `timeout`, `query_invalid`, …), a context error or one of the sentinels above | rule-level error for that tick |

Every wait takes the tick's context: the slot, each attempt, each retry sleep and the metric-types
read. So `Eval` returns promptly when the evaluator cancels (`context.Canceled`) or the deadline
passes (`timeout`), and it is never abandoned
([query deadline](alert-evaluator.md#queries-and-the-deadline)).

## The alerting lane

| | Interactive (boards, Explore, the panels' metric types) | Alerting (rule ticks, the source's metric types) |
|---|---|---|
| Slots per binding | `pulsusdb.tenant_concurrency` (16) | `pulsusdb.alerting_concurrency` (32), a separate channel |
| Waiting for a slot | 50 ms, then 429 `budget_exhausted` | until the tick's context ends (never shed), then `timeout` |
| Retry budget (10 % of the last 10 s) | per cluster and class | its own: board retries never use it up |
| Connections | its own transport, at most 64 per host | its own transport, no per-host cap (the lanes bound it) |

With every interactive slot held by hung board queries, a tick is still sent at once. Any priority
other than alerting is served as interactive.

**Sizing.** The slots needed are roughly the queries per second times the median query latency.
Count each change rule twice, because it sends two queries: `(rules + change rules per minute) ÷ 60
× p50 in seconds`. Keep about twice that. At the default of 32, a 50 ms median serves 640 queries
per second. That is about 1.9 times the 333 per second of 20 000 rules per minute. A shortfall
shows as late ticks, not as errors ([evaluator](alert-evaluator.md#ticks)).

## Logs

| `msg` | Level | Fields |
|---|---|---|
| `alerting_rule_plan_refused` | warn | `rule`, `version`, `ref`, `key`; once per rule version |
| `alerting_query_failed` | warn | `rule`, `ref`, `kind`, `status`, `query_id_hash`; at most once per rule every 5 min |
| `alerting_query_recovered` | info | `rule`; the first answer after a failure was logged |
| `pulsusdb` | debug/warn | the client's record of every call, with `class=alerting` and `request_id=alert/<uid>/<tick ms>` ([PulsusDB client logs](pulsusdb.md#logs)) |

No record carries a query text, a variable value or an upstream message. A cancel by the evaluator
is not logged.

## Configuration

| Key | Default | Rule |
|---|---|---|
| `pulsusdb.alerting_concurrency` | `32` | 1 to 1024 (`must be between 1 and 1024`); env `PULSUS_DASH_PULSUSDB_ALERTING_CONCURRENCY`; the alerting lane's slots per tenant binding |
| `alerting.evaluator.query_timeout` | `30s` | the tick's deadline with the interval and 30 s ([evaluator](alert-evaluator.md#queries-and-the-deadline)) |

## Limits

- Only `threshold` and `absence` rules on PromQL or LogQL are evaluated. TraceQL and
  virtual-source rules are not; anomaly and SLO conditions are #525.
- The fan-out label is not yet checked against the answer's labels (`rule.fanout.labelDropped`,
  #525).
- Native histograms are refused, not evaluated.
- The step of a rule without `planStepMs` is its interval, so a rule made by hand may plan a
  different window than a panel showing the same text.
- The yield of a leader cut off from PulsusDB is #593.

## Code and tests

| Path | Role |
|---|---|
| `internal/alerting/pdbsource` | `Source` (`Eval`, `Plan`), the plan (§4.1), the result mapping, the logs |
| `internal/alertlinks/expand.go` | `Expand`, sharing `ReferencedRefs`' scanner |
| `internal/pulsusdb/prom`, `internal/pulsusdb/logs` | `Inputs.RegexVars` (the fan-out rewrite and `rule.fanout.partialUse`), `VarUses`; `logs.KindInstant` |
| `internal/pulsusdb` | `LogQuery`; the lanes and retry budgets per class; `Completeness.SkippedHistograms` |
| `cmd/pulsus-dash` (`serve.go`) | builds the source on the gateway's client; `runEnv.QuerySource` replaces it in tests |

- Unit: `unit:plan-parity` (`TestRulePlanParity`, `TestRuleVarsParity`: the rule plans the panel
  route's text byte for byte), `TestPlanInputs`, `TestRegexVars`, `TestVarUses`,
  `unit:rule-spec-links` (`TestVarAllSpec`, `TestFanOutPartialUse`, Go and TS over
  `wire/fixtures/alert-rule-spec/`), `TestExpandFixture`, `TestTypesUnavailable`,
  `TestResultMapping`, `TestHistogramSamples`, `TestChangePast`, `TestRequestCtx`,
  `TestEvalHonoursCancel`, `TestEvalHonoursDeadline`, `TestTickSentFirst`, `TestAlertingLane`, `TestRetryBudgetPerClass`,
  `TestLogQuery`.
- Itests (`make itest`, PostgreSQL 15 and 16) over the corpus `wire/fixtures/alert-query/corpus.json`:
  `itest:rule-query-exec` (`TestRuleQueryPromRatio`, `TestRuleQueryLogQL`, `TestRuleQuery503Twice`,
  `TestRuleFanOutEquality`, `TestRuleFanOutAllNewValue`, `TestRuleLiteralAll`,
  `TestRuleQueryEmpty`), `TestPanelRuleEqualsQueryRule` (ALR-088) and `itest:alerting-no-ingest`
  (`TestAlertingNoIngest`: a proxy refuses every path but the query, metadata and runtimeinfo
  ones, and no write is attempted).
