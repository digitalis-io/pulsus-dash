# Start here

What every use of the API has in common. The [pages for each task](README.md) build on it.

## The address and a first request

The API is at the address where you open PulsusIX, under `/api/dash/v1`. Set this up once in your shell;
all examples use it:

```sh
PULSUSIX=https://pulsusix.example.com
HEADERS=~/.pulsusix-headers       # your token and whose it is
[ -e "$HEADERS" ] || (umask 077; touch "$HEADERS")
api() { curl -sS --fail-with-body -H "@$HEADERS" "$@"; }
```

`curl` reads two headers from that file: your access token and the id it belongs to. [Access](access.md#use-an-access-token) says how to get
them and writes the file. In a file nobody sees them; on a command line everybody on the machine could.
Where people don't sign in, it works with an empty file too, but [use a token](access.md#which-case-is-yours) all the same.
`--fail-with-body` makes `curl` fail on a refusal and still print the reason.

Now ask for the version:

```sh
api "$PULSUSIX/api/dash/v1/version"
```

```json
{"version": "0.1.0", "commit": "4f2c1de"}
```

If the answer is a 401, you need a token: go to [Access](access.md) first. `GET /healthz` answers
without one, so use that one to see whether the server is there.

## JSON

- Requests and answers are JSON in UTF-8. Send `Content-Type: application/json` with a body. Two things are YAML:
  [alert rules](alerts.md#rules-as-yaml) and the notification policy, when you export or import them.
- **A field that the server doesn't know is refused**, not ignored. So you can't send back an answer as it
  is, with a few exceptions that the pages name.
- Answers may get new fields. Ignore those that you don't know.

## The organisation and the tenant

A server has one organisation, and you never name it. A **tenant** is a source of data in it. Everything that reads
metrics or logs needs its short name, as `?tenant=…`. Boards, annotations and alerts belong to the organisation and need none.

Most installations have one tenant. Look its name up once and write it into your script:

```sh
api "$PULSUSIX/api/dash/v1/bootstrap" | jq '{default_tenant, tenants: [.tenants[].slug]}'
```

```json
{"default_tenant": "default", "tenants": ["default"]}
```

It also says [who you are and what you may do](access.md#use-an-access-token). The examples use the name `default`.

Does the source of data answer?

```sh
api "$PULSUSIX/api/dash/v1/datasource/check?tenant=default"
```

```json
{"state": "ok", "checked_at": 1798362000000}
```

## Times and units

| Where | Form |
|---|---|
| Times that you send, and times in data | Milliseconds since 1970 in UTC, as a number: `1798362000000` |
| The time of a log line | Nanoseconds since 1970, **as a string**: `"1798362000000000000"` |
| When something was made or changed (`updatedAt`, `updated_at`) | Text: `"2026-12-27T09:00:00Z"` |
| Lengths whose field ends in `_ms` or `Ms` | Milliseconds |
| Lengths in alert rules and the notification policy | Text: `"30s"`, `"5m"`, `"1h"` |

In a shell, the time now and an hour ago are:

```sh
NOW=$(( $(date +%s) * 1000 ))
HOUR_AGO=$(( NOW - 3600 * 1000 ))
```

Relative times such as `now-1h` work inside a board, not in requests.

## Errors

A refusal has a status of 400 or more and always the same form:

```sh
curl -sS -H "@$HEADERS" "$PULSUSIX/api/dash/v1/prom/labels?from=$HOUR_AGO&to=$NOW"
```

```json
{"error": {"code": "invalid", "message": "tenant is required",
           "fields": [{"pointer": "", "message_key": "tenant.invalid"}]}}
```

| Field | Meaning |
|---|---|
| `code` | The kind of error, one of a short list. For programs |
| `message` | For people. The wording can change: don't compare it |
| `fields` | Which parts of the request are wrong: `pointer` is the place, such as `/panels/0/title` (in a board or a rule it counts from the `spec`), and `message_key` the reason, for programs |
| `hint` | More about it, often a `reason`: the exact cause, for programs |
| `query_id` | The id of a query at the source of data |

| Status | Meaning | What to do |
|---|---|---|
| 400, 422 | The request is wrong | Correct it. Trying again doesn't help |
| 401 | No token, or one that doesn't work any more; `hint.reason` says which | [Look there](access.md#refusals). Trying again doesn't help |
| 403 | Your role doesn't allow it; `hint.request_access` names the role that does. Or no token may do it (`token.not_allowed`) | Ask an administrator |
| 404 | It doesn't exist, or you may not see it | |
| 409 | It conflicts with what is there, for example somebody saved in between | Read it again, then decide |
| 413 | The body is too large | |
| 428 | `If-Match` is missing | [Saving safely](#change-something-without-overwriting-others) |
| 429 | Too much at once | Wait for `Retry-After` seconds, then try again |
| 500 | An error of the server | Tell whoever runs it, with the request's id |
| 502, 504 | The source of data doesn't answer, or not in time | Try again later, or ask for less |
| 503 | The server can't answer now | Wait for `Retry-After` seconds, or a few, then try again |

**The request's id** is in the header `X-Request-Id` of every answer, not in the body. It is in the server's log too. You can
choose it yourself, with up to 64 letters, digits and `-`:

```sh
curl -sS -o /dev/null -D - -H "@$HEADERS" -H 'X-Request-Id: nightly-report-42' "$PULSUSIX/api/dash/v1/boards"
```

```text
HTTP/1.1 200 OK
Content-Type: application/json
X-Request-Id: nightly-report-42
```

## Change something without overwriting others

Boards, rules, contact points and most other things that can be changed have a mark of their version, the `ETag`. You
send the mark of the version that you read as `If-Match`. If somebody has saved since, the server changes
nothing and answers 409, usually with the present state as `current`.

1. Read the thing. The mark is in the header `ETag`, with its quotes: `"7"`. Most answers have it as `etag` too.
2. Change your copy.
3. Send it with `If-Match: "7"`, quotes included.

[Boards](boards.md#change-a-board) shows it in full. Treat the mark as a text without a meaning. A change without
`If-Match` is refused with 428, so that you can't forget it. Saving what is there already writes nothing: the
answer has `"changed": false`.

## Try again without doing it twice

If the connection breaks, you may not know whether the server got the request.

- Reading, saving with `If-Match`, and deleting can be repeated: the worst is a 409 or 404 that tells you it was done.
- **Creating a rule** takes an `Idempotency-Key`: send the same key with each attempt, and one rule is made. The server remembers it
  for 24 hours. [An example](alerts.md#create-a-rule).
- **A [board, folder](boards.md#create-a-board), [saved query](saved-queries.md#save-one) or [silence](silences.md)** can have a `uid` that you choose: sent again it is refused with 409, and there is still one.
- **Creating anything else has no such key.** Look whether it is there before you try again.

## Lists

There are several kinds:

| List | How to get the rest |
|---|---|
| Alerts, alert rules, silences, incidents, history | The answer has `nextCursor`: send it as `cursor`. No `nextCursor`: that was the last page |
| The audit log | `more` is `true`: send the `id` of the last entry as `before` |
| Annotations | The answer has `next` with `at` and `id`: send them as `beforeAt` and `beforeId` |
| Saved queries | No pages, and always all: at most 500 shared ones and 500 of your own |
| Boards, contact points, labels | No pages. `truncated` is `true` if something was left out: ask more narrowly |

Log lines have [a `cursor` of their own](queries.md#read-log-lines). A cursor fits only the
question that it came from: keep the other parameters as they were. With `limit` you choose the size of a page.

## Limits

| What | Limit |
|---|---|
| Body of a request | 2 MiB; 16 MiB for an import of rules; 16 KiB for an annotation; 256 KiB for a saved query |
| Time for a query | `timeout_ms`, 30 seconds unless you say otherwise, at most 2 minutes |
| Time for labels and their values | 10 seconds |
| Queries at the same time | 16 for each tenant and server unless the operator changed it, **shared with everybody's boards**. Above that: 429 |
| Points in a series | 11,000 |
| Log lines in a page | 5,000 |
| Requests with one token at the same time | 20 for each server. Above that: 429 with the reason `token.busy` |
| Live feeds open with one token | 10 for each server. Above that: 429 with the reason `token.feeds` |
| Queries of all tokens together | Half of the 16 places above, so that boards keep theirs |

Send queries one after another all the same: all programs share those places.

## The schema

The API is described in one OpenAPI 3.1 file, [`api/openapi.yaml`](../../api/openapi.yaml). It lies in the source, and
the server doesn't serve it: take the file of the commit that `/api/dash/v1/version` names.
[All operations](reference.md) lists them with a link to each. You can generate a client from the file.
