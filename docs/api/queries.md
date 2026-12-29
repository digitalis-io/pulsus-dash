# Query metrics and logs

These examples use `$PULSUSIX`, `api`, `$NOW` and `$HOUR_AGO` from [Start here](start-here.md). The tenant is `default`:
[how to find yours](start-here.md#the-organisation-and-the-tenant). The role `viewer` is enough.

Metrics are queried in PromQL and logs in LogQL, as on the pages under Query. Although they only read, queries are `POST` requests: the query is in the body.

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
| 422 | `too_broad` | The query touches too much: a shorter time range, or a narrower selector |
| 429 | `budget_exhausted` | Too many queries at once: wait for `Retry-After` seconds |
| 504 | `unavailable` | It took too long: a shorter time range, or a higher `timeout_ms` |
| 502 | `unavailable` | The source of data doesn't answer: `hint.reason` says why |

More about these requests, for developers: [the PulsusDB routes](../server/pulsusdb.md).
