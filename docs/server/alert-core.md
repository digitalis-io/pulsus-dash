# Alert evaluator core

`server/internal/alertcore` is the alert instance state machine: one pure function, `Step`, that
takes an instance's previous state, one tick's input and the rule's evaluation settings, and
returns the next state and the transition records to persist. The live evaluator and the backtest
service will both call it. The TS twin (`client/src/alerts/core/`, a later issue) implements the
same rules, and both run one committed transition corpus, so a backtest shows exactly what the
live evaluator would have done.

This page covers the core, the corpus and the reference capture. The
[evaluator loop](alert-evaluator.md) (#569) runs `Step` on the alerting leader and stores
instances and transitions; notification is the [delivery engine](alert-delivery.md) (#572) and the
dispatcher (#601); the TS twin and the backtest are #578. The [alerting overview](alerting.md)
lists every alerting page.

Design: T16-001 (Go half), T16-002, T16-003, T16-004 and T16-005 in
[T16](../../designs/technical/T16-alert-evaluator.md) §4.4; ALR-006, ALR-007 (state and policy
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
| `InstanceHealth(InstanceState, CoreRule) Health` | First match: data noData under a NoData policy other than ok, or data error under an Error policy other than ok, is unknown, whatever the state (Firing included); state nodata or error is unknown; firing is its severity's health; any other state is ok (T16-003) |

`FromSpec` defaults and errors:

| Spec | Core rule |
|---|---|
| `kind` threshold or absence | `Kind`; any other kind is `ErrUnsupported` |
| `condition.type` threshold, range or change (kind threshold), noData (kind absence) | `Cond`; `anomaly` and `sloBurn` are `ErrUnsupported`; any other pair, a missing operator or value field, or an operator of another type is `ErrInvalidRule` |
| `byMode: "percent"` | `Cond.Percent` |
| `over`, `interval`, `for`, `keepFiringFor` | ms (by `rulespec.DurationSeconds`); `keepFiringFor` absent is 0 |
| `noData`, `error` absent | `alert` |
| `damping` absent | false |

### Types

| Type | Values |
|---|---|
| `State` | `normal`, `pending`, `firing`, `resolved`, `nodata`, `error`, `paused` (07 Table 3.2 API names) |
| `Flags` | `flapping`, `maintenance`, `silenced`, `stale`. JSON is an array of names in that fixed order, `[]` when none; reading rejects an unknown or repeated name |
| `DataStatus` | `ok`, `noData`, `error`: the last tick's data, set from every result whatever the policy. `""` reads as ok |
| `Result.Kind` | `value` (with `Value`, and `Past`, the value at t − over, for a change condition), `noSeries`, `error`, `paused`. Any other kind is read as an error |
| `Transition` | `T`, `From`, `To` (equal for a flag-only or data-only record), `Flags` and `Data` after the tick, `History` (write an `alert_transitions` row) and `Outbox` (write an `alert_events` row) |

## One tick

1. A tick at or before `prev.LastEval` is a re-run of a done tick (T16-007 retry): `Step` returns
   `prev` and no record.
2. The result is classified (below). It updates the consecutive error count and, for the absence
   kind, the start of the current no-series run.
3. The data status of the result: value and paused are ok; noSeries is noData (ok for the absence
   kind, where absence is the condition); error is error.
4. If the outcome is *skip*, the lifecycle is not evaluated: the state stays, and the `for`,
   keep-firing and Resolved-hold clocks freeze (each set timer moves forward by the time since the
   last evaluation). A Paused instance is the exception: a skipped first result after
   a resume (no series under *ignore*, a first error under *alert*) still moves it to Normal, with
   a record, so a resumed instance never stays Paused (#616). Otherwise the next state comes from the base state and the outcome.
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
| `noSeries` | kind threshold, NoData `alert` / `ignore` / `keepLast` / `ok` | nodata / skip / keepLast / false |
| `error` | Error `alert` | error from the second consecutive failure, skip on the first |
| `error` | Error `ignore` / `keepLast` / `ok` | skip / keepLast / false, from the first failure |

An error result always restarts the absence run, under every Error policy: absence must be
observed continuously.

Conditions, with NaN anywhere false: `above` v > value; `below` v < value; `inside`
low ≤ v ≤ high; `outside` v < low or v > high; `increase` v − past > by, or in percent mode
(v − past) / |past| × 100 > by; `decrease` the same with past − v. An unknown past, or a past of 0
in percent mode, is false.

| Outcome | Meaning |
|---|---|
| skip (*ignore*, and the first error under *alert*) | Not evaluated: no state change, and the lifecycle clocks freeze. Flags and the data status still update and are recorded |
| keepLast | Evaluated, but the state is kept as it is (no `for`, keep-firing or hold progress) and `stale` is set. Resolved stays Resolved until a real evaluation |
| false (also *ok*) | The condition is false: normal progression, including keep-firing and the Resolved hold |

### Base state and next state

The base state is Normal when a Paused instance gets any other result, when an Error instance gets
a value or noSeries, and when a NoData instance gets a value or a noSeries under a NoData policy
other than alert. Otherwise it is the current state.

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
| `expect[]` | every record over all ticks, in emission order: `t`, `from`, `to`, `flags` (in the fixed order), `data`, `history`, `outbox` |

`TestCorpus` runs every case; `TestCorpusStrict` decodes every file strictly (the schema's rules,
in Go) and requires each case of the plan. To add a case, write the file by hand from the rules
above (never from the code's output), check it against the schema, and add its name to
`corpusCaseNames` in `corpus_test.go` if it must always exist.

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

## Tests and gates

| Test | Gate |
|---|---|
| `TestCorpus`, `TestCorpusStrict` | the corpus (T16-001) |
| `TestReferenceParity`, `TestForKeepProperties` (2 000 seeded series × 7 timings: `for`, keep-firing and the hold, both directions) | `prop:alert-core-prometheus-parity` (Go side) |
| `TestFlappingDampingProperty` (2 000 seeded series of 1 to 3 minute runs, with and without damping) | `prop:flapping-damping` |
| `TestSeverityHealthMap` | `unit:severity-health-map` |
| `TestStepPure`, `TestForLengthened`, `TestFromSpec` | purity, NaN and infinities, a lengthened `for`, the spec mapping |

They run in `make go-test`.

## Limits

- Only the threshold kind (threshold, range and change conditions) and the absence kind (noData
  condition) are evaluated; other kinds and the anomaly and sloBurn conditions are
  `ErrUnsupported`.
- The change condition needs the caller to supply `Past`; without it the condition is false.
- `Flaps` keeps the newest 16 state-change times, enough for the 6-in-60-minutes rule.
