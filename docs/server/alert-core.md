# Alert evaluator core

`server/internal/alertcore` is the alert instance state machine: one pure function, `Step`, that
takes an instance's previous state, one tick's input and the rule's evaluation settings, and
returns the next state and the transition records to persist. The live evaluator calls it; the
backtest runs its TS twin (`client/src/alerts/core/`, #578), which implements the same rules. Both
run the committed transition corpus, a random corpus Go writes, the reference capture and a set of
invalid fixtures, so a backtest shows exactly what the live evaluator would have done.

This page covers the core, its TS twin, the corpora and the reference capture. The
[evaluator loop](alert-evaluator.md) (#569) runs `Step` on the alerting leader and stores
instances and transitions; notification is the [delivery engine](alert-delivery.md) (#572) and the
dispatcher (#601); the backtest that runs the TS twin is described in the
[rules API](alert-rules-api.md#backtest) and the [client](../client/alerts.md#backtest). The
[alerting overview](alerting.md) lists every alerting page.

**A change to the core edits Go, TS and the corpus together**: the Go and TS `Step` must stay
branch for branch alike, a rule change needs a corpus case, and the random corpus is regenerated
(below) so both sides are held to it.

Design: T16-001 (Go and TS halves), T16-002, T16-003, T16-004, T16-005 and T16-041 (burn
windows) in [T16](../../designs/technical/T16-alert-evaluator.md) §4.4 and §4.1; ALR-006, ALR-007 (state and policy
part), ALR-008 (flag and damping part) and ALR-009 (the severity mapping) in
[07](../../designs/product/07-alerting.md); the idempotency key inputs of
[ADR-0073](../../designs/adr/0073-leader-elected-alert-evaluation.md) §4; links are not
evaluation input ([ADR-0069](../../designs/adr/0069-alert-rules-own-their-queries-and-links.md)
§6, T16-030).

## Scope and purity

The package does no I/O, reads no clock, starts no goroutine and has no package state. Time enters
only as `TickInput.T`, the scheduled tick time in unix ms (T16-037). `Step` never mutates its
input (a new flap is written to a new array), so it is safe from any goroutine. All times in
`InstanceState` are unix ms, and 0 means unset.

The caller owns:

- the instance identity and label set, and emits `noSeries` for a known instance that is missing
  from a result;
- the tick grid and missed ticks (T16-037);
- persisting the state and the records in the fenced transaction (T16-006, T16-007), with the
  outbox key built from the rule, the label set, `From`, `To` and `T` (ADR-0073 §4);
- `notify: false`, routing and acks. The core has no `acked` flag: the API owns the ack columns
  (T16-007).

## API

| Function | Contract |
|---|---|
| `FromSpec(*rulespec.Rule) (CoreRule, error)` | Maps a spec that `rulespec.Parse` accepted. It reads `kind`, `condition`, `interval`, `for`, `keepFiringFor`, `severity`, `noData`, `error` and `damping`, nothing else |
| `NewInstance() InstanceState` | State Normal, data ok, nothing notified |
| `Step(prev, TickInput, CoreRule) (InstanceState, []Transition)` | One tick (below) |
| `HealthOf(Severity) Health` | SEV1 failing, SEV2 and SEV3 degraded, SEV4 watch, anything else unknown (T16-005) |
| `InstanceHealth(InstanceState, CoreRule) Health` | First match: data noData, whatever the rule tells of it, or data error under an Error policy other than ok, is unknown, whatever the state (Firing included); state nodata or error is unknown; firing is its severity's health; any other state is ok (T16-003) |

`FromSpec` defaults and errors:

| Spec | Core rule |
|---|---|
| `kind` threshold, absence or sloBurn | `Kind`; any other kind is `ErrUnsupported` |
| `condition.type` threshold, range or change (kind threshold), noData (kind absence), sloBurn (kind sloBurn) | `Cond`; `anomaly` is `ErrUnsupported`; any other pair, a missing operator or value field, or an operator of another type is `ErrInvalidRule` |
| `objective`, `windows` (sloBurn) | `Cond.BudgetQ` = 100 000 000 − round(objective × 10⁶), the budget in 10⁻⁸ units; `Cond.Windows` each `{LongTicks, ShortTicks, FactorQ}`: the windows in ticks of the interval, the factor × 1000. A window off the interval grid or over 10 000 ticks, a short window not shorter than its long one, a factor outside 0.001–1000 or with `FactorQ × BudgetQ ≥ 10¹¹` is `ErrInvalidRule` |
| `byMode: "percent"` | `Cond.Percent` |
| `over`, `interval`, `for`, `keepFiringFor` | ms (by `rulespec.DurationSeconds`); `keepFiringFor` absent is 0 |
| `noData` absent or `ignore`; `alert` | `NoDataAlert` false; true |
| `error` absent | `alert` |
| `damping` absent | false |

### Burn windows (T16-041)

`BurnScores(values []float64, c Condition, out []float64)` scores every tick of one series of an
SLO burn rule (#684): the evaluator's burn source calls it on the buffered window and the backtest
on the whole fetched series (TS `burnScores`, `burnData` in `client/src/alerts/core/burn.ts`).
Both compute it in the same integers, so a score never depends on the language or on where the
series starts:

1. A value that is NaN or ±Inf is no data: it scores NaN and adds nothing to later windows. Any
   other is clamped to [0, 1] and read as q = round(x × 10⁹).
2. Prefix sums Q (of q) and N (of finite samples, zeros included) are exact integers. The window of
   w ticks ending at i is sum = Q[i+1] − Q[j], count = N[i+1] − N[j], j = max(0, i + 1 − w).
3. A pair holds when sum × 100 > FactorQ × BudgetQ × count in both its windows; the tick holds when
   any pair does. `FactorQ × BudgetQ < 10¹¹` and count ≤ 10⁴ keep both sides below 2⁵³, exact in
   int64 and in a JS Number.
4. A window's burn is sum ÷ (count × BudgetQ × 10) (a float, for display only); the score is the
   largest pair's min(long burn, short burn) × 1000 ÷ FactorQ, raised to 1 + 2⁻⁵² when the tick
   holds and capped at 1 when it does not. `holds` of an sloBurn condition is score > 1, so the
   integer comparison alone decides the state.

`round` is half away from zero on non-negative values, where Go's `math.Round` and JS `Math.round`
agree. The corpora are `wire/fixtures/alert-burn/`: `cases.json` (hand-made cases with exact
scores: an episode, no data and the infinities, clamping, clipping at the start, two pairs, an
all-zero window, the long window holding back, both burning), `random.json` (200 cases × 300 ticks
of 1–4 pairs, written by `go test ./internal/alertcore -run TestBurnRandomCorpus -update`) and
`live.json` (the itest's data, below). `TestBurnBoundary` and the TS `burn boundary` hold a burn
equal to its factor to no hold and one unit more to a hold, after 0, 997 and 9 999 seeded ticks.

### Types

| Type | Values |
|---|---|
| `State` | `normal`, `pending`, `firing`, `resolved`, `nodata`, `error`, `paused` (07 Table 3.2 API names) |
| `Flags` | `flapping`, `maintenance`, `silenced`, `stale`. JSON is an array of names in that fixed order, `[]` when none; reading rejects an unknown or repeated name |
| `DataStatus` | `ok`, `noData`, `error`: the last tick's data, set from every result whatever the rule says. `""` reads as ok. `InstanceState.ToldData` is what the records and `NotifiedData` say of it: noData only in state NoData. `ToldUnseen` and `NotifiedUnseen` are the same for `Unseen` |
| `Result.Kind` | `value` (with `Value`, and `Past`, the value at t − over, for a change condition), `noSeries`, `error`, `paused`. Any other kind is read as an error |
| `Transition` | `T`, `From`, `To` (equal for a flag-only or data-only record), `Flags` and `Data` after the tick, `History` (write an `alert_transitions` row), `Outbox` (write an `alert_events` row) and `Unseen` (on a record to Normal, Pending or Resolved: `firing` or `nodata` for the alert that was open in that state and that nobody saw fine since) |
| `InstanceState.Unseen`, `OpenSince`, `Held` | what is known of an alert across Error, NoData and a pause ([below](#an-end-that-nobody-saw)) |

## One tick

1. A tick at or before `prev.LastEval` is a re-run of a done tick (T16-007 retry): `Step` returns
   `prev` and no record.
2. For an alert that fired and wasn't seen fine since (`Unseen` is `firing`), a value that says nothing of the condition is read as `noSeries` ([below](#an-end-that-nobody-saw)). Then the result is classified (below). It updates the consecutive error count and the start of the current run
   without data: `AbsentSince` for the absence kind, else `NoDataSince` with its ticks in `Missed` (up to 3). Any other
   result, an error too, ends the run.
3. The data status of the result: value and paused are ok; noSeries is noData (ok for the absence
   kind, where absence is the condition); error is error.
4. If the outcome is *skip*, the lifecycle is not evaluated: the state stays, and the `for`,
   keep-firing and Resolved-hold clocks freeze (each set timer moves forward by the time since the
   last evaluation). A Paused instance is the exception: a skipped first result after
   a resume (an error under *ignore*, a first error under *alert*) still moves it to the state that the pause holds, or to Normal, with
   a record, so a resumed instance never stays Paused (#616); so does a NoData one whose rule no longer tells of missing data. Otherwise the next state comes from the base state and the outcome.
5. A state change sets `Since` and adds the time to `Flaps` (the newest 16). Every state change
   counts, Paused included.
6. The flags are recomputed on every tick, skipped ones included: `silenced` and `maintenance` from
   the input, `stale` when the outcome is *keepLast*, and `flapping` when 6 or more state changes
   fall in (t − 60 min, t].
7. The records are emitted (below).

### Outcomes

| Result | Rule | Outcome |
|---|---|---|
| `paused` | any | pause (errors and the absence run reset) |
| `value` | kind threshold | true or false by the condition |
| `value` | kind absence | false (the absence run resets) |
| `noSeries` | kind absence | true once t − (start of the run) ≥ `over`, else false |
| `noSeries` | any other kind | missing (below) |
| `error` | Error `alert` | error from the second consecutive failure, skip on the first |
| `error` | Error `ignore` / `keepLast` / `ok` | skip / keepLast / false, from the first failure |

An error result always restarts the absence run, under every Error policy: absence must be
observed continuously.

Conditions, with NaN anywhere false: `above` v > value; `below` v < value; `inside`
low ≤ v ≤ high; `outside` v < low or v > high; `increase` v − past > by, or in percent mode
(v − past) / |past| × 100 > by; `decrease` the same with past − v. An unknown past, or a past of 0
in percent mode, is false. For an alert that fired, those that say nothing are no value at all ([below](#an-end-that-nobody-saw)).

| Outcome | Meaning |
|---|---|
| missing | No data. What it does depends on the state and on how long the run is ([below](#missing-data)) |
| skip (*ignore*, and the first error under *alert*) | Not evaluated: no state change, and the lifecycle clocks freeze. Flags and the data status still update and are recorded |
| keepLast | Evaluated, but the state is kept as it is (no `for`, keep-firing or hold progress) and `stale` is set. Resolved stays Resolved until a real evaluation |
| false (also *ok*) | The condition is false: normal progression, including keep-firing and the Resolved hold |

### Base state and next state

The base state is the current one, except that

- a Paused instance with any result but `paused` starts from the state that the pause holds (`Held`: Firing, NoData or Error), else from Normal;
- Error, NoData and a held Firing become Normal with a value, but **Firing** when the condition holds and the alert fired before (`OpenSince`): it is the same alert, with its
  activation of then, so it doesn't wait for `for` again;
- Error with `noSeries` stays when the alert fired before, is NoData again when it was that and the rule tells of it, and is Normal otherwise: the query works;
- NoData becomes Normal when its rule no longer tells of missing data.

| Base \ outcome | true | false | keepLast | nodata / error / pause |
|---|---|---|---|---|
| normal | `for` 0: firing; else pending | normal | normal | nodata / error / paused |
| pending | firing once t − activeAt ≥ `for` | normal | pending | same |
| firing | pending if t − activeAt < `for` (a lengthened `for`), else firing; keep-firing resets | firing while t − (first false tick) < `keepFiringFor`, else resolved | firing | same |
| resolved | as normal | normal once t − resolvedAt ≥ 15 min, else resolved | resolved | same |
| nodata, error | as normal | normal | unchanged | nodata / error / paused |
| paused | — | — | — | stays paused |

`for` and `keep_firing_for` follow the reference rule semantics (T16-002): a `for` of 0 gives one
Normal → Firing record; keep-firing counts from the first false tick and restarts on a true one.
Entering Resolved, NoData, Error or Paused clears the activation timers.

### Missing data

`applyMissing` decides a tick without data (T16-003). The data is **gone for x** when this is the third such tick in a row at least and x has
passed since the first. So a missed tick or two change nothing, and ticks that never ran don't count as missing data. One failed query between them is left out, with its time; a second in a row, a value and a
pause start anew. For the absence kind a tick without the series holds the condition of an alert that is open, even while `over` counts anew after a failed query or a pause.

| Base | `noData: alert` | otherwise |
|---|---|---|
| any | nodata once gone for `for` (at once if it is nodata already) | – |
| normal, and until then | normal | normal |
| resolved | resolved, normal after the 15 min | the same |
| pending | pending; `activeAt` stays, so the time of a gap counts | the same, and normal once gone for `for` |
| firing, and error after firing (or after an unseen end, with `alert`) | unchanged | unchanged, and normal, unseen, once gone for the larger of 60 min (`GoneHoldMs`) and `for` |

A move from Firing to Normal happens in no other way, which is how the history knows it. Its records pass damping by: there is nothing left to agree.
Until NoData is entered the records don't speak of the missing data, as if the tick had been like the one before; `InstanceState.Data` does.

### An end that nobody saw

An alert that fired is over only when a value says so, or a failed query under the policy *OK*. `Unseen` is `firing` from the moment it fires until then, whatever the state is
meanwhile, and `nodata` from NoData until a value. A record that leads to Normal, Pending or Resolved has it (`ToldUnseen`), so a reader knows that it may not tell of a
recovery; and when the value comes while the instance is Normal, a record from Normal to Normal without it, for the outbox alone, says that the alert is fine. Damping holds it back and tells it like
state, flags and data. `Restart` (a rule that was deleted and is back) keeps `Unseen`, and nothing else of the alert; `nodata` only if NoData was told last, since an Error ends like any other.

While `Unseen` is `firing`, a value that says nothing of the condition (`unknown`) counts as a tick without data, in every kind but absence: the alert is held, and then ends unseen or as NoData. It is

- NaN, as of a ratio without requests (0 ÷ 0);
- a `change` whose older value is unknown or NaN, or whose size isn't known: from Inf to Inf, or by percent from ±Inf in the direction that the condition looks for.

A `change` by percent from 0 in that direction (`fromNothing`) has data, and is more than any percentage: the condition holds for an alert that fired, and begins none.

**Counts of log lines** (`CoreRule.Counts`, T27-002). The caller says that the rule's query counts log lines and that a series without a sample is certainly 0; `FromSpec` doesn't know it. Then, unless the
rule is `noData: alert`, `noSeries` is the value 0 for an alert that fired, and an older value that is missing is 0. For every other instance nothing changes. `InstanceState.Read` is where a result is taken
so; the evaluator writes the value that it gives. `pulsusdb/logs.ZeroWithoutLines` and the client's `zeroWithoutLines` tell such a query by its planned text, in LogQL only, and read the same cases
(`wire/fixtures/logql/line-counts.json`). They are stricter than the charts' `isLogCountQuery`: no `topk` or `bottomk`, whose series can go though their lines go on, no arithmetic but `* number`, `number *` and
`/ number`, and nothing that the scanner can't read.

±Inf in the other conditions is a value like any other. For every other instance all of these only don't meet the condition, so none of them makes a NoData.

`TestUnseenRandom` holds the core to this over 20 000 random runs, with edits, pauses, gaps and restarts; the corpus has the cases `firing-error-*`, `count-gone*`, `firing-gone-*`, `firing-nan*`, `firing-paused-*` and
`nodata-*`.

### Records, flapping and damping

A history record is written only for a change of state or of the marks (flags and data status) on
that tick. Without damping, that record is also the outbox record.

With `damping: true`, damping acts while the instance is flapping, and until a held change has been
flushed (the last notified state, flags and data differ from the previous tick's). While damping:

- a tick whose state changed, or a skipped tick, writes its history record with no outbox record;
- the first evaluated tick whose state equals the previous tick's (two consecutive evaluations
  agree) emits one net outbox record, from the last notified state to the current one, as its own
  outbox-only record;
- a flip and back that also leaves the marks as notified emits no outbox record, and the tick on
  which flapping begins emits none.

Outbox records therefore chain: each `From` is the previous outbox record's `To`, starting from
Normal. Flapping clears when the count in the window drops below 6; the window moves on skipped and
paused ticks too.

The fired count of rule history (T16 §4.16) counts entries into Firing (`to = firing` and
`from <> firing`), so flag and data rows on a firing instance do not count.

## The transition corpus

`wire/fixtures/alert-core/<name>.json`, one case per file, with the JSON Schema
`wire/schemas/alert-core-case.schema.json` (2020-12, no additional properties anywhere):

| Key | Contents |
|---|---|
| `version` | 1 |
| `name`, `about` | the file name without `.json`; what the case shows and the rules it covers |
| `rule` | the evaluation keys of AlertRuleSpec only: `kind`, `condition` (without `ref`), `interval`, `for`, `keepFiringFor`, `severity`, `noData`, `error`, `damping` |
| `initial` | `null` (a new instance) or every `InstanceState` key, times in unix ms |
| `ticks[]` | `t` (RFC 3339 UTC with `Z`, whole seconds, non-decreasing; an equal time is a re-run, used only by `rerun-same-tick`), `result` (`kind`; `value` required for kind value, a number or `"NaN"`, `"+Inf"`, `"-Inf"`; optional `past` in the same form), optional `silenced`, `maintenance` and `health` (asserted as `InstanceHealth` after the tick) |
| `expect[]` | every record over all ticks, in emission order: `t`, `from`, `to`, `flags` (in the fixed order), `data`, `history`, `outbox`, and `unseen` (`firing` or `nodata`) where the record has it |

`TestCorpus` runs every case; `TestCorpusStrict` decodes every file strictly (the schema's rules,
in Go) and requires each case of the plan; the TS twin runs them too. To add a case, write the file by hand from the rules
above (never from the code's output), check it against the schema, and add its name to
`corpusCaseNames` in `corpus_test.go` and `CASE_NAMES` in `corpus.test.ts` if it must always exist.

## The reference capture

`for` and `keep_firing_for` are held to the upstream PromQL rules library by a capture, not by
importing it: the server never depends on it (the `promql-parser` lint rule keeps it inside
`internal/pulsusdb/prom`, ADR-0021). `tools/alert-core-ref` is its own Go module, outside the
server module, its `./...` and its lint, pinned to the upstream version in `server/go.mod`. It runs
one alerting rule over `vector(1)` per case, the query returning one sample when the condition is
true and nothing otherwise, and records the rule's state after every tick.

`wire/fixtures/alert-core/parity.json` (schema `wire/schemas/alert-core-parity.schema.json`) holds
24 seeded series (PCG seed 567; alternating runs of 1 to 8 ticks starting false; 120 ticks each),
each under seven timings: interval 1m with `for` 0, 1m or 5m and `keepFiringFor` 0 or 2m, and
interval 30s with `for` 90s and `keepFiringFor` 45s. `cond[k]` is the condition at tick
start + k × interval (`1` true); `ref[k]` the reference state after that tick (`I` inactive, `P`
pending, `F` firing). `TestReferenceParity` steps the core over each series (`> 0.5` on values 1
and 0) and compares Pending as P, Firing as F and every other state as I.

```bash
make alert-core-ref    # regenerate parity.json
```

Run it only when the upstream module version in `server/go.mod` changes: change the version in
`tools/alert-core-ref/go.mod` to match, run the target, and review the diff of `parity.json` like
any behaviour change. It needs the network for the module download, and it is never part of
`make ci`.

## The TS twin

`client/src/alerts/core/` is the port the backtest runs in the browser (#578):

| File | Contents |
|---|---|
| `types.ts` | the types of `types.go` with their JSON names, `readonly`, times in ms (0 unset); `Flags` is a bit set with Go's bits (`FLAPPING` 1, `MAINTENANCE` 2, `SILENCED` 4, `STALE` 8) |
| `step.ts` | `newInstance`, `step(prev, input, rule) → [state, records]`: `step.go` branch for branch, with the same helper names and Go's float operation order (`d / Math.abs(past) * 100 > by`); it never mutates `prev` |
| `rule.ts` | `fromSpec(spec)`, the evaluation keys of AlertRuleSpec to a core rule, `FromSpec`'s defaults; a kind or condition the core does not evaluate throws `CoreError('unsupported')`, any other unusable rule `CoreError('invalid')`; `durationSeconds` is `rulespec.DurationSeconds` |
| `health.ts` | `healthOf`, `instanceHealth` |
| `corpusCase.ts` | `decodeCase(file, raw)`, test support only: the case schema enforced by hand (the client takes no JSON-schema dependency, ADR-0014), then the core's checks |
| `simulate.ts`, `figures.ts` | the backtest's simulation and figures ([client](../client/alerts.md#backtest)) |

Absent `past` is unknown, as Go's nil `Past`. A non-value result's `value` is 0, Go's zero value.

## The random corpus

`wire/fixtures/alert-core-random/cases.json` (schema `wire/schemas/alert-core-random.schema.json`)
holds 200 generated cases of 120 ticks each, each an alert-core-case. `TestRandomCorpus` generates
them from seed 578 (PCG): rules over every kind, condition, policy, timing and damping; results of
every kind with runs of values, NaN, the infinities, pasts (unknown, NaN and 0 included), skipped
ticks, silences and maintenance; the records and the health after every tick come from Go's
`Step`. The test regenerates the file in memory and requires it byte for byte, then runs every
case. The TS twin runs the same file (`client/src/alerts/core/corpus.test.ts`).

```bash
go -C server test ./internal/alertcore -run TestRandomCorpus -update   # rewrite cases.json
```

Regenerate it after any change to `Step`, review the diff like any behaviour change, and commit it
with the change.

## The invalid fixtures

`wire/fixtures/alert-core-invalid/` holds files every `decodeCase` must refuse (#588):

- `schema/`: each breaks the case schema in one way (`interval-zero`, `interval-days`,
  `for-bad-unit`, `keep-6-digits`, `over-zero`, `ms-negative`, `ms-over-2-53`, `errors-3`,
  `flaps-17`, `name-upper`, `value-string`, `minscore-2`, `bymode-other`, `health-other`,
  `past-on-error`, `about-empty`);
- `core/`: each is schema-valid but not a case the core can run (`kind-slo-burn`,
  `absence-with-threshold`, `threshold-no-op`, `range-no-high`, `change-no-over`,
  `time-not-increasing`, `flags-out-of-order`).

Go's `decodeCase` enforces the schema's patterns, enums and bounds (names, durations, `over`,
`minScore`, instance times in [0, 2^53 − 1], `errors` ≤ 2, at most 16 flaps) as well as the core's
checks. `TestCorpusSchema` validates the corpus, the random corpus and the `core/` files with
`jsonschema/v6`; `TestCorpusInvalid` requires the schema to refuse every `schema/` file, accept
every `core/` file, and `decodeCase` to refuse both. To add a fixture, write it by hand, add its
name to the lists in `corpus_test.go` and `corpus.test.ts`.

## Tests and gates

| Test | Gate |
|---|---|
| `TestCorpus`, `TestCorpusStrict` | the corpus (T16-001) |
| `TestRandomCorpus`, `TestCorpusSchema`, `TestCorpusInvalid` | the random corpus, the schemas, the invalid fixtures (#578, #588) |
| TS `corpus: every case`, `random corpus`, `invalid fixtures` (`corpus.test.ts`), `parity capture` (`parity.test.ts`), `fromSpec mirrors FromSpec` (`rule.test.ts`) | the TS twin against the same files (T16-001, ALR-006) |
| `TestReferenceParity`, `TestForKeepProperties` (2 000 seeded series × 7 timings: `for`, keep-firing and the hold, both directions) | `prop:alert-core-prometheus-parity` (Go side) |
| `TestFlappingDampingProperty` (2 000 seeded series of 1 to 3 minute runs, with and without damping) | `prop:flapping-damping` |
| `TestSeverityHealthMap` | `unit:severity-health-map` |
| `TestStepPure`, `TestForLengthened`, `TestFromSpec` | purity, NaN and infinities, a lengthened `for`, the spec mapping |
| `TestFromSpecSloBurn`, `TestBurnCorpus`, `TestBurnBoundary`, `TestBurnRandomCorpus`; TS `fromSpec sloBurn`, `burn corpus`, `burn boundary`, `burn random corpus` | the SLO burn mapping and T16-041 in both cores (`prop:alert-burn-twin`) |
| TS `live fixture backtest` (`burn.test.ts`) and `TestBurnLiveMatchesBacktest` (`itest:alerting-slo-burn`) | the backtest and the live evaluator give the same transitions over `live.json` (ALR-001, ALR-004) |

The Go tests run in `make go-test`, the TS ones in `npm test` (`make client-check`).

## Limits

- The threshold kind (threshold, range and change conditions), the absence kind (noData
  condition) and the sloBurn kind (sloBurn condition) are evaluated; other kinds and the anomaly
  condition are `ErrUnsupported`.
- The burn ratio is the unweighted mean of per-tick ratios: a window is not weighted by request
  volume.
- The change condition needs the caller to supply `Past`; without it the condition is false.
- `Flaps` keeps the newest 16 state-change times, enough for the 6-in-60-minutes rule.
