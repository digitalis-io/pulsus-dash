# The routes of traces

How the server finds traces and counts their steps ([T06-031](../../designs/technical/T06-bff-architecture.md), T07-039). How to use the routes is in
[the API guide](../api/queries.md#find-traces). One trace, and what is worked out from many, have no routes yet.

| Route | Answers | Deadline |
|---|---|---|
| `POST /api/dash/v1/query/traceql/range?tenant=` | `kind: traces` or `kind: series` | `timeout_ms`, 200 to 120,000 ms; 30 s without it |
| `GET /api/dash/v1/traces/tags?tenant=&scope=` | the attributes there are | 10 s |
| `GET /api/dash/v1/traces/tag/{tag}/values?tenant=&from=&to=&query=&limit=` | an attribute's values with their types | 10 s |

All need `query.read` and take access tokens. The tenant comes from its binding, which decides the source, its headers and its credentials. A restricted data scope is refused
before anything is asked. An answer is written after the source's body was read to its end and the tenant's place given back, so a slow browser holds no place.

## Planning

`internal/pulsusdb/traces` plans the text, as `prom` and `logs` do ([query planning](pulsusdb.md#query-planning-adr-0021)). It is pure, and names no attribute (`ci:no-built-in-names`).

1. **Checks**: the query has 1 to 131,072 bytes; variables and filters have the limits of the other languages.
2. **Variables and macros** are put in by the lexical rules of TraceQL: `"…"` with escapes, `` `…` `` as it is, no comments. `$__interval`, `$__range` and their like are written in hours at most, since TraceQL has no unit for days. Which values fit where is
   [T07-031](../../designs/technical/T07-scene-query-planner.md): several values only after `=~` or `!~`. This is `planned.expanded`.
3. **Filters**: `{ a || b }` becomes `{( a || b ) && .name = "value" }`, in every `{ … }`, that of `compare` included. With filters, a text that they wouldn't hold for is 400 `traces.filters_open` at `/query`:
   `{ a) || (b }` would close the bracket that is put around it. So is each bracket or brace that doesn't close as it opens (also one that a variable brings), a string that isn't closed or has a line feed, a quote within a name,
   `'` and `/*` outside strings,
   and a part of the query without a `{ … }` of its own before it ends or a `|` comes, such as `count() > 0` or `1 > 0`, which is about all steps. Parts are what stands on each side of `||`, `&&` and the operators between steps. A number may only be a factor or the like: `100 * ({ … } | rate())`. Without filters the source refuses what is wrong itself.
4. **What it is**: a function such as `rate()` after a top-level `|` makes it numbers, else it is a search. Numbers about several `{ … }` are refused with `traces.two_steps`,
   and with an operator between steps (`>>`, `>`, `~` and their like) with `traces.by_hand`, both 400 at `/query`.
5. **A search gets `| select(status)`** at its end, by which `failed` is told; not when it selects the status itself. Not after `with (…)`, since nothing can follow that. When the query or a filter names another attribute whose key is `status`,
   the answer couldn't tell it from the status, so nothing is added. In both cases `failed` is `null`, and what is called `status` in the answer isn't looked at.
6. **Length**: the source takes queries by GET only, so the text may have 7,168 bytes once URL-encoded; more is 413 `query.sent_too_large` with the plan.

The guard of reserved names looks at the text after steps 2 and 5. An error's place in the text that was sent is mapped back to what was written: a value to its variable, a filter to the `}` it stands before, what was
added at the end to the end.

## What is asked of the source, and what is made of it

| Call (`internal/pulsusdb/traceql.go`) | Notes |
|---|---|
| `TraceSearch`: `/search` with `limit + 1`, `spss=100` | The one more says whether there are more. The source orders by the steps it found, so the traces are sorted by their beginning |
| `TraceMetricsRange`: `/metrics/query_range` | On the grid of the log routes, with steps from 1 s |
| `TraceTags`: `/tags` | `intrinsic` and `link` are left out: the API has no such scopes |
| `TraceTagValues`: `/tag/{tag}/values` | The key goes without quotes: the source takes a quote for a part of it. The key and the query may have 7,168 bytes together once URL-encoded |

**What the source does** (asked with small reads on 31 December 2026; `itest:traceql` asks most of it again):

- It writes the scope of the instrumentation `instrumentation.x` and refuses `scope.x`. The API calls that scope `scope`; the server translates it for tags and values. The text of a query is the user's and isn't translated.
- A pattern (`=~`) meets the whole text, not a part. It may begin with `(?s)`. Names in quotes are taken: `span."a b"`, `resource."host.name"`.
- The label of an attribute that steps lack isn't there. Labels are read by key.
- A slice of time without steps has a sample without `value`, for a percentile as for a count. So the plan says which it is: for `min`, `max`, `avg` and `quantile_over_time` the answer is
  `null`, for all else 0. Whether it leaves out a least value that is 0, too, isn't known: no attribute with a 0 was found to ask with. So `null` means "no step, or 0", and unless a duration is measured, an info
  in `completeness` says so. A 0 that is written is answered as 0.
- It has no comments: `//` is refused with its place. A `"…"` with a line feed is refused, too. `limit=1001` is taken.
- Durations over time are counted in doublings. Whether a percentile is worked out within one isn't known: the least median of steps over 12 ms was 12.03 ms.
- The length of a trace comes in whole milliseconds. If a step that was found is longer than that, its length is taken, which is exact.
- With `by` and `topk` or `bottomk` and nothing that matches it answers 500 with `clickhouse: decode: a series of 0 key values for n keys`. Just this text, for such a query, is
  `frames: []`.

**Types.** `keyhash` of a series takes in the types of its labels that aren't text, so `1` and `"1"` have two keys. `kind` and `status` come as text and are answered as keywords.

## Limits

| What | Limit | Then |
|---|---|---|
| Traces of a search | 1,000; 50 unless asked | `truncated`, with an info |
| Steps of a trace that are looked at for `failed` | 100 | `failed` is `null`, unless one of them failed |
| Bytes of a search read | 64 MB | 422 `too_broad` |
| Points of all series | 500,000 | later series are left out, `truncated` with a warning, and the source is told to stop |
| Steps on the grid | 11,000 | 400 `range.too_long` |
| Attributes; values | 10,000; `limit`, at most 10,000 | `truncated` |
| Bytes of a name; of a value | 1,024; 4,096 | left out, `truncated` with a warning |
| A series with a list as a label | none | left out, `truncated` with a warning |
| Calls at once | the tenant's places ([tenant concurrency](pulsusdb.md#tenant-concurrency)), half of them for access tokens | 429 after 50 ms |

A call is sent again only while no body has begun ([retries](pulsusdb.md#retries-t06-009)). The log says route, tenant, kind, status and time of a call; never a query, a value or an attribute.

## Errors

Those of [the other query routes](pulsusdb.md#errors-t06-52), with `planned` on the range route once there is a plan. Words of the source are shown for a 400 and a 422 only, without its address and credentials.

## Tests

`unit:traces-plan`, `unit:trace-calls`, `unit:trace-search`, `unit:trace-numbers`, `unit:trace-tags`, `unit:traceql-routes`, `prop:trace-filters` (texts with odd brackets, quotes and variables find nothing beside a filter that nothing meets), and `itest:traceql`: five small reads of a real source, when
`DASH_CONTRACT_PULSUSDB_URL` is set.
