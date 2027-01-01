# Alert query source

The alert query source (`internal/alerting/pdbsource`) answers the
[evaluator](alert-evaluator.md) for each rule tick. It plans the rule's condition query with the
same planners the board panels use, then sends it to PulsusDB as an instant query at the tick.
Every `serve` process builds it on the gateway's PulsusDB client, so there is one set of
per-binding lanes per process. Rule ticks run in their own **alerting lane**, so they never wait
behind board queries.

The source only reads. It calls the instant query routes, the range query routes for SLO burn rules
([below](#slo-burn-rules)) and, when a plan needs metric types, the metadata route; the
[prober](#the-prober) calls the runtimeinfo route. It never calls a PulsusDB write path.

Design: [T16](../../designs/technical/T16-alert-evaluator.md) §4.2, T16-003, T16-008, T16-010,
T16-023 and T16-034; [T07](../../designs/technical/T07-scene-query-planner.md) §4.8, §4.14 and
T07-031; [T06](../../designs/technical/T06-bff-architecture.md) §4.10;
[ADR-0073](../../designs/adr/0073-leader-elected-alert-evaluation.md) §3;
[ADR-0021](../../designs/adr/0021-query-planning-is-server-side.md);
[ADR-0069](../../designs/adr/0069-alert-rules-own-their-queries-and-links.md); ALR-004, ALR-087,
ALR-088 and ALR-098 in [07](../../designs/product/07-alerting.md); the SLO burn buffer is #684
(T16 §4.1, T16-041, ALR-001, ALR-011); the health window and the prober are #593
([ADR-0073](../../designs/adr/0073-leader-elected-alert-evaluation.md) §8, T16 §4.2, T16-010,
ENT-029).

## What a tick sends

The source plans the query that the rule's `condition.ref` names:

| Step | Rule |
|---|---|
| Text | A `promql` or `logql` ref is sent as written. An `expression` ref is expanded first, as the client expands it (T07 §4.14 v1): each ref token becomes `(` + that query's text + newline + `)`. `C = A / B` sends `(<A>\n) / (<B>\n)` |
| Language | The rule's data language, which is the language of its first data query |
| Step | `planStepMs` of the ref when set, else the rule's `interval` (T16-010). A rule made from a panel stores the panel's step, so the rule sends the panel's text byte for byte |
| Data interval | `scrapeMs` of the ref when set (#888), else 15 s: the `S` of the rate window `max(step + S, 4 × S)`, as the panel routes' [`scrape_ms`](pulsusdb.md#the-data-interval-and-the-least-step-888). An `expression` ref without one takes the largest of the queries it names, through expressions too: with 1 min on A alone, `B = A * 100` rates over at least 4 min. `dataInterval` decides it for the tick, the preview and the backtest |
| Rate (PromQL) | `rate` absent or `auto` rates a bare counter as a panel does. `off` does not. Any other value is refused (`rule.rate.invalid`) |
| Variables | Described in [Variables, fan-out and All](#variables-fan-out-and-all) |
| Filters | Each `filters` entry is added to every selector as an equality matcher, as on the panels |
| Metric types | Read only when the plan depends on them, through the source's own per-binding cache (60 s). The read runs in the alerting lane. If it fails, the tick fails (`ErrTypesUnavailable`): a rule is never planned without them |
| Checks | The panels' refusals apply: a reserved selector (`query.reserved`), `$__range` and its variants (`query.no_window`, because a rule's instant query carries no window, unlike a panel's), the size limits, and a variable value that cannot be written where it is referenced (`variable.unrepresentable`) |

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
| empty vector | no series: [missing data](alert-core.md#missing-data) |
| scalar | one series without labels |
| matrix, string, log streams | error `ErrResultType` |
| truncated (by PulsusDB or the client's points cut) | error `ErrTruncated`: missing instances would otherwise read as gone |
| native-histogram samples skipped in any series | error `ErrHistogramUnsupported` (`query.histogramUnsupported`): never an empty or partial answer |
| two elements with the same label set | error `ErrDuplicateSeries` |

An error is a rule-level error. It becomes the Error state from the second one in a row, under
policy `alert` ([evaluator core](alert-core.md)).

## SLO burn rules

An SLO burn rule (#684) plans its ratio ref exactly as above, but reads it as a **range** on the
rule's tick grid (step = `interval`) and scores each series in the core
([`BurnScores`](alert-core.md#burn-windows-t16-041)). Each rule has a buffer: per series its
labels and a ring of L values, L the longest window in ticks. A buffer belongs to its key:

| Key part | Why |
|---|---|
| binding id, and a keyhash of the binding row as read (URL, database, scope org, credentials reference, kind, sequence) | a rebound or re-pointed binding never answers from the old data |
| `DataScope.Fingerprint()`: `full`, `none` (an unset scope, or one of no clauses) or the canonical clauses | a narrower scope never reads the wider one's samples (T16-023) |
| rule version, the planned text, the step | an edit reads cold |

Each tick (`evalBurn`), with Lb = max(2, ⌈5 min ÷ step⌉):

| Case | Read | Buffer after |
|---|---|---|
| request context refused (a binding of another organisation), or a scope of `none` | none | dropped; the tick fails as any rule's does (`PlanError`, or the client's `scope_denied`) |
| no buffer, a key change, a reconcile point passed (every 15 min at xxh3(rule id) mod 15 min), the buffer ending more than L ticks ago, or off the grid | range [t − (L−1)·step, t] (cold) | replaced, the old one dropped first on a key change |
| the buffer ends within the last L ticks | range [max(start, end − (Lb−1)·step), t] | written into the rings: the re-read ticks are overwritten, NaN where the read has no point |
| the buffer ends at t (a rerun) | none | unchanged |
| t before the buffer's end (a catch-up tick) | the cold range | not installed |
| the read fails | — | unchanged; the next tick reads the gap |
| an older read finishing after a newer one installed | — | not installed; it answers from the read and what the rings still hold |

The answer is one series per series with a finite value at t, `Value` its score at t (the history
`value` and `$value`; `threshold` stays null). A series whose newest finite value has left the
window is dropped from the buffer.

**Reservation, slots and caps.** With S = `alerting.evaluator.burn_max_series`, Se = min(S,
⌊1 000 000 ÷ L⌋), k the ticks read, n = min(Se × k, 10⁶) and h the series held, a read reserves
before any byte is read:

```
reserve = Se × 5 632 + n × 48 + (Se − h) × (L × 8 + 5 632) [incremental only] + 1 MiB
          + L × 32 + Se × 64                   (scoring: window copy, scores, prefix sums; answers)
rerun   = L × 32 + h × 64                      (a tick's rerun scores the held series)
slot    = reserve ≤ 24 MiB ? small (4 per process) : large (2 per process)
body    = n × 64 + Se × 25 KiB + 64 KiB       (the request's MaxBodyBytes)
```

5 632 B per series is 4 KiB of labels, 32 label headers of 32 B and 512 B of series, ring, map and
decode headers; 48 B per sample is 16 decoded, 8 on the grid and 24 of scratch; 64 B per pair is
the longest pair `[253402300799.999,"-1.2345678901234567e-308"],` (48 B) rounded up; 25 KiB per series
is 6 × 4 KiB of `\u`-escaped labels and framing. Label and ring allocations draw from the
reservation, which stays counted until the answer is scored and the decoded data dropped; then it
is released and the installed buffer is counted at its held size (series × (5 632 + 8 × L)). A
failure releases it. Every answer, a rerun's and a catch-up's included, takes a slot and reserves
its scoring first. The slot is taken first, waiting within the tick's deadline; then the
reservation: when it does not fit `alerting.evaluator.burn_buffer_bytes`, other rules' buffers are
evicted, least recently used first, once; still short, nothing is sent (`ErrBurnBudget`, kind
`burn_budget`, the buffer kept). The decoder checks the caps as it reads
(`pulsusdb.DecodeLimits`), before it allocates past them: any string or number token over 4 KiB
(an upstream warning that long included), the 33rd label or the 4 097th byte of a series' label
names and values, and the series past Se. Decoding stops there, at more than n samples, or at a
body past its cap (`pulsusdb.IsBodyCap`), and a
LogQL range sent with `result` before `resultType` is refused rather than buffered (whenever
`MaxBodyBytes` is set, even when `DataBody` is the lower limit): `ErrBurnTooLarge` (kind
`burn_too_large`), the buffer dropped. Buffers unused for an hour are dropped, swept at most once
a minute.

**Concurrency.** A mutex guards the map and the budget; reads and scoring run unlocked. A tick first
looks at the buffer only to size its reservation and pick its slot, and holds nothing while it waits
for the slot. With the slot and the reservation taken it looks the buffer up again, revalidates it
(the same key and install epoch, the same kind of read, and a reservation and slot that still
cover it; otherwise it releases both and starts over, twice at most, then `ErrBurnBudget`) and
pins it for the answer; a cold read pins the buffer it installs. At install the buffer's held bytes
move from the read's reservation to the buffer's own charge, under the budget lock, and the
reservation later releases only what is left. Eviction and the idle sweep skip pinned buffers. A
buffer dropped while pinned (a key change, a cold replacement, a refusal) leaves the map at once
but keeps its charge until its last user unpins it; only that unpin, or the eviction of an unpinned
buffer, releases it. Memory an answer still reads is never outside the budget. An install
happens only when the key is unchanged and the installed end is older.

| Metric | Meaning |
|---|---|
| `dash_alerting_burn_buffer_bytes` | gauge: held plus reserved bytes |
| `dash_alerting_burn_refused_total{reason}` | `rule_cap` (`ErrBurnTooLarge`) or `budget` (`ErrBurnBudget`) |
| `dash_alerting_burn_evicted_total` | buffers evicted to fit another read |

**Lateness.** A sample written within Lb ticks of its time is read by the next tick's re-read; a
later one is missed until the rule's next reconcile point (at most 15 minutes). The backtest reads
the data as it is when it runs, so a late sample can make it differ from what the evaluator saw.

## Errors

| Error | When | Effect |
|---|---|---|
| `*PlanError{Ref, Key, Message}` | the plan is refused: a planner key (`variable.unrepresentable`, `query.no_window`, `rule.fanout.partialUse`, …), `queries.expression.*`, `rule.rate.invalid`, `query.reserved`, `rule.binding.org` | no request is sent; the same error at every tick until a new version |
| `*QueryError{Ref, At, Err}` | a query failed; `At` is the tick or `t − over` (the main query's error wins); `Err` is a `*pulsusdb.Error` (`unavailable`, `timeout`, `query_invalid`, …), a context error, one of the sentinels above, or a burn refusal (`ErrBurnTooLarge`, `ErrBurnBudget`) | rule-level error for that tick |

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
per second. That is about 19 times the 33 per second of T16 §7's 2,000 rules per minute (and
about 1.9 times 20 000). A shortfall shows as late ticks, not as errors
([evaluator](alert-evaluator.md#ticks)).

## Health window

`Health` (`health.go`) is this process's PulsusDB reachability, which the
[leader's yield](alerting-leader.md#pulsusdb-partition-yield) reads. An **answer** is HTTP
response headers of any status: a 401, a 503 or a body that then fails all count. A sent call that
got no headers (a transport error, a deadline before headers) is a **no response**. A call that was
never sent (a plan refusal, the scope, a misconfigured binding, a slot wait) or was cancelled says
nothing. `Classify(err)` maps a call's error to `OutcomeReached`, `OutcomeNoResponse` or
`OutcomeNone` from the client's `Error.Sent` and `Error.GotHeaders`
([PulsusDB client](pulsusdb.md#call-facts-and-the-header-hook)).

| Event | Effect |
|---|---|
| headers arrive (`Reached`, the client's header hook, at receipt) | the no-response streak ends; the generation moves |
| a call ends with no response (`Record(OutcomeNoResponse)`) | the streak starts if it had not; the last no response is now |
| a call ends otherwise | nothing (its headers were counted at receipt) |

It is **partitioned** when the streak is at least 60 s old and the last no response is within 60 s:
no answer for 60 s with at least one call in that time. `Still(gen)` re-checks it under the same
lock with the generation unchanged, so headers received after `Partitioned` returned refuse a yield.

`Source.Eval` puts the header hook in the tick's context, so every call of a tick (the main query,
the change condition's `t − over` query, the burn reads, the metric types) counts at header
receipt, even if the tick is then cancelled; the queries and the burn reads record their outcome at
their end. In serve the window is 60 s on the wall clock; a test source has none.

## The prober

`Prober` (`probe.go`) runs on every candidate for the process lifetime, leading or not. Its set is
`eval.(*Evaluator).Bindings()`: every binding of kind `pulsusdb` of every organisation with at
least one rule in the last cache refresh (organisations with only a heartbeat contact point are
left out), read again every second.

| Part | Rule |
|---|---|
| Slots | each binding has its own slot, started when it joins the set (all at start) and cancelled when it leaves: probes at start + phase + k·15 s, the phase drawn once in [0, 15 s), so the first probe is within 15 s and no gap is longer |
| Call | `RuntimeInfo` in the binding's organisation (local actor and principal, full tenant scope), priority `PriorityAlertingProbe`, request id `alert/probe/<slug>`, timeout 5 s. It takes the binding's reserved probe slot in the alerting lane, so saturated rule slots never delay it and probes never take a rule slot |
| No queue | one probe per binding in flight: the timeout is below the interval, and a slot that passed while its probe ran is skipped |
| Answer | the header hook records the answer in the health window and advances `okAtMs`; nothing else advances it |
| End | the outcome is recorded in the health window |

`Stats()` is the heartbeat's `pulsusdb` object ([members](alerting-leader.md#members)):
`okAtMs`, the latest probe header instant, and `failingSinceMs`, the streak's start, both shifted
into Postgres time by the lease clock's offset taken at the call; nil when both are unset.

**Scale bound.** One process supports **1,500 bindings** (100 probes per second). Above it the
probes still run, one per binding, and the process logs `alerting_probe_over_capacity` once per
crossing and sets `dash_alerting_probe_over_capacity` to 1 (0 again at or below the bound).
Sharding the probe set is a later M-UI4 step.

## Logs

| `msg` | Level | Fields |
|---|---|---|
| `alerting_rule_plan_refused` | warn | `rule`, `version`, `ref`, `key`; once per rule version |
| `alerting_query_failed` | warn | `rule`, `ref`, `kind`, `status`, `query_id_hash`; at most once per rule every 5 min |
| `alerting_query_recovered` | info | `rule`; the first answer after a failure was logged |
| `alerting_probe_failed` | warn | `tenant` (the binding's slug), `kind`; the first probe of a binding without an answer, once per streak |
| `alerting_probe_recovered` | info | `tenant`; the first answer after `alerting_probe_failed` |
| `alerting_probe_over_capacity` | warn | `bindings`, `bound`; the set grew past 1,500 bindings, once per crossing |
| `pulsusdb` | debug/warn | the client's record of every call, with `class=alerting` and `request_id=alert/<uid>/<tick ms>`, or `class=alerting_probe` and `request_id=alert/probe/<slug>` ([PulsusDB client logs](pulsusdb.md#logs)) |

No record carries a query text, a variable value or an upstream message. A cancel by the evaluator
is not logged.

## Configuration

| Key | Default | Rule |
|---|---|---|
| `pulsusdb.alerting_concurrency` | `32` | 1 to 1024 (`must be between 1 and 1024`); env `PULSUS_DASH_PULSUSDB_ALERTING_CONCURRENCY`; the alerting lane's slots per tenant binding |
| `alerting.evaluator.query_timeout` | `30s` | the tick's deadline with the interval and 30 s ([evaluator](alert-evaluator.md#queries-and-the-deadline)) |
| `alerting.evaluator.burn_buffer_bytes` | `536870912` (512 MiB) | 64 MiB to 8 GiB (`must be between 64 MiB and 8 GiB`); the burn buffers' and reads' budget per process |
| `alerting.evaluator.burn_max_series` | `1000` | 1 to 10 000 (`must be between 1 and 10000`); S, the most series of one burn rule |

## Limits

- `threshold`, `absence` and `sloBurn` rules on PromQL or LogQL are evaluated. TraceQL and
  virtual-source rules are not; anomaly conditions are #525.
- A burn ratio is the unweighted mean of per-tick ratios; a sample later than 5 minutes waits for
  the next reconcile point.
- The fan-out label is not yet checked against the answer's labels (`rule.fanout.labelDropped`,
  #525).
- Native histograms are refused, not evaluated.
- The step of a rule without `planStepMs` is its interval, so a rule made by hand may plan a
  different window than a panel showing the same text.
- A partition is judged per process, not per binding: a leader that reaches one PulsusDB cluster
  but not another does not yield.
- Probing beyond 1,500 bindings per process is not supported (the gauge and the log above).

## Code and tests

| Path | Role |
|---|---|
| `internal/alerting/pdbsource` | `Source` (`Eval`, `Plan`), the plan (§4.1), the result mapping, the logs; `burn.go` (the burn buffer, budget, slots and install) and `burnread.go` (the range read and its decoding caps); `health.go` (`Classify`, `Health`) and `probe.go` (`Prober`) |
| `internal/alertlinks/expand.go` | `Expand`, sharing `ReferencedRefs`' scanner |
| `internal/pulsusdb/prom`, `internal/pulsusdb/logs` | `Inputs.RegexVars` (the fan-out rewrite and `rule.fanout.partialUse`), `VarUses`; `logs.KindInstant` |
| `internal/pulsusdb` | `LogQuery`; the lanes and retry budgets per class; `Completeness.SkippedHistograms`; `RangeQuery.MaxBodyBytes` and `.Decode`, `LogRangeQuery.MaxBodyBytes` and `.Decode` (`DecodeLimits`), `IsBodyCap` |
| `internal/core` | `DataScope.Fingerprint` |
| `cmd/pulsus-dash` (`serve.go`) | builds the source on the gateway's client with the health window, and the prober on the evaluator's binding set and the lease clock; `runEnv.QuerySource` replaces both in tests |

- Unit: `unit:plan-parity` (`TestRulePlanParity`, `TestRuleVarsParity`: the rule plans the panel
  route's text byte for byte), `TestRulePlansAsPanel` (the same with a data interval, in the tick, the preview
  and the backtest), `TestDataInterval`, `TestPlanInputs`, `TestRegexVars`, `TestVarUses`,
  `unit:rule-spec-links` (`TestVarAllSpec`, `TestFanOutPartialUse`, Go and TS over
  `wire/fixtures/alert-rule-spec/`), `TestExpandFixture`, `TestTypesUnavailable`,
  `TestResultMapping`, `TestHistogramSamples`, `TestChangePast`, `TestRequestCtx`,
  `TestEvalHonoursCancel`, `TestEvalHonoursDeadline`, `TestTickSentFirst`, `TestAlertingLane`, `TestRetryBudgetPerClass`,
  `TestLogQuery`; the health window's `TestClassify`, `TestHealth503ThenTransport`,
  `TestHeadersThenCancel`, `TestHealthWindow`, `TestSourceRecordsHealth`; the prober's
  `TestProberCoversEveryBinding` (in a synctest bubble too), `TestProberScale` (1,500 bindings, every phase 0, all but one
  silent, in a synctest bubble: the reachable one keeps its grid, all 1,500 run at once), `TestProberOverCapacity`,
  `TestProbeSlotUnderSaturatedLane`, `TestProberOkAt`, `TestProbeHeadersThenBodyFails`,
  `TestProberOkAtAnswers`, `TestProberStats`; `TestEvaluatorBindings` (`internal/alerting/eval`); the burn source's `TestBurnBuffer`, `TestBurnScopeChange`, `TestBurnLateSample`,
  `TestBurnHighCardinality`, `TestBurnLabelHeavy`, `TestBurnIncrementalNewSeries`,
  `TestBurnFullCapBody`, `TestBurnBudget`, `TestBurnPressure`, `TestBurnGapRecovery`,
  `TestBurnConcurrent` and `TestBurnAnswer` (`burn_test.go`); `TestBurnDecodeCaps` (a 16 MiB string, 33 labels, 4 097 label bytes: each refused with a bounded allocation), `TestBurnReservationHeld`, `TestBurnBudgetConcurrent` and `TestBurnEvictionPinned` (an answer's pinned buffer survives eviction; a slot waiter whose buffer is evicted reads afresh; the count stays within the budget and no dropped buffer stays counted) and `TestBurnOrphanCharged` (a buffer installed by a cold read, pinned by a rerun and dropped by a new version stays counted until the rerun unpins it) (`burn_mem_test.go`); `TestBodyCapRefusesCaptureAboveDataBody` and `TestDecodeLimitsZeroUnchanged` (`internal/pulsusdb`); and `TestBurnLimitsConfig`.
- Itests (`make itest`, PostgreSQL 15 and 16) over the corpus `wire/fixtures/alert-query/corpus.json`:
  `itest:rule-query-exec` (`TestRuleQueryPromRatio`, `TestRuleQueryLogQL`, `TestRuleQuery503Twice`,
  `TestRuleFanOutEquality`, `TestRuleFanOutAllNewValue`, `TestRuleLiteralAll`,
  `TestRuleQueryEmpty`), `TestPanelRuleEqualsQueryRule` (ALR-088) and `itest:alerting-no-ingest`
  (`TestAlertingNoIngest`: a proxy refuses every path but the query, range query, metadata and
  runtimeinfo ones, and no write is attempted), and `itest:alerting-slo-burn`
  (`TestBurnLiveMatchesBacktest`: the evaluator over `wire/fixtures/alert-burn/live.json` makes the
  file's transitions, which the TS backtest of the same file also makes).
