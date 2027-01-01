# The routes of traces

How the server finds traces, counts their steps and reads one of them ([T06-031](../../designs/technical/T06-bff-architecture.md), T07-039, T04-020). How to use the routes is in
[the API guide](../api/queries.md#find-traces).

| Route | Answers | Deadline |
|---|---|---|
| `POST /api/dash/v1/query/traceql/range?tenant=` | `kind: traces` or `kind: series` | `timeout_ms`, 200 to 120,000 ms; 30 s without it |
| `POST /api/dash/v1/lists/{names,values}?tenant=` with `lang: traceql` | [attributes and their values](#attributes-and-their-values), page by page | 20 s; a search 48 s with its waiting |
| `GET /api/dash/v1/traces/tags?tenant=&scope=` | the attributes there are | 10 s |
| `GET /api/dash/v1/traces/tag/{tag}/values?tenant=&from=&to=&query=&limit=` | an attribute's values with their types | 10 s |
| `GET /api/dash/v1/traces/trace/{id}?tenant=&at=` | [one trace](#one-trace) as JSON lines | 120 s; 30 s to the source's first byte, 90 s to read |
| `POST /api/dash/v1/traces/{splits,groups,compare,held,held/range,calls}?tenant=` | [lists](#lists) | `timeout_ms`, 200 to 20,000 ms; 20 s without it |

All need `query.read` and take access tokens. The tenant comes from its binding, which decides the source, its headers and its credentials. A restricted data scope is refused
before anything is asked. An answer is written after the source's body was read to its end and the tenant's place given back, so a slow browser holds none of the tenant's calls. One trace has [places of its own](#places-for-large-reads).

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
- `!=` doesn't find a value of another type: `!= "x"` finds no step whose value is a number (asked for one attribute). The made-up source still finds it, as the client's tests do.
- Escapes such as `\x6d` are taken in a name in quotes.
- `/metrics/query` answers one number a group for just `[start, end)`: 211 steps in 97 s, as a search found. `/metrics/query_range` counts whole steps of its grid, also beyond the time that was asked for. Both take `compare()`; its selection's time is exact, too.
- For some attributes, such as the method of a request, it doesn't leave out the label of a step without one but writes the text `nil`. A search leaves it out.
- `select` answers attributes without their scopes, in the order asked, what every step has always; a step without a parent has sixteen zeros as its parent. A step says when it began and how long it took, so one that still runs can't be told from one without a length.
- Four attributes in one `by` are taken, and lengths in `us` and `ns`.
- A first read of a time can take 6 to 11 s, however short that is; the same one takes 0.1 to 1 s afterwards.
- It has no comments: `//` is refused with its place. A `"…"` with a line feed is refused, too. `limit=1001` is taken.
- Durations over time are counted in doublings. Whether a percentile is worked out within one isn't known: the least median of steps over 12 ms was 12.03 ms.
- The length of a trace comes in whole milliseconds. If a step that was found is longer than that, its length is taken, which is exact.
- With `by` and `topk` or `bottomk` and nothing that matches it answers 500 with `clickhouse: decode: a series of 0 key values for n keys`. Just this text, for such a query, is
  `frames: []`.

**Types.** `keyhash` of a series takes in the types of its labels that aren't text, so `1` and `"1"` have two keys. `kind` and `status` come as text and are answered as keywords.

## Attributes and their values

`POST …/lists/{names,values}` with `lang: traceql` (`internal/gateway/listtraces.go`). Keeping, pages, pauses, turns and keys are those of [lists of any size](pulsusdb.md#lists-of-any-size-t07-041); how to use it is in [the API guide](../api/queries.md#attributes-of-traces).

| List | Read | Of when |
|---|---|---|
| Attributes | `/tags`, one read for everybody; searched here | all that the source keeps |
| Values without a query | `/tag/{tag}/values`, one read; up to 1,000 are whole | all that the source keeps |
| Values under a query, and always those of `name` | `{ … && a != nil } \| count_over_time() by (a)` by `/metrics/query`, one read | exactly `from` to `to` |
| `find`, `only` | nothing where a whole list is at hand, or a whole answer for the beginning of the text; else the same count with a condition: `a =~ "(?is).*text.*"`, or `a = "x" \|\| a = 5` | the same |

- **Why a count:** the source's list of values under a query ends at the newest steps without saying so, and passes over conditions such as `nestedSetParent < 0`. A count is of all steps, or says that it stopped, or is refused with 422 when there are over 1,000 values. Only then is that list read, as a second read, and the answer is `basis: newest`, never `all`; under a query with conditions its values are `checked: false`.
- Times aren't rounded, so that the numbers are those of `groups` for the same time. People whose "now" differs are therefore counted for one by one, within the tenant's places.
- Conditions of the query on the attribute itself are left out first (`traces.Steps.Without`), if they are about nothing else; `span:name`, `span:kind` and `span:status` are the same as the short names. Steps without the attribute aren't asked for, so the text `nil` stands for a list as a value here: it is left out, and the answer is `some`.
- An event's attribute is counted by the first event of a step that has it, so its numbers are `at_least` and its list is `some`. A text that may be in a number is searched in text alone, so that list is `some`, too.
- What was late or refused rests by `restKey`: for the same attribute, query and text and times of about one length that end about now, or on the same day. So "the last hour" that moves on is one question, and a slow read of last week closes nothing for who looks at now. Two different texts that were late close the attribute, for such times alone.
- A number is asked for as text and as number. Since the language has no exponents, `1e21` is sent written out.
- A count has 11.7 s, a search 20 s, both with the second read. The debug records are `list_trace_names` and `list_trace_values`, with numbers only.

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
| Calls at once, but one trace | the tenant's places ([tenant concurrency](pulsusdb.md#tenant-concurrency)), half of them for access tokens | 429 after 50 ms |

A call is sent again only while no body has begun ([retries](pulsusdb.md#retries-t06-009)). The log says route, tenant, kind, status and time of a call; never a query, a value or an attribute.

## One trace

`internal/gateway/traceone.go` serves it, `internal/pulsusdb/traceone.go` and `traceread.go` read it, `internal/tracefacts` works out its tree and who held the request, `tracelines.go` writes the lines.

1. **Checks.** The id is 16 or 32 hex digits, not all 0; it is checked before it is used. `at` is sent on as a day before and after it; the source ignores a time as of now.
2. **A place** ([below](#places-for-large-reads)), then one `GET` for the source's OTLP JSON. It is asked a second time only if nothing of a body has come. A 404, and an answer without a step, are 404 `trace.not_found`; so is another tenant's trace, since the source sees only the tenant's own.
   A 404 that speaks of the address (`page not found`, or a page of HTML) is 502 instead: the binding's address is likely wrong. Any other 404 counts as "no such trace", so if all traces seem to be gone, check the data source. A trace none of whose steps has a usable id and a beginning is 422, with how many there were.
3. **Reading.** Each step is kept as soon as its last byte is there; nothing waits for the end of a block, whose resource may come before or after its steps. All that is kept is counted first:

   | What | Kept |
   |---|---|
   | A step | 112 bytes: 56 for itself, 56 for what is worked out later |
   | Names of steps | 4 MB together, each once, at most 1,024 bytes; then steps come without a name |
   | Keys of attributes | 4 MB together, likewise, the last sixteenth for resources; then attributes with a new key are left out, all others stay |
   | Attributes, events, links, messages, resources | 64 MB together, keys included, each text once, with 40 bytes for its place; the last sixteenth is for resources. Then steps come without theirs |
   | An attribute's value; a key; an event's name | 4,096; 1,024; 1,024 bytes |
   | Of a step | 128 attributes, 256 events with 128 attributes each, 128 links |
   | A string, a number, or a nest of lists without an end | 16 KB of a string; a longer number and over 1,000 levels are 502. Of a nested value 4,096 bytes in all, with the keys of the levels that are still open |

   Memory is counted when it is taken, a whole piece at a time, so what is left at the end of a piece counts, too. Names and keys count as they are written, with their escapes, since all of them are in the first line: it is never longer than about 8 MB.
   A value that isn't what it says, such as `{"intValue":null}` or a whole number over 64 bits, is kept as it was written, with the type `x`. A step that ends before it begins is shown without a length, and one whose end can't be read as still running; both are counted in `warnings`, without `truncated`, as nothing is missing.

   A secret in a string is taken out before the string is cut, and where the string was longer than what was read, so is the end that could be the beginning of one.
4. **The end.** Reading ends at the end of the trace, at 256 MB (`cut: bytes`) or at 250,000 steps (`cut: spans`), and the source is told to stop. What was read whole up to there is the answer. On every other route a body over the limit is still an error.
   A body that breaks off is an error here, too.
5. **The tree.** Depth first, siblings by start, end and id, so the same trace gives the same lines in whatever order it came. Steps that lost their parents come after the first step and what is below it. Rings are cut at the step that began first. What is odd is in `flags`.
   A trace over 2^53 ns (104 days) is 422 `trace.too_long`: pages couldn't hold its times exactly. A step without an id or a beginning is left out and counted.
6. **Who held it** follows T23-040: whether a step was waited for is `yes`, `no` or `unsure`, by the kinds and times of it and its parent. A step whose caller wasn't received (flag 1 or 2) is never on the path; any step may have called it, so it is in doubt in every stretch that it lies over, also between several beginnings. The page works out the same in its worker; both are held against `wire/fixtures/trace-held`.
7. **Choosing.** Over 100,000 steps: first those that held longest, up to 20,000, each with all above it; then level by level, the longest first. Each step that is left out is counted once, at the nearest one above it that is sent. The line `path` is then worked out from all that were read:
   the stretch of a step that isn't sent goes to the next one above it, `-1` is nobody, between several beginnings, and `unsure` is how much of the stretch lies under steps of which nobody can tell whether they were waited for. With `cut` there is no `path`: nobody is named by a part.
8. **Writing.** Lines end at 256 KB of texts or attributes. A longer one (names and keys, the tree, the path) is written in parts, so it is never held whole. Each line is flushed, zipped with gzip if the caller takes that. If the 120 s are over by then, the last line is `error`.
   That may be within a line: the piece being written is still finished, for which the caller has its full 10 s, and `error` begins on a line of its own. **The line before it is then no JSON.** A panic is logged without its value and ends the connection.

**What it costs** (`bench:trace-server-1e5`, one machine, from a file as the source): 100,000 steps with 147 MB of JSON take 0.6 s and hold 68 MB; 250,000 steps of 317 MB take 1.1 s and hold 77 MB; two of those at once 1.3 s and 155 MB.

### Places for large reads

Nobody knows how large a trace is before it is read, so `BigReads` (`internal/gateway/bigreads.go`) bounds them all together. The trees of profiles will use the same places.

| Guard | Number | Who waits, how long | Then |
|---|---|---|---|
| Traces being read | 16 a server; a tenant half of `pulsusdb.tenant_concurrency`, 1 to 8; all access tokens of a tenant together half of that, at least 1 | before the source is asked, 5 s | 429, `hint.reason: read_places`, `Retry-After: 5` |
| Large places: needed to keep more than 8 MB | 2 a server, 1 a tenant, its access tokens included | 2 of a tenant, 10 s each. Such a read stands still with what it has, at most 8 MB, and its call at the source | 429, `large_read_places`, `Retry-After: 10`; at once if no seat to wait on is free |
| The source | 30 s to its first byte, 90 s in all | – | 504, and the call is cancelled |
| A caller that doesn't take a piece (1 MB at most) | 10 s | – | the connection is closed; the log says `trace_reader_stopped` with the tenant, without the trace |

A place is given back when the last line is written, and on every error, cancel and panic. A read asks for a large place once and for no other place after it, so no two can wait for each other. So one tenant can hold one large place and have two reads wait, and those wait for their own tenant: however many tenants do so, another one's large trace is next for a place of the server's. All that wait have a small place, so there are never more than 14.
**Known and accepted:** seven tenants that each read two or three large traces at the same moment can hold all 16 small places for up to 10 s, and another tenant's trace, small or large, then gets 429 (`read_places`) after 5 s. A bound on all that wait, across the server, would let two tenants shut a third out of waiting, which is worse and needs fewer of them. Who sees this often (`dash_big_reads_refused_total{kind="read"}`) needs another server.

**Memory.** At most 16 × 8 + 2 × 96 = 320 MB are kept of traces. Beside that each read has room to work, up to 8 MB: the step that is being read, a very deep trace while its path is worked out, the parts of a line, and the zip writer (0.8 MB). So all together take at most 450 MB; the process may use more until the next garbage collection.
`TestTraceGuardHostile` measures what is live for traces made to break this: the most is 99 MB, for one that is as deep and as full as it may be.
A tenant's traces never take more than half of its calls, so its boards go on.

`dash_big_reads_taken`, `dash_big_reads_waiting` and `dash_big_reads_refused_total`, each with `kind` `read` or `large`, are on the [admin listener](alerting-status.md#the-admin-listener).

## Lists

`internal/gateway/tracelists.go` has what the six share, `trace{splits,groups,compare,held,heldrange,calls}.go` each one. The steps of a query are its `{ … }` as planned, with filters (`traces.StepsOf`); each read is made from that text, and a fault's place is mapped back to what was written.
The reads go through [the lane of the helper routes](pulsusdb.md): a quarter of the tenant's calls, 4 by default, half of that for one request; 7 s of waiting, then 429. Identical requests are one run, which ends with the last who waits. No list takes a [place for large reads](#places-for-large-reads).
Each read tells whether the source did fewer jobs than it planned (`Completeness.Stopped`), and every list passes that on as `truncated` with a warning. A step without a usable id or beginning is left out and counted, as on the page of one trace; an answer of another form is an error.

| Route | Reads of the source | At most |
|---|---|---|
| `splits` | a search of 200 traces; 10 traces whole, spread over them, 3 s each and 9 s together, for which attributes there are; the steps of all, 50 ids a read, 60 attributes a read. With `traces` fewer of both | 15, or 5 for 50 traces; 19 when there are more attributes than fit, or two with one key. None for ten minutes afterwards |
| `groups` | counts by the attributes and the status; percentiles; the same a day before; the lines | 2, 4 with `usual`, and 1 for `points` |
| `compare` | the source's comparison of all steps for the candidates, and of the query's steps for the totals; 4 searches for the selected and 4 for the others; their steps, 100 ids a read | 14 |
| `held` | the steps of all by one search; up to 10 traces whole, 3 s each | 11 |
| `held/range` | for each slice that isn't kept a search of 20 traces; the steps of those of 4 slices by one search | 62 for 48 slices; afterwards 2, or 4 when two slices aren't finished |
| `calls` | 4 searches of 250 traces; the steps of all, 100 ids a read; what names those that record nothing, by the source's comparison; numbers now and a day before | 19 for 1,000 traces, or 20 when the source [can't count them](#who-calls-whom); one less within the next ten minutes |

- **`splits`** counts as the page of one trace does (`tracefacts.Splits`; both against `wire/fixtures/trace-splits`), over the calls of all traces together. When there are traces, the name of the steps is always among the items. An answer is kept if it would be the same when asked again: not when there were no traces, nor when a read failed, was too slow or was stopped early by the source. That a trace is too large to be read whole doesn't keep an answer from being kept, unless all were. 64 are kept a server, by tenant, query and length of time, for times that end less than ten minutes apart. With `traces` a page gets a first choice sooner: it is kept by its number, and never answers who asks for all 200; what is known from all answers both. The whole traces take at most half of the time that is left, so a short `timeout_ms` still gets an answer.
- **`groups`** tells labels apart by key and type. A label that nobody asked for is 502, not a wrong row. The text `nil` is taken for "none" when no label of that attribute is left out; the answer doesn't mention it. A day before or lines that can't be read, or that the source stopped early, are left out, with a warning: a part of them would look like growth or a fall. The counts are by the values and the status at once, so the source's limit of 1,000 series is reached by 500 values with two states each, or 334 with three; then the answer is 422. Counting the failures in a read of their own would cost one or two reads more a request, and wouldn't help if the source counts both percentiles as series, which hasn't been asked.
- **`compare`**: the source counts steps, so what it says only orders the candidates: a value's steps divided by the requests of its side, at most 1. Attributes with the same numbers on both sides, such as a host and its address, are taken one of each first. A condition for the first step of a request is left out for the candidates, since what is different may be on any step. Other conditions, a board's filters among them, stay: the candidates come from the steps that meet them alone, and `infos` says so.
  Then a value's share is of the requests of the sample that were read. Each attribute holds at most 512 KB of values; one that comes later is never listed, and that is said. `at_ms` and `duration_ns` are of the step that the query found, so a request stands in the sample where it stands in the picture.
- **`held`** gives the steps of a search to the same tree and path as a trace that is read whole. Read whole are, first, traces with over 100 steps or that reach beyond an hour around the time asked for, then those with a step without a length, which may still run. When the source stopped the search early, every trace of it may lack steps without a sign, so all are "about" unless they are read whole. A trace of over 5,000 steps, or one that would keep over 8 MB, isn't; it is "about".

### Who held requests over time

`traceheldslices.go` cuts the time and keeps slices, `traceheldrange.go` works them out.

- **The slices** are whole ones of a round length (1 s to 12 h, then days) that begin at multiples of it, so a board that asks for "the last day" each minute asks for the same ones. One or two slices are the time as it was asked, for a panel with a single number.
- **A trace** is worked out as for `held`, from what a search answers; none is read whole. One with over 100 steps counts, and `about` says how many did. One of which it is in doubt who held it (`tracefacts.InDoubt`: the cases in which its page names nobody because nobody can tell) is left out, and so is one whose first step has no length.
  One that nobody held for a quarter of it counts: it is known who held it, just none for long.
- **Order.** One list, the newest first. Two slices are read at once, each by a search and a read of its steps (one at a time for a tenant that may have fewer than four calls at once; then a newest slice that takes most of the time is all that a request gets). As soon as one was quick, under 1.5 s for each of both, the next are of four slices: a search for each and one read for the steps of all. Slices that can't be kept yet take turns with the others, so that each request leaves something for the next. Those that were tried in vain come after all others, the one with the fewest tries first.
- **How long a read may take**: if others wait for it, a third of the time of the request (6.7 s of 20), and else all that is left. Others wait for a shared read, which are the slices that share it; and for one of a single slice as long as there are slices that nobody has begun, but only for one of the two reads, and never for a slice that is tried again. So a source that is only slow gets further at each request, as long as a slice can be read within the time of one; a slice that hangs takes one of the two places at most, and is tried last from then on.
  The price: as long as a slice hangs, each request that has read all others waits for it until its time is over. Who doesn't want that asks with a shorter `timeout_ms`.
- **Read alone** is each slice of a group whose read of steps failed or ran out of time, as the fault may be another's: at once if it failed; after all others if it ran out of time, in the same request only if there is as much time left as that read had, and no read of that request is shared any more. Whatever failed or ran out of time is noted, and the next request reads it alone and last. One that was only stopped early is read in a group again, and one that was read well is no longer noted.
  A run ends when two reads in a row say that the source is away or busy, or when six failed and none was answered. What failed at an earlier request and wasn't tried again is still told as failed. The notes are kept among the slices and never take the place of one.
- **Kept** is a slice from 5 minutes after its end, since steps come late; until then it is read anew. One is never kept of which the source stopped a read early or didn't find a trace again. 32 MB a server, those asked for longest ago go first, none stays longer than a day. The key is a hash of the tenant's binding, scope and its epoch, whether a program asks, the query as it is sent with its filters, and the split. So a change of rights or of the source's address finds nothing.
  A typical slice takes about 700 bytes: 32 MB are some 900 questions of 48 slices.

### Who calls whom

`tracefacts.Calls` tells the calls of one trace, `tracecallcount.go` adds them up, `tracecalls.go` reads.

1. **A call** is a step that is somewhere else than the one above it, or the other side of a step that sends (client or producer), which may be in the same place. So both sides are one, and a step that came twice counts once. Where a library gives both sides one id, what is below that id belongs to the side in its own place, or else to the one that took the call. Three attempts are three calls. A call failed if the step that took it did, or the one that sent it; of several that one step sent, its own failure is the last one's. The step that sent may stand above inner steps of its place.
   Whether it was waited for is T23-040. Clocks change nothing: who called is told by ids, and each step is measured by its own clock.
2. **Nobody took it**: a step that sends and has nothing below it that was taken or sends itself. Of a client within a client that is the inner one. Only traces that were answered whole tell this, and none of a read that the source stopped early: so the traces of a read are counted when it has ended.
3. **Who was called** (`tracecalllost.go`). Failures of somebody else would make one that is well look ill, so there are two proofs:
   - its own name: a text has the name of the place in it as a word (`orders.local:80`), and nearly all recorded calls with that text went there. That holds however many calls failed.
   - what led there before: recorded calls of the same step name from the same place went there alone, either with just the same texts, or with the same text of an attribute that tells those calls apart (each of its texts stands for one of several places, among calls that didn't fail). Not if more such calls have no taker than have one, if what names calls couldn't be read, or if these calls have a text that the others lack, lack one that they have, or have another one that led nowhere else.
   - Neither holds if one of the texts was seen on a call without a taker that didn't fail, and never led there: then it is somebody else.
   - An attribute that no step without a failure has, and a failed step of a recorded call does, says what went wrong. It doesn't count.
   Else an attribute names a box, in the order of `outside`, unless a place that records was reached by that text or the text may just as well say what went wrong: it must have been seen on a call that didn't fail, or its attribute must tell such calls apart and no other text of the step have led to somebody. If no call with that text was ever answered, it may be a new address of somebody who records: then those who took calls of that name from there, by other texts of that attribute than their own names, have them as `untold`, too, and `infos` says it. Else the call is drawn to the one box without a name, `infos` says how many calls and failures that are, and each place that took calls of that name from there, or to which one of the texts led, has them as `untold`.
   With a step name that says nothing and not one text that differs, a few failures of somebody else are still taken for those of the only one who is called so.
4. **What names them**: the source compares the steps that send with the others, for 100 traces, which gives attributes that only the former have; at most 8 are read with the steps. After these come such as most sending steps have but others too, or with many short values: they tell who was called, unless nearly each call has one of its own. Those that no query may name, and the last ones if their names are so long that fewer traces would fit a read, are left out and said. In the sample they are then put in order as what splits is (T23-041): new at the call and not within a place, fewer values, at most 24; one with a single value comes last. One is out if the calls with one of its texts go to several places that did record, for less than 9 of 10 to one: it says how, not whom.
   No name is built in, so the rule can choose badly where there is little to go by, such as a single service that calls one other; `outside` in the request is the way out.
5. **Numbers of the boxes.** The source counts single steps. Those that took a call, `(kind = server || kind = consumer || nestedSetParent < 0)`, are all calls if the query can't leave out a step of its requests (`traces.Steps.Whole`): it has no condition but the one for first steps, or only such as are the same for all steps of a trace (`traceDuration`, `rootName`, `trace:id`). Then the requests whose first step was lost are among them, in the sample too. No trial on some traces replaces that: an incident that begins late would break the condition unseen.
   Otherwise, as with `name = "POST /checkout"` or the filter of a region, or when the source stopped its count early, the numbers are the sample's, and a second one of 200 traces is the day before. A value that the source doesn't know, because none of its steps says that it took a call, has the sample's in any case, without a day before, and that is said. Time after now isn't counted.
6. **Rates.** A call's is its share of the calls that its box took in the sample, times the box's own rate. Where the box's is the sample's, one call of it stands for as many as the query finds steps in all for each step it found in the sample.
7. **Columns** (`tracefacts.Tiers`): as long as there is a ring, its rarest call is left out; of equal ones that to where more requests begin. Then the longest way.

| Limit | Number | Then |
|---|---|---|
| Boxes; calls | 500; 2,000, the most frequent | `truncated` |
| Bytes of values held while counting | 1 MB; 20,000 pairs | others aren't counted, `truncated` |
| Texts of an attribute that may name what records nothing | 200 of at most 256 bytes | others name nothing. Of the attribute that was asked for 500, also numbers; what is refused is said |

What names the calls of a query is kept for ten minutes, as for `splits`, however many traces were asked for, if it is from at least 100 traces, or from all there are in a time that is over. Not if nothing was found, or if that read failed or stopped early.

### What they cost

**What it holds**: each trace of a search is worked out and let go before the next one is read; of `calls` and `held/range` what was worked out is held until the read ends. Measured with made-up answers of the worst kind, at moments when neither side does anything: `compare` 196 MB answered, 8 MB live; `splits` 160 MB, 3 MB; `calls` 227 MB, 4 MB, and 132 MB with a name for each call, 14 MB; `held/range` 121 MB, 17 MB.
**One view of the find page** costs 25 to 35 reads the first time (splits 15, groups with day before and lines 5, held 1 to 11, and the picture, the list, tags and values) and 10 to 20 while the split is kept; a selection 14 more. With the made-up source each list takes about 0.1 s.
**One view of the map** is 19 reads for 1,000 traces; with a source that takes 0.2 s for each, 2.5 s. **A panel** of who held the requests in a day is 62 reads and 7 s then, and 2 reads and 0.4 s from the second time on.

## Errors

Those of [the other query routes](pulsusdb.md#errors-t06-52), with `planned` on the range route once there is a plan. Words of the source are shown for a 400 and a 422 only, without its address and credentials.

## Tests

`unit:traces-plan`, `unit:trace-calls`, `unit:trace-search`, `unit:trace-numbers`, `unit:trace-tags`, `unit:traceql-routes`, `prop:trace-filters` (texts with odd brackets, quotes and variables find nothing beside a filter that nothing meets), and `itest:traceql`: a few small reads of a real source, when
`DASH_CONTRACT_PULSUSDB_URL` is set; four more for one trace, three for the lists, and three for the calls.

Of the lists: `unit:trace-lists`, `unit:traces-splits`, `unit:splits-parity`, `unit:traces-groups`, `unit:compare-requests`, `unit:trace-steps`, `unit:held-parity`, `unit:held-range`, `unit:calls`.

Of one trace: `unit:trace-decode`, `unit:trace-over`, `unit:trace-cut`, `unit:trace-lines`, `unit:held-parity`, `prop:path-covers`, `unit:big-reads`, `itest:trace-guards` (a real server, connections that stop reading, a panic, sixteen traces at once; without a database, so it runs with the unit tests)
and `bench:trace-server-1e5` (`REFERENCE_LAB=1 make bench-bff`).
