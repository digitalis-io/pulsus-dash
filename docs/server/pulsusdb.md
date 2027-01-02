# PulsusDB client and the query routes

The BFF reads telemetry from PulsusDB through one package, `server/internal/pulsusdb`
([T06-005](../../designs/technical/T06-bff-architecture.md)). The gateway serves its results to
the browser as JSON frames: the PromQL range and instant routes, the [LogQL routes](#logql-routes)
(log pages, metric results and volume), the editor-completion routes and the data-source check. Every call runs for the active tenant binding under the fixed local
principal (decision D12) with the full-tenant data scope ([T06-002](../../designs/technical/T06-bff-architecture.md)).

```
browser ──HTTP──► gateway (routes, validation, deadlines, frames) ──► pulsusdb.Client ──HTTP──► PulsusDB
                        │                                              │
                        └─ tenant slug → binding (Postgres, under RLS) ┘
```

Only `internal/pulsusdb` makes outbound HTTP requests. The lint rule `pulsusdb-only` (forbidigo in
`server/.golangci.yml`) fails a build that constructs an HTTP client or request anywhere else; the
public-URL self-check (`internal/gateway/selfcheck.go`) and its client in `cmd/pulsus-dash/serve.go`
are the allowed exceptions (T19-002). The self-test fixture `http_client_outside_pulsusdb.go.txt`
proves the rule fires ([build and CI](../development/build-and-ci.md#make-targets)).

## Routes

| Route | Body or parameters | 200 body | Deadline |
|---|---|---|---|
| `POST /api/dash/v1/query/promql/range?tenant=<slug>` | `{"query", "from", "to", "width_px", "timeout_ms"?, "vars"?, "rate"?, "step_ms"?, "range_ms"?, "scrape_ms"?, "filters"?}` (ms since the epoch; `query` is the raw text; [Range store inputs](#range-store-inputs-304)) | `PromRangeResponse`, streamed, `planned` first; a DSF body when `Accept` asks for it ([Formats](#formats)) | `timeout_ms`: 200 to 120 000, default 30 000 |
| `POST /api/dash/v1/query/promql/instant?tenant=<slug>` | `{"query", "at", "timeout_ms"?, "vars"?, "step_ms"?, "range_ms"?, "scrape_ms"?, "filters"?}` | `PromInstantResponse`, `planned` first | as above |
| `GET /api/dash/v1/prom/labels` | `tenant`, `from`, `to`, `match` (repeatable), `limit` (1 to 10 000, default 1 000) | `PromValuesResponse` | 10 s |
| `GET /api/dash/v1/prom/label/{name}/values` | `name` (1 to 256 bytes), as above | `PromValuesResponse` | 10 s |
| `GET /api/dash/v1/prom/series` | as labels; at least one `match` | `PromSeriesResponse` | 10 s |
| `GET /api/dash/v1/prom/metadata` | `tenant`, `metric` (optional), `limit` | `PromMetadataResponse` | 10 s |
| `POST /api/dash/v1/query/logql/range?tenant=<slug>` | `{"query", "from", "to", "width_px", "limit"?, "direction"?, "cursor"?, "timeout_ms"?, "vars"?, "min_step_ms"?, "scrape_ms"?, "filters"?}` (`query` is the raw text) | `LogqlRangeResponse`: a log page (`kind: streams`) or frames streamed on the grid (`kind: series`), `planned` after `kind` | `timeout_ms`, shared by every upstream request of the page |
| `POST /api/dash/v1/query/logql/volume?tenant=<slug>` | `{"query", "from", "to", "width_px", "timeout_ms"?, "vars"?, "filters"?}` | `LogqlVolumeResponse`, `planned` first, one frame per level | `timeout_ms` |
| `POST /api/dash/v1/query/logql/patterns?tenant=<slug>` | `{"query", "from", "to", "baseline"?, "shared"?, "templates"?, "timeout_ms"?, "vars"?, "filters"?}` | `LogqlPatternsResponse`: `kind` (`patterns`, `statuses` or `pipeline`), then `planned` ([The patterns route](#the-patterns-route-t26-042)) | `timeout_ms`, shared by every upstream call |
| `POST /api/dash/v1/query/logql/fields?tenant=<slug>` | `{"query", "from", "to", "values"?, "shared"?, "vars"?, "filters"?}` | `LogqlFieldsResponse` ([Log fields](#log-fields-t07-033)) | 20 s |
| `POST /api/dash/v1/query/logql/field-values?tenant=<slug>` | as above without `values`; `"field"`, `"source"?`, `"limit"?` | `LogqlFieldValuesResponse` | 20 s |
| `POST /api/dash/v1/query/logql/compare?tenant=<slug>` | `{"query", "from", "to", "ref_from"?, "ref_to"?, "vars"?, "filters"?}` | `LogqlCompareResponse` | 20 s |
| `POST /api/dash/v1/query/logql/places?tenant=<slug>` | `{"label", "from", "to", "filters"?}` | `LogqlPlacesResponse` ([Places](#places-t07-035)) | 20 s |
| `POST /api/dash/v1/query/logql/begin?tenant=<slug>` | `{"from", "to", "filters"?, "timeout_ms"?, "retry"?}` | `LogqlBeginResponse` ([A query of everything](#a-query-of-everything-t07-042)) | 10 s |
| `GET /api/dash/v1/prom/cardinality` | `tenant`, `prefix`, `name` (at most 50), `match`, `limit` (1 to 10 000, default 100) | `PromCardinalityResponse` ([Cardinality](#cardinality-t07-034)) | 20 s |
| `GET /api/dash/v1/prom/cardinality/{metric}` | `metric` (1 to 256 bytes), `tenant` | `PromMetricCardinalityResponse` | 20 s |
| `POST /api/dash/v1/lists/names?tenant=<slug>` | `{"lang", "what", "types"?, "from", "to", "metric"?, "matchers"?, "query"?, "filters"?, "find"?, "only"?, "after"?, "limit"?, "wait"?, "retry"?, "page"?}` | `ListNamesResponse` ([Lists of any size](#lists-of-any-size-t07-041)); `promql`, `logql` and `traceql` | 20 s |
| `POST /api/dash/v1/lists/values?tenant=<slug>` | as above without `what`; `"of"?` | `ListValuesResponse`; `promql`, `logql` and `traceql` | 20 s; a search 48 s with its waiting |
| `GET /api/dash/v1/prom/start` | `tenant`, `want` (`metrics` or `labels`) | `PromStartMetrics` or `PromStartLabels` ([Lists](#lists-of-the-promql-page-t07-036)) | 20 s |
| `POST /api/dash/v1/prom/lists?tenant=<slug>` | `{"matchers"?, "filters"?, "from", "to", "want", "contains"?}` | `PromListsResponse` | 20 s |
| `POST /api/dash/v1/prom/label-heads?tenant=<slug>` | as above without `want` and `contains`; `"labels"`, `"values"?`, `"only"?` | `PromLabelHeadsResponse` | 20 s |
| `POST /api/dash/v1/prom/values?tenant=<slug>` | `{"matchers"?, "filters"?, "from", "to", "contains", "label"?, "after"?, "limit"?}` | `PromValueSearchResponse` | 20 s |
| `POST /api/dash/v1/prom/facets?tenant=<slug>` | `{"matchers"?, "filters"?, "from", "to", "metric", "label"?, "contains"?, "only"?, "limit"?}` | `PromFacetsResponse` ([Facets](#facets-and-joins-t07-037)) | 20 s |
| `POST /api/dash/v1/prom/joins?tenant=<slug>` | `{"matchers"?, "filters"?, "from", "to", "metric", "with"?: {"metric", "matchers"?}, "on"?, "limit"?}` | `PromJoinsResponse` | 20 s |
| `POST /api/dash/v1/prom/previews?tenant=<slug>` | `{"matchers"?, "filters"?, "from", "to", "names"}` | `PromPreviewsResponse` ([Small charts](#small-charts-t07-038)) | 20 s |
| `GET /api/dash/v1/logs/labels` | `tenant`, `from`, `to`, `query` (optional, at most 65 536 bytes), `limit` | `PromValuesResponse` | 10 s |
| `GET /api/dash/v1/logs/label/{name}/values` | `name` (1 to 256 bytes), as above | `PromValuesResponse` | 10 s |
| `GET /api/dash/v1/logs/series` | `tenant`, `from`, `to`, `match` (repeatable, at least one), `limit` | `PromSeriesResponse` | 10 s |
| `POST /api/dash/v1/query/traceql/range`, `GET /api/dash/v1/traces/tags`, `…/traces/tag/{tag}/values`, `…/traces/trace/{id}` | [The routes of traces](traces-api.md) | | |
| `GET /api/dash/v1/datasource/check` | `tenant` | `DatasourceStatus` | 5 s |

The schemas are in `api/openapi.yaml`. Every operation declares `x-permission: query.read`, the
T06-023 declaration that M-UI6 will check, and the required `tenant` parameter
(`^[a-z0-9-]{1,40}$`). The POST routes, the two cardinality routes and `prom/start` are hand-written so that they can stream or write
their own body; the other GET routes are generated strict handlers. A parameter the generated code cannot bind (missing, or not
an integer) is answered with its field error (`field.required` or `field.type`, `tenant.invalid`
for the tenant) by the gateway's request error handler.

The tenant slug is resolved among the bootstrap organisation's bindings, read under row-level
security through the same call as the bootstrap ([T06-006](../../designs/technical/T06-bff-architecture.md)).
An unknown slug is 404 `not_found` `unknown tenant`; a store failure is 503 `unavailable`
`configuration store unavailable`. Resolution runs under the route's deadline: if the deadline
passes first the answer is 504 `upstream_timeout`, and if the browser went away nothing is
written (the access log records 499).

### Range store inputs (#304)

The client's range store ([ADR-0038](../../designs/adr/0038-page-range-store-and-scope-lease.md),
[client page](../client/range-store.md)) asks for grid-aligned runs at a step it chose:

| Member | Rule | Error |
|---|---|---|
| `step_ms` | absent: the step comes from `width_px` as before (`PromGrid`); present: a `pulsusdb.PromLadder` entry (15 s … 1 d), and the grid is `PromGridStep(from, to, step_ms)`: `from` floored and `to` raised to it, at most 11 000 steps | 400 `/step_ms` `field.range` (below 15 000, above 86 400 000, or off the ladder: "step_ms must be a step of the ladder"); 400 `/from` `range.too_long` past 11 000 steps |
| `range_ms` | the window the range macros see (`$__range`, `$__range_s`, `$__range_ms`, #291); absent: `to − from` | 400 `/range_ms` `field.range` outside 1 … 2⁵³ − 1 |

`width_px` stays required and validated. The server plans the text at the grid's step either way
(the rate window and `$__interval` follow it, ADR-0021).

**Scope headers.** Every range response after the tenant is resolved (200 JSON, 200 DSF, and the
errors after resolution, `scope_denied` included) carries `X-Pulsus-Scope-Epoch` (16 lower-case
hex) and `X-Pulsus-Scope-Seq`: the scope the request ran under. The epoch is `core.ScopeEpoch`:
xxh3-64 over the principal, the binding ID, xxh3 of the datasource URL, the database, the scope org
ID, xxh3 of the credentials reference, the kind and the data scope's canonical text, so it
discloses neither the endpoint nor the reference. The sequence is the binding's `scope_seq`
([database](database.md#schema-migration-6)). A credential rotated under the same reference changes
neither. Errors before resolution (body and field errors) carry no scope headers. The bootstrap's
tenants carry the same `scope_epoch` and `scope_seq`.

## Query planning ([ADR-0021](../../designs/adr/0021-query-planning-is-server-side.md))

The PromQL routes and the LogQL range and volume routes take the text the user wrote and plan it
on the server: the browser never builds the query that is sent (T06-029). Each language has its
module (ADR-0018): `prom.Plan` in `server/internal/pulsusdb/prom`, `logs.Plan` in
`server/internal/pulsusdb/logs` ([LogQL planning](#logql-planning)) and `traces.Plan` in `server/internal/pulsusdb/traces` ([traces](traces-api.md#planning)). Each is a pure function in
two halves: `Prepare` checks the inputs, substitutes the variables and classifies the result;
after the route resolves the step, `Prepared.Plan` applies the step macros, the language's
rewrites (PromQL's rate rewrites, LogQL's volume template) and the size limit. The routes call
them today; the alert evaluator will call the same functions with a rule's stored step. The
subsections below up to [Fixtures](#fixtures) describe the PromQL module.

### Inputs and limits

| Input | Limit | Notes |
|---|---|---|
| `query` | 1 to 131 072 UTF-8 bytes | the raw text; JSON Schema `maxLength` counts characters, the server counts bytes |
| `vars` | at most 64 names, each `^[A-Za-z_][A-Za-z0-9_]{0,63}$`; each value a string of at most 4 096 bytes, `{"values": […]}` (1 to 200 strings of at most 4 096 bytes, at most 65 536 bytes as a JSON array) or `{"all": "<regex>"}` (1 to 4 096 bytes); any other shape is 400 `field.type` at `/vars/<name>` ([structured values](#structured-variable-values-t07-031)) | names checked in byte order |
| `rate` (range) | boolean, default `true` | the rate chip |
| `filters` | at most 20 `{"name", "value"}`, each name `^[A-Za-z_][A-Za-z0-9_.]{0,99}$`, each value 1 to 200 characters of UTF-8 | the board's `f=` ([label filters](#label-filters-193)); the same on the LogQL routes |
| `step_ms` (instant) | 1 000 to 86 400 000 | the step of `$__interval`, `$__rate_interval` and the rate rewrite; without it an instant query is not rated |
| `from`, `to` (range) | the route's bounds | the window `to − from` of `$__range`, `$__range_s` and `$__range_ms` ([below](#range-macros)) |
| `range_ms` (instant) | 1 to 2⁵³ − 1; 400 `/range_ms` `field.range` outside | the window of the range macros (#563): boards and Explore send the panel's `to − from`; absent, a range macro is refused |
| `scrape_ms` (PromQL range and instant, LogQL range) | 15 000 to 86 400 000; 400 `/scrape_ms` `field.range` outside | the [data interval](#the-data-interval-and-the-least-step-888); absent, 15 s |
| substituted text | 2 MiB (2 097 152 bytes, the request-body limit) | the processing cap, counted before the text is built: in `Prepare` with the placeholder macros, and again in `Plan` with the macros at the resolved step (a `1500ms` is longer than the `1s` placeholder) |
| planned text | 65 536 bytes | checked on the final planned text only |

The raw text may be up to 128 KB because the planned text, not the raw text, is what has to fit
in 64 KiB: a long comment before a bare counter is sent as `rate(x_total[1m])`. A raw text between
64 and 128 KiB whose plan stays that long is accepted, planned, and then refused with 413. The
processing cap is a deliberate, bounded exception: a substituted text over 2 MiB is refused even
when a rewrite would shrink it.

### The rules, in order

1. **Substitution.** The raw bytes are scanned once, left to right, by the lexical states of the
   upstream PromQL lexer (`promql/parser/lex.go`):

   | State | Byte | Next |
   |---|---|---|
   | none | `"` / `'` / `` ` `` / `#` | in `"…"` / in `'…'` / in `` `…` `` / in a comment |
   | `"…"`, `'…'` | `\` | skip it and the next byte (a `$` there is not a reference) |
   | `"…"` | `"` or LF | none |
   | `'…'` | `'` or LF | none |
   | `` `…` `` | `` ` `` | none |
   | comment | LF or CR | none |

   A reference is `$NAME` or `${NAME}` with `NAME = [A-Za-z_][A-Za-z0-9_]*`. It is read in every
   state, except where a backslash skipped it. A reference in a comment is substituted, so
   `up # $r` still needs `$r`. Values are not rescanned, so a quote or a `#` in a value never
   changes the state.

   | Reference | Becomes |
   |---|---|
   | `$__interval` | the step, as a duration (`30s` at 30 000 ms) |
   | `$__rate_interval` | the rate window of the step (below) |
   | `$__range` | the window, as a duration of whole seconds ([range macros](#range-macros)) |
   | `$__range_s`, `$__range_ms` | the window in whole seconds, and in milliseconds, as integers |
   | any other `$__…`, or a name longer than 64 | itself, unchanged |
   | a name in `vars`, inside `"…"` or `'…'` | the value, encoded by the table below |
   | a name in `vars`, inside `` `…` `` | the value verbatim; a backtick, a CR or U+FFFD in it is refused (row 7b) |
   | a name in `vars`, inside a comment | the value verbatim; an LF or a CR in it is refused (row 7b) |
   | a name in `vars`, outside strings and comments | the value verbatim: it is query text by intent (`$q` with `q=sum(x)`) |
   | a name not in `vars` | itself; the plan is refused with `variable.missing` |

   A structured value (#289) is first written by its context
([structured values](#structured-variable-values-t07-031)); the text it gives is then encoded the
same way. A value written into a string opened by `"` or `'` is encoded so that the upstream parser reads
   it back as itself:

   | Byte or rune of the value | In `"…"` | In `'…'` |
   |---|---|---|
   | the string's own quote | `\"` | `\'` |
   | the other quote | `'` | `"` |
   | `\` | `\\` | `\\` |
   | 0x07, 0x08, 0x0C, 0x0A, 0x0D, 0x09, 0x0B | `\a`, `\b`, `\f`, `\n`, `\r`, `\t`, `\v` | the same |
   | any other byte 0x00–0x1F, and 0x7F | `\x` and two lowercase hex digits (`\x01`, `\x7f`) | the same |
   | any other ASCII byte | itself | itself |
   | U+FFFD | `\ufffd` | `\ufffd` |
   | any other non-ASCII rune | itself, its bytes unchanged | the same |

   Only the string's own quote is escaped: the upstream lexer accepts `\` followed by the opening
   quote only, so `\"` inside `'…'` is an unknown escape. For a value of ASCII only, the `"…"`
   column is Go's `strconv.Quote` without its quotes. The two recorded deviations from
   `strconv.Quote`:
   - a non-ASCII rune that `strconv.IsPrint` rejects (U+00A0, U+2028) is written as itself;
   - U+FFFD is written `\ufffd`, because the upstream lexer refuses a literal U+FFFD in a string.

   `FuzzEncodeQuoted` checks that the upstream `strutil.Unquote` gives back every valid UTF-8
   value in both forms, and `FuzzValueRoundTrip` that the planned text parses to a matcher with the
   value, or is refused.

   **Row 7b.** A value that cannot be written where it is referenced is refused before any I/O
   (before tenant resolution, the metric-types read and any upstream request). That is a
   backtick, a CR or U+FFFD inside a `` `…` `` string (a backtick would end it, Go's raw-string
   unquote drops a CR, and the upstream lexer refuses U+FFFD), or an LF or a CR inside a comment
   (either would end it). A macro's text is a duration or a number and is never checked. Missing
   variables (row 7) are reported first, and row 7b comes before the `step_ms` row.

   `Prepare` substitutes every macro as a placeholder (`1s` for the durations, `1` for
   `$__range_s` and `$__range_ms`), so the selectors are known before the step is.
2. **Shape.** The substituted text is parsed with the upstream PromQL parser
   (`github.com/prometheus/prometheus/promql/parser`): its top-level bare selector (a metric name
   with no offset, `@`, `anchored` or `smoothed`), every metric name, whether it calls
   `histogram_quantile`, and its value type. Any parse or type error gives the unknown shape; a
   parse failure never fails the plan.
3. **Rewrites**, behind `rate` (and only with a step):

   | Shape | Sent |
   |---|---|
   | bare selector of a histogram bucket (`…_bucket` whose type is histogram or unknown) | `sum by (le) (rate(<selector>[w]))`, histogram |
   | bare selector of a counter (type counter, or a name ending in `_total`) | `rate(<selector>[w])` |
   | anything else | as is; histogram when a `…_bucket` metric is read without `histogram_quantile` |

   A wrap sends the selector's exact bytes; bytes outside it (leading comments and blanks) are
   dropped. With `rate: false`, or an instant query without `step_ms`, a candidate is sent as is
   and reported as a candidate. The window is `w = max(step + S, 4 × S)` (#303) with the scrape
   interval `S` = `scrape_ms`, else 15 s: one scrape longer than the step, so
   consecutive windows overlap by one scrape and a short spike still shows, and at least four
   scrapes. `$__rate_interval` is the same window. It is written as the largest of `d`, `h`, `m`,
   `s` that divides it, else in `ms`: 5 s to 45 s give `1m`, 60 s gives `75s`, 2 m gives `135s`,
   5 m gives `315s`, 1 h gives `3615s`. Before #303 the window was `max(4 × step, step + S, 4 × S)`
   (4 min at a 60 s step), which smoothed short peaks away.
   With `scrape_ms` 60 000 a step of 1 min gives `4m`, and one of 5 min `6m`
   ([the data interval](#the-data-interval-and-the-least-step-888)).
4. **Size.** A planned text over 65 536 bytes is refused with 413 and the full plan.

### The data interval and the least step (#888)

Both are optional, 15 s to 1 d ([ADR-0092](../../designs/adr/0092-a-minimum-step-and-a-data-interval.md)). A
request without them is planned as before they existed, byte for byte.

| Member | Routes | What it does |
|---|---|---|
| `scrape_ms` | PromQL range and instant, LogQL range | How often the query's data arrives: the `S` of the rate window `max(step + S, 4 × S)`, in `$__rate_interval` and in the rate rewrite of a bare counter or histogram (`Inputs.ScrapeMs`, `RateWindowMs(step, scrape)`). For data that arrives once a minute, 60 000 makes a window hold at least four samples. It changes neither the step nor `$__interval` nor the range macros |
| `min_step_ms` | LogQL range | The least step of the grid, whose step comes from `width_px`: the first entry of the log ladder that is wide enough and not below it (`pulsusdb.LogGridMin`), so 2 min gives 5 min. A PromQL request names its step itself (`step_ms`) |

The volume route has neither (400 `field.unknown`). A server of the previous release refuses both members
the same way, so a client sends them only once every server knows them. An alert rule keeps its data interval as
[`scrapeMs`](alert-query-source.md#what-a-tick-sends).

### Range macros

`$__range`, `$__range_s` and `$__range_ms` (#291) are the request's window, `to − from`, not the
grid: the grid's start is aligned down to the step, the window is what the user chose. They do
not depend on the step, so the same window gives the same text at any step.

| Macro | Becomes | 6 h window | 1 500 ms | 400 ms | 90 499 ms |
|---|---|---|---|---|---|
| `$__range` | the seconds below as a duration: the largest of `d`, `h`, `m`, `s` that divides it | `6h` | `2s` | `1s` | `90s` |
| `$__range_s` | the window rounded to the nearest whole second, a half second up, and at least 1 | `21600` | `2` | `1` | `90` |
| `$__range_ms` | the window in milliseconds, exactly | `21600000` | `1500` | `400` | `90499` |

So `sum(increase(x_total[$__range]))` on a 6 h board is sent as `sum(increase(x_total[6h]))`, and
a window of a year as `[365d]`. A sub-second window is `1s`, never a zero range. The macros take
part in the processing cap and the planned-text limit as the step macros do: `Prepare` counts
them as their placeholders, `CheckCap` and `Plan` at their values, and a planned text that the
window makes longer than 65 536 bytes is refused with 413 and the plan.

The instant body has `at` and no `from` or `to`; its window is `range_ms` (#563), which boards and
Explore send with every instant request as the panel's `to − from`. With it the instant route
substitutes the range macros exactly as the range route does for the same window, so an Instant
bar chart of `sum by (pod) (increase(m[$__range]))` on a 1 h board sends
`sum by (pod) (increase(m[1h]))` at `at`, the text the range route sends for that window, and each
bar is the range route's value at the window's end. The range macros need no `step_ms`. Without
`range_ms` a range macro is refused before any I/O with 400 `/query` `query.no_window` (the
refusal table); every other refusal is unchanged, so a variable the request has no value for is
still `variable.missing`. The Go planner takes the window as `Inputs.RangeMs`; the alert
evaluator's rule queries set none, so a range macro there stays refused.

### What `planned` says

Both 200 bodies start with `planned` (`PlannedQuery`), and every error raised after planning
carries it too:

| Member | Meaning | The client |
|---|---|---|
| `query`, `bytes` | the text sent and its length | Explore's "Sent query" when it differs from the text run |
| `expanded` | the substituted text before the rewrite | Open in Query (#64) |
| `value_type` | the shape's type | — |
| `rate_candidate`, `rate_applied` | the rewrite could apply, and did | the step *rate, set by the server*; the `/s` unit |
| `histogram` | the result is histogram buckets | auto-vis rule 5 (heatmap) and rule 6 |
| `partition` | present and true only when the values are the parts of a whole (#175, T22 §4.5): a top-level `count by (L)` of anything, or a top-level `sum by (L) (rate(m[…]))` or `sum by (L) (increase(m[…]))` where `m` is a counter by its metadata (a `_total` suffix alone is not enough); L is exactly one label, `without` never counts; absent otherwise and for LogQL | auto-vis row 11 picks a pie for 2–6 parts of a whole |
| `step_ms`, `rate_window_ms` | the step planned at; the window of an applied rewrite | — |
| `rank` | present when the request sent `rank` and the text has a `topk` or `bottomk` anywhere: the set kept, or why the text ran per step ([Stable top-k](#stable-top-k)) | the panel's and Explore's rank note |
| `top` | present when the request sent `top` and the answer was cut ([Answers with many series](#answers-with-many-series)) | the PromQL page's "Top 50 of 412" |

### Refusals

The first refusal wins, in this order. Pointers escape `~` as `~0` and `/` as `~1`.

| Condition | Status | `fields` (pointer, key) | Message |
|---|---|---|---|
| `query` not UTF-8 (the body check) | 400 | `/query`, `field.range` | `query must be UTF-8` |
| `query` empty or over 131 072 bytes | 400 | `/query`, `field.range` | `query must be 1 to 131072 bytes` |
| more than 64 `vars` | 400 | `/vars`, `field.range` | `vars must have at most 64 entries` |
| a bad variable name | 400 | `/vars/<name>`, `field.pattern` | `a variable name must match ^[A-Za-z_][A-Za-z0-9_]{0,63}$` |
| a value over 4 096 bytes | 400 | `/vars/<name>`, `field.range` | `a variable value must be UTF-8 and at most 4096 bytes` |
| referenced variables without a value | 400 | one `/vars/<name>`, `variable.missing` per name, first reference first | `no value for variable $a, $b` |
| a referenced value that cannot be written where it is referenced (row 7b), or a structured value refused by its context (T07-031) | 400 | one `/vars/<name>`, `variable.unrepresentable` per name, first refused reference first | `the value of variable $a, $b cannot be written where it is referenced`, then ` (in <where>)` when the first refused reference was refused by its context ([structured values](#structured-variable-values-t07-031)) |
| more than 20 `filters` | 400 | `/filters`, `field.range` | `filters must have at most 20 entries` |
| a bad filter name | 400 | `/filters/<i>/name`, `field.pattern` | `a filter name must match ^[A-Za-z_][A-Za-z0-9_.]{0,99}$` |
| an empty, over-200-character or non-UTF-8 filter value | 400 | `/filters/<i>/value`, `field.range` | `a filter value must be 1 to 200 characters` (or `… must be UTF-8`) |
| PromQL only: `filters` with a text the upstream parser cannot read | 400 | `/filters`, `query.invalid` | `label filters need a query the planner can parse` |
| a macro in an instant query without `step_ms` | 400 | `/step_ms`, `field.required` | `step_ms is required for $__interval and $__rate_interval` |
| a range macro without a window (an instant query without `range_ms`) | 400 | `/query`, `query.no_window` | `$__range, $__range_s and $__range_ms need a time window, and the request has none` |
| the substituted text over 2 MiB | 413 | `/query`, `query.too_large_to_plan` | `the substituted query is over 2097152 bytes, the most the server processes`; `hint.reason: processing_cap`, no `planned` |
| LogQL only (row 9b): a `#` outside strings in the substituted or the planned text | 400 | `/query`, `query.invalid` | `unexpected '#' at byte <N>: LogQL has no comments`; `hint.position.offset` is N, the `#` in the raw text; no `planned` ([below](#row-9b-a-top-level--is-refused)) |
| the planned text over 65 536 bytes | 413 | `/query`, `query.sent_too_large` | `the planned query is over 65536 bytes`; the full `planned` (`bytes` is `len(planned.query)`) |

Every planning refusal has `code: invalid`. A reserved selector is 400 `virtual_unsupported`
([below](#reserved-selectors-t07-0-t07-020-v1)).

### Structured variable values ([T07-031](../../designs/technical/T07-scene-query-planner.md))

A board's defined variables (board spec v9, #289) send their picks as structured values; a plain
string is a variable the board does not define and is written as before, everywhere. The shared
package `server/internal/pulsusdb/vars` holds the forms (`vars.Value`), their bounds (`vars.Check`,
`vars.SelectionBytes`, the UTF-8 bytes of the values as `JSON.stringify` writes them) and how a
structured value is written (`vars.Render`); each language module fixes the context of every
reference as it scans.

| Form | JSON | Meaning |
|---|---|---|
| legacy | `"text"` | written as given, in every context (today's behaviour) |
| multi | `{"values": ["a", "b"]}` | literal picks, in order |
| All | `{"all": ".+"}` | the variable's All, as its regex (`allValue`, or `.*`); never expanded |

**Contexts (an allowlist).** The scanner fixes a context when a string opens, from the operator
before it (ASCII white space skipped, comments read as white space), or at a reference outside
strings. In LogQL it also tracks the pipeline stage: the first identifier after a top-level `|`
that is not `|=`, `|~` or `|>`.

| Language | Where | Operator before the string | Context |
|---|---|---|---|
| both | a matcher value inside `{…}` | `=`, `!=` / `=~`, `!~` | equality / regex |
| LogQL | a line filter (the token before `!=`, `!~` is not an identifier) | `\|=`, `!=` / `\|~`, `!~` | equality / regex |
| LogQL | a label-filter comparison: the stage is a label name, not a keyword below; across `,`, `and`, `or` until the next `\|` | `=`, `!=` / `=~`, `!~` | equality / regex |
| PromQL | a reference outside strings and comments | — | top level |
| — | anything else | — | refused, naming `json`, `logfmt`, `regexp`, `pattern`, `unpack`, `line_format`, `label_format`, `unwrap`, `drop`, `keep`, `decolorize`, `distinct`, `or filter`, `pattern filter`, `function argument`, `comment` or `top level` |

| Value | Regex | Equality | PromQL top level | Anything else |
|---|---|---|---|---|
| legacy `t` | `t` | `t` | `t` | `t` |
| `{"values": ["a"]}` | `(?-i:(?:a))`, `a` quoted by `regexp.QuoteMeta` | `a` | `a` if it is an unsigned number or a duration (`5m`, `1.5e3`, `0x1F`, `1h30m`), else refused (`top level`) | refused |
| `{"values": ["a", "b"]}` | `(?-i:(?:a\|b))`, in order | refused (`equality match`) | refused | refused |
| `{"all": "X"}` | `X` | refused | refused | refused |

The text is then encoded for its string exactly as a legacy value is (the quoting table above) and
checked by row 7b. Every structured value is one non-capturing group, so a quantifier, `|` or an
anchor after it cannot broaden it; the `(?-i:…)` wrapper keeps a template's `(?i)` off it, so
**picked values match exactly, including case**. No other flag needs resetting: quoted text holds
no `^`, `$`, `.` or quantifier.

**Regex positions.** In a regex a structured reference is refused inside a character class
`[…]` or a quantifier brace `{…}` (`regex class`), right after an unconsumed regex `\` (`regex
escape`), and inside `\Q…\E` (`regex quoted text`). The scanner reads the regex as the string
decodes it (`strconv.UnquoteChar`), with `]` first in a class as a literal and a POSIX class
`[:name:]` as one item.

**Probe guard (fails closed).** After the scanner accepts, Prepare renders each regex string with
a structured reference again, that reference as the probe `pulsusvarprobe<i>z` in the same
wrapper, and parses the decoded regex with `regexp/syntax` (Perl flags). The reference is kept
only if a literal node outside any class, without case folding, holds the probe as one run with
neither the wrapper's own text nor a brace beside it; a parse error, a missing probe, or the probe
text already in the regex refuses it (`regex`). Groups of literal picks are probed together in one
parse (they share their structure), the rest one at a time; the guard parses at most 8 MiB per
query (`vars.MaxGuardBytes`) and refuses what is left beyond that. The parser factors a common
prefix out of adjacent alternatives (`prod|$n`), so a reference is retried with probes of three
different first letters before it is refused.

Examples, PromQL (`unit:plan-parity` cases M, R and H of `wire/fixtures/plan/promql.json`):

| Text | `vars` | Sent or refused |
|---|---|---|
| `sum(up{instance=~"$n"})` | `{"n":{"values":["a:1","b.2"]}}` | `sum(up{instance=~"(?-i:(?:a:1\|b\\.2))"})` |
| `sum(up{instance="$n"})` | `{"n":{"values":["a","b"]}}` | refused (in equality match) |
| `sum(up{instance=~"$n"})` | `{"n":{"all":".+"}}` | `sum(up{instance=~".+"})` |
| `sum(rate(x_total[5m] offset $d))` | `{"d":{"values":["5m"]}}` | `… offset 5m))` |
| `up $op up` | `{"op":{"values":["and"]}}` | refused (in top level) |
| `sum(up{x=~"[$n]"})` | `{"n":{"values":["a-z"]}}` | refused (in regex class) |

### The variable values route

`POST /api/dash/v1/variables/values?tenant=<slug>` (`postVariableValues`, `query.read`) lists a
variable's values for the board's picker:

```
{"lang": "promql" | "logql", "query": "label_values(selector, label)", "from": <ms>, "to": <ms>,
 "vars"?: {…}, "limit"?: 1..10000 (default 1000)}
→ {"planned": {"label": "instance", "match": "<selector>" | null}, "values": [...], "completeness": {...}}
```

| Step | PromQL | LogQL | Refusal |
|---|---|---|---|
| 1 | the tenant, `from < to`, `limit`; `vars` (count, names, values) even for `label_values(label)` | the same, `to` at most 9 223 372 036 854 | the field errors |
| 2 | `varquery.Parse`: `label_values(label)` or `label_values(selector, label)` | the same | 400 `query.invalid` at `/query` |
| 3 | `prom.SubstituteSelector` (the rules above, macros left as written), then the upstream parser must read one metric selector | `logs.SubstituteSelector`, then exactly one `{…}` and no pipeline | `variable.*`, `field.*`; 400 `query.invalid` |
| 4 | the byte guard on the selector, before tenant resolution | the same | 400 `virtual_unsupported` |
| 5 | `LabelValues(label, match[] = selector)`, 10 s | `LogLabelValues(label, query = selector)`, cut to `limit` | as the label values routes; a restricted scope is 403 |

`planned.match` is the substituted selector (`null` for `label_values(label)`). Nothing is sent
upstream before step 5. The label values calls round the window as the completion routes do
(PromQL seconds, the start floored and the end raised to the minute; LogQL nanoseconds).

### Label filters (#193)

`filters` are the board's `f=` filters, which Explore applies ([T25-010](../../designs/technical/T25-inspector-and-pivots.md#t25-010--pivot-context)).
After substitution, and before the rate rewrite or the volume template, the planner adds each as
an equality matcher `name="value"` to **every** selector: each PromQL vector selector (found with
the upstream parser: `up` becomes `up{env="prod"}`, `x{a="1"}` becomes `x{a="1",env="prod"}`,
inside matrix selectors, subqueries and `offset`/`@` modifiers too) and each closed LogQL stream
selector outside strings (an unclosed one is left for PulsusDB to refuse). The matchers are
ANDed with the selector's own: nothing is replaced, so a clash matches nothing. Values are written
by the language's `"…"` table (the one variable values use), and a dotted name is quoted
(`{"service.name"="x"}`). `planned.expanded` stays the substituted text; `planned.query` carries the
matchers, and the cursor of a log page binds them. With filters, a PromQL text the upstream parser
cannot read is refused rather than sent without them; the filtered text counts against the 2 MiB
processing cap. The shared type and its checks are `server/internal/pulsusdb/labelfilter`.

### Positions

PulsusDB's error position is a byte offset into the sent text. The server maps it back to the raw
text through the segment maps (sent → filtered → substituted → raw), so `hint.position.offset` is always an
offset into what the user wrote ([T09-009](../../designs/technical/T09-query-editors.md)):

1. a byte copied from the raw text maps to itself; every byte of a substituted value maps to the
   start of its reference (`$r`);
2. the end of the whole text maps to the end of the raw text, when the text ends with copied or
   substituted bytes;
3. every byte of an inserted label filter maps to its insertion point (#193);
4. anything else has no position: every byte of a rewrite's prefix or suffix, its first byte
   included, and offsets out of range.

So for `x_total{job="a"}` sent as `rate(x_total{job="a"}[1m])`, PulsusDB's offset 19 is raw
offset 14; for `up{job="$r"}` with `r=ab`, offset 9 (inside the value) is 8, the start of `$r`; an
offset in `[1m])` has no position and the client underlines the whole text.

### Route order and security ([T06-029](../../designs/technical/T06-bff-architecture.md), T07-020)

| Step | What | On failure |
|---|---|---|
| 1 | the body: required members and ranges | 400 |
| 2 | range: the grid (`width_px` and the window) | 400 `range.too_long` |
| 3 | `Prepare` | the refusals above; nothing has been read |
| 4 | Classify, then the byte guard on the substituted text | 400 `virtual_unsupported`; no upstream request |
| 4b | resolve the step: `FloorStep(base step, floor)`; `CheckCap`: the processing cap with the macros at that step | 413 `processing_cap`; nothing has been read |
| 5 | the route deadline; tenant resolution | as before |
| 6 | metric types, only when the plan depends on them | never fails the request (below) |
| 7 | `Plan` | 413 with `planned` |
| 8 | the byte guard on the planned text (the authoritative check) | 400 `virtual_unsupported` with `planned` |
| 9 | the data scope (the full tenant, D12) | 403 `scope_denied` with `planned` |
| 10 | send `planned.query` | the upstream errors, with `planned` and the mapped position |

No step logs the raw text, the planned text or a variable value.

### Metric types

Whether a bare selector is a counter or a histogram depends on its type, which comes from
PulsusDB's metadata route. `Prepared.NeedsTypes` is true only when the answer can change the plan:
a bare selector whose name does not end in `_total`, or no bare selector, no `histogram_quantile`
and a `…_bucket` metric. `x_total`, `rate(x[5m])` and every refusal read no metadata.

`prom.TypesCache` holds one entry per tenant binding (organisation and binding ID): a read lasts
60 s, a failure is held 5 s, concurrent misses share one fetch (singleflight), and the fetch runs
on with its own 10 s timeout when a caller leaves. A plan waits at most 2 s; after that, or on a
failure, it plans without types (only names ending in `_total` are rated) and puts
`pulsus-dash: metric types unavailable, so only names ending in _total are rated (metric_types_unavailable)`
first in `completeness.warnings`. The fetch logs `metric_types_unavailable` at `warn` with the
binding slug and the error kind. One read asks for at most 10 000 metrics: a name past that has no
type, so only the `_total` rule rates it.

### Classify and the binding order ([T07 §4.1](../../designs/technical/T07-scene-query-planner.md), §4.3)

`Prepare` classifies the substituted text (T07 §4.1 step 1a) before the step is resolved: the
metric names among `ALERTS`, `ALERTS_FOR_STATE` (step floor 15 000 ms) and `pulsus_anomaly_score`
(300 000 ms) are reserved; the source is `virtual` when every name is reserved, `mixed` when some
are, else `pulsus_db`. The floor is the largest of theirs, and `FloorStep(step, floor)` is the
least multiple of the floor at least the step. Because variables are substituted before Classify
and only the step macros wait, a reserved name a variable introduces is found (`$m` with
`m=ALERTS` is `virtual`). In v1 nothing resolves to a virtual source, so the routes refuse any
query that is not `pulsus_db` before any I/O; selectors without a metric name and unparsable text
are left to the byte guard.

The binding order is the contract for the scene planner's Bind too (T07 §4.1): templates and
`{{entity}}` bindings are expanded, then the variables substituted, before Classify; only the step
macros wait for Resolve. v1 has no templates, so the fixture's classify group (V1–V5) proves the
order with variable values; the issue that implements scene Bind owes the gate
`unit:bind-classify-template` (a template binding `pulsus_anomaly_score{service="checkout",signal="latency"}`,
6 h at 1 600 px: `virtual`, floor 300 000 ms, final step 300 000 ms, `Plan` called with it).

**LogQL.** `logs.Prepare` (#116) substitutes, then classifies the stream selectors with the
in-house selector reader (not a parser) before the step is resolved; only the equality matcher
`source="pulsus-dash"` is reserved, and the routes refuse a `virtual` or `mixed` query before any
I/O, then run the T07-020 byte guard on the same text. LogQL reserved selectors have no step floor
(T07 §4.3), so Resolve is the identity. The binding order is the same: variables are substituted
before Classify, so `{source="$s"}` with `s=pulsus-dash` is `virtual`
([LogQL planning](#classify-the-selector-reader)).

### Fixtures

`wire/fixtures/plan/promql.json` holds the planner's cases, run by the Go planner
(`go test ./internal/pulsusdb/prom`) and by the client's StubApi mirror
([Query](../client/explore.md#the-stubapi-planner-mirror)), so the two cannot drift:

| Section | Holds |
|---|---|
| `plan` | one case per row: `name` (unique), `from` (the test it replaces, or `new`), `inputs`, `types`, `needs_types` (absent on a refusal before types), `shape`, `group` (cases of one group plan to one query: a panel and its rule), `classify`, `resolve`, exactly one of `planned` or `error`, and `to_source` pairs `[sent, raw or null]` |
| `kind_of`, `from_metadata`, `rate_window`, `durations`, `bytes` | the tables of the type rules, the window and the byte counts |
| `reserved` | texts and the reserved name the byte guard reports, or null |
| `functions` | the parser's stable functions; `go test ./internal/pulsusdb/prom -run TestFunctionTable -update` writes it |

The `plan` cases Q1–Q33 (`from: "new (#118)"`) are the value encodings: each string form, the
comment and its CR end, the row-7b refusals and their order, and the string literals the
upstream lexer refuses.

A string member that would be long may be a `Text`: `{"concat": [string | {"repeat": Text, "count": n}, …]}`,
expanded by both runners (the query, `planned.query`, `planned.expanded` and the shape's metric
names). Each case has one shape, the Go parser's; the stub reproduces it with the Lezer tree and
a type check of the parser's rules, with no exemption. To add a case, add a row with its expected
values and run both suites; a case the stub cannot reproduce because of a known limitation of its
type check (regular-expression dialect, string escapes, number lexing, grammar release) is added
with a note on the client page, not exempted.

### The parser boundary

The language modules are isolated by depguard rules in `server/.golangci.yml` (T06-028,
ADR-0018 §3, §4): `logs-isolation` and `prom-isolation` keep each module from importing the other,
and `modules-from-callers` lets only their callers import them (`internal/gateway` today; a
cross-signal caller joins that list in the issue that adds it, citing ADR-0018 §4). The self-test
fixtures `prom_in_logs.go.txt`, `logs_in_prom.go.txt`, `logs_in_core.go.txt` and
`prom_in_store.go.txt` prove the three rules fire (`server/scripts/check-depguard-fixture.sh`).

The depguard rule `promql-parser` (`server/.golangci.yml`) allows
`github.com/prometheus/prometheus` only in `internal/pulsusdb/prom`; the self-test fixture
`promql_parser_outside_prom.go.txt` proves it fires. The module is pinned at `v0.316.0`, the release
of the client's `@prometheus-io/lezer-promql` grammar. The package holds one parser created with
zero options (experimental functions, fill modifiers and unquoted UTF-8 names off), and never sets
a package global of the module. The package links the parser's storage dependencies; `make
go-licenses` lists them in `build/THIRD_PARTY_NOTICES.txt`.

There is no LogQL parser. The upstream LogQL parser package is licensed AGPL-3.0-only, which is
off the `ci:go-licenses` allowlist; its module needs `replace` directives that a dependent module
ignores, and pins a pre-release PromQL parser below `v0.316.0`. LogQL planning needs no parse
(ADR-0021 §5): the selector reader below finds what Classify needs, and the byte guard backs it.

### Stable top-k

Implements [SRF-079](../../designs/product/04-surfaces.md#srf-079--stable-top-k-over-the-visible-range),
[T07-032](../../designs/technical/T07-scene-query-planner.md) (§4.15) and
[ADR-0070](../../designs/adr/0070-stable-top-k-in-the-bff.md) (#543). PromQL evaluates `topk` and
`bottomk` at every step, so a range chart of `topk(10, X)` draws broken fragments of many series. A
range request may carry `rank` (`mean`, `max`, `p95` or `last`); the BFF then keeps one set of k
series over the whole window. Without `rank` the text runs as written, as before. The instant
route refuses `rank` (400 `/rank` `field.unknown`), and a value outside the four is 400 `/rank`
`field.range`; both come before any upstream request. The alert evaluator and backtests send none.

**The spine** (`internal/pulsusdb/prom/rank.go`, `readSpine`). After the rate switch, `prom.Plan`
parses the filtered text and walks down from its root while it finds parentheses, `sort` and
`sort_desc`, unary minus (unary plus is ignored), and `+ - * /` with a number literal on either
side, until it reaches a `topk` or `bottomk`:

| Raw text | Sent | `planned.rank` |
|---|---|---|
| `topk(10, x)` | `x` | `{applied: true, op: topk, k: 10, by}` |
| `sort_desc(bottomk(3, x))` | `x` | bottomk 3, then sorted by the statistic, descending |
| `1 - topk(5, a / b)` | `a / b` | topk 5, then `1 - v` at each point |
| `-1 * topk by (ns) (2, x)` | `x` | `grouped: true`, then `-1 * v` |
| `topk(1001, x)`, `topk(scalar(y), x)`, `topk(2.5, x)` | as written | `{applied: false, reason: k}` |
| `sum(topk(5, x))`, `topk(5, x) > 3`, `topk(5, x) or y` | as written | `{applied: false, reason: shape}` |
| `rate(x[5m])`, or a text that does not parse | as written | absent |

`k` must be a number literal, an integer from 1 to 1000 (variables are substituted first, so
`topk($k, x)` with `k=5` ranks 5). The sent text is the exact bytes of the top-k's inner expression,
one segment, so an error position in it maps back to the raw text by its offset; `expanded` keeps
the whole text, and the 65 536-byte limit applies to what is sent.

**The selection** (`SelectRanked`). The route reads every series of the inner expression, computes
its statistic over its present points, and keeps the k best of each group (the `by` labels, or
every label but the `without` labels and `__name__`), at most k series per group in memory:

| Statistic | Value |
|---|---|
| `mean` | as `avg_over_time`: any NaN, or both +Inf and −Inf, is NaN; else an infinity wins; else a Kahan-compensated mean that switches to an incremental mean before the sum would overflow |
| `max` | the largest value, NaN skipped |
| `p95` | as `quantile_over_time(0.95)`, NaN skipped (a selection, not a sort) |
| `last` | the last value, NaN skipped |

**Finite samples** (#549). `rank_finite: true` beside `rank` ranks on finite samples only, as a
reducing panel's reducer reads them: `last`, `mean` and `max` (and `p95`) skip NaN and ±Inf, so
`last` is the last finite value and `mean` the mean of the finite values; a series with no finite
sample ranks as NaN. Board bar charts, pies, bullets, gauges, bar gauges and range stats and
tables send it when they rank by their reducer; range charts, Explore and an explicit `rankBy` do
not. Without `rank` it has no effect. With A `[1, +Inf]` and B `[100, 100]`, `topk(1, …)` by `last`
keeps A, and with `rank_finite` keeps B.

`topk` keeps the largest and `bottomk` the smallest; a NaN statistic (a series with no value
included) is never kept before a number, and a tie goes to the label set that sorts first. The kept
series stream in upstream order. Then the outer operations apply, innermost first, at each present
point, in float64 as PromQL does (`x/0` is ±Inf, `0/0` NaN): arithmetic and negation drop
`__name__`; `sort` and `sort_desc` reorder by the statistic of the new values, NaN last. Two kept
series that share a label set once the name is dropped merge when they never overlap, and answer
422 `too_broad`, "vector cannot contain metrics with the same labelset", when both have a point at
one step (PromQL's error).

**Fallback and errors.** A read of the inner expression that is cut (`MaxPoints`, or any
truncation the completeness reports) is never ranked: the route closes it, plans the text without
`rank` and sends it as written, within the same `timeout_ms`; `planned.query` is that text and
`planned.rank` is `{applied: false, by, reason: too_many, series: n}` with the count read before
the cap (the log line `promql_rank_fallback` records it). An upstream error while reading, or the
collision, answers the full error envelope with `planned`; nothing is streamed until the read
ends, so a ranked response's first byte comes after the whole inner read. JSON and DSF stream the
kept set the same way.

| Member | When |
|---|---|
| `applied`, `by` | always |
| `op`, `k` | applied |
| `grouped` | applied, with a `by` or `without` clause |
| `reason` | declined: `k`, `shape` or `too_many` |
| `series` | `too_many`: the series read before the cap |

Measured on the development PulsusDB (ADR-0070): reading the inner expression costs about what the
per-step query costs (1.5 s for 217 series over 6 h at 60 s), and the selection takes about 6 ms
for 577 series × 1 008 points by p95 (`bench:stable-topk-select`,
`go test ./internal/pulsusdb/prom -bench StableTopKSelect`).

### Answers with many series

Implements [T07-043](../../designs/technical/T07-scene-query-planner.md). A range request may carry `top: {k, by}`: whatever the text is, the answer has the `k` (1 to 1000) highest series by `by`, over the whole
window, and `planned.top` says of how many. Unlike `rank` it reads nothing in the text: the text is sent as it is planned, and a top of its own is ranked first, and cut at its own end: of the lowest 100 the 60 lowest. Without `top` every series is in the answer. The PromQL page sends it; boards, alerts and programs don't unless they ask.

| `gateway/top.go` | `prom/rank.go` |
|---|---|
| `topOf` checks the request; `topCut` cuts, and asks the source again where it has to | `SelectTop` reads a stream and holds at most `k` series; `TopAsOf` and `TopAtEach` are the texts for the source |

`planned.top` is there only when something was cut:

| `planned.top` | What it means |
|---|---|
| `{k, by, series: 412}` | the highest `k` of 412 |
| `{…, partial: true, as_of}` | The source doesn't give all series: `series` is how many it gave, so there are more. It chose the highest itself, over a time as long as the window that ends at `as_of` (ms) |
| `{…, partial: true}` | It refuses that too. These are the highest of each moment: they come and go, and in all there are more than `k` |
| `{…, chosen: 702}` | A top for each moment took 702 series in all, the source's or one that the text has itself (`topk` that isn't ranked). Cut to `k` by an average, most moments would have no line. Up to 500 (`MaxAtEach`) are given, those that were in it the most often. When the source cuts even that, what it gave is given as `partial`, and no choice is asked for |

A source doesn't give all when its answer is cut (its own limit, or `MaxPoints`, 5 million) or is larger than `DataBody` (256 MB). It is then asked, where X is the text as planned:

```
(X) and topk(k, avg_over_time(((X) <= +Inf)[window:step] @ as_of))
```

The comparison leaves out moments without a number (0/0 while nothing comes in), which don't count in `SelectTop` either; an infinity does. `@` fixes the choice, so each step has the same series, and the same `as_of` gives them again. When that is refused (`query_invalid`, `too_broad`) it is asked for `topk(k, X)`. The choice has a `timeout_ms` of its own, so a request can take twice as long. If it has no answer either, the error has `hint.many`, for the next request to repeat. `max`, `p95` and `last` go by `max_over_time`, `quantile_over_time(0.95, …)` and `last_over_time`.

| Member of `top` | For |
|---|---|
| `many: {series, as_of?, each_moment?}` | what `planned.top` said before. The first read is left out then, so a refresh is one read, not two or three. Without `as_of` the choice is made anew, at the end of the window |
| `buckets: true` | an answer that has nothing but the buckets of a histogram (`le`) isn't cut: it is drawn as one picture |
| `rest: "sum"` or `"range"` | what else is given of the series that are left out ([below](#what-is-left-out)). Not with `keep` |
| `keep: [key, …]` | these series instead of the highest, as the lines of a day before are read beside those of now. `planned.top` is absent then, unless `partial` |

A histogram that is sent as its rate (`sum by (le)`) is never cut: it is one picture of all its buckets. Positions of errors stay those of the raw text. The log line `promql_top_at_source` counts the second reads. Tests: `unit:top-select`, `unit:top-texts`, `itest:top`, `itest:top-many`.

#### What is left out

Implements [T07-044](../../designs/technical/T07-scene-query-planner.md) (`prom/rest.go`). `planned.top.rest` says what the answer has:

| `rest` | The answer |
|---|---|
| `sum` | the `k` highest and, last, one more series without labels: what the others add up to at each step. It isn't there when nothing was left out, nor when the source gave only a part (`partial`): the sum would be of that part |
| `range` | three series in place of any, whatever `k` is: those with the label `range` = `highest`, `average` and `lowest`, over all series at each step. `series` is of how many |

`SelectRange` holds none of the series that it reads. A moment without a number counts for nothing beside one, and stays one where there is none. Where the source doesn't give all series it works the range out itself, in one read, and `series` is then the most that a step had:

```
label_replace(max((X) <= +Inf), "range", "highest", "", "") or label_replace(avg(…), …) or label_replace(min(…), …) or label_replace(count(…), …)
```

Tests: `unit:top-rest`, `itest:top-rest`.

## LogQL planning

`logs.Plan` (`server/internal/pulsusdb/logs`, the LogQL module of ADR-0018) is pure and imports
only the standard library. LogQL needs no metric types, so the whole plan runs before any I/O,
tenant resolution included, and never logs or returns the query text or a value in an error.
The fixture `wire/fixtures/plan/logql.json` holds its cases, run by `go test
./internal/pulsusdb/logs` and by the client's mirror `client/src/api/stub/logsPlan.ts`
([Query](../client/explore.md#the-stubapi-planner-mirror)).

### LogQL inputs and limits

The inputs, limits and refusal messages are the PromQL ones ([inputs](#inputs-and-limits),
[refusals](#refusals)), byte for byte, so the client maps both languages the same way: `query` 1 to
131 072 UTF-8 bytes, at most 64 `vars`, values at most 4 096 bytes, the 2 MiB processing cap
(counted in `Prepare` with the `1s` placeholder and again at the step), and 65 536 bytes for the
planned text. The step is the grid step (`step_ms` of `planned`); there is no `rate` member (a
`rate` in the body is 400 `/rate` `field.unknown`). Line limits are not a text rewrite: `limit`
stays a request member, sent as the upstream `limit` parameter, as the reference LogQL clients send
it.

### Substitution by the LogQL lexical rules

The raw bytes are scanned once, left to right, with a state:

| State | Byte | Next |
|---|---|---|
| none | `"` / `` ` `` | in a `"…"` string / in a `` `…` `` string |
| `"…"` | `\` | skip it and the next byte |
| `"…"` | `"` or LF | none |
| `` `…` `` | `` ` `` | none |

There is no comment state: PulsusDB's LogQL has no comments ([below](#pulsusdbs-logql-lexer-121)).
Outside strings a `#` is an ordinary byte to the scan, and row 9b then refuses the text.

A reference `$NAME` or `${NAME}` is recognised in every state, except where a backslash skipped
its `$` inside `"…"`:

| Reference | Becomes |
|---|---|
| `$__interval`, `$__rate_interval` | the step, and PromQL's rate window at the step (`max(step + S, 4 × S)`, #303, `S` the [data interval](#the-data-interval-and-the-least-step-888), else 15 s; one board means one window); `1s` in `Prepare` |
| `$__range`, `$__range_s`, `$__range_ms` | the window `to − from` of the range or volume request, by the PromQL rule ([range macros](#range-macros)); `1s`, `1` and `1` in `Prepare` |
| any other `$__…` (`$__auto`), or a name longer than 64 | itself, unchanged; PulsusDB refuses it with a mapped position |
| a name in `vars`, inside `"…"` | the value, encoded by the table below |
| a name in `vars`, inside `` `…` `` | the value verbatim; a backtick or CR in it is refused (row 7b) |
| a name in `vars`, outside strings | the value verbatim: it is query text by intent (`$q` with `q={app="x"}`) |
| a name not in `vars` | itself; the plan is refused with `variable.missing` |

A reference after a `#` is top-level text (`{app="x"} # $a` needs `$a`); the text is then refused by
row 9b. Values are not rescanned (`a=$__interval` is sent as typed). A value written into a `"…"`
string is encoded so that it reads back as itself:

| Byte or rune of the value | Written |
|---|---|
| `"` | `\"` |
| `\` | `\\` |
| 0x07, 0x08, 0x0C, 0x0A, 0x0D, 0x09, 0x0B | `\a`, `\b`, `\f`, `\n`, `\r`, `\t`, `\v` |
| any other byte 0x00–0x1F, and 0x7F | `\x` and two lowercase hex digits (`\x01`, `\x7f`) |
| any other ASCII byte | itself |
| any non-ASCII rune, U+FFFD included | itself, its bytes unchanged |

For a value of ASCII only this is Go's `strconv.Quote` without its quotes. The one recorded
deviation: for a non-ASCII rune that `strconv.IsPrint` rejects (U+00A0, U+2028), `strconv.Quote`
writes `\u…` and the planner writes the rune itself. Both forms unquote to the same value, and the
client's mirror needs no Unicode tables to stay byte-identical. `FuzzEncodeDQ` checks that
`strconv.Unquote` gives back every valid UTF-8 value. U+FFFD is written as itself in `"…"` and in
`` `…` ``: PulsusDB's LogQL lexer accepts it in both (unlike the PromQL lexer, which refuses it), so
`{app="$a"}` with `a=x\ufffdy` is sent as the 13 bytes `{app="x` U+FFFD `y"}`.

**Row 7b.** A value that cannot be written where it is referenced is refused before any I/O with
400, one `/vars/<name>` `variable.unrepresentable` per name (distinct, first reference first), and
the message `the value of variable $a cannot be written where it is referenced`: a backtick or a
CR inside a `` `…` `` string (a backtick would end it, and a raw string drops its CRs). Missing
variables (row 7) are reported first.

### Row 9b: a top-level `#` is refused

`hashAt` finds the first `#` outside `"…"` and `` `…` `` by the states above (a backslash in `"…"`
skips the next byte, and an LF ends an unterminated `"…"`). It reads the substituted text, never the
raw text and the values apart, so a `#` that a value brings in is found. Two checks run, both before
any I/O:

1. `Prepare` checks the substituted text, after row 9 and before Classify. A text that holds both a
   `#` and a reserved selector is refused here as `query.invalid`, never as `virtual_unsupported`.
2. `Plan` checks the final planned text again, after the volume template and before row 10. Macros
   and the template add no `#`, so this check fires only if `Prepare` was bypassed; it is the
   final-text guarantee.

The refusal is 400, `code: invalid`, one field `/query` `query.invalid`, the message `unexpected
'#' at byte <N>: LogQL has no comments` and `hint: {"position": {"offset": N}}`, with N the `#`
mapped back to the raw text by the [three rules](#positions) (a `#` inside a value maps to the
reference's start). An offset with no position would give the message `unexpected '#': LogQL has no
comments` and no hint. No `planned` is written. Examples from the fixture:

| Case | Text (vars) | Outcome |
|---|---|---|
| H1 | `# x` CR `{source = "pulsus-dash"}` | refused at 0: a CR does not end anything, and the selector is never sent |
| H2 | `$q` with `q={app="x"} # c` CR `{ source = "pulsus-dash" }` | refused at 0, the reference's start |
| H4 | `{app="$a"} # c` with `a=xyz` | refused at 11 (the substituted text has it at 12) |
| H5, H6 | `{app="x"} \|= "#"`, `` {app="x"} \|= `#` `` | planned as is: the `#` is inside a string |
| H8 | `{app="x\"#"}` | planned as is: the escaped quote does not end the string |
| H9 | `{app="x` LF `# c` | refused at 8: the LF ended the unterminated string |
| H12 | `{app="x"} # y` | refused at 10, though it names no reserved selector |

The refusal matches PulsusDB 0.0.13's own (`unexpected '#' at byte N: expected a valid LogQL
token`), but the planner does not depend on it: a later PulsusDB that accepted comments could never
run a selector that Classify skipped (T07-020). [T09-002](../../designs/technical/T09-query-editors.md)
records this pre-dispatch refusal as a fail-closed guard, not a validity decision.

### PulsusDB's LogQL lexer (#121)

The `logql-lexer` contract subtest ([testing](../development/testing-pulsusdb.md#the-logql-lexer-contract-subtest))
pins what PulsusDB 0.0.13's LogQL lexer does with the bytes the planner relies on (native `GET
/api/logs/v1/query_range`, 2026-11-23; F is U+FFFD):

| Question | Probe texts | Answer |
|---|---|---|
| Does a `#` start a comment, and does it end at CR? | P1 `{app="xyz"} # c`, P2 `# c` CR `{app="x"}` | There are no comments: outside a string, `#` is refused at its own byte, whatever follows (`unexpected '#' at byte 12` and `at byte 0: expected a valid LogQL token`). Inside `"…"` and `` `…` `` it is content |
| U+FFFD in `"…"`? | P6 `{app="xFy"}`, P8 the same with ` )` | accepted (200, empty streams); the string ends at its own quote (`unexpected trailing input at byte 14`) |
| U+FFFD in `` `…` ``? | P7 ``{app=`xFy`}``, P9 the same with ` )` | accepted, the same way |

So the planner models no comment and refuses a `#` itself, fail closed for T07-020, and writes
U+FFFD as itself.

### Classify: the selector reader

`logs.Classify` reads every stream selector `{…}` outside strings, with the lexical units of the
substitution: spaces are SP, HT, CR and LF; a `"…"` string ends at its closing quote, or before an
LF or the end (unterminated); a `` `…` `` string ends at its backtick or the end. LogQL has no
comments, so no text is skipped: a `#` is an "other" byte, and a selector after it is always read.
Inside a selector, only spaces are skipped between tokens:

| Token | Bytes |
|---|---|
| NAME | `[A-Za-z_][A-Za-z0-9_]*`, or a string (a quoted label name), decoded |
| OP | `=~`, `!~`, `!=`, `=` (longest first) |
| STR | a string, decoded: `"…"` by Go's `strconv.Unquote` (an invalid escape or an unterminated string gives no value), `` `…` `` verbatim with every CR removed |
| `}` | ends the selector; the end of the text also ends it |
| other | one byte |

| State | NAME | OP | STR | other |
|---|---|---|---|---|
| no name | a name | no name | a name (decoded) | no name |
| a name | a new name | a name and an op | a name (decoded) | no name |
| a name and an op | a new name | no name | a matcher, then no name | no name |

A selector is reserved when one of its matchers has the name `source`, the op `=` and the value
`pulsus-dash`, all decoded. The source is `pulsus_db` with no reserved selector, `virtual` when
every selector is reserved, else `mixed`; the reported name is `source="pulsus-dash"`. Examples
from the fixture's `classify` group:

| Case | Text (vars) | Source |
|---|---|---|
| L1 | `{source="pulsus-dash"}` | `virtual` |
| L2 | `{source="pulsus-dash", kind="alert_transition"} \|= "x"` | `virtual` |
| L3 | `{source=~"pulsus-dash"}` | `pulsus_db` (only the equality matcher is reserved) |
| L4 | `{source="$s"}` with `s=pulsus-dash` | `virtual` |
| L5 | `sum(count_over_time({source="pulsus-dash"}[$__interval])) + sum(count_over_time({job="a"}[$__interval]))` | `mixed` |
| L6 | `{ source = "pulsus-dash" }` | `virtual` (the byte guard alone misses it) |
| L10 | `{app="x"} \| source="pulsus-dash"` | `pulsus_db`: a label filter is not a selector; the byte guard refuses it |
| L12 | `# {source="pulsus-dash"}` LF `{app="x"}` | `mixed` (both selectors are read); `Prepare` refuses the text by row 9b at 0 first |
| L20 | `{app="x" source="pulsus-dash"}` | `virtual`: after a missing comma the next name starts a new matcher (fail closed) |

The routes run Classify, then the byte guard, on both texts: the substituted text right after
`Prepare` (an early refusal without `planned`) and the planned text after `Plan`. The planned
text's classification is the authoritative one, because a macro can change a decoded value:
`{source="pulsus\x${__interval}dash"}` reads `pulsus\x1sdash` (an invalid escape) at the
placeholder and `pulsus-dash` at a two-day step, so it is refused at the last check, with
`planned`. The byte guard stays behind Classify as the T07-020 backstop: it still refuses the
bytes `source="pulsus-dash"` inside a string or a label filter, and `ALERTS` as a word.

### The volume template

On the volume route `Plan` (`KindVolume`) wraps the substituted text in the fixed template of #65
(T07-002, T07 §0), byte for byte:

```text
sum by (level, detected_level) (count_over_time(<expanded>
| drop __error__ [<VolumeRange(step)>]))
```

`VolumeRange` is `<s>s` for a step of whole seconds (`[5s]`, `[60s]`, every grid step) and `<ms>ms`
otherwise. The newline ends the text. The 65 536-byte limit counts the template (72 bytes at 5 s): a 65 500-byte text plans on the range route and
is refused with 413 on the volume route.

### What LogQL `planned` says

Every LogQL body carries `planned` (`LogqlPlannedQuery`): after `kind` on the range bodies, first on
the volume body (`LogqlVolumeResponse`); every error raised after planning carries it too.

| Member | Meaning |
|---|---|
| `query`, `bytes` | the text sent (on the volume route, the template around `expanded`) and its length |
| `expanded` | the substituted text |
| `step_ms` | the step planned at: the grid step |

`ErrorBody.planned` is the PromQL `PlannedQuery` or the LogQL `LogqlPlannedQuery`; the two closed
schemas exclude each other.

### LogQL positions

PulsusDB's position is mapped back to the raw text by the [three rules](#positions). Both the
volume prefix and the volume suffix are added text, so an offset inside either, the suffix's first
byte (its LF) included, has no position, and neither has the end of the composed text. This
replaces #65's clamp to the end of the text: for `{app="x"` on the volume route, offset 57 (in the
suffix) and offset 47 (in the prefix) have no position and keep their message, and the client
underlines the whole query; offset 50 is raw offset 2. When the offset maps, the first `at byte <N>`
of the message is rewritten to the raw offset: `{app="$a"}` with `a=xyz` and `parse error at byte 8`
(inside the value) gives position 6 and `parse error at byte 6`.

### LogQL route order ([T06-029](../../designs/technical/T06-bff-architecture.md), T07-020)

| Step | What | On failure |
|---|---|---|
| 1 | the body: required members and ranges; range: `limit`, `direction`, the `cursor` pattern | 400 |
| 2 | the grid, whose end must not pass the supported time range | 400 |
| 3 | `logs.Prepare` with the grid step, row 9b included | the refusals (row 9b: 400 `query.invalid` at the `#`); 413 `processing_cap` without `planned` |
| 4 | Classify, then the byte guard, on the substituted text | 400 `virtual_unsupported`, no `planned` |
| 4b | Resolve (the identity) and `CheckCap` at the step | 413 `processing_cap` |
| 5 | `Plan`: row 9b on the final text, then the size | 400 `query.invalid` at the `#`, no `planned`; 413 `query.sent_too_large` with the full `planned` |
| 6 | Classify, then the byte guard, on the planned text (the authoritative check) | 400 `virtual_unsupported` with `planned` |
| 7 | range with a cursor: the cursor against `planned.query` | 400 `cursor.invalid` or `cursor.mismatch` with `planned` |
| 8 | the route deadline; tenant resolution | as before, with `planned` |
| 9 | the data scope (the full tenant, D12) | 403 `scope_denied` with `planned` |
| 10 | send `planned.query` | the upstream errors, with `planned` and the mapped position |

Steps 1 to 7 make no I/O and read no tenant. No step logs the raw text, the planned text or a
variable value. The log completion routes are not planned and keep the byte guard alone.

## What the binding decides

Each upstream request is decorated from the tenant binding only. No header of the browser's
request is forwarded.

| Binding field | Upstream request |
|---|---|
| `datasource_url` | the base URL; a path prefix is kept (`http://h/prefix` → `http://h/prefix/api/v1/query_range`) |
| `scope_org_id` | `X-Scope-OrgID: <value>`, only when set |
| `database` | `X-Pulsus-Database: <value>`, only when set |
| `credentials_ref` | `Authorization: Basic base64(user:password)`, only when set |
| `kind` | must be `pulsusdb`; anything else is refused with 503 `datasource_config` |

Every request also carries `Accept: application/json` and `User-Agent: pulsus-dash/<version>`.
`Accept` is chosen in one place (`acceptHeader` in `source.go`), and a 2xx body is decoded by the
decoder its `Content-Type` selects (`formatOf`; JSON is the only one today, any other type is
`upstream_error`). A second body format can be added there without changing the methods.

### Credentials

`credentials_ref` is a secret reference (`env:NAME` or `file:/absolute/path`,
[T19-010](../../designs/technical/T19-deployment.md)) resolved per request in the server's
environment. The secret must be `user:password` with a non-empty user, and the password must be
**at least 8 bytes and not a number**: neither it nor its space-trimmed form may parse with Go's
`strconv.ParseFloat`, which covers signs, decimals, exponents, hex floats, `Inf`, `NaN` and
underscores. A number outside the float64 range (`1e999`, which ParseFloat answers with `ErrRange`)
counts as a number too (`core.WeakPassword`). A credential that is missing, malformed or weak is refused
before any request: 503 `unavailable` with `hint.reason: datasource_config`, and one log record
`msg=pulsusdb_credentials_weak tenant=<slug>` without the value.

The same rule is checked earlier where it can be:
- `migrate`, when it seeds an empty database and `datasource.credentials_ref` resolves in its
  environment, fails with `config: datasource.credentials_ref: the PulsusDB password must be at
  least 8 characters and must not be a number`. An unresolvable reference is accepted there,
  because `migrate` stores only the reference.
- `pulsus-dash config check` (for `serve`) fails with the same message; `--for migrate` prints it
  as a warning.

A Postgres constraint cannot check this: `tenant_bindings` stores the reference, never the value.

## Upstream requests

| Method | PulsusDB request | Parameters |
|---|---|---|
| range | `POST /api/v1/query_range` (form) | `query` (byte for byte, T07-002), `start`, `end` (seconds, `.mmm` only when not whole), `step` (whole seconds), `timeout` |
| instant | `POST /api/v1/query` (form) | `query`, `time`, `timeout` (also an alert rule's PromQL tick) |
| series | `POST /api/v1/series` (form) | `match[]` in order, `start`, `end` (whole seconds: start floored, end raised), `limit` |
| labels | `POST /api/v1/labels` (form); on a 405 or a 400, the same request once as `GET` | `match[]`, `start`, `end` (whole seconds snapped to the minute: start floored, end raised, at least one minute apart), `limit` |
| label values | `GET /api/v1/label/<name>/values` | as labels; a name that is not a legacy label name (`[a-zA-Z_][a-zA-Z0-9_]*`) is sent in its `U__` form |
| metadata | `GET /api/v1/metadata` | `metric` (if set), `limit` |
| check | `GET /api/v1/status/runtimeinfo` | — |

These are the request shapes that the clients PulsusDB has been tested with send: the method of
`labels`, whole-second completion windows and the label-name escaping follow them. The `U__` form
writes `U__`, then each character as itself when it is a letter, a digit after the first position,
`__` for `_`, and `_<hex code point>_` otherwise (`_FFFD_` for invalid UTF-8): `http.status` is
`U__http_2e_status` and `μs` is `U___3bc_s`. The path therefore never holds a percent escape.

The LogQL methods have their own table ([LogQL in the PulsusDB client](#logql-in-the-pulsusdb-client)).

### Deadlines and the `timeout` parameter

Every route sets its deadline on the request's context ([T06-010](../../designs/technical/T06-bff-architecture.md)):
`timeout_ms` for the query routes, 10 s for the completion routes and 5 s for the check. The
deadline bounds tenant resolution, the wait for a tenant slot, every attempt, every retry sleep
and every body read. When it passes before PulsusDB answered, the route answers 504.

For the range and instant routes, each attempt sends `timeout=<remaining − 100 ms>ms`, computed
just before it is sent, so PulsusDB stops work the browser no longer waits for. An attempt with
less than 100 ms left is not sent: 504 `upstream_timeout`.

Each [priority class](#priority-classes) has its own transport, so the classes never share
connection capacity: the interactive one keeps at most 64 connections per host, the alerting one
has no per-host cap (its lanes bound it, `alerting_concurrency` per binding). Each dials and
handshakes within 5 s and waits at most 125 s for response headers, and the client has an absolute
130 s backstop. A redirect is not followed: it is a protocol error.

### Retries ([T06-009](../../designs/technical/T06-bff-architecture.md))

| Outcome of an attempt | Retried |
|---|---|
| connection failure before any response (refused, reset, EOF, TLS) | yes |
| `503` with `errorType: "unavailable"` | yes (the body is read through the redactor; a body that stalls past the deadline is 504, a cut, oversized or malformed one is 502 `upstream_error`, neither retried) |
| `503` with `errorType: "timeout"` (504 `upstream_timeout`), another `503` (502 `upstream_unavailable`), `504`, `400`, `401`, `403`, `422`, `429` or any other status | no |

A retry needs all of: fewer than 3 attempts so far; the cluster's retry budget, where the retries
of the last 10 s (counted per `scheme://host:port` and [priority class](#priority-classes),
including this one) stay within 10 % of its requests; and a backoff of 50 ms + random × 350 ms that, plus 100 ms, fits in the remaining
deadline. Requests are never sent twice in parallel. The data-source check makes one attempt.
Go's HTTP transport also replays a `GET` by itself when a kept-alive connection turns out to be
closed before the request was answered.

### Tenant concurrency

At most `pulsusdb.tenant_concurrency` calls (default 16, 1 to 1024) are in flight per tenant
binding ([T06 §4.10](../../designs/technical/T06-bff-architecture.md)). A call waits at most 50 ms
for a slot, then fails with 429 `budget_exhausted`, `hint.reason: tenant_concurrency` and
`Retry-After: 1`. A range stream holds its slot until the response is written or abandoned.

### Priority classes

Each call has the class of its request's priority ([T16-010](../../designs/technical/T16-alert-evaluator.md),
T06 §4.10). Each class has its own lane of slots per binding and its own retry budget per cluster:

| Class | Calls | Slots per binding | Waiting for a slot | Retry budget |
|---|---|---|---|---|
| interactive | the routes (boards, Explore, completion, metadata, the check), the rule preview, backtests (`core.PriorityBacktest`, #578) and any priority but alerting and the probe | `pulsusdb.tenant_concurrency` (16) | 50 ms, then `KindBusy` (429 `budget_exhausted`) | `scheme://host:port` + interactive |
| alerting | alert rule ticks and the [alert query source](alert-query-source.md)'s metric types (`core.PriorityAlerting`) | `pulsusdb.alerting_concurrency` (32, 1 to 1024) | until the context ends, never shed; at the deadline `KindTimeout` | `scheme://host:port` + alerting |
| alerting probe | the [prober's](alert-query-source.md#the-prober) `RuntimeInfo` (`core.PriorityAlertingProbe`, #593) | 1, reserved, beside the alerting lane's slots | as alerting | the alerting class's |

The classes also have separate HTTP transports, each with its own connection pool: board queries
hung across every binding of a host cannot hold the connections a tick needs, nor ticks the
boards'. Board queries that hold every interactive slot never delay a tick, and board retries never use up
the alerting budget. Every log record carries `class`.

The probe slot is part of the alerting lane: it uses the alerting transport and retry budget, but a
probe never takes one of the 32 rule slots and a rule query never takes the probe slot, so a probe
answers while every rule slot is held by hung ticks. Only `RuntimeInfo` may use it: any other route
with `PriorityAlertingProbe` is refused with `KindConfig` and no request is sent.
`TestProbeSlotReserved` holds this.

A backtest's reads ([backtest route](alert-rules-api.md#backtest)) carry `core.PriorityBacktest`:
its range reads, the metric types read of its plan, and their retries all run in the interactive
lane and budget, never the alerting one (T16-010), so a long backtest can be refused with 429 but
can never delay a tick. `TestBacktestNeverAlertingLane` holds this.

## Range responses

### Grid

The browser sends the range and its chart width; the BFF picks the grid (T07-003). A PromQL range
(`pulsusdb.PromGrid`, #303) aims at one point per unit of `width_px` (boards and Explore send their
own step as `step_ms`, at two points per CSS px, and the BFF checks it with `PromGridStep`):

- `step` is the entry of the ladder 15 s, 30 s, 1 min, 2 min, 5 min, 10 min, 12 min, 15 min,
  30 min, 1 h, 2 h, 3 h, 6 h, 12 h, 1 d (T07's `NICE` ladder from the 15 s scrape interval up)
  nearest to `(to − from) / width_px`: of the two entries around it, the larger one from their
  midpoint up (`2 × (to − from) ≥ (lo + hi) × width_px`). A chart gets 0.7 to 1.75 points per
  pixel, and the step is never below the scrape interval;
- `start = ⌊from / step⌋ × step` and `end = ⌈to / step⌉ × step`;
- a grid of more than 11 000 steps takes the next entry; one that still has more at 1 d is
  refused: 400 `invalid`, pointer `/from`, key `range.too_long`.

| Window, width | Step | Points | `$__rate_interval` |
|---|---|---|---|
| 15 min or 1 h, 1 200 px | 15 s (the floor) | 61, 241 | `1m` |
| 6 h, 560 px | 30 s | 721 | `1m` |
| 6 h, 1 600 px | 15 s | 1 441 | `1m` |
| 24 h, 1 000 px | 1 min | 1 441 | `75s` |
| 7 d, 1 000 px | 10 min | 1 009 | `615s` |
| 30 d, 560 px | 1 h | 721 | `3615s` |

Before #303 the step was the first of 1 s, 5 s, 10 s, 15 s, 30 s, 1 min, 5 min, 15 min, 1 h, 6 h,
1 d at least `(to − from) / width_px`: 6 h at 560 px was 60 s with a 4 min window, and 1 h at
1 200 px was 5 s, below the scrape interval. The cases are in `wire/fixtures/json/promql-step.json`,
which both `pulsusdb.PromGrid` and the client's `promGrid` are tested against.

**The rollup level follows the length of the request**, not its step or its end: PulsusDB reads
raw samples below 1 h, 60 s blocks from 1 h, 720 s from 24 h, 7 200 s from 7 d and 86 400 s from 90 d
(its documented defaults for `PULSUS_ROLLUP_RANGES`; an installation can set others, and the function
and its rate window move the point too). The answer doesn't name the level. The BFF passes the
request's length on as it is, so a client that joins answers MUST ask for them at one length: the
range store does ([One length per step](../client/range-store.md#one-length-per-step-811)), and the
rule backtest ([One level per backtest](../client/alerts.md#one-level-per-backtest-814)). The e2e
fake's generator fn `level` answers with the level itself, from the `rollups` of its transcript.

The log routes keep that earlier rule (`pulsusdb.LogGrid`, ladder 1 s … 1 d, the first entry with
`step × width_px ≥ to − from`): their pages, volume and metric charts sit on it, and the log
transcripts with them. Its cases are `wire/fixtures/json/log-step.json` (Go `LogGrid`, client
`logGrid`); its rows with `min_step_ms` are `LogGridMin`'s. A LogQL `$__rate_interval` is PromQL's window at the log step.

Each upstream point is placed on that grid by `ResultStream` as soon as the body decoder reads it,
so every decoder shares the placement and the points limit and no series is buffered: a series
holds at most one value per grid point. A point whose timestamp is off the grid, before `start`,
after `end` or already present in its series makes the response a protocol error, and decoding
stops there. A grid point without an upstream point
stays **absent**: `null` in the frame, never filled or interpolated
([T04-005](../../designs/technical/T04-wire-format-and-data-plane.md)).

### Streaming

The response is written while PulsusDB's body is decoded, one series at a time
([T06-011](../../designs/technical/T06-bff-architecture.md)): the head and the first frame are
flushed as soon as the first series is decoded, later frames go out through a 32 KiB buffer, and
the completeness block ends the body. Memory holds one series at a time.

If decoding fails after the first frame was written (PulsusDB closed the connection, a malformed
point, the body limit), the server logs `msg=promql_stream_aborted` and resets the connection, so
the browser gets a network error rather than a truncated body that looks complete. If the browser
went away, nothing is logged.

### Formats

The range route answers JSON frames unless the request's `Accept` lists
`application/vnd.pulsus.dash-stream;v=1` (`q` > 0; `v=1` or no `v`; case-insensitive): then
the 200 body is a DSF body with the same planned query, grid, series and coverage, and a failure
after the header is written in band instead of a reset ([the Arrow page](arrow.md#the-range-route),
#68 Part D1). The format is chosen after the upstream call, so both send the same request. Errors
before the body are JSON envelopes whatever `Accept` says, and every response of the route
carries `Vary: Accept`. The instant and LogQL routes answer JSON only.

### JSON frames ([T04 §0](../../designs/technical/T04-wire-format-and-data-plane.md), ADR-0014 §5)

```json
{"start":1767225600000,"end":1767229200000,"step":5000,
 "frames":[{"key":"47ad55f1f828d9ee","labels":{"instance":"a:9090","job":"api"},
            "timestamps":[1767225600000,1767225605000,…],"values":[0.1,"NaN","+Inf","-Inf",null,-0,…]}],
 "completeness":{"truncated":false,"warnings":[],"infos":[],"query_id":"…","data_age_ms":30000,"read_cache":"miss"}}
```

- A frame is the JSON image of `labels/1` + `metric_matrix.grid/1`: `key`, `labels` (sorted by
  name), `timestamps` (ms, every grid point) and `values` (same length).
- A value is the shortest text that reads back as the same float64 (`-0` kept), the strings
  `"NaN"`, `"+Inf"` and `"-Inf"`, or `null` for an absent point.
- `key` is xxh3-64 (seed 0) of the canonical label set (labels sorted by name, each written as
  name, 0xFF, value, 0xFF) as 16 lower-case hex digits
  ([T04-004](../../designs/technical/T04-wire-format-and-data-plane.md)); the corpus
  `wire/fixtures/keyhash/labels.json` fixes it.
- Keys appear in that order, without whitespace; strings are escaped as `encoding/json` does,
  HTML characters included (`<` is `<`).

The instant response is `{"result_type","at","frames","scalar"|"string","completeness"}`: a vector
is one frame per sample with one point, a matrix keeps its points as given, a scalar is
`{"timestamp","value"}` and a string `{"timestamp","value"}` (redacted, at most 4 096 bytes).

### Completeness ([PRF-031](../../designs/product/09-performance-contract.md))

| Field | Meaning |
|---|---|
| `truncated` | the answer is incomplete: PulsusDB said so (`"truncated": true` at the top level or in `data`, or a warning or info containing `truncated`), or the BFF cut it at 5 000 000 grid points (warning `pulsus-dash: response truncated at 5000000 points`) |
| `warnings`, `infos` | PulsusDB's texts, redacted and cleaned (below), at most 20 each, then `pulsus-dash: N more warnings omitted` |
| `query_id` | PulsusDB's `X-Pulsus-Query-Id`, when accepted (below) |
| `data_age_ms` | range only: the response's time minus its newest present sample; omitted without samples |
| `read_cache` | `X-Pulsus-Read-Cache` as `hit`, `miss`, `bypass` or `other` |
| `read_cache_through_ms` | `X-Pulsus-Read-Cache-Through`, when accepted |

The completion routes carry the same block (without `data_age_ms`); more than 10 000 values,
series or metrics are cut and marked `truncated`.

**Native histograms.** A range or instant series that carries native histogram samples
(`histograms` in a matrix, `histogram` in a vector) instead of `values` or `value` is skipped; the
rest of the response is kept. Histogram samples next to float samples are dropped and the floats
kept. A skipped series takes no grid space and does not count towards the points limit. Either
way the completeness gets one warning,
`pulsus-dash: native histogram samples skipped in N series`, and `Completeness.SkippedHistograms`
is N. `truncated` is not set. The routes answer as before; an alert rule's tick fails instead
([alert query source](alert-query-source.md#results)).

### Call facts and the header hook

Every `*pulsusdb.Error` records what the call's attempts did (#593, for the
[health window](alert-query-source.md#health-window)):

| Field | Meaning |
|---|---|
| `Sent` | an attempt left the process |
| `GotHeaders` | any attempt received HTTP response headers, whatever the final error (a `503` retried into a connection failure still has it) |

Both are false for a call refused before sending (scope, reserved selectors, kind, credentials, a
tenant slot). A `2xx` whose body then stalls, is cut or is malformed fails with `Status` 200 and
`GotHeaders` on every route (`Query`, `QueryRange`, `LogQuery`, `LogQueryRange`, the completion and
check routes). A cancelled call returns `context.Canceled`, which carries neither.

`pulsusdb.WithOnHeaders(ctx, fn)` puts a hook in the request's context: each attempt calls
`fn(now)` synchronously when its headers arrive, before the body is read, whatever happens to the
call afterwards, with `now` from `Options.Now` (the wall clock in serve). `OnHeaders(ctx)` returns
the hook, or nil; fakes of the client call it. The hook must not block. `TestCallFacts`,
`TestOnHeaders` and `TestBodyErrorCarriesHeaders` hold this.

## Errors ([T06 §5.2](../../designs/technical/T06-bff-architecture.md))

Every error is the envelope `{"error":{"code","message","hint"?,"query_id"?,"fields"?,"planned"?}}`;
on the PromQL routes every error raised after planning carries `planned`
([query planning](#refusals)).

| Cause | Status | `code` | `message` | `hint`, `fields`, headers |
|---|---|---|---|---|
| PulsusDB rejected the query (400) | 400 | `invalid` | PulsusDB's text, redacted and cleaned | `fields: [{pointer: "/query", message_key: "query.invalid"}]`; `hint.position.offset` when found |
| too broad (422) | 422 | `too_broad` | PulsusDB's text, redacted and cleaned | `hint.action: narrow` |
| PulsusDB rate limited (429) | 429 | `budget_exhausted` | `PulsusDB is rate limiting this tenant` | `hint.reason: upstream_rate_limited`; `Retry-After` copied when accepted |
| no tenant slot | 429 | `budget_exhausted` | `too many queries in flight for this tenant` | `hint.reason: tenant_concurrency`; `Retry-After: 1` |
| no place for a trace, or for a large one | 429 | `budget_exhausted` | `too many traces are being read at the moment`, `too many large traces are being read at the moment` | `hint.reason: read_places` or `large_read_places`; `Retry-After: 5` or `10` ([places for large reads](traces-api.md#places-for-large-reads)) |
| deadline, 504, or 503 `timeout` | 504 | `unavailable` | `the query timed out` | `hint: {reason: upstream_timeout, action: narrow}` |
| connection failures, retries exhausted | 502 | `unavailable` | `PulsusDB could not be reached` | `hint.reason: upstream_unreachable` |
| 503 `unavailable` after retries, other 503 | 502 | `unavailable` | `PulsusDB is unavailable` | `hint.reason: upstream_unavailable` |
| 401, 403 | 502 | `unavailable` | `PulsusDB refused the datasource credentials` | `hint.reason: upstream_unauthorised` |
| a log page over 64 MiB, or a log response over 96 MiB before its `resultType` | 422 | `too_broad` | `the log page is larger than 64 MiB; lower the limit or narrow the query`, or `the log response is larger than 96 MiB before its resultType; lower the limit or narrow the query` | `hint.action: narrow` |
| anything unexpected (other status, not JSON, wrong `resultType`, off-grid point, a body over its limit) | 502 | `unavailable` | `PulsusDB returned an unexpected response` | `hint.reason: upstream_error` |
| misconfigured binding (kind, credentials) | 503 | `unavailable` | `the datasource is misconfigured` | `hint.reason: datasource_config` |
| data scope not the full tenant | 403 | `scope_denied` | `data scopes are not supported yet` | — |
| a log route's `cursor` that does not decode, or whose position lies outside its own window | 400 | `invalid` | `cursor is not a cursor of this route` | `fields: [{pointer: "/cursor", message_key: "cursor.invalid"}]` |
| a valid `cursor` of another query, direction, `from` or `to` | 400 | `invalid` | `cursor belongs to another query, direction or time range` | `fields: [{pointer: "/cursor", message_key: "cursor.mismatch"}]` |
| reserved selector | 400 | `virtual_unsupported` | `<name> is a reserved Pulsus Dash name and is not supported yet (it may appear only inside a string)` | `fields: [{pointer: "/query", "/match/<i>" or "/metric", message_key: "query.reserved"}]`; `hint.reserved` |

`query_id` is set whenever PulsusDB returned an accepted query id. Other status texts of PulsusDB
(5xx bodies, unknown `errorType`) are never returned.

**Text bodies.** An error body whose `Content-Type` is `text/plain` (any charset) is read as text,
on every route: at most 64 KiB, invalid UTF-8 replaced with U+FFFD, redacted, then cleaned as any
upstream text. A text 400 is `invalid` and a text 422 `too_broad`, with the text as the message; a
text over 64 KiB is `upstream_error`. A text 503 has no `errorType`, so it is not retried
(`upstream_unavailable`). LogQL errors are text: `unexpected end of query at byte 8: expected '}'`.

**Position** ([T09-009](../../designs/technical/T09-query-editors.md)). A message that starts with
`<line>:<column>: ` (1-based, the column in bytes) gives the byte offset of that line's start in
the sent query plus column − 1, kept only when it lies within the text. Without that prefix, the
first `at byte <N>` (LogQL; `N` is 0-based) gives offset `N`, kept only when `N` is at most the
query's length. The PromQL routes map the offset to the raw text ([positions](#positions)); it is
returned as `hint.position.offset`.
PulsusDB's current messages (for example `unclosed left parenthesis`) carry no position, and the
client underlines the whole query.

### Request validation

A body is at most 2 MiB (413 `invalid` `body too large`), one JSON object with no unknown field
and nothing after it. Errors are 400 `invalid` with one field:

| Condition | `pointer` | `message_key` |
|---|---|---|
| not JSON, not an object, trailing data | `""` | `body.invalid` |
| unknown field `x` | `/x` | `field.unknown` |
| missing required field | `/<field>` | `field.required` |
| wrong type, non-integer number (a variable value by its pointer, `/vars/<name>`) | `/<field>` | `field.type` |
| out of range (`from` < 0, `to` past year 9999, `width_px` outside 1 to 10 000, `from ≥ to` on `/to`, `timeout_ms` outside 200 to 120 000, instant `step_ms` outside 1 000 to 86 400 000) | `/<field>` | `field.range` |
| bytes that are not UTF-8: in the query, else in a variable | `/query` or `/vars` | `field.range` |
| the query, `vars` and the macros | [query planning](#refusals) | |
| range over 11 000 steps, of `step_ms` if it is given, else of 1 d; the message names the step | `/from` | `range.too_long` |
| `tenant` missing or not a slug | `""` (message `tenant is required`) | `tenant.invalid` |

The GET routes apply the same rows to their parameters (`limit` 1 to 10 000, `name` 1 to 256
bytes, each `match` at most 65 536 bytes, `/match/<i>` for a bad one).

The log routes add their own rows ([supported time range](#supported-time-range), [cursor](#cursor)):

| Condition | `pointer` | `message_key` (`message`) |
|---|---|---|
| `to` > 9223372036854, before alignment (all five log routes) | `/to` | `field.range` (`to is beyond the supported time range (at most 9223372036854)`) |
| the grid end > 9223372036854 (range and volume) | `/to` | `field.range` (`to is too close to the end of the supported time range for this width`) |
| `from` < 0 (the log GET routes) | `/from` | `field.range` |
| `limit` outside 1 to 5 000 (range) | `/limit` | `field.range` (`limit must be between 1 and 5000`) |
| `direction` not `backward` or `forward` | `/direction` | `field.range` |
| `min_step_ms` or `scrape_ms` outside 15 000 to 86 400 000 (range) | `/min_step_ms`, `/scrape_ms` | `field.range` |
| `cursor` not 48 characters of `A-Z a-z 0-9 _ -` | `/cursor` | `field.range` |
| `query` parameter over 65 536 bytes (labels, label values) | `/query` | `field.range` |

Every check, the reserved-selector guard and the grid run before any I/O, tenant resolution
included. The PromQL routes keep their own `to` bound (year 9999).

## Reserved selectors ([T07 §0](../../designs/technical/T07-scene-query-planner.md), T07-020 v1)

Pulsus Dash will serve some series itself. Until it does, a text that names one is refused before
any I/O, tenant resolution included (on the PromQL routes and the LogQL range and volume routes,
Classify and then this guard run on the substituted text before the tenant is resolved, and both
run again on the planned text; the log completion routes have the guard alone): `ALERTS_FOR_STATE`, `ALERTS` or `pulsus_anomaly_score` as a whole word (the bytes
around it are absent or not in `[A-Za-z0-9_:]`, so `ALERTS_total` and `my_ALERTS` pass), or the
exact bytes `source="pulsus-dash"`. The guard screens the query of the range and instant routes,
every `match` and the metadata `metric`, and logs `msg=reserved_selector field=<pointer>` at `info`
without the text. The match is on bytes, so a name inside a string literal is refused too; this is
a documented limit of v1.

## Upstream text is untrusted ([T06-024](../../designs/technical/T06-bff-architecture.md))

Every string the BFF obtains from PulsusDB, from any body or from an accepted header, is redacted
before it can reach a response or a log:

- **Every decoder yields strings through the redactor.** A success body is decoded by the
  source its `Content-Type` selects (`source.go`); today the only one is `application/json`, read
  by `internal/pulsusdb/updec.go`, a streaming JSON tokenizer without reflection, and any other
  type is a protocol error. The `Accept` header is chosen in the same place. Every key and string
  token is returned through the redactor, and a later Arrow decoder must do the same. The lint
  rule `pulsusdb-decoder` forbids `encoding/json` decoding in `internal/pulsusdb` (tests
  excepted), with a self-test fixture.
  Text error bodies are read in `updec.go` too (`readTextBody`), and a log result captured before
  its `resultType` is kept only as a compact JSON image that a second tokenizer re-reads and
  redacts.
- **Redaction** replaces the credential `user:password`, the password (at any length), the Basic
  token, the datasource URL, its `scheme://host[:port]` and its `host[:port]` with `<redacted>`,
  after JSON escapes are resolved. Label keys are hashed from the redacted labels.
- **Cleaning.** Error, warning, info and help texts also get every control byte replaced with a
  space and are cut at 1 024 bytes (at a UTF-8 boundary, with `…`); other data strings are cut at
  4 096 bytes.
- **Samples are numbers, not text.** A sample is parsed as a float64; a token that is not a float
  is a protocol error, and the token is never stored or returned. Samples are not redacted:
  the number `123` is data the datasource serves and cannot be told apart from a password `123`.
  The credential rule above closes that case: no accepted password parses as a number.
- **Headers.** Only `X-Pulsus-Query-Id` (`^[A-Za-z0-9_-]{1,64}$`), `X-Pulsus-Read-Cache` (mapped to
  `hit|miss|bypass|other`), `X-Pulsus-Read-Cache-Through` (`^[0-9]{1,9}$`), `Retry-After` on a 429
  (`^[0-9]{1,6}$`) and `Content-Type` (checked, never copied) are read. A value that redaction
  changed, or that fails its pattern, is treated as absent. No other upstream header is forwarded.

## Cancellation ([PRF-030](../../designs/product/09-performance-contract.md))

The route's context is the browser's: when the browser aborts the fetch, the server cancels the
upstream request, which closes the connection (HTTP/1.1) or resets the stream (HTTP/2), and frees
the tenant slot. A request abandoned before any header is logged with `status=499`. On a log page
that needs more than one upstream request, the cancel ends the current one and no further request
starts.

The budget is 50 ms from the browser's cancel to the upstream request dropped at the BFF
([T04 §7](../../designs/technical/T04-wire-format-and-data-plane.md), T04-013), on the PromQL and
the LogQL routes, which share the client's `do`. `itest:cancel` and `itest:logql-cancel` measure it
the same way:

- the test waits, polling every 1 ms for at most 5 s, until the in-process fake has recorded the
  request that will hang (the fake records after reading the form, so the BFF has written its whole
  request and waits for headers);
- the start is `time.Now()` in the test immediately before it cancels the browser request's context;
- the end is the fake's `CancelledAt`, set when its handler's request context is done. Both clocks
  are the same process's monotonic clock, and nothing sleeps between the two, so the interval is an
  upper bound of "cancel → upstream dropped".

`itest:logql-cancel` covers the first request of a page and its group fetch (the second request);
`itest:cancel-mid-stream` keeps its 100 ms bound for a cancel after the first frame.

## Logs

Each PulsusDB call writes one record: at `warn` on failure, at `debug` on success (with
`read_cache`):

```text
msg=pulsusdb route=<query_range|query|series|labels|label_values|metadata|runtimeinfo|
                    logs_query_range|logs_query|logs_volume|logs_labels|logs_label_values|logs_series>
  tenant=<slug> class=<interactive|alerting|alerting_probe>
  kind=<ok|unreachable|timeout|…> status=<n> attempts=<n> duration_ms=<n>
  query_id_present=<bool> query_id_hash=<8 hex> request_id=<id> [page_request=<1..3>]
```

A log page writes one record per upstream request; `page_request` numbers them, so the record
with `page_request=3` shows a page that took three. The range route adds, at `debug`,
`msg=logql_page tenant=<slug> entries=<n> streams=<n> upstream_requests=<1..3> cursor=<bool>
request_id=<id>`; a LogQL metric stream that fails after its header logs `msg=logql_stream_aborted`
(the PromQL routes log `promql_stream_aborted`).

`query_id_hash` is the first 8 hex digits of an HMAC-SHA256 of the raw query id under a key drawn
once per process, so records of one query can be matched without logging the header. No upstream
header value or text, and never the datasource URL, host, credentials or query text, is written to
a log or a response.

## Data-source check ([T06-025](../../designs/technical/T06-bff-architecture.md))

`GET /api/dash/v1/datasource/check?tenant=<slug>` calls `runtimeinfo` once and answers 200
`{"state","checked_at"}`: `ok` on success; `unauthorised` for 401/403; `unreachable` for connection
failures, timeouts and unavailability; `error` otherwise. It answers 404 for an unknown tenant, 503
when the configuration store fails and 504 when its 5 s deadline passes during tenant resolution. `/readyz` never calls it
([T06-026](../../designs/technical/T06-bff-architecture.md)), so readiness does not depend on
PulsusDB. The sidebar's data-source line shows the result ([client](../client/README.md#api-clients)).

## LogQL in the PulsusDB client

The client also calls PulsusDB's native LogQL routes under `/api/logs/v1/`
([T06-005](../../designs/technical/T06-bff-architecture.md)); the [LogQL routes](#logql-routes)
of the BFF and, for `LogQuery`, the [alert query source](alert-query-source.md) are their only
callers. Every call goes through the same `do` as the PromQL methods,
so it gets the same decoration, tenant slot, retries, deadline-derived `timeout`, redaction and log
record (T06-006, T06-009).

| Method | `route=` | PulsusDB request | Parameters | Retried | `timeout` |
|---|---|---|---|---|---|
| `LogQueryRange` | `logs_query_range` | `GET /api/logs/v1/query_range` (query string), 1 to 3 times per page | `query` (byte for byte, T07-002), `start`, `end`, `step` (`<n>ms`), `limit`, `direction` | yes, per request | yes |
| `LogVolume` | `logs_volume` | `GET /api/logs/v1/query_range` | `query` (the planned volume text below, byte for byte), `start` = grid start, `end` = grid end, `step` | yes | yes |
| `LogQuery` | `logs_query` | `GET /api/logs/v1/query` (a POST form over 8 KiB) | `query` (byte for byte), `time` (ns), `limit=1000`, `direction=backward`; decoded whole: a vector or a scalar, anything else (a log query's `streams`) is `KindProtocol` | yes | yes |
| `LogPatterns` | `logs_patterns` | `GET /api/logs/v1/patterns` (a POST form over 8 KiB) | `query` (a stream selector, byte for byte), `start`, `end` (ns), `step` (`<n>ms`); decoded whole, at most 1 000 entries kept ([the patterns route](#the-patterns-route-t26-042)) | yes | no (the route deadline) |
| `LogSizes` | `logs_sizes` | `GET /api/logs/v1/volume` | `query` (matchers alone), `start`, `end` (ns), `limit=5000`; `targetLabels` for the bytes of each value of a label, else `aggregateBy=labels` for those of the streams that have each label named in the query. No line is read | yes | no (4 s by its caller) |
| `LogLabelNumbers` | `logs_label_numbers` | `GET /api/logs/v1/detected_labels` | `start`, `end`; `query` only when set; the list is in `detectedLabels` | yes | no (10 s) |
| `LogSample` | `logs_query_range` | `GET /api/logs/v1/query_range`, once | as `LogQueryRange`, `direction=backward`; only the fields of the lines are returned, never the lines | yes | yes |
| `LogLabels` | `logs_labels` | `GET /api/logs/v1/labels` | `start`, `end`; `query` only when set | yes | no (10 s) |
| `LogLabelValues` | `logs_label_values` | `GET /api/logs/v1/label/<name, path-escaped>/values` | as `LogLabels` | yes | no (10 s) |
| `LogSeries` | `logs_series` | `GET /api/logs/v1/series` | `match[]` in order, `start`, `end` | yes | no (10 s) |

- **Request shape.** `query_range`, `query` and `series` are sent as GET with a query string, and
  `step` in whole milliseconds with the unit (`5000ms`): the shape of the clients PulsusDB has been
  tested with. A URL longer than 8 KiB is sent as a POST form instead (`maxGetQuery`), the labels and label
  values too: a variable's query can hold the values of another ([listed All](../client/boards.md#all-as-the-listed-values-888)).
  The metric `label/<name>/values` route answers a POST with 405, so the client keeps such a query under the limit.
- **Timestamps are ns, written `%019d`.** PulsusDB reads a timestamp of ten characters or fewer as
  seconds, so every ns value is zero-padded to 19 digits (`0` is `0000000000000000000`, `-1` is
  `-000000000000000001`). Times up to 2262-04-11 fit.
- **Completion limits are the BFF's.** PulsusDB ignores `limit` on the completion routes, so
  `LogLabels`, `LogLabelValues` and `LogSeries` cut at `Limit` (at most 10 000) and mark the result
  `truncated`.
- **Reserved selectors** are screened as on the PromQL routes: `query` for the range, volume and
  label calls, `match/<i>` for series.

### Window, grid and metric queries

A log page covers the window `(from, to]` in nanoseconds: an entry at exactly `to` is returned and
one at exactly `from` is not, PulsusDB's own `(start, end]` semantics. Adjacent windows `(a, b]`
and `(b, c]` tile without overlap. Metric results and volume stay on the
[grid](#grid) of the request.

Whether a LogQL query is a log or a metric query is known only from the response's `resultType`
(the text is opaque, T07 §0). The first page is therefore sent on the grid, `(grid start, grid end]`:
a metric query then anchors on the grid and its matrix is returned as a `ResultStream` (placed on
the grid as in #62); for a log query, entries outside the window are dropped from that response.
When the first response is filled entirely by entries beyond the window's near edge (the slack
between the grid and the window holds `limit` entries), the page is re-requested on the window
itself.

JSON member order is not significant. A response may carry `result` before or after `resultType`:
- `resultType` first (every response seen so far): a matrix streams series by series as in #62,
  and a streams result is decoded as it is read;
- `result` first: the value is captured (at most 96 MiB, more is 422 `too_broad`) and decoded once
  `resultType` is known. A metric result in this order does not stream; its first series is handed
  out after PulsusDB's body ended, and the tenant slot is already free by then.

### Paging

PulsusDB documents `limit` as the global top-`limit` entries in `direction` order. Two properties
follow, and the probes and the contract subtest confirm them: a response with fewer than `limit`
entries is the whole of its window, and a response with exactly `limit` entries holds every entry
strictly before its last timestamp. The pager builds on these only:

- **Complete groups only.** A page delivers only whole timestamp groups. The last group of a
  response that hit its limit, which may be a partial subset, is never delivered from that response.
  The main request asks for `limit + 1` entries (at most 5 000), so a page never exceeds `limit` and
  a group is never split unless it alone exceeds `limit`.
- **Group fetch.** A group that fills a response is read whole on the one-nanosecond window
  `(T − 1, T]` with `limit` 5 000, sorted by stream key, then line bytes, then structured metadata,
  then parsed fields, and sub-paged by offset.
- **Cursor.** A page ends with `Next` = `(ts, skip)`: every entry beyond `ts` in direction order has
  been delivered, and so have the first `skip` entries of the group at `ts`. Nothing depends on the
  order or subset in which PulsusDB returns equal timestamps.
- **Short and empty pages.** A page can hold fewer than `limit` entries while `Next` is set. It is
  empty only at the end of the window, or when a group shrank between two requests.
- **Cost.** At most 3 upstream requests per page (main, re-issue on the window, group fetch);
  `LogPage.Requests` and the log's `page_request` count them. Every request shares the caller's
  deadline, takes the tenant slot itself, and no request starts after the caller cancels.
- **Exactly once while the data is unchanged.** Late data at a boundary timestamp between two page
  requests can shift a group's offsets.
- **Documented limit.** Paging returns every entry exactly once while fewer than 5 000 entries
  share one timestamp; beyond that, a page boundary can fall inside the group, and the next page can
  skip or repeat some of those entries. Pages still never exceed `limit`, and paging still ends.

`LogPage.Completeness.truncated` means that data was dropped and no cursor can reach it: a line cut
at 65 536 bytes, or PulsusDB's own `truncated` flag or warning. Reaching `limit` produces a cursor,
not `truncated`. The page's completeness merges those of its requests, and its data age comes from
the newest delivered entry.

The pager reads a decoded `logResponse` (streams, entries, completeness), not the JSON tokenizer,
so another body format can feed it unchanged.

### Streams and levels

Every page request (the main fetch, a re-issue and a group fetch) sends
`X-Loki-Response-Encoding-Flags: categorize-labels`, as the clients PulsusDB has been tested with
do (owner decision, 2026-11-21; a deviation from the #65 Part A plan, which skipped the third
element and left structured metadata out of scope). PulsusDB then answers in the categorised shape:
`data.encodingFlags` lists `categorize-labels`, `stream` holds the indexed stream labels only, and
each value is `[ts, line, {"structuredMetadata": {…}, "parsed": {…}}]`. Streams are therefore not
split by metadata or parsed values; `detected_level`, for example, arrives as structured metadata.
No other call sends the flag; the volume matrix is the same with or without it.

The plain shape is still accepted. Each stream object may list `stream` and `values` in either
order. A value is `[ts, line]` or `[ts, line, <third>]`: an object third element is read as the
categorised entry (its `structuredMetadata` and `parsed` members must be string maps, each at most
once; other members are skipped), and any other third element is skipped. `ts` must be a decimal
string without a leading zero that fits in int64. Lines, labels, metadata and parsed fields are
redacted; label, metadata and parsed names and values are cut at 4 096 bytes, and stream labels,
metadata and parsed fields count towards the 64 MiB page bound pair by pair, so the decode stops at the pair
that crosses it. Stream objects with the same label set are merged. A page lists only the streams
it delivers, by key ascending.

`LogEntry` carries `Metadata` and `Parsed` (sorted by name, `nil` if none) and its `Level`
(T04 §4.3 `log_lines/1`). The level comes from the stream labels if they have a recognised one,
else from the structured metadata, else from the parsed fields, else `unknown`. Within each set,
`detected_level` comes before `level`. `LogStream.Level` is the level of the stream labels alone.

| Level | Values (ASCII case-insensitive) |
|---|---|
| critical | `critical`, `crit`, `fatal`, `alert`, `emergency` |
| error | `error`, `err` |
| warn | `warn`, `warning` |
| info | `info`, `informational`, `notice` |
| debug | `debug` |
| trace | `trace` |

Any other value, `unknown` included, falls through to the next label, then to the next set.

### Volume

`/api/logs/v1/volume` answers bytes per label at one instant, so it cannot give counts per bucket.
The volume is a matrix query instead: `logs.Plan` wraps the substituted text in a fixed template
([the volume template](#the-volume-template), T07 §0), and `LogVolume` sends that planned text byte
for byte:

```text
sum by (level, detected_level) (count_over_time(<text>
| drop __error__ [<step>s]))
```

The newline ends the text; `| drop __error__` keeps lines that a parser stage in the text fails on from failing the whole query. Each grid point
`t` counts the lines of `(t − step, t]`, so the first and last points can count lines outside
`(from, to]`; the edges are not split. The matrix is folded into one series per level (by the
rules above), point-wise sums, in the order critical, error, warn, info, debug, trace, unknown;
levels without a point are omitted. `LogVolume` returns after the whole matrix was read: it is one
of the buffered cases of [T06-011](../../designs/technical/T06-bff-architecture.md), bounded by the
range limits and holding at most 7 level series of the grid.

`LogVolume` returns PulsusDB's position as an offset into the text it sent; the gateway maps it to
the raw text, with no position inside the template ([LogQL positions](#logql-positions)).

### Errors from PulsusDB on the log routes

Errors are mostly `text/plain` ([text bodies](#errors-t06-52)): a LogQL syntax error is 400 with
`at byte <N>`; 422 is `query too broad: …`. A window wider than PulsusDB's 5-year limit is
PulsusDB's own 400 (`query time range … outside the supported range`), returned with its message
and no position. An error on the second or third request of a page fails the page as a whole.

## LogQL routes

The six log routes run Part A's calls (above) for the browser. Their wire names are snake_case
(`ts_ns`, `width_px`), as on the PromQL routes.

### Range: log pages and metric results

`POST /api/dash/v1/query/logql/range` takes `query` (the raw text, 1 to 131 072 bytes), `from` and
`to` (ms since the epoch), `width_px`, and optionally `vars`, `limit` (1 to 5 000, default 1 000),
`direction` (`backward`, the default, or `forward`), `cursor` (from the previous page),
`timeout_ms`, and `min_step_ms` and `scrape_ms`
([the data interval and the least step](#the-data-interval-and-the-least-step-888)). The text is planned by `logs.Plan` ([LogQL planning](#logql-planning)) and
`planned.query` is sent. The route deadline covers every upstream request of the page.

A log query answers one **page** of the window `(from, to]`: at most `limit` entries, complete
timestamp groups only ([paging](#paging)). The page is written in one go after its last upstream
response, because it is cut at whole timestamp groups across streams and is known only once the
whole upstream response is decoded (at most 5 000 entries):

```json
{"kind":"streams","planned":{"query":"{app=\"x\"}","expanded":"{app=\"x\"}","bytes":9,"step_ms":5000},
 "start":1767225600000,"end":1767229200000,"step":5000,"direction":"backward",
 "streams":[{"key":"258d6e4033fa2fdb","labels":{"app":"x","pod":"a"},
   "entries":[{"ts_ns":"1767229100000000500","line":"a5","level":"info","metadata":{"detected_level":"info"}}]},…],
 "cursor":"AQBybb…","completeness":{"truncated":false,"warnings":[],"infos":[],"query_id":"…","data_age_ms":200000}}
```

- `planned` is what was planned and sent ([LogQL `planned`](#what-logql-planned-says)).
- `start` and `end` are the request's `from` and `to` (the window), and `step` is the grid step.
- `streams` are the page's streams by key ascending, each with its indexed stream labels; a
  stream's `entries` are in page order (ts in direction, then the group order). The page order
  across streams is ts in direction, then stream key, then line: what the client's merge rebuilds.
- An entry is `ts_ns` (ns since the epoch as a decimal string: a double cannot hold it), `line`,
  `level` (a T04 level name), and `metadata` and `parsed` (string maps) when the entry has any.
- `cursor` continues the page and is omitted when no entry of the window is left.
- `completeness` merges the page's requests: `query_id` is that of its last request (absent when that request returned none); `data_age_ms`
  comes from the newest delivered entry.

A LogQL metric query (a `matrix` answer) is instead streamed series by series on the grid as on
the PromQL range route, with `kind` and `planned` first and no cursor:
`{"kind":"series","planned":{…},"start":…,"end":…,"step":…,"frames":[…],"completeness":…}`. Every
error raised after planning carries `planned` too. The metric query's upstream request
is the first request of a page (on the grid, with `limit + 1` and the direction); only the
`resultType` of the answer tells the two apart.

### Volume

`POST /api/dash/v1/query/logql/volume` takes `query`, `from`, `to`, `width_px`, `timeout_ms` and
`vars`, plans the text with the volume template, and answers `LogqlVolumeResponse`: `planned` first,
then the grid and frames of the [PromQL range body](#json-frames-t04-0-adr-0014-5), one frame per
level that has lines, labelled exactly `{"level": <name>}`, in the order critical, error, warn, info, debug,
trace, unknown ([volume](#volume)). It is written after `LogVolume` has read the whole upstream
matrix, so a failure mid-matrix is a 504 or 502 envelope, never a partial aggregate.

### The patterns route (T26-042)

`POST /api/dash/v1/query/logql/patterns` is the server half of the log panel's Patterns view
([VIZ-035](../../designs/product/05-visualisation-catalogue.md), [T26-042](../../designs/technical/T26-log-panel.md)): which
message shapes are in the window, and which are **new** against a baseline. PulsusDB has no
pattern diff of its own, so the route builds one from its `/patterns` route (the BFF fallback of
[T07 §4.12 R9](../../designs/technical/T07-scene-query-planner.md)) and says so in the body
([T07-024](../../designs/technical/T07-scene-query-planner.md)).

**Request.** `query` (the raw text), `from` and `to` (ms, the window W), `baseline` (`prev`, `1d`
or `7d`), and optionally `templates` (1 to 200 strings of at most 512 bytes each), `timeout_ms`,
`vars` and `filters`. The baseline window B has W's length: `prev` is the window just before W,
`1d` and `7d` are W one or seven days earlier. Every check runs before any upstream call, in this
order: the tenant and body; `query`, `from`, `to` and `baseline` present (`field.required`); `from`
at least 0, `to` within the [supported time range](#supported-time-range), `from < to` and
`timeout_ms` (`field.range`); the baseline name and a B that starts at 0 or later (`/baseline`
`field.range`); the templates (`/templates` `patterns.templates`); then the text is planned as a
range query at the patterns step ([LogQL planning](#logql-planning)), so variables, filters, the
reserved-selector guard and the byte limits are those of the range route. Every refusal after
planning carries `planned`.

The step of every `/patterns` call is `max(10 s, ⌈(to − from) / 600 000⌉ × 10 s)`: 60 s for an hour,
24 min for a day. It is the body's `step_ms` and `planned.step_ms`.

**What the route answers depends on the planned text.**

| Planned text | `templates` | Upstream calls | 200 body |
|---|---|---|---|
| One closed stream selector, nothing else (`{app="x"}`) | ignored (still checked) | `/patterns` over W and over B in parallel, then at most 10 counts | `kind: patterns` |
| The same, without `baseline` | absent | `/patterns` over W | `kind: patterns` without `status`, `baseline_empty` and `pattern_coverage` |
| Anything else (`{app="x"} \|= "err"`, a metric query) | absent | none | `{"kind":"pipeline","planned":{…}}` |
| Anything else, with a closed first selector | present | `/patterns` over B for the first selector, then at most 10 counts over the whole text | `kind: statuses` |
| No closed selector (`{app="x"`) | present | none | 400 `/query` `query.invalid`, with `planned` |

PulsusDB refuses any pipeline stage on `/patterns`, so a pipelined query cannot be listed on the
server: the browser builds its own templates from the lines it already has
([T26-043](../../designs/technical/T26-log-panel.md), #377) and asks for their statuses.

**Patterns body.** `kind`, `planned`, `step_ms`, `baseline_empty`, `truncated`, `patterns`,
`completeness`, in that order:

```json
{"kind":"patterns","planned":{"query":"{app=\"checkout\"}","expanded":"{app=\"checkout\"}","bytes":16,"step_ms":60000},
 "step_ms":60000,"baseline_empty":false,"truncated":false,
 "patterns":[{"template":"timeout calling payments after <_>","total":1832,"bins":[0,…,48,…,56],"level":"error","status":"new"},
   {"template":"GET <_> <_> <_>","total":900,"bins":[15,…,15],"level":"info","status":"seen"}],
 "completeness":{"truncated":false,"warnings":[],"infos":[],"query_id":"…","approximation":"pattern_diff",
   "pattern_coverage":{"list_cap":1000,"verify_cap":10,"candidates":1,"verified_new":1,"verified_seen":0,"unverified":0,"saturated":false}}}
```

- **Rows** are W's templates in PulsusDB's order. PulsusDB lists a template once per level; the
  route merges them into one row at the template's first position, the counts added. `bins` are
  60 sparkline bins over W (a sample at `t` falls in bin `⌊(t − from) × 60 / (to − from)⌋`, samples
  before W in the first and at or after its end in the last); `total` is their sum. Totals and bins
  stop at 2⁶³ − 1 rather than wrap, and `pattern_coverage.saturated` says so. `level` is the one that most of the row's lines have.
- **`shared: true`** is for the log page: W goes to the grid of [what is counted for all](#what-is-counted-for-all), and is in the body as `from`, `to` and `as_of`. W's list is one answer, what is new in it since B another, which is made once somebody asks with a `baseline`. Their reads take places of the [budget](#log-fields-t07-033). Not with `templates` (400 `field.unexpected`).
- **Statuses.** With an empty baseline (`baseline_empty`: B listed nothing) every row is `seen`
  and nothing is counted: there is nothing to be new against. Otherwise a row whose template B
  lists is `seen`; every other row is a **candidate**.
- **Verification.** PulsusDB answers only its top 1 000 patterns per call, so a candidate may be
  in B and just not listed. The first 10 candidates (in row order) that have a fragment are
  counted over B: `sum(count_over_time(<selector> |~ "<regex>" [<W's length>]))`, at most 4 at a
  time. The regex is the fragment's literal runs regex-quoted, each white-space run written
  `[\s\v]+`, so a line with two spaces or a tab where the template has one space still matches
  (`timeout calling payments after` is `timeout[\s\v]+calling[\s\v]+payments[\s\v]+after`).
  The count is evaluated 1 ns before B's end: a LogQL range covers `(at − length, at]`, so with
  `at` = `hi` − 1 ns it covers exactly B = `[lo, hi)` at ns resolution (a line at `lo` counts, a
  line at `hi` does not). A count with any finite value above 0 makes the row `seen`; a complete answer
  whose values are all exactly 0 (or an empty vector) makes it `new`. Anything else leaves it
  **`unverified`**: a failed count (timeout, 429, 5xx, a log or matrix result), NaN, ±Inf or a
  negative value, an answer marked truncated, with warnings or with skipped native histograms, a
  count text over the 65 536-byte limit (not sent), a candidate past the tenth, or a template with
  no fragment. So `new` always means a count proved absence. A count failure never fails the
  request; `completeness.warnings` gains `NEW not verified for <n> patterns`.
- **`truncated`** is true when W or B answered 1 000 entries or more (the list may have been cut);
  it is ORed into `completeness.truncated`.

**Statuses body.** `kind: statuses`, `planned`, `baseline_empty`, `truncated` (B's list only),
`statuses` (one of `new`, `seen` or `unverified` per sent template, in request order) and
`completeness`. The rules above apply to the sent templates; the counts run over the whole planned
text (`{app="x"} |= "err" |~ "<regex>"`), so a template is `new` only if no line of the query
matched it in B.

**Completeness.** The calls' completeness merged in call order (W, B, then the counts): `truncated`
ORed, warnings and infos without exact duplicates, at most 20 each, the query id and read cache of
the first call, no `data_age_ms`. `approximation: pattern_diff` names the fallback and
`pattern_coverage` says what it covered: `list_cap` 1 000, `verify_cap` 10, `candidates` (rows
absent from B) = `verified_new` + `verified_seen` + `unverified`, and `saturated`. Both members
appear only on this route.

**Templates and fragments.** PulsusDB's templates are upstream text: each is redacted and cut like
any other upstream string ([untrusted text](#upstream-text-is-untrusted-t06-024)). `logs.TemplateOf`
is the Go half of the browser's template rule (T26-043): the line's first 1 024 bytes, split on
white space into at most 64 tokens; a token keeps its wrapper punctuation, a `key=value` or
`key:value` keeps its key, and a core or value with an ASCII digit or over 64 bytes becomes `<_>`;
the result is cut at 512 bytes, on a code point. `logs.FragmentOf` is a template's longest literal
run between `<_>` marks, trimmed, if it is at least 3 bytes. The shared fixture
`wire/fixtures/json/log-templates.json` holds the cases both halves must pass (`unit:log-templates`).
A fragment reaches PulsusDB only as `logs.FragmentRegex` (its literals quoted by
`regexp.QuoteMeta`) inside a `"…"` string (escaped by the substitution rules), never spliced raw.

**Errors.** A `/patterns` error fails the request as on the volume route (the first cancels the
other call), with `planned`: PulsusDB's 400 text is 400 `invalid`, with its message and no position. A deadline passed during the counts is 504 `upstream_timeout`; a browser
abort writes nothing. Without a PulsusDB client the route answers 503 (`KindConfig`) whenever it
would call it.

**Logs and limits.** One debug record `logql_patterns` per answer: tenant, kind, rows, the coverage
counts and the request id; never the query, templates or fragments. A request makes at most 2
`/patterns` calls and 10 counts (4 at a time) inside the tenant's concurrency cap. Limits:
PulsusDB's top 1 000 per call, so a long tail can be missing from W or B, which the
verification covers only for the first 10 candidates.

### Log fields (T07-033)

Three routes help with a query for log lines (`internal/gateway/logfields.go`; the counting is `internal/logfields`). How to use
them is in [the API guide](../api/queries.md#fields-of-log-lines).

**Why we count.** PulsusDB's `/detected_fields` gives names, types, parsers and numbers of values, from the newest lines
up to a limit, without saying so and without counts of the values. The first view needs about ten fields with their top
values, so it would take one call and then one for each field. One sample of lines gives all of it, every
number about the same lines.

**The sample.** At most 1,000 lines of the stretch `(from, to]`:

1. One metric query counts the lines of its four quarters (`logs.CountLines`, at most 3 s).
2. Up to 1,000 lines: one read has them all, and `exact` is `true`. More: the newest of each quarter, as many as the quarter's
   part of all lines, each read at most 5 s and 16 MiB.
3. Without the count (400, 422, 504 or a malformed answer) each quarter gives up to 250 lines, and `total` is missing. A quarter that isn't
   read in time is left out and counted in `missed`; if none is, the answer is 504. A sample that PulsusDB calls truncated is never `exact`.

**The fields** (`pulsusdb.LogSample`) are a line's stream labels, its structured metadata, what the query extracts,
and what the `json` or `logfmt` parser would find in its text, under LogQL's names: nested keys joined by `_`, other characters `_`,
`_extracted` behind a name that a label has. Lists, nulls and empty values are left out. The text of a line over 64 KiB is not read, nor
are its fields after the 200th or more than ten levels deep: such a line counts in `partial`, and then no count of a field in the text is called exact. For `logfmt` at least half
of the words must look like pairs. Values are those the database extracts (`TestLogSampleValuesAreTheDatabases` holds its answers): a JSON
number that is no 64-bit integer is written as the shortest one that reads back the same, and a pair or JSON text the stage refuses has no fields. Values pass the redaction of the line, and again after their escapes are undone.

**More values of one field** (`field-values`) takes the sample first: it says where the field is. Then one metric query
(`logs.CountValues`, at most 6 s) counts all lines, unless the sample had them all or `reason` names what speaks against it. It keeps one label
and skips lines the parser fails on; without that PulsusDB refuses many real queries. The errors of the query's own stages are dropped before,
or a line that is no JSON would be missing for `logfmt` too. If it is refused, cut, or the run's time ends, the sample's counts are answered with the reason.

**What changed** (`compare`) takes two samples at once, at most ten calls, and compares the share of every value and of every field
(`logfields.Compare`; the thresholds are T07-033's: hundreds of values are compared, and lines come in clusters). Fields in the text are compared
over the lines read completely; with under 30 of them on a side they aren't, and `enough_in_text` is `false`. A sample counts 1,000 fields; one that a side has left out for want of room isn't compared, and `more_fields` is `true`.
What it doesn't do is listed in [T07 §4.16](../../designs/technical/T07-scene-query-planner.md#416-looking-at-data-before-the-query-is-written).

**Refusals** beside those of the range route: 400 `/query` `logs.linesOnly` for anything but one selector and its
stages; 400 `/from` `range.too_long` over 31 days, or 7 for each stretch of `compare`; 400 `/ref_to` `compare.overlap`; 422 `too_broad` with `hint.reason`
`too_many_streams` or `lines_too_large`. The text of an error to a query the server made itself is never passed on: PulsusDB quotes labels in it.

**Budget** (`internal/gateway/analysis.go`, these routes and those of the next five sections). The reads of a tenant take at most a quarter of its
[places](#tenant-concurrency) together, 4 of 16, each beside an ordinary one, so that they can't
keep boards waiting. One run uses at most half of those (at least one) and its own reads wait for each other as long as it lasts, so it never refuses
itself and leaves room for a second person. For places that others hold a read waits 7 s, then the answer is 429. When the run's 20 s end, the parts not read are `missed`. Requests with the same planned text, times, tenant binding and data
scope at the same time are one run, whoever asks; those with access tokens are apart, since they have places of their own. The run is cancelled when the
last request has gone. Nothing about log lines is kept after it, but for what is counted for all.

#### What is counted for all

Many open the log page over everything at about the same time. With `shared: true` the fields and the kinds of line are counted once for them (`countedOnce`, `internal/gateway/logcounted.go`):

| Matter | Rule |
|---|---|
| Times | `from` goes down and `to` up to a whole minute, or 5 minutes when they are over 6 hours apart. So people whose clocks differ by seconds ask for the same. The answer has the window as `from`, `to`, and `as_of` |
| Kept | names, types and numbers of the fields with up to ten values each; kinds of line with their numbers; what is new among them. As they come from the redactor, for 1 minute, or 5 when the range is over 6 hours |
| Never kept | a line, the sample, anything on a disk or in our log |
| By | tenant binding, data scope, whether by access token, planned text with its filters, window, and a hash of what the redactor takes out, so that another password begins anew. Permission and scope are checked before |
| Failures | one that took too long or was refused is kept as long, so that it isn't tried again at once |
| Room | 16 MiB a server, 8 of a tenant binding, whose oldest goes; an answer over 1 MiB is given but not kept |

| Reads when the log page opens | First person | Others in the same minute | 2 to 5 minutes later |
|---|---|---|---|
| a query of everything | 6, at most 25 | 0 | 0 |
| fields | 5 | 0 | 5; over 6 hours 0 |
| kinds of line | 1 | 0 | 1; over 6 hours 0 |

Who asks across an edge of the grid begins a new count.

**Logs.** One debug record for each answer (`logql_fields`, `logql_field_values`, `logql_compare`) with numbers only.

### Cardinality (T07-034)

`GET …/prom/cardinality` reads `/api/v1/status/tsdb?limit=10000` (`SeriesCounts`): every metric with its number of series, from the
database's index. `prefix`, `name` and `limit` are applied to that list by the BFF. With `match` it sends `count by (__name__) (<match>)` as an
instant query of at most 10 s; `match` must be one selector. The list holds the 10,000 largest metrics: with `completeness.truncated` the totals and `matched` are lower bounds. `total` is the source's or the selector's, `matched` what `prefix` and `name` leave.

`GET …/prom/cardinality/{metric}` reads the metric's series of the last 15 minutes (`MetricLabels`, at most 15 s) and counts the
values of each label as they arrive, without keeping the series. An answer PulsusDB calls truncated isn't `complete`. After 50,000 series or 32 MiB it stops: `complete` is
`false`, and since PulsusDB sends series in order, the numbers are lower bounds and no estimate.

Both answers are kept for a minute, 32 of them at most, in the memory of the process; an error isn't.

### Places (T07-035)

`POST …/query/logql/places` counts the lines and errors of every value of a label, for the start of the log page
(`internal/gateway/places.go`). How to use it is in [the API guide](../api/queries.md#lines-and-errors-of-each-service).

**A run** reads the names (`LogLabelValues`, at most 1,000; an empty one is left out, as it would ask for the streams without the label; one over 256 bytes, or with a [reserved name](#reserved-selectors-t07-0-t07-020-v1) in it, which would have the whole query refused, too, and `more` is set), then counts by one instant query
(`logs.CountPlaces`, at most 10 s): `sum by (<label>, level, detected_level) (count_over_time({<label>=~"a|b"} [<range>]))`. Names are escaped for the
pattern and the string, and no variable is replaced in them. Levels are those of the volume (`LevelOf`), and errors are its error and critical.

**What is too big.** PulsusDB refuses a selector over too many streams at once, whatever the time range. Then `placeSearch` halves the names:

1. A refused half is followed at once. After a half that was counted the culprit is in the other, so that isn't asked for as a whole.
2. A name refused alone is too big. Everything that is left is then asked for at once again.
3. When no single name was to blame, there were only too many together: from then on no read asks for more than half as many. An answer that PulsusDB cut counts as refused.

A run makes 10 counts at most, one after the other. With one too big name among 100 that is enough for all; with more the next run goes on.

| Known | Of | For | At most |
|---|---|---|---|
| Names too big, where the search stands, how many names fit a read | tenant binding, data scope, label, filters | 6 h; then a too big name is tried again by itself | 64 of these; the one not used for longest goes |
| Counts | the same, and a time range | 1 min from the start of the count | 4 time ranges each |

- **An answer serves requests whose ends are less than a minute off** (a quarter of the range, if that is less), so people who open the page at about the same time cause one run,
  and a reload none. An unfinished one is gone on with, within its minute with its counts, later with what was learned, beginning with the names that were not counted the last time. A finished answer is never replaced by an unfinished one.
- **Whose:** the key is that of the other routes here (binding, scope, whether by access token), and permission and scope are checked before anything kept is looked at.
- **A read that fails** ends the run. What was counted by then is answered, with `not_counted` for the rest; the error only when there is nothing. A count that took too long, or that was refused for another reason than its streams, says nothing about a name, and isn't made again for a minute.
- **Kept in the memory of the process:** names and numbers. Each server learns for itself, again after a restart.

Refusals: 400 `/label` `field.pattern`; 400 `/from` `range.too_long` over a day. The debug record is `logql_places`, with numbers only and `kept` for an answer without a run.

### A query of everything (T07-042)

`POST …/query/logql/begin` gives the log page a query to open with (`internal/gateway/logbegin.go`). How to use it is in [the API guide](../api/queries.md#a-query-for-everything).

**The label.** `LogLabelNumbers` gives the labels of the last day of the range (of the last 6 hours or hour when it is shorter) with their numbers of values. Those with at most 1,000 come into question, or if there are none, all.
Up to five are measured by `LogSizes`, each read as `{a=~".+", b=~".*", c=~".*", …}` with `aggregateBy=labels`: it tells the bytes of the streams that have `a`, and how many of these have `b` and `c` too. That makes few reads enough, and a label with one value isn't
mistaken for the widest. The first is the one that shared boards ask for most (`SharedLogQueries`, as for the metrics), else with the fewest values; then in turn the one with the least of the bytes seen and the one with the most. The label with the most bytes wins; of equals, the one on boards, then the one with more values.

**Too many streams.** PulsusDB used to refuse a query over 100,000 streams of a month; newer ones don't. A label that is refused is searched, the one with the most values first:

1. `placeSearch` halves the values, as for the [places](#places-t07-035), 10 reads a look. One that is refused alone is left out. Then all others are tried at once.
2. If no single one is to blame, the value with the most bytes is left out, and the others are tried.
3. More than 5 values, or half of them: the label isn't taken, and the next one is searched. When the reads are used up, the answer has `text: null` and `pending`, and the next request goes on where this one stopped.

**What is missing.** `covers` is `some` when a measured label has bytes on streams without the chosen one, else `unknown`. The share of what is left out is read in parts, `{L=~"…", M="v"}` for each value of another label of at most ten and for `M=""`, since as a whole it is refused; if one of them is refused, too, there is no number.
Where nothing is left out the first answer has all of this. Else the shares follow in a run of its own, `pending` until then. If the look for the query left too few reads for them, they are read 10 minutes later, when somebody asks.

| Kept | For | By |
|---|---|---|
| The choice, with `covers` and `measured` | 6 h; 10 min when a read was late or nothing has lines; 1 min when nothing was found in time. After an hour it is given while it is made anew. `retry` begins anew, once a minute for everybody | tenant binding, data scope, whether by access token, a hash of what the redactor takes out, filters, and the time (below) |
| Values to leave out, where the search stands | 6 h | the same and the label |
| The shares | 6 h; 10 min when a read was late or missing | the same and the choice: with a new one they are read anew |
| Sizes, numbers and values of labels | 5 min; pauses after a late or refused one as for the [lists](#lists-of-any-size-t07-041) | the same and the stretch, on the grid of the lists |

**One time never decides for another.** Ranges that end now (at most 5 minutes ago) and for which the last hour, 6 hours or day is measured share one choice on a day (UTC). Any other range has its own, shared only with who asks for the same.
A look that finds no query, or that couldn't see all, leaves a kept one in place, unless PulsusDB refuses that by now. It goes on to its end, 10 s at most, when the one who asked doesn't wait.

**Not checked:** a PulsusDB that refuses too many streams counts those of the whole month, but only the last day of the range is tried. In a range that reaches into the month before, or that had other large values last week, the query may be refused all the same; then the page has to say so. Newer ones refuse nothing.
One look makes 25 reads at most, each of 4 s, one after the other, and ends after 10 s with the best it has. It ends, too, at the second late read, or at the first once something is measured.
4 MiB of a tenant binding and 16 MiB in all are kept. A `$` in a value is written `\x24`, so that it isn't taken for a variable. The debug record is `logql_begin`, with numbers only.

### Lists of the PromQL page (T07-036)

`GET …/prom/start` and `POST …/prom/{lists,label-heads,values}` (`internal/gateway/promreads.go`, `promstart.go`, `promlists.go`). How to use them
is in [the API guide](../api/queries.md#finding-metrics-labels-and-values).

**One way for every read** (`promAsk.once`): permission and full data scope, a kept answer, the run of identical reads, a place of the
[budget](#log-fields-t07-033) that these routes share with those above, then PulsusDB. A request reads at most two things at once and has 20 s. What is shared is each read, not the request: two people whose requests have only
one label in common read that one once. A read ends when the last who waits for it has gone. An error isn't kept.
An answer that PulsusDB calls only a part of what it has (a warning, or cut before the limit) counts as cut, is kept for 15 s, and its warnings are passed on.

**The times** go to a grid, `from` down and `to` up: 5 minutes, 30 when the range is over 6 hours, an hour when it is over a day.

| Kept | For | By |
|---|---|---|
| Lists of names, labels and values, numbers of metrics | 5 min | tenant binding, data scope, whether by access token; selector, label, times on the grid |
| Metadata, series per metric, what the boards name | 5 min | the same without selector and times |
| Each half of the start | 10 min, then given while it is read anew, up to 1 h | the same. 15 s only when something is `missing` from it, or one of its reads was only a part |
| Tables of series (T07-037) | 5 min; those of the `_info` metrics together 10 min | tenant binding, data scope, whether by access token; metric, times on the grid |
| Small charts (T07-038) | 1 min, a failure too | the same with the matchers |

They are in three stores of the process (`keptReads`), so that none pushes out another: 16 MiB and 4,096 answers for a tenant binding, whose own oldest goes, and 64 MiB for all, where the oldest
of the binding with most goes; the same again for the tables; 4 MiB, 2,048 and 16 MiB for the small charts. A larger answer is given but not kept.

**Types** (`listedTypes`): an entry `gauge` with neither help nor unit counts as not said, and `KindOrGuess` goes by the family or the ending of the name; where that says nothing it stays a gauge.
The small charts go by the same. The planner of queries, which boards use, takes every entry as it is.

**The start** is two answers. The metrics are the names of the last hour (10,000 at most), the metadata and the series per metric; the labels
are their names and a sample: the series of 150 metrics of at most 20 series each, evenly over the names, in one read. `uses` counts the PromQL queries of panels and variables of the organisation's live **shared** boards that name a metric, or a label in a matcher, `by` or `on`
(`prom.Uses`, over at most 5,000 different texts of at most 8 KiB). The statement (`SharedBoardQueries`) knows no viewer: a Personal board doesn't count for its owner either.
In a query with variables outside strings a name, a duration and a number are tried in their place; one that still can't be read counts for nothing.

A renewal needs nobody who waits. There is one at a time for each key, and after a failed one the next comes a minute later at the earliest; the old answer
stays until its hour. An answer from which something is missing never replaces a whole one.

**Selectors** are written by `prom.Matchers` from the matchers and the `filters`. Each pattern is worked out once for a request, however many labels it is about, and patterns
that would take too much work together (`a{999}` twenty times) are refused with 400 `field.range`. The language refuses a selector that a series without any of its labels would match, such as `{x!="a"}`;
then `!=""` of the label whose values are read is added, or of `__name__`. PulsusDB refuses the latter with 422 `too_broad` when more than a thousand metrics match. The matchers of a label are left out when its own values are read
(`label-heads`, `values`); `filters` never are.

**`contains`** is plain text, in any case. It is looked for in the list that is kept, when that is whole. Otherwise PulsusDB gets `label=~"(?i).*text.*"`: a list that was cut proves nothing.
Without `label` a request goes through the labels by name from `after` on. A step has at most 12 reads, and looks through at most 200 lists and about 4 MiB of texts, kept or not.
Identical searches are one run, and looking through the lists takes a place of the budget as a read does. A step ends before a label whose matches have no room in the answer, and the next begins with it. The first one also looks into lists of later labels that are kept already. A label that PulsusDB refuses, or that takes too long, is passed over and `completeness.truncated` set, so that the search gets behind it.

Refusals, all before any read: 400 with the place in the body (`/matchers/2/value` or `/with/matchers/2/value`, `query.invalid` for a pattern that can't be read), 400 `virtual_unsupported` for a
[reserved name](#reserved-selectors-t07-0-t07-020-v1). The debug records are `prom_start`, `prom_lists`, `prom_label_heads`, `prom_values`, `prom_facets`, `prom_joins` and `prom_previews`, with numbers only.

### Lists of any size (T07-041)

`POST …/lists/{names,values}` (`internal/gateway/lists.go`, `listkeep.go`, `listlong.go`, `listmetrics.go`, `listlabels.go`, `listvalues.go`; why it is so: [ADR-0103](../../designs/adr/0103-lists-of-any-size-stay-on-the-server.md)). How to use it is in
[the API guide](../api/queries.md#lists-of-any-size). So far they have the lists of PromQL and, [further down](#lists-of-logs-t07-041), LogQL, and those of [traces](traces-api.md#attributes-and-their-values), which keep to the rules below but for the time. The reads go the way of the section above, with these rules in addition:

| Matter | Rule |
|---|---|
| Time | `from` down and `to` up to whole hours, over 7 days to whole days (UTC). PulsusDB gets the end a minute earlier, or it would take the next hour too |
| Kept | each read 5 minutes, or 30 when it took over 2 s; then up to an hour while it is read anew, and a list is made from what is kept, in milliseconds. An answer that the source calls a part doesn't push out a whole one. `as_of` says since when. The list of the hour before stands in for a new hour, as `reading` or `slow`. |
| Pages | `next` has the last entry's place in the order, and a name made from all entries of its list. Lists of more than a page are in a store of their own, 16 MiB a tenant binding and 32 MiB in all, where lists with the same entries share them. Where the list isn't kept, as at another server or after many others, the page goes on behind that place in the list at hand; `changed: true` says so unless it has the same entries. No affinity is needed, but with it the pages are of one list |
| Names of all metrics, or of all labels | one read, of 10,001 metrics. After 10 s it goes on by itself, for a minute in all, if it gets a long place beside its own: one at a time for a tenant on each server, metrics before labels, and not while a search waits. Who waits gets what is known, `reason: slow`. Without that turn it ends and is tried again a minute later; so it is always where there is only one long place (`tenant_concurrency` under 16) |
| Everything else | 10 s, and it ends with the last who waits. Types and numbers of series are read one after the other beside the names, in 11 s together; what isn't there then is in `missing`. After a read of them or of the sample failed, for whatever reason of the source, it isn't made again within 15 s. What is known from before serves meanwhile, and one who leaves makes no failure |
| Values of a label | one read of 1,001, 10 s. None for a label that a read has shown to have more, for the same filters, in the 6 hours after, where the time contains the one that was read or has moved on with the clock. `retry` reads it all the same, once a minute for everybody |
| Searches among values | one read by a pattern, of those that begin with the text a second one if over 1,000 were found; 20 s for both. Each needs one of the long places, half of the tenant's places of these lists (2 of 4), waits up to 20 s for it in turn, and then runs to its end, whoever waits. A `page` of one person or token has one at a time |
| A label that is too slow | two different texts that ran into the 20 s make a pause as below for every text in it, for its filters and times of about that length that end on the same day, or about now; then one text is tried |
| Numbers | of values of labels, of metrics of values: up to twelve reads a request, one after the other, 2 s each, and none after one that took over a second. A label that was late rests by itself, for a minute, then two, four …, and comes last. Only when a second one is slow without a quick one between them do all numbers rest, for the same filters. Those over 5 minutes old are given with their time and read anew meanwhile; that something isn't there is believed for 5 minutes, or 30 where the list took over 2 s |
| A text in all labels | steps of twelve reads of 2 s, two at once. The labels that boards use come first, then those on the most metrics, and those with very many values last (known, or guessed from the sample). If the order has changed between two steps, the last one doesn't say that all was looked through. In the first step labels that were read before count as reads, so that texts typed one after another don't each read twelve more. A `page` has one step at a time. A label whose reads were late is passed over, and one that is late now is the end |
| Pause | after a read that was late (504, 503 `timeout`, or our own time) or refused (422): 1 minute, 2, 4 … 60, for the same tenant binding, scope, kind of access, hours, matchers and text; for a search among values, and for logs, in place of the hours for times of about that length that end on the same day, or about now (`restKey`). A good read ends it. `retry` passes it, once a minute for everybody, counted from when that read is sent. To other routes that share a read it is the source's own error. A lost connection, 429 and other errors make none, and are answered as errors |
| Uses | of shared boards, for who holds `board.read`, else 0 |
| Memory | the store of the section above; the pauses are in one of their own with 4,096 a tenant binding, for 3 hours, and so are the labels with very many values, for 6. The sample is with the tables of [facets](#facets-and-joins-t07-037) |

**What is in the list.** Under 10,000 metrics all of them, with type, help and number of series by two more reads that everybody shares; a search is done here, in the names and what is said about them. `types` leaves out the metrics of other types, and the numbers are then of what is left. Where the types and descriptions weren't read, or only in part, a list by either is `some` with `types` in `missing`, and counts only the metrics whose type the source has told, or that have the text in their name or the description at hand. Above that the first 10,000 by name, the 10,000 largest of now and those of shared boards, `listed: some`; a
search asks PulsusDB by a pattern, and when that is refused, as above 200,000 metrics it always is, looks up the text as a whole name. The entries at hand that fit are given either way.

**Labels and values that can't be listed whole.** The sample is read to its end, whoever waits (but not in the only place of a tenant), and renewed after 5 minutes while the old one serves for up to an hour. One that was made without the names of all metrics, though they were needed, is made anew as soon as these are read. It is one read of the series of up to 150 metrics, evenly over the names, of the last day: of at most 20 series each where there are enough, else of up to 500, else of up to 50,000, and 20,000 series together, at least one metric. Metrics that aren't among the 10,000 that are counted are taken to be as large as the smallest of these; where those in the sample turn out smaller, a second read takes up to 150. Labels and
examples of values come from its series that fit the filters. A label is marked as one with very many values when a read was cut, or when the sample has 200 on at least half as many series; the latter is a guess, which is made only without a filter, and such a label is read all the same. Beside these stand labels and values that queries of shared
boards ask for (`=`, or `=~` with nothing but plain alternatives), until a read shows that they aren't there.

**For an operator.** A tenant's reads for all these lists stay within a quarter of `pulsusdb.tenant_concurrency`, and half of these, at least one, may be long. With three servers that is three times as much, and each server learns of a late source by itself: six long reads at once, six late texts before a label rests, each list read three times.
PulsusDB may work on a read after PulsusIX has given it up, until its own `PULSUS_QUERY_TIMEOUT`. The debug records are `list_names` and `list_values`, with numbers only.

### Lists of logs (T07-041)

`internal/gateway/listlogs.go`, with the queries of `pulsusdb/logs/lists.go`. They go the way of the lists above; what differs:

| List | Read | Window | Without it |
|---|---|---|---|
| Labels of streams | `labels` and `detected_labels`, for the selector alone: 2 reads | the grid of 5, 30 or 60 minutes | `labels` late: those that have a number, or those of a time before. Numbers late: `missing: [values]` |
| Fields | the sample of T07-033, which the log page shares: 0 to 5 | 1 minute, 5 over 6 hours | `listed: some` with the reason |
| Values of a label | its values, 1,001 at most, then one count of all lines by it: 2. Known to have more: none. Where the query has a parser, first the number of lines that it gets, and no count over 500,000 | that of the count | the values, without numbers |
| Level in a label or metadata | one count, however many lines there are: 1 | as the sample | the sample |
| Values of a field | the sample, then one count: 1 to 6. No count when all lines were read, over 500,000 lines had to be taken apart (with a parser in the query one read more tells), the field is at several places, or has very many values | as the sample | the sample |
| `only`; `find` in a label or field with many | one count of the values that fit, of a label after its search | as the count | |

- **The query is read here.** Matchers on the label itself go out of the selector, which then asks for `label=~".+"`, and stages that are one condition on it alone go, too. A label filter of a board stays. Where nothing goes out, the text is that of the page, so that they share the sample.
- **A count has 6 s and gives the 500 values with the most lines**, as PulsusDB refuses an answer with more. When it has 500 there may be others: they stand without a number.
- **A late or refused read rests** for a minute, then longer, under `restKey` (`listkeep.go`): what is asked, the text, how long the time is, and whether it ends about now or on which day. The windows move on with each minute, and a slow source would be asked again in each; but what is slow ten days back says nothing of now. Two different texts that were late in a field close it to others for a while, as in a label. The values of a label aren't counted when their list has just been late.
- Of fields whose values many lines share the sample keeps all values, so that each can be found, of others ten; of every answer 1 MiB at most.
- **A list only stops waiting for the sample** after 15 s, and says `slow`; the run has the 20 s that the log page's own would have, since the page gets what it finds. Without an answer by then the lists rest for a minute.
- Kept under the redactor's rules, beside tenant binding, scope and kind of access: lists of labels with the lists above; samples, counts and lists made from them only for the minutes of [what is counted for all](#what-is-counted-for-all).
- Names and values of shared boards come from their LogQL queries: matchers with `=` for values.

### Facets and joins (T07-037)

`POST …/prom/{facets,joins}` (`internal/gateway/promfacets.go`, `promjoins.go`, `internal/pulsusdb/facets.go`). Both work on a `SeriesTable`: all series of a metric in the
time range, at most its last 24 hours, read once by the way of the [lists](#lists-of-the-promql-page-t07-036). A value is in it once, a series is a few small numbers. The answer is taken in as it arrives and
ends at 50,000 series or 32 MiB; then `complete` is `false`.

**Matchers** are tried in memory by the language's rules, each once on each value of its label. That has 2 s of a request; more is 504 `upstream_timeout`. Counting and pairing are one run for identical requests, take a place of the
[budget](#log-fields-t07-033) as a read does, and end when nobody waits.

**Pairing.** `on` is chosen from all series of both tables, without matchers and filters; these only say which series are counted. If they took part, a matcher that leaves no value in common would take away the labels that tell series apart, and the rest would pair what doesn't belong together.
`on` starts as the labels that both metrics have with a value in common. One is left out only if all of this holds (`pairing.mayDrop`), the one with the least reach first, looked at anew after each:

- under 10 % of the series on the left have a value of it that is on the right too;
- it has one single value on the right, on every series;
- a label stays that reaches 10 % or more by at least two values in common;
- nothing gets ambiguous: for a named metric one to one stays that, and many to one doesn't become many to many; for a lender some label is left with one value for every pair.

So a build-info metric of three agents pairs with their own three containers and no others, though all agents have the same version. Of a metric that was cut nothing is left out, and `brings` is `null`. With `on` in the request nothing is chosen.

Without `with` the right side is every metric whose name ends in `_info`, with 1 to 1,000 series now: at most 200 of them and 20,000 series, the largest first, in one read. If some had to be left out, `completeness.truncated` is set. An entry is offered when something pairs,
a label is lent that the left side hasn't, and `on` has a label with two values or more on the right. Without the last, a metric about one agent would lend that agent's name to everything it gathers. It also hides right offers where there is one of a thing only, such as a single node; `with` still answers.

PulsusDB refuses a join whose right side has the same values of `on` twice at a moment, also where the left side has no such series. So `brings` and `many` look at all series on the right under its matchers, over the whole time range.
A label with one value for every pair, but several where nothing pairs, is in `clash` with the reason `twice_without_partner`. Matchers on the right side (`with.matchers`) can take the others away.

### Small charts (T07-038)

`POST …/prom/previews` (`internal/gateway/prompreviews.go`). One query draws up to 12 metrics of together at most 5,000 series, each by its concrete name, never by a pattern of names:

```promql
label_replace(sum(rate({__name__="a_total"}[2m])), "pulsus_dash_preview", "0", "", "") or label_replace(avg({__name__="b"}), "pulsus_dash_preview", "1", "", "")
```

The type comes from the metadata as in the start. The window is that of `$__rate_interval` for the step. 60 points end at `to` on the grid; those after now are `null` and not asked for. A metric with over 3,000 series is `too_many` without a read. When the
numbers of series can't be read, nothing is drawn. A chart is kept by its name, so lists that overlap share it. A query that PulsusDB refuses, or that takes over 10 s, gives `failed` for its metrics, kept for the minute. One that got no place in time isn't kept, and is 429 when nothing else is there.

### Completion

`GET /api/dash/v1/logs/labels`, `…/logs/label/{name}/values` and `…/logs/series` answer as their
PromQL counterparts (`PromValuesResponse`, `PromSeriesResponse`), with the same 10 s deadline,
429 and default error responses. `from` and `to` are sent to PulsusDB as `from·10⁶` and `to·10⁶` ns.
The labels routes take an optional `query` (a stream selector), the series route one or more
`match`; the BFF cuts at `limit`.

### Supported time range

The log routes accept times up to `9223372036854` ms (2262-04-11T23:47:16.854Z), the last ms whose
ns value fits in int64 (owner decision Q6). `to` is checked against it before alignment, and on the
range and volume routes the aligned grid end too: with `from` 9223372036000, `to` 9223372036854 and
`width_px` 1 the grid ends at 9223372037000, so the request is refused with
`to is too close to the end of the supported time range for this width`. PulsusDB itself refuses a
window wider than 5 years ([errors](#errors-from-pulsusdb-on-the-log-routes)).

### Cursor

The cursor is opaque, unsigned and 48 characters long: unpadded base64url of 36 bytes, big-endian,
version 1, the direction, xxh3-64 of the planned query text (`planned.query`), the request's `from`
and `to`, and the page cursor `(ts, skip)`. It binds the page to the planned query, direction,
`from` and `to` of the request: another `vars` value is another query (`cursor.mismatch`), while a
text without variables plans to itself, so its cursor is unchanged. The width is not bound, since
it does not change which entries a page holds (a step macro in the text can make another width
another query). It carries no tenant and
authorises nothing, so a forged cursor can only narrow the caller's own window inside its own
tenant; it is not signed.

- A cursor that does not decode (not base64url, not 36 bytes, another version, a direction other
  than 0 or 1, a skip of 5 000 or more), or whose position is not in its own window, is 400
  `/cursor` `cursor.invalid`.
- A valid cursor of another query, direction, `from` or `to` is 400 `/cursor` `cursor.mismatch`.

Paging returns every entry exactly once while fewer than 5 000 entries share one timestamp and the
data does not change; beyond that is the [documented limit](#paging) (owner decision Q5).

The browser keeps the cursor of every page it fetched and re-requests an evicted page with it; a
re-fetch that answers another count, cursor or content is shown as changed data, never spliced in;
see [Log stream](../client/logs.md). The shared fixture `wire/fixtures/json/logql-paging.json` pins
this pager's pages and cursors (`TestPagingFixture`, 10 seeds of edge-group subsets), and the
client's synthetic log API passes the same cases (`unit:log-synth`).

## Configuration

| Key | Default | Rule |
|---|---|---|
| `pulsusdb.tenant_concurrency` (`PULSUS_DASH_PULSUSDB_TENANT_CONCURRENCY`) | `16` | 1 to 1024 (`must be between 1 and 1024`) |

The binding itself (URL, scope, database, credentials reference) lives in Postgres; the
`datasource.*` keys only seed it ([server configuration](README.md#configuration)).

## Limits

| Limit | Value | Over the limit |
|---|---|---|
| request body | 2 MiB | 413 |
| raw PromQL query | 131 072 bytes | 400 `field.range` |
| planned PromQL query | 65 536 bytes | 413 `query.sent_too_large`, with `planned` |
| substituted PromQL query | 2 MiB | 413 `query.too_large_to_plan` |
| `vars` | 64 entries; values 4 096 bytes | 400 |
| raw LogQL query (range and volume) | 131 072 bytes | 400 `field.range` |
| planned LogQL query, the volume template included | 65 536 bytes | 413 `query.sent_too_large`, with `planned` |
| substituted LogQL query | 2 MiB | 413 `query.too_large_to_plan` |
| each `match`, `metric` | 65 536 bytes | 400 `field.range` |
| steps per range | 11 000 | 400 `range.too_long` |
| grid points per response | 5 000 000 | cut, `truncated` with a warning |
| values, series or metrics per completion response | 10 000 | cut, `truncated` |
| range and instant body | 256 MiB | protocol error (a range stream is reset) |
| completion and check body | 32 MiB | 502 `upstream_error` |
| error body | 64 KiB | 502 `upstream_error` |
| error, warning, info, help text | 1 024 bytes; 20 warnings and 20 infos | cut with `…`; `N more … omitted` |
| log entries per upstream response | 5 000 (the upstream's maximum `limit`) | protocol error |
| log line | 65 536 bytes | cut at a UTF-8 boundary with `…`; `truncated` with the warning `pulsus-dash: <n> lines cut at 65536 bytes` |
| log line and label bytes per upstream response | 64 MiB | 422 `too_broad` |
| log result captured before its `resultType` | 96 MiB | 422 `too_broad` |
| GET URL of a log `query_range` or `series` call | 8 KiB | sent as a POST form instead |

## Budgets ([T06 §7](../../designs/technical/T06-bff-architecture.md), T05-006)

| Gate | Where | Fails when |
|---|---|---|
| `bench:cpu-instr` | `.github/workflows/bench.yml`, every pull request and `main`: `make cpu-instr` | the instruction count of workload W1 (a 1 000 × 1 000 matrix decoded, gridded and encoded), W2 (1 000 sequential 60-point range requests through the gateway) or W3 (one 5 000-entry log page through `POST …/logql/range`: 50 streams of 100 entries, 120-byte lines, a tie every 10th entry), minus an empty run, is more than 3 % over `server/testdata/bench/cpu-instr.json`; the Go or valgrind version differs from the baseline's (`rebaseline`); or a workload has no baseline (`no baseline for W3: rebaseline`) |
| `bench:promql-decode` | `REFERENCE_LAB=1 make bench-bff` (reference lab) | W1 takes more than 30 ms per 10⁶ points (median of 5) |
| `bench:bff-overhead` | the same target | W2 with a 2 ms upstream adds more than 5 ms at p50 or 20 ms at p99 |
| `bench:trace-server-1e5` | the same target | a trace of 100,000 steps takes over 3 s, one of 250,000 over 6 s, or one holds more than 96 MB |

**Counted boundary.** `cpu-instr.sh` first has the test binary write the W1, W2 and W3 upstream
bodies to files, without valgrind, so building the 10⁶-point input is never counted. Each counted
run reads the W1, the empty and the W3 files, so the reads cancel out; the empty run is served a
0-series answer. W1 minus the empty run is therefore exactly the A.11 boundary: from the first read
of the upstream body to the last byte of the response (decode, grid placement and encode). W3 minus
the empty run is one log page from handler start to the last byte written (decode, paging, sort and
encode; `limit` 4 999, so the main fetch asks for 5 000 and one request makes the page).

The two time budgets skip without `REFERENCE_LAB=1`: time is measured only on the reference
machines, never on shared CI runners (T05-006). The baseline is written by `make cpu-instr-update`,
run in CI, and committed with the change that moves it.

## Contract test

`itest:pulsusdb-contract` (`internal/pulsusdb/contract_itest_test.go`, build tag `itest`) runs the
client against a real PulsusDB, read-only, when `DASH_CONTRACT_PULSUSDB_URL` is set
(`DASH_CONTRACT_PULSUSDB_ORG` and `DASH_CONTRACT_PULSUSDB_CREDENTIALS_REF=env:NAME` are optional).
It is skipped in CI. It checks every method, and compares the client's labels and values with a
generic decode of the same bodies. Two cases pin request shapes the reference clients do not send:
`timeout=<n>ms` on the range and instant routes, and a range whose end lies after now. Never commit
the URL. Its `logql` subtest, which also needs `DASH_CONTRACT_LOGQL_SELECTOR`, checks the LogQL
properties the pager relies on ([testing against PulsusDB](../development/testing-pulsusdb.md#the-logql-contract-subtest)).

## Code layout

| File | Role |
|---|---|
| `internal/core/request.go`, `credential.go` | `RequestCtx`, `DataScope`, `LocalPrincipal`; `WeakPassword` |
| `internal/keyhash` | the series key |
| `internal/pulsusdb/client.go` | options, transport, decoration, attempts, logs |
| `internal/pulsusdb/promql.go` | the seven methods and the completion decoders |
| `internal/pulsusdb/stream.go` | `ResultStream`: range streaming, grid placement point by point (the sources' `seriesSink`), instant results, completeness |
| `internal/pulsusdb/source.go`, `source_json.go` | the decoder seam: `Accept`, the `Content-Type` dispatch, and the JSON source (both member orders, native histograms skipped; logs mode with the capture, `logSource`) |
| `internal/pulsusdb/logql.go` | the five LogQL methods, levels, `nsParam`; `LogVolume` sends the planned volume text |
| `internal/pulsusdb/logpage.go` | the decoded `logResponse`, `streamsResult`, `openLogs` and the pager |
| `internal/pulsusdb/updec.go`, `redact.go`, `guard.go`, `grid.go`, `errors.go`, `budget.go` | the tokenizer, redaction and headers, reserved selectors, the step rules (`PromGrid`, `LogGrid`), errors, retry budget and tenant slots |
| `internal/pulsusdb/prom/plan.go`, `substitute.go`, `errors.go` | `Prepare`, `Plan`, Classify, the limits, the substitution and its segment map, `PlanError` |
| `internal/pulsusdb/prom/shape.go`, `types.go` | `ShapeOf` over the upstream parser; metric kinds and `TypesCache` |
| `internal/pulsusdb/logs/plan.go`, `substitute.go`, `selector.go`, `errors.go` | `logs.Prepare`, `Plan`, the limits, the volume template, `RewriteAtByte`; the LogQL substitution, `encodeDQ` and the segment map; the selector reader (`Classify`); `PlanError` |
| `internal/gateway/query.go`, `plan.go`, `frames.go`, `prom.go`, `datasource.go`, `tenant.go` | the routes, planning on the routes (`planFor`, the `planned` member, error positions), the frame encoder, tenant resolution and the error mapping |
| `internal/gateway/logql.go`, `logplan.go`, `logframes.go`, `cursor.go`, `logs.go` | the LogQL range and volume routes, their planning (`logPlanFor`, the LogQL `planned` member, error positions), the log page encoder, the cursor, the log completion routes |
| `internal/pulsusdb/traceql.go`, `tracedecode.go`, `internal/pulsusdb/traces/`, `internal/gateway/traceql.go`, `traceplan.go`, `traces.go` | the search over traces ([its page](traces-api.md)) |
| `internal/pulsusdb/traceone.go`, `traceread.go`, `tracekeep.go`, `internal/tracefacts/`, `internal/gateway/traceone.go`, `tracelines.go`, `bigreads.go`, `zipped.go` | [one trace](traces-api.md#one-trace), and the places for large reads |
| `internal/pulsusfake`, `cmd/pulsus-fake` | the PulsusDB stand-in ([testing against PulsusDB](../development/testing-pulsusdb.md)) |

## Designs

PRF-030 (transport half), PRF-031 (server half) in
[the performance requirements](../../designs/product/09-performance-contract.md); T06-002, T06-005, T06-006,
T06-008, T06-009, T06-010, T06-011, T06-023 (declaration), T06-024, T06-025, T06-026, T06-028
and T06-029 in [T06](../../designs/technical/T06-bff-architecture.md); T04-001, T04-004, T04-005 and T04-010 in
[T04](../../designs/technical/T04-wire-format-and-data-plane.md) (with §4.3 `log_lines/1` levels and
its JSON image, the §5.2 `log_volume` row, the §5.3 `truncated` row and the §7 cancel budget,
T04-013); the log routes of T06 §5.1; T07-002, T07-020 (v1) and the §0 log volume row in
[T07](../../designs/technical/T07-scene-query-planner.md), with T07-003 and the §4.1 Classify step
(PromQL and LogQL); T09-009 (server half, with LogQL's `at byte N`), T09-010 and T09-015 (server half) in
[T09](../../designs/technical/T09-query-editors.md); T05-006 in
[T05](../../designs/technical/T05-testing-and-performance.md);
[ADR-0006](../../designs/adr/0006-pulsusdb-and-postgres.md),
[ADR-0014](../../designs/adr/0014-typescript-react-web-client.md) §5,
[ADR-0015](../../designs/adr/0015-go-bff.md),
[ADR-0018](../../designs/adr/0018-query-language-modules.md),
[ADR-0021](../../designs/adr/0021-query-planning-is-server-side.md).
