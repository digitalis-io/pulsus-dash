# Saved queries

These examples use `$PULSUSIX`, `$HEADERS` and `api` from [Start here](start-here.md).

A **saved query** is what the page for metrics (PromQL), for logs (LogQL) or for traces (TraceQL) shows, kept under a name: the queries, the filters over them and how
they are drawn. The time range isn't part of it.

It is in one of two areas:

| | `personal` | `shared` |
|---|---|---|
| Who sees it | You alone. For anybody else, administrators too, it doesn't exist | Everybody |
| Save, change, delete | You, with any role | `editor`, whoever made it |
| Share it, or take it to Personal | `editor` | `editor`. Taken to Personal, it is yours |
| With the token of a service account | Refused: it has no Personal area | By its role |

So the [list of operations](reference.md#saved-queries) names `viewer` for all five: the server asks for `editor` when it sees that a shared one is written.

## Save one

Choose the `uid` yourself, up to 40 lower case letters, digits and `-`. Then a script that runs again can't make a second one:

```sh
cat > errors.json <<'JSON'
{
  "uid": "errors-by-job",
  "title": "Errors by job",
  "area": "shared",
  "spec": {
    "lang": "promql",
    "queries": [
      {"ref": "A", "text": "sum by (job) (rate(http_requests_total{code=~\"5..\"}[5m]))"},
      {"ref": "B", "text": "sum by (job) (rate(http_requests_total[5m]))", "hidden": true}
    ],
    "chart": {"vis": "line", "compare": "1d", "limit": 5}
  }
}
JSON
api "$PULSUSIX/api/dash/v1/saved-queries" -H 'Content-Type: application/json' --data-binary @errors.json > made.json
jq '{uid, title, area, etag, updated_by}' made.json
```

```json
{"uid": "errors-by-job", "title": "Errors by job", "area": "shared", "etag": "1798362000000", "updated_by": {"kind": "service_account", "name": "guide"}}
```

- `area` has no default: say who shall see it.
- The syntax of a query isn't checked. A half-written one can be saved, as on the page.
- Without a `uid` the server chooses one. The header `Location` has the address of the new one.

Sent again, it is refused, and there is still one:

```sh
curl -sS -H "@$HEADERS" "$PULSUSIX/api/dash/v1/saved-queries" -H 'Content-Type: application/json' --data-binary @errors.json | jq .error
```

```json
{"code": "conflict", "message": "the uid is taken", "hint": {"reason": "uid_taken", "uid": "errors-by-job"}}
```

`hint.uid` is missing when you can't see what has the uid: it is in somebody's Personal area. Choose another one then.

## Find and read

```sh
api "$PULSUSIX/api/dash/v1/saved-queries?lang=promql" | jq '.items[] | {uid, title, area, lang, queries, text}'
```

```json
{"uid": "errors-by-job", "title": "Errors by job", "area": "shared", "lang": "promql", "queries": 2, "text": "sum by (job) (rate(http_requests_total{code=~\"5..\"}[5m]))"}
```

- The shared ones and your own, the last changed first. There are no pages, and nothing is left out: an area holds at most 500.
- `lang` is `promql`, `logql` or `traceql`; without it you get all.
- `text` is how the first query begins, at most 300 characters, and `queries` is how many there are. Read one to get its `spec`.
- `private` beside `items` is `false` while nobody has to sign in: then everybody shares one Personal area.

```sh
api "$PULSUSIX/api/dash/v1/saved-queries/errors-by-job" > saved.json
jq '.spec.queries[0]' saved.json
```

```json
{"ref": "A", "text": "sum by (job) (rate(http_requests_total{code=~\"5..\"}[5m]))"}
```

## Change one

Send what shall change, with the mark of the state that you read. `title`, `area` and `spec` can change, each alone or together:

```sh
jq '{title: "Failed requests by job", spec: (.spec | .chart.limit = 10)}' saved.json > change.json
api -X PATCH "$PULSUSIX/api/dash/v1/saved-queries/errors-by-job" -H "If-Match: $(jq .etag saved.json)" \
  -H 'Content-Type: application/json' --data-binary @change.json > answer.json
jq '{changed, title: .saved_query.title, limit: .saved_query.spec.chart.limit}' answer.json
```

```json
{"changed": true, "title": "Failed requests by job", "limit": 10}
```

- **A `spec` is replaced as a whole.** What is missing in it is gone. Its language can't change: make a new one.
- If it is so already, `changed` is `false` and nothing is written.
- `"area": "personal"` or `"area": "shared"` moves it. **Sharing doesn't ask again:** everybody sees it at once.
- `jq .etag`, without `-r`, keeps the quotes that `If-Match` needs. Without `If-Match` the answer is 428.

With the old mark once more you see what is there now, and nothing is written:

```sh
curl -sS -H "@$HEADERS" -X PATCH "$PULSUSIX/api/dash/v1/saved-queries/errors-by-job" -H "If-Match: $(jq .etag saved.json)" \
  -H 'Content-Type: application/json' --data-binary '{"title": "Mine"}' | jq '{reason: .error.hint.reason, now: .current.title}'
```

```json
{"reason": "stale", "now": "Failed requests by job"}
```

## Delete

```sh
api -X DELETE "$PULSUSIX/api/dash/v1/saved-queries/errors-by-job" -H "If-Match: $(jq .saved_query.etag answer.json)"
```

It is gone for good, and its `uid` is free. The mark of a deleted one doesn't fit the next one with that `uid`.

## What a spec holds

| Field | What it says |
|---|---|
| `lang` | `promql`, `logql` or `traceql` |
| `queries` | One to six. `ref` is a letter from `A` to `F`, in ascending order; gaps are fine. LogQL and TraceQL have one, `A` |
| `queries[].text` | The query. All texts together have at most 65,536 bytes |
| `queries[].rate` | PromQL only. `false` draws a bare counter as it is; otherwise its rate is drawn |
| `queries[].hidden` | PromQL only. `true`: it is there, and not drawn |
| `filters` | The filters over the query: `[{"name": "env", "value": "prod"}]`, at most 20, each name once. Not for TraceQL |
| `chart.vis` | PromQL only, as all of `chart`: `line`, `bars`, `heatmap`, `stat`, `barchart`, `pie` or `stateTimeline`. Without it the page chooses |
| `chart.shown` | How many of the series show: `top10`, `top20`, `top50`, `top100`, `all` or `range`. Without it, of more than 50 the highest 50 |
| `chart.rankBy` | By what a "top 10" chooses its series: `mean` (the usual), `max`, `p95`, `last`, or `step` for a new choice at each point |
| `chart.compare` | An earlier time drawn beside the present: `1d`, `1h30m`; from 1 second to 5 years, at most 64 characters |
| `chart.limit` | A line at this number |
| `lines.order` | LogQL only, as all of `lines`: `newest` (the usual) or `oldest` first |
| `lines.dedupe` | Repeated lines are shown once: `exact`, `numbers` or `signature` |
| `lines.view` | `patterns` in place of lines |
| `lines.baseline` | What patterns are compared with: `prev`, the range before, or `1d`, a day ago. Without it, a week ago |
| `traces.by` | TraceQL only: what the rows of the list are told apart by, as TraceQL writes it: `name`, `kind`, `status`, or an attribute after `resource.`, `span.`, `event.` or `instrumentation.`, in quotes if need be (`span."a b"`). Without it the page chooses |

For logs:

```sh
api "$PULSUSIX/api/dash/v1/saved-queries" -H 'Content-Type: application/json' --data-binary '{
  "uid": "checkout-timeouts", "title": "Timeouts of the checkout", "area": "shared",
  "spec": {"lang": "logql", "queries": [{"ref": "A", "text": "{app=\"checkout\"} |= \"timeout\""}], "lines": {"order": "oldest", "dedupe": "numbers"}}
}' > logs.json
api -X DELETE "$PULSUSIX/api/dash/v1/saved-queries/checkout-timeouts" -H "If-Match: $(jq .etag logs.json)"
```

For traces. Whether whole requests are looked for or every step is in the text: `nestedSetParent < 0` is the first step of a request.

```sh
api "$PULSUSIX/api/dash/v1/saved-queries" -H 'Content-Type: application/json' --data-binary '{
  "uid": "failed-requests", "title": "Failed requests", "area": "shared",
  "spec": {"lang": "traceql", "queries": [{"ref": "A", "text": "{ nestedSetParent < 0 && status = error }"}], "traces": {"by": "resource.service.name"}}
}' > traces.json
api -X DELETE "$PULSUSIX/api/dash/v1/saved-queries/failed-requests" -H "If-Match: $(jq .etag traces.json)"
```

## Your own

Only a person has Personal, so this needs [a token of your own](access.md#a-token-of-your-own) or a session. A token with the role `viewer` is enough:

```sh hand
api "$PULSUSIX/api/dash/v1/saved-queries" -H 'Content-Type: application/json' --data-binary '{
  "title": "Is it up?", "area": "personal", "spec": {"lang": "promql", "queries": [{"ref": "A", "text": "up"}]}
}'
```

**So a `viewer` token of yours doesn't only read:** a program that has it can also change and delete your personal saved queries.

## Refusals

The server looks at the size and form of the body first, then `If-Match`, then what the fields hold. Only then it looks for the saved query, asks for the role and compares the mark.
You are told the first problem.

| Status | Reason, or the key in `fields` | Meaning |
|---|---|---|
| 400 | `savedQueries.schema.invalid` | A field that is unknown, missing, of the wrong type or with a value that it can't have; a change of nothing |
| 400 | `savedQueries.title.required`, `.tooLong`, `.invalid` | The title is empty, over 200 characters, or has a control character |
| 400 | `savedQueries.text.required`, `.invalid`, `.tooLong` | A query is blank, has the character U+0000, or all are too long together |
| 400 | `savedQueries.filters.repeated`, `.invalid` | A name comes twice; a value has U+0000 |
| 400 | `savedQueries.compare.invalid` | Not a time as above |
| 400 | `savedQueries.lang.fixed` | The language can't change |
| 400 | `savedQueries.area.personal` | A service account has no Personal area |
| 400 | `savedQueries.tooMany` | The area holds 500 already |
| 400 | none | `If-Match` isn't a mark of this API |
| 403 | `board.write` | It is shared, or would be, and your role is below `editor` |
| 404 | none | It doesn't exist, or it is somebody's own. The answer is the same |
| 409 | `stale` | Somebody changed it since you read it. `current` is what it is now |
| 409 | `uid_taken` | There is one with this `uid` |
| 413 | none | The body is over 256 KiB |
| 428 | none | `If-Match` is missing |

## For Terraform and the like

| The tool wants to | Do |
|---|---|
| Create | `POST` with your `uid`. Without an answer send it again: 409 `uid_taken` with `hint.uid` means that it is there; read it and compare |
| Read | `GET` by `uid`. 404: it is gone, or it isn't yours to see |
| Update | `PATCH` with `If-Match`. A new `lang` needs a delete and a create |
| Delete | `DELETE` with `If-Match`. 404: it is gone already |

The answer has the `spec` with its fields in alphabetical order and numbers in their shortest form: compare values, not text.
