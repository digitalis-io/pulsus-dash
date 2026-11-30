# Table panels: the model, the view and the worker

The table ([T22](../../designs/technical/T22-value-categorical-and-table-panels.md) §4.7) turns
PromQL and LogQL results into rows with no hand-written transformation (VIZ-100). This page covers
the **table model** (#413, T22 B1): the rows, columns, keys and states built from the results, and
the **view** that filters, sorts and groups them, on the main thread or in the table worker. The
grid that draws them is #414.

Everything here is pure TypeScript in `client/src/vis/table/`. The DOM grid, the GPU text grid
(#419) and the 3D column field (#420) all read the same `TableModel` and `View`, so they can
replace one another without an API change.

## The model (`vis/table/model.ts`, T22-024)

```ts
tableModel(results: readonly RefResult[], base: ExploreResult | null, o: TableOptions,
  ctx: { unit; thresholds; legendFormat }): TableModel
```

`RefResult` is one ref's result: `{ref, legendFormat, result}` (#204). `TableOptions` is
`{rows, reducers, labels, joinBy}`; `DEFAULT_TABLE_OPTIONS` is `series`, `['last']`, `columns`,
none.

| Result                     | `rows: 'series'` (default)                                                                                  | `rows: 'time'`                                                                    |
| -------------------------- | ----------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------- |
| Instant vector             | One row per series: label columns, then `Value`                                                             | As series                                                                         |
| Range matrix, LogQL metric | One row per series: label columns, then one column per reducer (`Last`, `Mean`, …)                          | One row per timestamp of the union, ascending: `Time`, then one column per series |
| Scalar                     | One row, `Value`                                                                                            | One row, `Time` and `Value`                                                       |
| 2–4 refs, no `joinBy`      | Each ref's rows in ref order, after a `Query` column                                                        | Outer join on the timestamp                                                       |
| 2–4 refs, `joinBy` set     | One row per distinct tuple of the `joinBy` values: those columns, then `Value #A` (or `Last #A`, …) per ref | As without `joinBy`                                                               |

- **Label columns** (`labels: 'columns'`): the union of the label keys, `__name__` first, then by
  how many rows have the key (most first), then by key. A key a row lacks is an empty cell. With
  `labels: 'name'` there is one `Series` column, the T22-018 legend name.
- **Duplicates.** Each ref's series are merged by key first (T22-003, `mergeDuplicates`); the
  coverage counts `duplicates` and `conflicts`. In a join, two series of one ref with the same
  tuple keep the larger value of each column and count one conflict. A series without a `joinBy`
  label joins under the empty value and shows that cell empty.
- **Keys.** A series row keeps its series key. With several refs the keys are made per ref as the
  merged line panel makes them (`refKey`), so a row and its line series match under a selection. A
  joined row's key is `j:` + the xxh3 (`data/xxh3.ts`, equal to Go `internal/keyhash`) of its
  canonical tuple (each `joinBy` key and value, each followed by the byte `0xFF`), with `members`
  = its series keys. A time row's key is `t:<ms>`.
- **Columns.** Numbers and times are `Float64Array`s (NaN is an empty cell); strings are
  `Uint32Array` codes into one `dict` (code 0 is the empty cell). Value columns carry the panel
  unit and, with thresholds, a `Uint8Array` of state codes (`stateCode`: ok 0, watch 1, degraded
  2, failing 3, unknown 4; `STATE_NONE` 255).
- **Field ids** are stable and never translated: a label key, `Value`, `Time`, `Query`, `Series`,
  `Last`…`Count`, `Value #B`, or a series name in time mode. A repeated id gets ` (2)`. The saved
  `columns`, `sort` and `filters` (#414) name these ids.
- **`spark`**: the series of each series row of a range result, by row key, for the sparkline cell
  (#416).
- **Coverage**: `total` and `drawn` are the row count; `worstState` is the worst non-OK cell;
  `query` is every ref's completeness merged; `baseline` is `base`'s completeness.

Read cells with `cellNumber`, `cellText` (raw text, as the filters read it), `cellState`,
`rowWorst` and `fieldOf`. A string result gives no rows. With one ref, `joinBy` is ignored.

## The view (`vis/table/view.ts`)

```ts
tableView(m, {sort, filters, issuesOnly, groupBy}): {order, total, shown, groups, errors}
```

- **Filters** combine with `and`:
  - `contains` ignores case and NFC-normalises both sides.
  - `regex` is compiled with the `u` flag and is at most 256 code points.
  - `cmp` (`>`, `>=`, `<`, `<=`, `=`, `!=`) and `between` (inclusive, either order) compare numbers.
    A string column is read as a number. An empty cell never matches, `!=` included.
  - `expr` is `<field> <cmp> <literal>` terms joined by `and`, `or`, `not` and parentheses, with
    at most 32 terms (`vis/table/expr.ts`, our own parser: no functions, no `eval`). A field is
    a bare name or back-quoted (`` `Last #A` ``). A literal is a number or a double-quoted
    string, and text compares only with `=` and `!=`.
  - An invalid filter (a bad pattern, a parse error, an unknown column) is reported in `errors`
    as `{index, message}` for the inline error, and filters nothing.
- **Issues only** keeps the rows whose worst state is watch, degraded or failing (T22-023).
- **Sort**: at most 3 keys, stable, with nulls last in both directions and ties broken by the row
  key. Strings sort by a numeric-aware collation.
- **Groups** (`groupBy`): the rows of each value stay in sort order. Groups are ordered by their
  worst state (failing, degraded, watch, unknown, ok), then by value. `groups[i]` is
  `order[from, to)`.

## Main thread or worker (`vis/table/viewClient.ts`, `table.worker.ts`)

`runTableView(panelId, model, query, signal)` runs the view on the main thread up to
`MAIN_THREAD_ROWS` (2 000) rows. Above that it runs in the panel's table worker:

- The model's typed arrays are copied to the worker once per model. Each later query sends only
  the query.
- The reply transfers `order`.
- A newer run of the panel, an abort or `disposeTableView` rejects the pending run with an
  `AbortError`. Replies of an older run are dropped.
- The worker keeps the newest two models.

## Auto-vis row 13 (VIZ-065, T22 §4.7.2)

`autoVis` gains row 13 ("many columns") after row 11 and before row 14. It applies when the
caller's `available` set has `table` and either:

- the result is an instant vector of more than 50 series; or
- `refs` (each ref's own result) has two or more results that are all instant vectors.

The row returns `table`. `autoVis` is generic over the set it is given: a caller passing a
`VisKind` set (boards' `SHIPPED_VIS`, Explore's `EXPLORE_VIS`) still gets a `VisKind`. Neither set
has `table` yet, so no stored `auto` panel switches.

## Limits

- The main thread sorts and filters at most 2 000 rows (≤ 16 ms, `unit:table-view-perf`).
- A regex is at most 256 code points, and an expression at most 32 terms.
- At most 3 sort keys are used.
- xxh3 runs on `BigInt`: it is for short keys, not bulk data.

## Tests

- `client/src/vis/table/model.test.ts` (`unit:table-model`).
- `view.test.ts` (`unit:table-view` and the expression parser).
- `viewPerf.test.ts` (`unit:table-view-perf`: the 2 000-row sort, the main thread and worker
  split, the transferred `order`, the model sent once, the newer run aborting the older one).
- `client/src/data/xxh3.test.ts` (Go vectors on every length path).
- `client/src/vis/autovis.test.ts` (`unit:autovis-table` row 13).

The fixtures are in `client/src/dev/tableSynth.ts`.

## Designs

- [T22](../../designs/technical/T22-value-categorical-and-table-panels.md) §4.7.2 (T22-024),
  §4.7.11, §4.5.
- [05 Visualisation catalogue](../../designs/product/05-visualisation-catalogue.md): VIZ-100,
  VIZ-065 (row 13).
- [T04](../../designs/technical/T04-wire-format-and-data-plane.md) T04-004 (the xxh3 key hash).
