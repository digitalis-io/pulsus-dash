# Saved queries

A saved query is what the PromQL, the LogQL or the TraceQL page shows, kept under a name: for its owner alone (Personal) or for everybody (Shared). It is one row, without versions
or folders.

How people use them: [Query: PromQL](../user/explore-metrics.md#saved-queries), [Query: LogQL](../user/explore-logs.md#saved-queries). How the pages do it: [the PromQL page](../client/prom-page.md#saved-queries). How a program uses them: [the API guide](../api/saved-queries.md).

Design: SRF-083 in [04](../../designs/product/04-surfaces.md), T06-030 in [T06](../../designs/technical/T06-bff-architecture.md), IA-029 in [02](../../designs/product/02-information-architecture.md), §4.3 and T11-028 in
[T11](../../designs/technical/T11-postgres-schema.md).

| Where | What |
|---|---|
| `server/migrations/00054_saved_queries.sql` | the table `saved_queries` ([schema](database.md#schema-migration-54)); traces since [migration 58](database.md#schema-migration-58) |
| `server/queries/savedqueries.sql`, `internal/store/savedqueries.go` | the statements, each with its [audience](authorization.md#boards-and-folders-who-a-statement-is-for) |
| `internal/spec/savedquery.go` | reads and checks a spec |
| `internal/savedqueries` | the service, `core.SavedQueries` |
| `internal/gateway/savedqueries.go` | the routes |
| `internal/auth/switch.go` | `TurnOn` shares the local principal's rows |

## Who may do what

| | Personal | Shared |
|---|---|---|
| See | the owner only | everybody |
| Save, rename, change, delete | the owner, whatever their role | `board.write` (Editor, Administrator), whoever made it |
| Share, or take to Personal | `board.write` | `board.write`; it belongs to whoever took it |
| Service account | refused, `savedQueries.area.personal` | by its role |

**To anybody else a personal query doesn't exist**, to administrators too: reading, changing and deleting it answer `core.ErrNotFound`, as for a uid that never was, and that comes
before the check of the role and of the ETag. A create on its uid is a `*core.UIDTakenError` without the uid, which says no more than that. Every statement compares `owner_id`
with the viewer, and the database's policy `viewer` does it again. While sign-in is off everybody is the one local principal, and shares one Personal area;
`SavedQueryList.Private` is false then.

`mayWrite` in the service is the one place that decides about a shared query. **Who made it** is in `created_by_kind` and `created_by`: written by the create, and changed by nothing
after it, neither by another Editor, nor by taking it to Personal and sharing it again, nor by turning sign-in on. No answer has it yet.

## The routes

Generated from `api/openapi.yaml`, with the forms and refusals of the boards' routes. All five declare `query.read` and take access tokens.

| Operation | Route | Answers |
|---|---|---|
| `listSavedQueries` | `GET /api/dash/v1/saved-queries?lang=` | 200, last changed first, never cut off; another `lang` is 400 `/lang` |
| `createSavedQuery` | `POST /api/dash/v1/saved-queries` | 201 with `ETag` and `Location` |
| `getSavedQuery` | `GET …/{uid}` | 200 with `ETag` |
| `updateSavedQuery` | `PATCH …/{uid}`, `If-Match` | 200 `{saved_query, changed}` with `ETag` |
| `deleteSavedQuery` | `DELETE …/{uid}`, `If-Match` | 204 |

| From the service | Answer |
|---|---|
| `*core.SavedQueryError` | 400, its pointer and key |
| `*core.ForbiddenError` | 403 as from the route's own check, [logged and counted](authorization.md#every-route-declares-its-access) |
| `core.ErrNotFound`, and a uid of no shape | 404 "saved query not found" |
| `*core.SavedQueryConflictError` | 409 `stale` with `current` |
| `*core.UIDTakenError` | 409 `uid_taken`, with `hint.uid` only if the caller sees it |
| `core.ErrSignInOn` | 401 `signed_out` |
| anything else | 503, and a line in the log |

`boardBody` reads a body of at most 256 KiB (413) and checks its shape with that of its spec (400). Then come the uid's shape, `If-Match` (428 missing, 400 malformed) and the service, as with
the boards.

## The spec

What the address of the page says, in named fields. Unknown members, `null`, a member twice and another case are refused.

| Field | What it holds |
|---|---|
| `lang` | `promql`, `logql` or `traceql`. It never changes: another one is `savedQueries.lang.fixed` |
| `queries` | One to six, each with `ref` (`A` to `F`, ascending) and `text`; for PromQL also `rate` (absent: true) and `hidden` (absent: false). LogQL and TraceQL have one, `A` |
| `filters` | The filters over the query, `{name, value}`, at most 20 and each name once; bounds as on the query routes. Refused for TraceQL, whose page has none |
| `chart` | PromQL only: `vis` (`line`, `bars`, `heatmap`, `stat`, `barchart`, `pie`, `stateTimeline`), `rankBy` (`mean`, `max`, `p95`, `last`, `step`), `shown` (`top10`, `top20`, `top50`, `top100`, `all`, `range`), `compare` (an earlier time such as `1d` or `1h30m`, 1 s to 5 years, at most 64 characters), `limit` (a number) |
| `lines` | LogQL only: `order` (`newest`, `oldest`), `dedupe` (`exact`, `numbers`, `signature`), `view` (`patterns`), `baseline` (`prev`, `1d`) |
| `traces` | TraceQL only: `by`, what the rows of the list are told apart by, in the form in which TraceQL writes it: `name`, `kind`, `status`, or `resource`, `span`, `event` or `instrumentation`, a dot and a key of at most 1,024 bytes, in quotes if need be |

`api/fixtures/saved-queries/specs.json` has specs that are taken and refused. The server, the schema in `api/openapi.yaml` and the client are tested with the same ones.

The syntax of a query isn't checked: a half-written one can be saved. The time range isn't part of it, nor what is selected in the picture of traces, which is a part of that range. The stored form is canonical JSON, so the same spec in another order
or notation is no change.

| Refusal | Pointer | Key |
|---|---|---|
| Any other wrong shape or value; a uid that isn't `^[a-z0-9-]{1,40}$`; a change of nothing | the member | `savedQueries.schema.invalid` |
| The title (trimmed) is empty, over 200 characters, or has a control character | `/title` | `savedQueries.title.required`, `.tooLong`, `.invalid` |
| A text is blank (white space or U+FEFF alone) or has U+0000 | `/spec/queries/<i>/text` | `savedQueries.text.required`, `.invalid` |
| All texts together are over 65,536 bytes | `/spec/queries` | `savedQueries.text.tooLong` |
| A filter's name comes twice; U+0000 in a value | `/spec/filters/<i>/name`, `/value` | `savedQueries.filters.repeated`, `.invalid` |
| `compare` isn't such a time | `/spec/chart/compare` | `savedQueries.compare.invalid` |
| Over 500 | `/area` | `savedQueries.tooMany` |

The service checks a write in this order: its body, whether the query is there, the role, the ETag, the language, the bound. Only the first problem is told.

## ETags

A change and a delete name the ETag they read. Another one is a `*core.SavedQueryConflictError` with what is there now. **An ETag starts at the time in milliseconds** and goes up
by 1 with each change. A delete removes the row and frees the uid, so an ETag from before a delete never fits the next query of the uid.

A change without a `spec` doesn't write that column, so what a later release has put there stays.

A change that leaves all as it is answers false, writes nothing and keeps the ETag.

## Bounds and locks

500 in Shared, and 500 of each person, all languages together. They count when a query comes into the area. A change that names the area it is in isn't counted, so queries over the bound, which
turning sign-in on may leave in Shared, can still be changed.

A create, and a change that names an area, first take the [tree lock](boards-api.md#shared-and-personal) of the board folders; then come the query's row and the audit chain. The lock does two things:

- the count of an area doesn't change between the count and the commit;
- **no query is left behind when sign-in is turned on.** `TurnOn` holds the same lock, and sets the owner of the local principal's queries to null in the transaction that turns the
  switch. A write of the local principal that waited for it reads the switch afterwards and is refused with `core.ErrSignInOn`.

The shared rows' ETags go up by 1; uid, `created_by`, `updated_at` and `updated_by` stay. The audit event `sign_in.on` has their number as `saved_queries`.

## Audit

Each write appends one event in its transaction: `saved_query.create`, `.update` or `.delete`, resource kind `saved_query`, with the uid.

| Write | Diff |
|---|---|
| A create | `title`, `area` and `spec` |
| A change, sharing it, taking it to Personal | the patch of these three |
| A delete | all that it removed, since the row is gone |

It is the same in Personal ([ADR-0106](../../designs/adr/0106-the-audit-log-tells-everything-to-administrators.md)): the query itself stays closed to everybody else, administrators included.

## Tests

`unit:saved-query-spec` (`internal/spec/savedquery_test.go`), `unit:saved-query-routes` (`internal/gateway/savedqueries_test.go`), `itest:saved-queries-api`
(`internal/gateway/savedqueries_itest_test.go`), `itest:saved-queries-private`, `-roles`, `-etag`, `-bound`, `-audit` and `-traces` (`internal/savedqueries/service_itest_test.go`),
`itest:saved-queries-migration` (`internal/store/savedqueries_itest_test.go`),
`itest:saved-queries-switch` (`internal/auth/switch_itest_test.go`), `unit:board-query-audience` (`internal/store/audience_test.go`).
