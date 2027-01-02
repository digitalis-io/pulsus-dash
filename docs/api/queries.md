# Query metrics, logs and traces

These examples use `$PULSUSIX`, `api`, `$NOW` and `$HOUR_AGO` from [Start here](start-here.md). The tenant is `default`:
[how to find yours](start-here.md#the-organisation-and-the-tenant). The role `viewer` is enough.

Metrics are queried in PromQL, logs in LogQL and traces in TraceQL, as on the pages under Query. Although they only read, queries are `POST` requests: the query is in the body.

## Metrics over a time range

```sh
jq -n --argjson from "$HOUR_AGO" --argjson to "$NOW" '{
  query: "sum by (job) (rate(http_requests_total[5m]))",
  from: $from, to: $to, width_px: 60
}' > query.json
api "$PULSUSIX/api/dash/v1/query/promql/range?tenant=default" \
  -H 'Content-Type: application/json' --data-binary @query.json > answer.json
jq '{step, frames: [.frames[] | {labels, points: (.values | length), last: .values[-1]}], completeness}' answer.json
```

```json
{
  "step": 60000,
  "frames": [{"labels": {"job": "api"}, "points": 62, "last": 1.5}],
  "completeness": {"truncated": false, "warnings": [], "infos": []}
}
```

- **`frames`** has one entry for each series: its `labels`, its `timestamps` and as many `values`. A value is a number, `null`
  where there is none, or one of the texts `"NaN"`, `"+Inf"` and `"-Inf"`.
- **`top: {k: 20, by: mean}`** gives only the 20 highest series, by `mean`, `max`, `p95` or `last` over the time you ask for. `planned.top` in the answer then says of how many they are; it is absent when there were no more.
- **`width_px` is about how many points you want** in each series. The name comes from the width of a chart. The server chooses the nearest
  step from a fixed list, 15 seconds to a day, and answers it as `step`. An hour with 60 gives a point each minute.
- To choose the step yourself add `step_ms`, for example `300000`. It must be one of 15 s, 30 s, 1, 2, 5, 10, 12, 15 or 30 minutes,
  1, 2, 3, 6 or 12 hours, or a day. `width_px` has to be there all the same.
- `from` and `to` are moved outwards to whole steps, so the first and the last point can lie a little outside.
- **Look at `completeness`.** When `truncated` is `true`, series are missing.

**A counter is turned into a rate by itself.** If the query is only the name of a counter, such as `http_requests_total`, the
server sends `rate(http_requests_total[…])`, as charts need it. `planned.query` in the answer is what was
sent. For the raw numbers add `"rate": false`:

```sh
jq '. + {query: "http_requests_total", rate: false}' query.json |
  api "$PULSUSIX/api/dash/v1/query/promql/range?tenant=default" \
    -H 'Content-Type: application/json' --data-binary @- | jq .planned.query
```

```json
"http_requests_total"
```

As a table for a spreadsheet:

```sh
jq -r '.frames[] | .labels.job as $job | [.timestamps, .values] | transpose[]
       | [(.[0] / 1000 | todate), $job, .[1]] | @csv' answer.json > requests.csv
head -n 2 requests.csv
```

```text
"2026-12-27T08:00:00Z","api",1.2
"2026-12-27T08:01:00Z","api",1.3
```

## Metrics at one moment

For a check or a report you often need one number for each series:

```sh
jq -n --argjson at "$NOW" '{query: "sum by (job) (rate(http_requests_total[5m]))", at: $at}' |
  api "$PULSUSIX/api/dash/v1/query/promql/instant?tenant=default" \
    -H 'Content-Type: application/json' --data-binary @- |
  jq '.frames[] | {job: .labels.job, value: .values[0]}'
```

```json
{"job": "api", "value": 1.5}
```

A query that gives one number without labels, such as `scalar(…)` or `1 + 1`, answers it as `scalar` and not in `frames`: `result_type` says which.

## Read log lines

```sh
jq -n --argjson from "$HOUR_AGO" --argjson to "$NOW" '{
  query: "{app=\"checkout\"} |= \"timeout\"",
  from: $from, to: $to, width_px: 60, limit: 1000
}' > logs.json
api "$PULSUSIX/api/dash/v1/query/logql/range?tenant=default" \
  -H 'Content-Type: application/json' --data-binary @logs.json > page.json
jq '.streams[] | {labels, first: .entries[0]}' page.json
```

```json
{
  "labels": {"app": "checkout", "pod": "checkout-1"},
  "first": {"ts_ns": "1798361940000000000", "line": "timeout calling payments after 1500ms", "level": "error"}
}
```

- The newest lines come first. For the oldest first add `"direction": "forward"`.
- `ts_ns` is a text, since many programs round numbers of this size.
- `width_px` has to be there, but means nothing for log lines.
- A page has at most `limit` lines, 1,000 unless you say otherwise and 5,000 at most.

**All pages.** While there is more, the answer has a `cursor`. Send it with the same query and the same times:

```sh
: > lines.txt
while :; do
  api "$PULSUSIX/api/dash/v1/query/logql/range?tenant=default" \
    -H 'Content-Type: application/json' --data-binary @logs.json > page.json
  jq -r '.streams[].entries[].line' page.json >> lines.txt
  CURSOR=$(jq -r '.cursor // empty' page.json)
  [ -n "$CURSOR" ] || break
  jq --arg cursor "$CURSOR" '.cursor = $cursor' logs.json > next.json && mv next.json logs.json
done
wc -l lines.txt
```

**Numbers from logs.** A query that counts, such as `sum by (app) (count_over_time({app="checkout"}[5m]))`, answers series as
metrics do. `kind` tells the two apart: `streams` for lines, `series` for numbers. In a program,
look at `kind` first. Here `width_px` counts as it does for metrics.

## Fields of log lines

Which fields do the lines have, and which values are frequent? You need no parser in the query for this:

```sh
jq -n --argjson from "$HOUR_AGO" --argjson to "$NOW" '{query: "{app=\"checkout\"}", from: $from, to: $to}' > lines.json
api "$PULSUSIX/api/dash/v1/query/logql/fields?tenant=default" \
  -H 'Content-Type: application/json' --data-binary @lines.json > fields.json
jq '{sample, level, field: (.fields[] | select(.name == "status"))}' fields.json
```

```json
{
  "sample": {"lines": 1000, "total": 3600, "exact": false, "reads": 4, "missed": 0, "partial": 0},
  "level": {"field": "detected_level", "source": "metadata", "parsers": [], "lines": 1000},
  "field": {
    "name": "status", "source": "line", "parsers": ["json"], "path": ["status"], "type": "int",
    "lines": 1000, "distinct": 2, "min": 200, "max": 502,
    "values": [{"value": "200", "lines": 800}, {"value": "502", "lines": 200}]
  }
}
```

- **All numbers are about the lines in `sample`.** Up to 1,000 lines are read, from four parts of the time range, from each as many as its
  part of all lines. So 200 of 1,000 means about a fifth of all. If `exact` is `true`, every line was read, with all its fields.
- **It is an estimate, and sometimes a rough one.** Of each part the newest lines are read, which in a busy stream are those of
  a moment. `total` is how many lines there are. When it is missing, counting them took too long, and each part gave as many lines
  whatever its size. `missed` counts parts that didn't answer in time; the sample is without them.
- `partial` counts lines longer than 64 KiB, with more than 200 fields, or with fields nested more than ten levels deep. Fields in their text that weren't read count nowhere.
- **`source` says how to filter by the field:**

  | `source` | The field is | In a query |
  |---|---|---|
  | `label` | a label of the stream | `{app="checkout", pod="a"}` |
  | `metadata` | kept beside the line | `{app="checkout"} \| detected_level="error"` |
  | `line` | in the text of the line, for one of `parsers` | `{app="checkout"} \| json \| status="502"` |
  | `query` | already extracted by your query | add `\| status="502"` at its end |

- **`level` names the field that holds the level**, since that differs: `{level="error"}` finds nothing where it is `detected_level`. Without
  a level in the lines it is missing.
- The most useful fields to filter by come first. `"values": 10` gives up to ten values of each, 5 unless you say so. A value longer than
  256 bytes is counted in `distinct` but not listed.
- **Names and values are those a query finds**, which aren't always those in the line. Numbers in JSON change: `1.50` is `1.5`, `1e3` is
  `1000.0`, `-0` is `-0.0`, and `1e21` is `1e+21`. Whole numbers of up to 64 bits, and all of `logfmt`, stay as written. Of a name that a line has twice the first counts. A line
  that isn't proper JSON has no fields.
- The time range may be 31 days long.

**More values of one field**, and counted over all lines where that is cheap enough:

```sh
jq '. + {field: "status", limit: 20}' lines.json |
  api "$PULSUSIX/api/dash/v1/query/logql/field-values?tenant=default" \
    -H 'Content-Type: application/json' --data-binary @- | jq '{exact, reason, lines, more, values}'
```

```json
{
  "exact": true, "reason": null, "lines": 3600, "more": false,
  "values": [{"value": "200", "lines": 2880}, {"value": "502", "lines": 720}]
}
```

With `exact` `false` the counts are of the sample, and `reason` says why:

| `reason` | |
|---|---|
| `not_in_sample` | No line of the sample has the field. It may be rare, not there, or in a part that wasn't read (`partial`, `missed`) |
| `many_values` | Nearly every line has a value of its own, as with ids: filter for the one you know |
| `many_lines` | More than 500,000 lines would have to be parsed, or nobody knows how many: a shorter time range helps |
| `many_places`, `not_countable` | Different parsers or places have the field, or its name can't be written in a query |
| `too_slow`, `too_large`, `busy`, `failed` | The source of data took too long, refused, has too much to do, or failed |

**For many at once.** With `"shared": true` the times go out to whole minutes (5 minutes, when they are over 6 hours apart), and all who ask for the same get one count, which may be that old. `from`, `to` and `as_of` in the answer say what was counted, and when.
The kinds of line (`query/logql/patterns`) take it as well; there, without a `baseline`, only the time you ask for is read, and no kind has a `status`.

## A query for everything

A query for lines needs a label with a value. Which one has the lines of everything? Ask for a query to begin with:

```sh
jq -n --argjson from "$HOUR_AGO" --argjson to "$NOW" '{from: $from, to: $to}' |
  api "$PULSUSIX/api/dash/v1/query/logql/begin?tenant=default" \
    -H 'Content-Type: application/json' --data-binary @- | jq '{text, label, without, covers, pending}'
```

```json
{
  "text": "{service=~\".+\", service!=\"edge\"}", "label": "service",
  "without": [{"value": "edge"}], "covers": "unknown", "pending": true
}
```

- **`without` is what the query leaves out**, because it has too many log streams to be read with the others: here the service `edge`. Asked again, it has a `share` as well: `0.4` is about 40 % of the log data of all services. If there is still none once `pending` is `false`, nobody knows how much it is.
- **`covers`** is `some` when there are also lines without the label. `unknown` means that none were found, but others may exist: the source of data can't say.
- **With `pending` `true` ask again after 2 seconds:** `covers` and the shares are still being read. The query can be used at once. Use the one of the last answer, which can be another.
- Without a query `text` is `null`, and `reason` says why: `refused` (too many streams, whatever is left out), `slow`, or `no_labels` (there are no logs in the time). With `pending` the search goes on when you ask again.
- The sizes are of the last day of your time range at most, and `measured` says of which time. For a range that ends now the label is kept for 6 hours and looked at again after one; a range of the past is looked at for itself. `"retry": true` looks anew, once a minute for everybody; if that finds nothing, you get the query that was there.
- `filters` narrow all of it. They are not in `text`, so send them with the query as well.

## Lines and errors of each service

Which services have logs, and which of them have errors? `label` names what tells them apart, such as `service_name` or `app`:

```sh
jq -n --argjson from "$HOUR_AGO" --argjson to "$NOW" '{label: "app", from: $from, to: $to}' |
  api "$PULSUSIX/api/dash/v1/query/logql/places?tenant=default" \
    -H 'Content-Type: application/json' --data-binary @- | jq '{complete, more, places}'
```

```json
{
  "complete": true, "more": false,
  "places": [
    {"name": "cart", "state": "counted", "lines": 0, "errors": 0},
    {"name": "checkout", "state": "counted", "lines": 3600, "errors": 72},
    {"name": "gateway", "state": "too_big"}
  ]
}
```

- **`state` says whether there are numbers:**

  | `state` | |
  |---|---|
  | `counted` | `lines` in the time range, and how many of them are `errors`, which are those of the levels error and critical. 0 means that there are none |
  | `too_big` | It has too many log streams to be counted, whatever the time range. Its lines can be read all the same |
  | `not_counted` | Nobody has looked yet |

- **With `complete` `false` ask again, and the count goes on.** That happens at first when many services are too big: which ones they are has to be
  found out, in up to 10 counts for each request. It is remembered for 6 hours, for everybody, and then one count is enough.
- **The numbers may be a minute old.** They are kept so long, and `from`, `to` and `as_of` say what was counted and when.
- The time range may be a day long. `filters`, such as `[{"name": "env", "value": "prod"}]`, counts only lines with these labels.
- At most 1,000 services are counted, and none whose name is longer than 256 bytes or has a reserved word such as `ALERTS` in it. When there are others, `more` is `true` and `complete` is `false`.

## What changed

What is different in the lines of the last 15 minutes from those before?

```sh
jq '.from = .to - 900000' lines.json |
  api "$PULSUSIX/api/dash/v1/query/logql/compare?tenant=default" \
    -H 'Content-Type: application/json' --data-binary @- |
  jq '{enough, lines: [.selection.sample.lines, .reference.sample.lines], first: .differences[0]}'
```

```json
{
  "enough": true,
  "lines": [900, 900],
  "first": {
    "field": "status", "source": "line", "parsers": ["json"], "type": "int", "value": "200",
    "selection": {"lines": 180, "share": 0.2}, "reference": {"lines": 900, "share": 1}, "change": -0.8
  }
}
```

- The lines are compared with as long a time just before. For another one add `ref_from` and `ref_to`; the two may not overlap, and each
  may be 7 days long.
- Each side has a sample of its own, of up to 1,000 lines. `share` is the part of its lines that have the value; for a field in the
  text, of its lines that aren't `partial`.
- **The differences are hints, not proof.** Lines often come in bursts, and a sample can catch one. To be sure of a value, ask `field-values`
  for both times. Listed are the 20 largest at most: at least 5 of 100 lines, at least 10 lines, and more than chance would give if
  lines came one by one.
- **An empty list doesn't mean that nothing changed.** Small changes aren't listed, nor that numbers such as durations went up. With under 30
  lines on a side `enough` is `false` and the list is empty. `enough_in_text` is the same for fields in the text (`source` is `line`): when it is `false`, too few lines
  could be read completely, and nothing is said about those fields. With `more_fields` `true` there were too many fields to compare them all.
- An entry without `value` is about the field itself: it came or went.

## How many series there are

Before a query over a large metric, or to find out what fills the database:

```sh
api "$PULSUSIX/api/dash/v1/prom/cardinality?tenant=default&prefix=http_&limit=10" | jq '{total, matched, top}'
```

```json
{
  "total": {"metrics": 2, "series": 1300},
  "matched": {"metrics": 1, "series": 1200},
  "top": [{"name": "http_requests_total", "series": 1200}]
}
```

- `name=…`, up to 50 times, asks for certain metrics, and `match={job="api"}` for the series of a selector: the metrics of a service, for example.
- `/prom/cardinality/{metric}` tells for each label of a metric how many values it has, and which have the most series. With `complete`
  `false` there are more than the 50,000 series that were read, and every number is "at least".
- The numbers are of now (`as_of`), not of a time range, and may be a minute old.
- The list has the 10,000 largest metrics. When `completeness.truncated` is `true` there are more: `total.metrics` and `matched`
  are then "at least", and a metric that isn't found may be a small one. Ask for it with `match`.

## Lists of any size

`lists/names` lists the metrics or the labels, and `lists/values` the values of a label, however many there are, a page at a time. Those that shared boards use come first, then the largest:

```sh
jq -n --argjson from "$HOUR_AGO" --argjson to "$NOW" '{lang: "promql", what: "metrics", from: $from, to: $to, limit: 1}' |
  api "$PULSUSIX/api/dash/v1/lists/names?tenant=default" -H 'Content-Type: application/json' --data-binary @-
```

```json
{
  "items": [{"name": "http_requests_total", "type": "counter", "help": "Requests served", "series": {"n": 1200, "is": "exact"}, "uses": 14, "checked": true, "many": false}],
  "listed": "all", "total": {"n": 7261, "is": "exact"}, "next": "eyJ0IjoxNzY3...", "min_find": 1,
  "window": {"from": 1767272400000, "to": 1767279600000}, "basis": {"of": "source"}, "as_of": 1767276120000, "missing": [],
  "completeness": {"truncated": false, "warnings": [], "infos": []}
}
```

**All of them, or one:** send `next` as `after` for the next page, with everything else as it was, until there is no `next`. All pages are of the list that the first one was of, whatever changes meanwhile, as long as the server that answers keeps it: up to an hour, and less when many others are asked for. Otherwise the page goes on behind the last entry in the list that is there, and says `changed: true` if that is another one: then entries may come twice or be missing. Only pages from one server are sure to be of one list. Behind several servers without affinity a program that needs every entry goes through the pages more than once and joins what it gets, if any page said `changed`. To look for a part of the name use `find`; to ask whether certain metrics are there, `only`:

```sh
LISTS="$PULSUSIX/api/dash/v1/lists/names?tenant=default"
ask() { jq -n --argjson from "$HOUR_AGO" --argjson to "$NOW" '{lang: "promql", what: "metrics", from: $from, to: $to} + '"$1" |
  api "$LISTS" -H 'Content-Type: application/json' --data-binary @-; }
ask '{find: "request", limit: 200}' | jq -c '[.items[].name]'
ask '{only: ["http_requests_total", "gone_total"]}' | jq -c '{listed, names: [.items[].name]}'
```

```json
["http_requests_total"]
{"listed": "all", "names": ["http_requests_total"]}
```

**Is that all?** Look at `listed` before you take anything for missing:

| `listed` | `reason` | Means |
|---|---|---|
| `all` | | everything that fits, in `window`. What isn't in it isn't there |
| `some` | none | there are over 10,000. Look for a part of the name, three letters or more (`min_find`) |
| `some` | `slow` | PulsusDB didn't answer in time. Ask again at `retry_at` |
| `some` | `refused` | the search was too much for PulsusDB. Filter by a label with `matchers`, or look for the whole name |
| `some` | `reading` | not everything was read for this answer: with `wait: false` nothing is, and of numbers no more after a slow one. Ask again |
| `some` | `many` | of values: there are over 1,000, or as many were found. Look for a longer part |

A program that needs a complete list must check for `all`; HTTP 200 alone doesn't say so.

- **Numbers** are `exact`, `about` or `at_least`, or left out when nobody knows. `series` is of the whole metric and of now, whatever `matchers` say; for a time range that is over it says `about`.
- `window` is the time that was read: whole hours, and over 7 days whole days.
- `checked: false` marks an entry that is known only from shared boards, or only of now. It may not be there in this time range; `only` tells.
- `as_of` is when the oldest part of the answer was read.
- A histogram is one entry, and `parts` are its names at the source; they are left out where not all of them are known, as for some in a list that isn't whole, or found by their endings (`_sum`); `only` with the entry's name tells them. `find` and `only` know it by any of them.
- `types` keeps the metrics of some types, such as `["counter", "histogram"]`; `total` counts them alone. `unknown` are those whose type nobody knows.
- `find` looks in the names, and where the list is whole in `help` too.
- **While types and descriptions can't be read,** or only a part of them, a list by `types` or `find` is `some`, and `missing` names `types`. Its `total` is then `at_least` and counts what is known for sure, or is left out: that is no 0. Ask again at `retry_at`, or in a moment.
- `uses` counts the queries on shared boards, for who may read boards. Boards in somebody's Personal area never count.
- `missing` names what couldn't be read about the entries: `types`, `series` or `uses`.
- `wait: false` answers at once with what is known, for example while another request waits for the whole list. `retry: true` asks PulsusDB again before `retry_at`; that works once a minute for everybody together.
- `matchers` and `filters` are those of the next section, and `metric` is short for a matcher of the name.

**Labels** are the same with `what: "labels"`. `many: true` marks one that has over 1,000 values, or probably so. How many values labels have is read only for those in `only`, twelve at a time. One that was read up to an hour ago is given at once and read anew meanwhile; `as_of` says how old the oldest is:

```sh
jq -n --argjson from "$HOUR_AGO" --argjson to "$NOW" '{lang: "promql", what: "labels", from: $from, to: $to, only: ["job", "pod"]}' |
  api "$LISTS" -H 'Content-Type: application/json' --data-binary @- | jq -c '.items[] | {name, values, many}'
```

```json
{"name":"job","values":{"n":14,"is":"exact"},"many":false}
{"name":"pod","values":{"n":1001,"is":"at_least"},"many":true}
```

Where PulsusDB can't list the labels in time, they are those of a sample of metrics (`basis.of: sample`, and `basis.looked_at` metrics) and those on shared boards. With `find` another label is then found only by its whole name.

**Values** of a label come from `lists/values`:

```sh
VALUES="$PULSUSIX/api/dash/v1/lists/values?tenant=default"
ask() { jq -n --argjson from "$HOUR_AGO" --argjson to "$NOW" '{lang: "promql", from: $from, to: $to} + '"$1" |
  api "$VALUES" -H 'Content-Type: application/json' --data-binary @-; }
ask '{of: {name: "job"}}' | jq -c '[.items[].value]'
ask '{of: {name: "pod"}, find: "checkout"}' | jq -c '{listed, found: [.items[].value]}'
```

```json
["api", "checkout"]
{"listed": "all", "found": ["checkout-7c9f", "checkout-b21d"]}
```

- Up to 1,000 values are a whole list. With more, `reason` is `many`, and the items are examples from a sample and what shared boards ask for (`checked: false`). Look for a part of three letters or more with `find`. `retry: true` looks again whether there are still so many, once a minute.
- `find` may take 20 seconds, and wait as long for its turn. What a source can't do in that time is `slow`. After two such texts the label rests, for everybody, until `retry_at`; other labels don't. A whole answer for "joh" also answers "john", without a read.
- **While somebody types,** send the same random `page` with each text: one search runs, the newest text is next, and the ones between are refused with 429 and `hint.reason` `superseded`. A program that wants all its answers leaves `page` out. It works the same in all labels.
- `only` counts the metrics that have each value (`counted: metrics`), twelve at a time and while PulsusDB is quick; an item without `count` wasn't counted: ask again. A value that isn't in a `listed: all` answer wasn't there at `as_of`, which is then a few minutes ago at most, or 30 where the list took long to read.
- Without `of`, `find` looks into all labels: first those that shared boards use, then those on the most metrics, and last those with very many values. Each item has its `label`, at most ten a label. `next` goes on with further labels. The first answer makes twelve reads at most, and fewer the more labels were read before. `reason: slow` ends it: look in one label then.
- With `metric` everything is exact and counts series (`counted: series`), of the last day of the time range; `window` says so. Of a metric with over 50,000 series it is a part, and values of over 256 bytes are left out (`listed: some`).

**Of logs** the same two addresses list the labels of the streams, the fields that were found in the lines, and the values of both. Send a `query` for lines in place of matchers; for labels it may be left out.

```sh
logs() { jq -n --argjson from "$HOUR_AGO" --argjson to "$NOW" '{lang: "logql", from: $from, to: $to} + '"$1"; }
logs '{what: "labels"}' | api "$LISTS" -H 'Content-Type: application/json' --data-binary @- | jq -c '.items[] | {name, values}'
logs '{query: "{service=\"cart\"} | detected_level=\"error\"", of: {name: "detected_level", source: "metadata"}}' |
  api "$VALUES" -H 'Content-Type: application/json' --data-binary @- | jq -c '.items[] | {value, count}'
```

```json
{"name":"service","values":{"n":69,"is":"exact"}}
{"name":"trace_id"}
{"value":"info","count":{"n":48210,"is":"exact"}}
{"value":"error","count":{"n":312,"is":"exact"}}
```

- `what: fields` gives metadata and the fields of the text, the most useful first, from the same sample as [`query/logql/fields`](#fields-of-log-lines) with `shared: true`. `field` says where a query finds each, `sample` what was looked at, and `level` what holds the level. `listed: all` only when every line was read.
- `of.source` is the one that the list of names gave. What the query asks of that label or field itself doesn't count, so the values that weren't chosen keep their numbers; a condition that it shares with others, such as `a="1" or b="2"`, does.
- **Numbers are lines of `window`** (`counted: lines`). `exact`: all lines were counted. `about`: the part of the value in the sample, put in proportion. `at_least`: as many were seen. `why` says why they aren't exact, or aren't there. `as_of` is when the oldest part was read.
- At most the 500 values with the most lines have numbers. A label with over 1,000 values has none; `only`, or a `find` that up to 1,000 values fit, counts those. So it is with fields that most lines have a value of their own for, such as ids.
- PulsusDB gives no number of values for labels whose values are all numbers or ids.

### Attributes of traces

With `lang: "traceql"` the same two routes list the attributes of traces and their values. `uses` is always 0, and `metric` and `matchers` are refused.

```sh
jq -n --argjson from "$HOUR_AGO" --argjson to "$NOW" '{lang: "traceql", what: "labels", from: $from, to: $to, find: "method"}' |
  api "$LISTS" -H 'Content-Type: application/json' --data-binary @- | jq -c '{listed, window, items: [.items[] | {scope, name}]}'
steps() { jq -n --argjson from "$HOUR_AGO" --argjson to "$NOW" '{lang: "traceql", from: $from, to: $to, of: {scope: "span", name: "http.request.method"}} + '"$1" |
  api "$VALUES" -H 'Content-Type: application/json' --data-binary @-; }
steps '{}' | jq -c '{window, values: [.items[] | {type, value}]}'
steps '{query: "{ kind = server }"}' | jq -c '{listed, counted, values: [.items[] | {value, count}]}'
```

```json
{"listed":"all","window":null,"items":[{"scope":"span","name":"http.request.method"}]}
{"window":null,"values":[{"type":"string","value":"GET"},{"type":"string","value":"POST"}]}
{"listed":"all","counted":"steps","values":[{"value":"GET","count":{"n":2645,"is":"exact"}},{"value":"POST","count":{"n":228,"is":"exact"}}]}
```

- **The list of attributes is of all the time that PulsusDB keeps,** whatever `from` and `to` say; `window` is `null`. An attribute in it may have no step in your time range. One key may stand there in several scopes. `query` and `filters` are refused. What the language itself has (`name`, `kind`, `status`, `duration`) isn't in the list.
- **Values without `query`** are of all that time, too, and have no numbers. `of` is an attribute with its `scope`, or `name`, `kind` or `status` without one. For `kind` and `status` they are the words of the language (`checked: false`): maybe no step has them.
- **With `query` each value has the number of steps with it** (`counted: steps`), the highest first. The numbers hold exactly from `from` to `to`; nothing is rounded to hours, and steps that came after `as_of` aren't in them. Conditions of the query that are about this attribute alone are left out, so a chosen value leaves the others their numbers. What stays is a condition shared with another attribute (`span.a = 1 || span.b = 1`), one after `!`, and one without the scope, such as `.a = 1` or any of `filters`. `name` is always counted like this.
- **Over 1,000 values can't be counted.** Then the values are those of the newest steps: `basis.of` is `newest`, `listed` is `some` and there are no numbers. Under a query with conditions they are `checked: false`, since some conditions aren't looked at for them. Use `find` with three letters or more, or `only`: what is found is counted from `from` to `to`, also without `query`. `only` gives all entries of its names at once: a key in each of its scopes, a text with each of its types.
- **Never `all`** are also: a count that PulsusDB stopped early (`reason: slow`) and the values of attributes of events, of which only the first one of a step is counted (both `at_least`); attributes with lists as values; and a `find` that could be a part of a number, such as `50`, since only text is searched (names always are text); and an `only` with `NaN` or an infinite number, which no query can name.
- A query of two steps is refused with `traces.two_steps`, one that chooses steps by more than `{ … }` with `traces.by_hand`.

## Finding metrics, labels and values

These seven routes are what the PromQL page asks. Their answers are kept for some minutes for everybody (`as_of` says since when), so ask as often as you like.

**What is there?** `want=metrics` or `want=labels`, those first that queries on shared boards use most:

```sh
api "$PULSUSIX/api/dash/v1/prom/start?tenant=default&want=metrics" | jq '.metrics[0]'
```

```json
{"help": "Requests served", "name": "http_requests_total", "series": 1200, "type": "counter", "unit": "", "uses": 14}
```

- It is about the last hour, and has at most 10,000 metrics or labels; with more `completeness.truncated` is `true`.
- `uses` is the number of queries. Boards in somebody's Personal area never count.
- `want=labels` can take some seconds. `metrics` there says how many of the `sampled` metrics have the label.
- `type` is `counter`, `gauge`, `histogram`, `summary` or `unknown`. A `gauge` that the source gives neither `help` nor a `unit` for says little, since many sources call everything
  so. The name decides then: its family's type, a counter for `_total`, a histogram for `_bucket`; it stays a gauge if the name says nothing. This holds for the lists here, not for how a query is
  turned into a rate.
- When something couldn't be read, `missing` names it (`types`, `series`, `sample` or `uses`), and the rest is there. Ask again after a moment.

**Which of them fit?** `lists` gives the `names` of the metrics, or their `labels`, for some matchers. `contains` looks for a part of the name:

```sh
jq -n --argjson from "$HOUR_AGO" --argjson to "$NOW" '{
  matchers: [{label: "job", op: "=", value: "api"}], from: $from, to: $to, want: "names", contains: "request"
}' | api "$PULSUSIX/api/dash/v1/prom/lists?tenant=default" -H 'Content-Type: application/json' --data-binary @- | jq .names
```

```json
["http_requests_total"]
```

**Which values do these labels have?** `label-heads` takes up to 12 `labels` and gives the first `values` of each (3 if you don't say), with the number of metrics that have the value:

```sh
jq -n --argjson from "$HOUR_AGO" --argjson to "$NOW" '{from: $from, to: $to, labels: ["job", "pod"], values: 1}' |
  api "$PULSUSIX/api/dash/v1/prom/label-heads?tenant=default" -H 'Content-Type: application/json' --data-binary @- | jq .labels
```

```json
[
  {"capped": false, "distinct": 2, "items": [{"metrics": 210, "value": "api"}], "name": "job"},
  {"capped": true, "distinct": 1000, "items": [{"metrics": 35, "value": "api-0"}], "name": "pod"}
]
```

- With `capped` there are more than the 1,000 values that were read. With `at_least` a number of `metrics` is a lower bound: 10,000 are counted at most.
- Labels times values may be 36 at most. For certain values of one label send `only: ["api", "db"]`.
- What the source refused or had no time for is missing: `failed` for a label, `null` for a number. Ask again, and what was read already is there at once.

**Where is this value?** `values` looks for a part of it, in one `label` or in all:

```sh
jq -n --argjson from "$HOUR_AGO" --argjson to "$NOW" '{from: $from, to: $to, contains: "checkout"}' |
  api "$PULSUSIX/api/dash/v1/prom/values?tenant=default" -H 'Content-Type: application/json' --data-binary @- | jq '{found, more, searched, of}'
```

```json
{"found": [{"label": "job", "value": "checkout"}], "more": false, "searched": 12, "of": 40}
```

- With `label` every value is looked at. Without it a request looks in some of the labels, 12 or more: send `searched` as `after` to go on, until it is `of`. The same value can come twice.
- At most `limit` values come back (100 if you don't say, up to 500), and without `label` at most 10 of each label. With `more` there are others. Going on
  with `after` never leaves out a label.

**What does this metric have?** `facets` gives all labels of one `metric`, with the number of `distinct` values, and the values of the `label` you name with their number of series:

```sh
jq -n --argjson from "$HOUR_AGO" --argjson to "$NOW" '{
  matchers: [{label: "job", op: "=", value: "api"}], from: $from, to: $to, metric: "http_requests_total", label: "job"
}' | api "$PULSUSIX/api/dash/v1/prom/facets?tenant=default" -H 'Content-Type: application/json' --data-binary @- |
  jq '{series, matched, complete, labels, values}'
```

```json
{
  "series": 1200, "matched": 800, "complete": true,
  "labels": [{"distinct": 2, "name": "job"}, {"distinct": 40, "name": "pod"}],
  "values": {"label": "job", "distinct": 2, "found": 2, "items": [{"series": 800, "value": "api"}, {"series": 400, "value": "checkout"}]}
}
```

- The series are read once and counted in the server, so other matchers cost PulsusDB nothing for five minutes. Of a range over a day they are those of its last 24 hours.
- `matched` is under all matchers as you sent them. The numbers of a label's values leave out its own matchers.
- `contains` looks for a part of a value; `only` asks for certain ones, with 0 for those that aren't there. `found` can be more than the `items`, of which there are at most `limit` (200 if you don't say, up to 500).
- At most 50,000 series are read. Of a larger metric `complete` is `false`, and every number is "at least".

**Which metric could be joined?** `joins` says by which labels two metrics pair. Name the second one in `with`:

```sh
jq -n --argjson from "$HOUR_AGO" --argjson to "$NOW" '{from: $from, to: $to, metric: "http_requests_total", with: {metric: "app_build_info"}}' |
  api "$PULSUSIX/api/dash/v1/prom/joins?tenant=default" -H 'Content-Type: application/json' --data-binary @- | jq '.joins[0]'
```

```json
{
  "metric": "app_build_info", "on": ["job", "pod"], "dropped": [], "differ": ["instance"],
  "shared": [{"both": 2, "label": "job", "left": 2, "right": 2}, {"both": 38, "label": "pod", "left": 40, "right": 38}],
  "brings": ["version"], "clash": [{"label": "image", "reason": "twice_without_partner"}], "left": 1200, "paired": 1140, "many": "left"
}
```

- `on` are the labels to pair by: those that both have with values in common. `differ` are labels of the same name whose values have nothing in common, so they would pair nothing. Both are told by all series of the two metrics, so matchers never change them, only how many series pair and the numbers in `shared`. 60 of the 1,200 series above have no partner.
- `brings` are labels of the second metric with one value for every pair: `a * on (job, pod) group_left (version) group by (job, pod, version) (app_build_info)`. `group` is always 1, so the values of `a` stay as they are, whatever the second metric measures. It is `null` when only a part of the series could be read. Then
  don't join: a pair may have two values.
- `clash` are labels that you can't bring as it is, though they have one value for every pair. The `reason` is `twice_without_partner`: further series of the second metric, for which the first has no partner,
  have several values of it for the same `on`, and then PulsusDB refuses the whole query ("found duplicate series"). Narrow the second metric too, for example by the matchers of the first that are about labels of `on`: put them
  into `with.matchers`, ask again, and write them into its selector in the query.
- `dropped` are labels left out of `on`. That is done only for one that is the address of the second metric itself: it has one single value there, which under a tenth of your series have. A label is never left out just to pair more.
- With `on` you say yourself by which labels to pair. `with` always gives one entry, also when nothing pairs (`paired` is 0) or when `many` is `both`. `many` is about all series under the matchers, those without a partner too, and about the two metrics as they are: with `both`, PulsusDB refuses to join them so. A label in `brings` can be lent all the same, whatever `many` says, through `group by (<on>, <label>)` around the metric on the right.
- Without `with` you get the metrics whose name ends in `_info` that can lend a label the first one hasn't, those that pair most first. Metrics with over 1,000 series aren't tried.
  A metric is left out as well when each label of `on` has only one value in it, since it would give the same to everything. On a small estate that hides joins that are right: with a single node, a metric about nodes isn't
  proposed. Name it in `with` to get its entry.

**What does it look like?** `previews` draws up to 12 `names` as small charts of 60 points:

```sh
jq -n --argjson from "$HOUR_AGO" --argjson to "$NOW" '{from: $from, to: $to, names: ["http_requests_total"]}' |
  api "$PULSUSIX/api/dash/v1/prom/previews?tenant=default" -H 'Content-Type: application/json' --data-binary @- | jq '{step, previews}'
```

```json
{"step": 65000, "previews": [{"name": "http_requests_total", "points": [41.5, 42, null]}]}
```

- A counter is drawn as its rate, a histogram as how often it was written to, both added up; anything else as its average.
- The points go from `from` to `to`, `step` ms apart, over the last 24 hours at most. `null` is a moment without data, or one that is still to come.
- Without points there is a `reason`: `too_many` for over 3,000 series, `no_data`, or `failed`. All of these are kept for a minute.
- A reserved name, such as `ALERTS`, is `failed` too: the others get their charts. In a matcher or filter it is refused, as anywhere.

For all of these:

- A matcher has a `label`, an `op` (`=`, `!=`, `=~`, `!~`) and a `value`; up to 50. A pattern that takes too much work, such as many `a{999}`, is refused. `filters` are added as in a query.
- In `label-heads`, `values` and `facets` the matchers of a label don't count for its own values. So you see the others that you could choose instead.
- `contains` is plain text in any case, not a pattern.
- With nothing but matchers such as `!=`, a large source refuses `lists` as `too_broad`. Add one that says what a label is.

## Find traces

```sh
jq -n --argjson from "$HOUR_AGO" --argjson to "$NOW" '{
  query: "{ nestedSetParent < 0 && duration > 100ms }",
  from: $from, to: $to, width_px: 60, limit: 20
}' > traces.json
api "$PULSUSIX/api/dash/v1/query/traceql/range?tenant=default" \
  -H 'Content-Type: application/json' --data-binary @traces.json |
  jq '{kind, first: .traces[0], completeness}'
```

```json
{
  "kind": "traces",
  "first": {
    "trace_id": "7ace0000000000000000000000000001", "name": "POST /checkout", "start_ns": "1767268800000000000",
    "duration_ns": 812000000, "matched": 1, "failed": false
  },
  "completeness": {"truncated": true, "warnings": [], "infos": ["more traces match than these most recent ones"]}
}
```

- **The most recent traces come first**, 50 unless `limit` says otherwise, at most 1,000. When more match, `truncated` is `true`. There is no next page and no
  other order: for the slowest ask for a longer duration, for earlier ones move `to`.
- `nestedSetParent < 0` finds the first step of each request. Without it every step is looked at, and `matched` is how many of a trace's steps were found.
- **`failed`** is about the steps that were found, not the whole trace. It is `null` when that isn't known: over 100 steps were found, and none of the 100 that were looked at failed; the query ends in
  `with (…)` and doesn't have `select(status)`; or it names another attribute that is called `status`, such as `span.status`.
- **`duration_ns`** is of the whole trace. It is rounded down to a millisecond, unless the longest step was found: then it is exact.
- `name` is that of the first step, or `null` when it hasn't arrived. `start_ns` is a text, since the number is too long for many programs.
- **Values have types.** `span.attempt = 1` finds the number 1, and `span.attempt = "1"` the text.

## Numbers from traces

With a function at its end the same route answers numbers over time. Here is the 95th percentile of the first steps:

```sh
jq '.query = "{ nestedSetParent < 0 } | quantile_over_time(duration, .95) by (status)"' traces.json |
  api "$PULSUSIX/api/dash/v1/query/traceql/range?tenant=default" \
    -H 'Content-Type: application/json' --data-binary @- |
  jq '{kind, step, frame: (.frames[0] | {labels, types, points: (.values | length)})}'
```

```json
{
  "kind": "series", "step": 60000,
  "frame": {"labels": {"p": "0.95", "status": "error"}, "types": {"p": "float", "status": "keyword"}, "points": 61}
}
```

- **`frames`** are as for [metrics](#metrics-over-a-time-range). Durations are in seconds.
- **`types`** says which labels aren't text, so that a value can be put back into a query. The number 1 and the text "1" are two series. Numbers are written without an exponent.
- A series with a list as a label can't be named by a query. It is left out; `truncated` and a warning say so.
- **`null` is a value that isn't known**, for percentiles, averages, the least and the greatest: no step was there, or the number was 0. The source may write both alike. Durations are hardly
  ever 0; for any other measure a sentence in `completeness.infos` says it. To tell the two apart, ask for `count_over_time()` of the same steps. Counts, rates and sums are 0 where no step was.
- A series without a label of `by` is about the steps that lack the attribute.
- `width_px` chooses the step from 1, 5, 10, 15 or 30 seconds, 1, 5 or 15 minutes, 1 or 6 hours, or a day. `min_step_ms`, from 1000, is the least.
- At most 500,000 points come back in all. When there are more, whole series are missing and `truncated` is `true`.
- **Two steps of one request can be searched, not counted.** `{ … } && { … }` with a function is refused with `traces.two_steps`, and one with an operator such as `>>` with `traces.by_hand`.

Both forms take `vars` and `filters`, as the other queries. A filter is added to every `{ … }` as `.name = "value"`, the attribute of just this name with a text as its value.
So that filters hold for all that is found, a query with filters is refused with `traces.filters_open` when a bracket, brace or quote in it isn't closed or closes nothing, when a part of it, such as `count() > 2` or `1 > 0`, has no `{ … }` of its own, or when `'` or `/*` stands outside a text.
Write a limit as a stage: `{ … } | rate() > 100`, not `({ … } | rate()) > 100`.
A text in `"…"` has no line breaks then; write `\n`.
`planned.query` is what was sent. **That may be 7,168 bytes long once URL-encoded**, or the answer is 413.

## One trace

With its id, from a search, a log line or a program, a trace is read whole:

```sh
ID=$(api "$PULSUSIX/api/dash/v1/query/traceql/range?tenant=default" \
  -H 'Content-Type: application/json' --data-binary @traces.json | jq -r '.traces[0].trace_id')
api --compressed "$PULSUSIX/api/dash/v1/traces/trace/$ID?tenant=default" > trace.ndjson
jq -c 'select(.t == "head") | {t, spans, total, cut}' trace.ndjson
```

```json
{"t": "head", "spans": 63, "total": 63, "cut": null}
```

The answer isn't one JSON document but **one object a line**, whose `t` says what it is. They come in this order:

| `t` | What |
|---|---|
| `head` | when the trace began, how many steps there are, the names of the steps and the keys of all attributes |
| `texts` | values of attributes, each once; a line before the first one that uses them |
| `resource` | the attributes of what the steps ran in |
| `tree` | up to 10,000 steps in columns, so that `name[3]` and `dur[3]` are of the same step. A parent comes before its children |
| `path` | who held the request; only when steps were left out |
| `detail` | attributes, events, links and messages of up to 2,000 steps |
| `end` | that all is there, with `completeness` |

So the five longest steps are:

```sh
jq -s '(map(select(.t == "head"))[0].names) as $names
  | [.[] | select(.t == "tree") | . as $c | range(.dur | length) | {step: $names[$c.name[.]], ms: ($c.dur[.] / 1e6), failed: ($c.status[.] == 2)}]
  | sort_by(-.ms)[:5]' trace.ndjson
```

- **A body without `end` isn't a whole answer.** If something fails after the first line, the last one is `{"t":"error","error":{…}}`, or the connection ends. The line before `error` may have been broken off, so read line by line and expect one that is no JSON there.
- Names, keys, resources and texts are known by their places: `name` in `names`, `resource` among all `resource` lines, `parent` among the steps (`-1`: none). `at` says which place a line begins with. An attribute is
  `[key, type, text]`, with the type `s` (text), `i` (whole number), `d` (number), `b` (boolean) or `x` (anything else, as JSON; also a value that isn't what the source says it is).
- Times are nanoseconds after `start_ns`, which is a text, since the number is too long for many programs.
- **`flags`** adds up what is odd about a step: 1 its parent wasn't received, 2 a ring of parents was cut, 4 its id is there twice, 8 it begins before its parent, 16 it still runs.
- At most 100,000 steps are sent: those that held the request longest and what is above them, then level by level. `total` says how many were read, and `hidden` how many were left out below each. Those without a parent that were left out, and all below them, count for the first step. Then `path` says who held the request, worked out from all.
- Reading stops at 256 MB or 250,000 steps. `cut` then says `bytes` or `spans`, and `total` is "at least".
- A step has at most 128 attributes, 256 events and 128 links here, a value 4,096 bytes, all attributes together 64 MB, and the different keys 4 MB. What was left out is in `completeness`. Its `warnings` also count steps that end before they begin (`dur` is 0) and steps with an end that can't be read (flag 16).
- `at`, about when the trace was, in milliseconds, may help the source to find an old one. Without it, it looks everywhere.
- **404** (`trace.not_found`): there is no such trace, or it is no longer kept. **422**: it is longer than 104 days, or none of its steps can be used.
- **429**: too many traces are being read, by you or by others. A tenant reads one large trace at a time, and two may wait. Wait for `Retry-After` seconds. An answer must be taken steadily: who takes nothing for 10 seconds is cut off. After 120 seconds every answer ends, with the piece that is being written then.

## Lists of traces

Six routes answer what a list of traces can't: what tells the steps apart, how the values of an attribute do, what is different about some requests, who held each of them, who held them over time, and who calls whom. All take a time as `from` and `to`, answer within 20 seconds (or `timeout_ms`, if that is less),
and name an attribute as `{"scope": "resource", "key": "…"}`, with the scopes of [the attributes](#attributes-of-traces-and-their-values), or as `{"intrinsic": "name"}`, `"kind"` or `"status"`. A value comes with its type; `null` stands for steps without the attribute.

**Which attribute tells the steps of a query's traces apart**, the one to take first:

```sh
echo '{"query": "{ nestedSetParent < 0 }", "from": '$HOUR_AGO', "to": '$NOW'}' > steps.json
api "$PULSUSIX/api/dash/v1/traces/splits?tenant=default" \
  -H 'Content-Type: application/json' --data-binary @steps.json | jq '{first: .items[0], traces}'
```

```json
{"first": {"attribute": {"scope": "resource", "key": "service.name"}, "values": 8, "coverage": 1, "score": 0.87}, "traces": 200}
```

- It is the attribute whose value changes most at calls from one place to another (`score`, from −1 to 1), found in the 200 most recent traces, 100 steps of each at most. No name is built in. When nothing has a score above 0, the name of the steps comes first.
- `traces`, 1 to 200, looks at fewer, for a first choice sooner; `traces` of the answer says from how many it is.
- The same question gets the same answer for ten minutes, unless there were no traces, or a read failed, was too slow or stopped early: then the next one is worked out anew. Without traces `items` is empty.

**How the values of up to three attributes do**, here against the day before:

```sh
jq '. + {query: "{ }", by: [{scope: "resource", key: "service.name"}], usual: true}' steps.json |
  api "$PULSUSIX/api/dash/v1/traces/groups?tenant=default" \
    -H 'Content-Type: application/json' --data-binary @- | jq '.rows[0]'
```

```json
{"values": [{"type": "string", "value": "made-up-inventory"}], "count": 4641, "failed": 0, "p50_ns": 13300000, "p95_ns": 14195000,
 "usual": {"count": 4410, "failed": 0, "p50_ns": 13290000, "p95_ns": 14190000}}
```

- All steps that began in the time are counted, none is a sample. `p50_ns` is what half of them took at most, `p95_ns` what 95 of 100 did.
- `usual` is the same length of time a day before. It isn't there when that time has no such step. If it couldn't be read, or not to its end, it isn't there either and `completeness` says so; the same goes for `line`.
- With `points`, 1 to 48, each row has a `line`: how many steps there were in equal slices of the time. Only slices that lie wholly in it are there, so there may be fewer.
- **Some hundreds of values are the most.** The source gives at most 1,000 numbers a read, and there is one for each value and status (`unset`, `ok`, `error`) of its steps: so more than 500 values that each have two are refused with 422, and perhaps fewer, as each also has two lengths. Of more than 500 that weren't refused, the 500 with the most steps come back.
- `stopped` is true when the source didn't count to the end: then the numbers of all rows are too small. When only rows were left out it is false, the numbers of the others are whole, and `completeness` says what is missing.
- For a few attributes the source writes the text `nil` for steps without them. That is `null` here. Steps that really have this text are then counted there, too.

**What is different about some requests**: those that began in a time and took a length, against all others of the query.

```sh
jq '. + {of: "requests", selection: {from: .from, to: .to, min_ns: 1000000000, max_ns: 10000000000}}' steps.json |
  api "$PULSUSIX/api/dash/v1/traces/compare?tenant=default" \
    -H 'Content-Type: application/json' --data-binary @- | jq '{selected, others, first: (.rows[0] | {attribute, value, selected, others})}'
```

```json
{"selected": 21, "others": 339, "first": {"attribute": {"intrinsic": "name"}, "value": {"type": "string", "value": "decide by fixed rules"}, "selected": 1, "others": 0}}
```

- **The shares are of requests**, counted over all steps of up to 200 of each side, spread over the time: a request has a value when one of its steps has it. `sample` says how many there were. At most 12 values come back, the greatest difference first, none that differs by less than 5 of 100.
- `min_ns` itself isn't in the selection, `max_ns` is. `of` says whose length counts: the whole request's (`requests`) or that of the step that the query finds (`steps`). With `steps` a request may have some on both sides; if it was sampled as selected, it is one of those.
- **Not everything that differs is looked for.** Which attributes are counted is learnt from the steps that meet the query's conditions and filters; only `nestedSetParent < 0`, which takes the first step of each request, doesn't count there when it must hold. So with `{ nestedSetParent < 0 && resource.service.name = "made-up-edge" }` what is different on steps of other services isn't found. `infos` says so whenever there are such conditions: take them out to look at all steps.
- `with` are the places of rows that the same requests have. `has` marks which requests of `sample` have the value, a bit each, in base64.

**Who held each of up to 50 traces**, by the values of one attribute:

```sh
jq --arg id "$ID" '{from, to, trace_ids: [$id], split: {scope: "resource", key: "service.name"}}' steps.json |
  api "$PULSUSIX/api/dash/v1/traces/held?tenant=default" \
    -H 'Content-Type: application/json' --data-binary @- | jq '.traces[0] | {errors, about, most, first: .strip[0]}'
```

```json
{"errors": 0, "about": false, "most": {"value": {"type": "string", "value": "made-up-inventory"}, "share": 0.29},
 "first": [{"type": "string", "value": "made-up-edge"}, 0, 30000000]}
```

- `strip` goes from the beginning of the trace to the end of its first step, without gaps: who held it, from and to in nanoseconds. It is empty when the first step has no length. Of more than 64 pieces the shortest are joined to the one before.
- `most` is who held it longest, by the steps of one value and one name, as on the page of the trace. **It is `null` when nobody may be named**: no one held a quarter of it, or it can't be told whether other steps were waited for.
- `about` is `true` when only a part of the steps was looked at: over 100 steps, or a search that stopped early, and the trace was too large or too slow to be read whole; or some of its steps can't be used. Then `strip`, `most` and `errors` may be others.
- A trace that isn't there in this time, or no longer, is left out.

**Who held the requests of a query over time**, in up to 48 slices:

```sh
jq '. + {split: {scope: "resource", key: "service.name"}, slices: 12}' steps.json |
  api "$PULSUSIX/api/dash/v1/traces/held/range?tenant=default" \
    -H 'Content-Type: application/json' --data-binary @- > held.json
jq '{slices: (.slices | length), second: (.slices[1] | {at, to, traces, longest: .held[0]})}' held.json
```

```json
{"slices": 12, "second": {"at": 1798754700000, "to": 1798755000000, "traces": 20,
  "longest": {"value": {"type": "string", "value": "made-up-inventory"}, "ns": 238400000}}}
```

- `held` says how long the steps of each value held a request, the longest first: the **median** over the `traces` of the slice, its 20 most recent ones at most. A value that isn't listed held nothing in at least half of them. Medians don't add up to the median of whole requests.
- **From 3 slices on they are whole ones of a round length**, such as 5 minutes, at the same places whenever you ask. So there may be fewer than `slices`; the first may begin before `from`, or up to one slice after it when there would be one too many; and the last may end after `to`. Draw each at its own `at` and `to`. One or two slices are the time just as asked.
- A trace of which nobody can tell who held it isn't counted in `traces`; `infos` says how many those were. Nor is one whose first step has no length. `about`, when it is there, is how many of `traces` were worked out from a part of their steps.
- **The first answer for a long time takes some seconds**, as a day in 48 slices is 62 reads of the data source. Slices that are over for 5 minutes are kept for a day, so the next request reads the newest one or two. If the time runs out, `truncated` is `true`, the slices that are missing aren't there, and asking again goes on from there, also when the data source is slow. While a slice takes longer than there is time for, each answer comes only when the time is over: a shorter `timeout_ms` helps. When the data source fails for a slice, `warnings` says so; the others are read all the same, and it is tried again after them. If the source stopped early, the slice is there, `truncated` is `true`, and it is read again the next time.

**Who calls whom** among the requests of a query, by the values of one attribute:

```sh
jq '. + {split: {scope: "resource", key: "service.name"}, traces: 1000}' steps.json |
  api "$PULSUSIX/api/dash/v1/traces/calls?tenant=default" \
    -H 'Content-Type: application/json' --data-binary @- > calls.json
jq '{traces, node: (.nodes[] | select(.value.value == "made-up-payments")), call: .calls[0]}' calls.json
```

```json
{"traces": 360,
 "node": {"id": 9, "value": {"type": "string", "value": "made-up-payments"}, "tier": 2, "count": 220, "rate": 0.061, "failed": 0, "p95_ns": 2262000000,
          "usual": {"count": 209, "failed": 0, "p95_ns": 2262000000}, "recorded": true},
 "call": {"from": 7, "to": 0, "count": 4400, "rate": 1.22, "failed": 0, "waited": 1}}
```

- **The calls are counted in a sample**: `traces` is how many requests, up to the 1,000 you ask for, the most recent of each quarter of the time, with up to 100 steps each. A rare call can be missing.
- **`nodes`** are the values, those called most often first; `calls` name them by `id`. `count` is how many calls their numbers are from, `failed` a share of these, `rate` how many there are a second. `usual` is the same a day before; it isn't there if there were none then, and `completeness` says if it couldn't be read to its end.
- The data source counts **all calls** of the values where the query can't leave out a step of its requests: when it has no condition, only the one for first steps, or ones about the whole trace, such as `traceDuration > 1s` or `rootName = "GET /"`. With any other condition, also a filter such as a region, the numbers are the sample's: then a node has `"sampled": true`, `usual` is from a sample of 200 requests, and `infos` says why.
- `tier` is the most calls on a way from where requests begin; a ring is broken at its rarest call. It is `null` for a value that the source counted though no request of the sample went through it.
- **Both sides of a call are one call, and each attempt is one.** `failed` is the share of which one of the sides failed. `waited` is the share that the caller waited for, 0 for messages that are only sent. A value can call itself: then `from` and `to` are the same.
- **What sent no steps of its own** is there too, with `"recorded": false`: a database, or another company's service. Its `attribute` and `value` are what its callers say of it; without a `value` nobody says what it is. Its numbers are its callers': how often, with what luck and how long they waited.
  Which attribute names it is found by rule, and `outside` lists those that were found, in order. To have another one tried first, send `"outside": {"scope": "span", "key": "…"}`.
- **If nobody recorded taking a call**, its step is late or lost, or whoever was called is down. It is counted for a value only if that is proven: by an address with the value's own name, or because recorded calls just like it, of the same step name and from the same value, went there alone, and no more of them lack a taker than have one. `infos` says how many.
  Else it goes to a box that is named by an attribute, or to the one without a name. `infos` says how many it isn't known of who was called, and how many of them failed. A box at which nobody ever answered may be a new address of a value that is there, and `infos` says that, too. Every value that such calls may have been to has them as `untold`, such as `{"count": 30, "failed": 1}`. **A value with `untold` failures may be worse off than its numbers say.**
  Where nothing at all tells two calls apart, a few failures of a service that records nothing can still be counted for the only other one called so.

For all six:

- The steps are those of the query's `{ … }`. What only makes something of them, such as `| rate()` or `| select(…)`, is left out. A query that chooses its steps by more, such as `| count() > 2` or `>>`, is refused with `traces.by_hand`; one about two steps of one request with `traces.two_steps`, but for `splits`.
- `vars` and `filters` as with the other queries, but for `held`, which has ids. The filters choose which requests are looked at. Of the requests that it takes as a sample `compare` counts all steps, but only for the attributes that it has learnt from the steps the filters let through.
- What is missing is in `completeness`. When the source stopped one of the reads early, `truncated` is true and a warning says so. Steps without a usable id or beginning are left out, and `infos` says how many.
- An attribute of the data whose name has a word that this server keeps for itself, such as `ALERTS`, can't be asked for: `splits` and `compare` leave it out, and `infos` says so.
- A tenant has four of these reads at once at most. Who has to wait over 7 seconds gets 429.

## Attributes of traces and their values

```sh
api "$PULSUSIX/api/dash/v1/traces/tags?tenant=default&scope=span" | jq '.tags[0]'
api "$PULSUSIX/api/dash/v1/traces/tag/span.attempt/values?tenant=default&from=$HOUR_AGO&to=$NOW" | jq '.values[0]'
```

```json
{"scope": "span", "key": "attempt"}
{"type": "int", "value": "1"}
```

- `scope` is `resource`, `span`, `event` or `scope`; without it all are listed. **In a query the last one is written `instrumentation.x`**, not `scope.x`.
- What every step has isn't listed, but `name`, `kind` and `status` have values here, too.
- A key with a space or another odd character is written in quotes: `span."a b"`, in the address `span.%22a%20b%22`.
- **`type`** is `string`, `int`, `float`, `bool`, `duration` or `keyword`. Only a `string` stands in quotes in a query.
- **`!=` finds steps with another value of the same type only.** `span.attempt != "1"` doesn't find a step whose attempt is the number 1, nor one without the attribute (seen on one attribute of a real source).
- `query` asks only for values of the steps that it finds. That can take seconds. It may be 7,168 bytes long once URL-encoded, together with the attribute, or the answer is 413.
- At most 1,000 values come back, or up to 10,000 with `limit`. A value of over 4,096 bytes is left out, since a cut one would find nothing; `truncated` and a warning say so.
- These two answer within 10 seconds, or with 504.

## Labels and their values

What can I ask for? All of these take the time range too, and only name what has data in it:

```sh
api "$PULSUSIX/api/dash/v1/prom/label/job/values?tenant=default&from=$HOUR_AGO&to=$NOW"
```

```json
{"values": ["api", "db"], "completeness": {"truncated": false, "warnings": [], "infos": []}}
```

| Question | Metrics | Logs |
|---|---|---|
| Which labels are there? | `/prom/labels` | `/logs/labels` |
| Which values has this label? | `/prom/label/{name}/values` | `/logs/label/{name}/values` |
| Which series match? | `/prom/series?match=…` | `/logs/series?match=…` |
| Which metrics are there? | `/prom/label/__name__/values` | |
| What type is a metric? | `/prom/metadata?metric=…`, without times | |

A selector has characters that an address can't hold. Let `curl` write them, with `-G` and `--data-urlencode`:

```sh
api -G "$PULSUSIX/api/dash/v1/prom/series" -d tenant=default -d from="$HOUR_AGO" -d to="$NOW" \
  --data-urlencode 'match=up{job="api"}' | jq '.series[].labels'
```

```json
{"__name__": "up", "job": "api"}
```

At most 1,000 values come back, or up to 10,000 with `limit`. When `completeness.truncated` is `true` there are more: narrow
the question with `match`, or with `query` for logs.

## When a query fails

| Status | `code` | What to do |
|---|---|---|
| 400 | `invalid` | The query has an error: `message` says what, and `hint.position.offset` often where |
| 413 | `invalid` | The query is too long |
| 422 | `too_broad` | The query touches too much: a shorter time range, or a narrower selector. When `hint.reason` is `too_many_streams`, only the selector helps |
| 429 | `budget_exhausted` | Too many queries at once, or too many large traces: wait for `Retry-After` seconds |
| 504 | `unavailable` | It took too long: a shorter time range, or a higher `timeout_ms` |
| 502 | `unavailable` | The source of data doesn't answer: `hint.reason` says why |

More about these requests, for developers: [the PulsusDB routes](../server/pulsusdb.md) and [those of traces](../server/traces-api.md).
