# Table panels: the model, the view, the grid and the board panel

The table ([T22](../../designs/technical/T22-value-categorical-and-table-panels.md) §4.7) turns
PromQL and LogQL results into rows with no hand-written transformation (VIZ-100). This page covers:

- the **table model** (#413, T22 B1): the rows, columns, keys and states built from the results;
- the **view** that filters, sorts and groups them, on the main thread or in the table worker;
- the **DOM grid** and the board's **table panel** (#414, T22 B2): sort, filter, resize, reorder,
  hide, frozen columns, row selection, the issue chip, the editor and the board spec's table
  version.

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
  `columns`, `sort` and `filters` (#414) name these ids. `Value` or `Last` goes by the kind of the answer,
  instant or range, so a query without series now keeps its columns' ids; ` #A` goes by the panel's
  queries, not by the answers so far.
- **`spark`**: the series of each series row of a range result, by row key, for the sparkline cell
  (#416).
- **Coverage**: `total` and `drawn` are the row count; `worstState` is the worst non-OK cell;
  `query` is every ref's completeness merged; `baseline` is `base`'s completeness.

### The columns' own names and formats (v36)

`vis/table/columns.ts` makes the columns fields of [the field configuration](fields.md) (board spec v36,
#888; T22-024, T28-001). `tableModel` gives each column its built-in header (`TableField.name`), and:

- `columnInfos(model, sources)` says what the matchers read. `name` and `regex` read the built-in header, the
  id and, over time, the label text of the series; `type` is `number`, `string` or `time`; `query` is a
  number column's own query (the only one, or the ref of a joined or time column). A `name` that is a column's
  id selects that column alone, also when another has it as its label text.
- `withFormats(model, vis, sources)` gives each column its `header` and its `format`
  (`{unit, decimals, noValue, date}`) from `vis.unit` and `vis.fields`. Only `fields` change: the rows, the
  ids and so the stored columns, sort, filters and links stay. A name that comes out empty leaves the built-in one.
  With [thresholds of a column's own](fields.md#thresholds-of-a-fields-own-and-in-percent-v44) or [value mappings](fields.md#value-mappings-v43) `states` change too, and with the latter `looks` and `texts` come.

A unit is per second when **the column's own query** was rated (T22-017). The one `Value` column of several
queries' rows is per second when any of them was. `displayText` writes the cell: `formatField` for a number, a
date (`dateTime`, `dateTimeSeconds`) as `YYYY-MM-DD HH:mm:ss` in the board's zone (a number outside the years
1000 to 9999 stays a number), and the no-value text in every empty cell, text columns included. Sorting,
filters, `${__value.raw}`, copy and export read the raw values, so a date is exported as its number and an empty
cell stays empty; the header row of an export has the names shown. The Inspector names the values by their
headers and keeps the labels under their own names, which its actions filter by.

`boards/tableData.ts` builds the rows once for the panel's body and for the panel editor: a small cache by the
first answer, keyed by what shapes the rows. A new name or format builds no rows again.

**Value mappings (v43, #423).** `mapCells` (`columns.ts`) asks the mappings once for each number and once for each distinct text of a column
(`vis/table/textMappings.ts`, whose patterns run in the linear VM), however many rows have it; a time column has none. The model then has the
resulting `states`, `looks` (whose state or colour is a mapping's) and `texts` (of a string column, by dictionary code), and its coverage the worst of
those states. The result is kept for a model while the mappings and the columns' own thresholds are the same, so a new name sends the worker nothing. In `cellContent` an `auto`
cell shows a mapped state as `colorText` does, and a mapped series colour (`colourIndex`) as a swatch before its text, as a `state` cell does whose state gave way to it; one that is only over a threshold stays plain. `Needs
thresholds` goes when the column's mappings give what its type shows: a state for `state`, any colour for the coloured types. `tableRowTarget` gives the Inspector the row's
worst state (`rowWorst`) and, beside a mapped text, the number.

Read cells with `cellNumber`, `cellText` (raw text, as the filters read it), `cellState`,
`rowWorst` and `fieldOf`. A string result gives no rows. With one ref, `joinBy` is ignored.

## The view (`vis/table/view.ts`)

```ts
tableView(m, {sort, filters, issuesOnly, groupBy}): {order, total, shown, groups, errors}
```

- **Filters** combine with `and`:
  - `contains` ignores case and NFC-normalises both sides.
  - `regex` is matched by [our own matcher](log-page.md), never by the browser's engine, and is at most 256 code points. `.` and `\s` take what they do in the browser. One that the matcher doesn't know (look ahead and behind, `\1`, `\p{…}`), or that is too much work, filters nothing. All of a table's `regex` filters together may cost 10,000,000 steps on the page's own thread (some 100 ms); what needs more goes to the worker, also in a small table, and each may cost 500,000,000 there (some seconds).
  - **A filter that isn't used is told**, also a saved one and one that stops at a refresh: a mark at the column's head with the reason, which opens the filter, and beside the number of rows, since the column may be hidden. While the worker filters, the number of rows says so; only a filter that is in use says "Filtered". `(?i)` at its start ignores case.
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
`MAIN_THREAD_ROWS` (2 000) rows. Above that, or where a `regex` filter is too much work there, it runs in the table's worker. Each
mounted table has one of its own, as a board's table and its full screen are both there, and ends it when it goes:

- The model's typed arrays are copied to the worker once per model. Each later query sends only
  the query. New names or formats over the same rows (`withFormats`) are the same model: they send, sort and
  filter nothing. Rows whose states a value mapping changes are another model, or "Show issues only" would go by the old ones.
- The reply transfers `order`.
- A newer run of the panel, an abort or `disposeTableView` rejects the pending run with an
  `AbortError`. Replies of an older run are dropped.
- The worker keeps the newest two models.
- **Work that nobody waits for is left.** A `regex` filter rests every 2,000,000 steps (some 20 ms), and the worker looks for
  messages then. If another view was asked for, or nobody waits any more (`stop`), the one before ends without a reply.
- **New data don't restart a run** of the same filters: the newest wait for its end, so that a filter which takes longer than a
  refresh comes to an end, too. Meanwhile the rows shown last stay, found by their keys in the new data (`viewFor`).
- **The worker starts through the application worker policy** (T03-026,
  [ADR-0042](../../designs/adr/0042-app-worker-policy.md)). The default environment calls
  `spawnAppWorker('table')` (`src/workers/policy.ts`), which the production CSP's
  `pulsus-app-workers` Trusted Types policy admits ([Trusted Types policies and
  workers](README.md#trusted-types-policies-and-workers-t18-005-t03-026-adr-0026-adr-0042)).
- **No silent fallback.** Above 2 000 rows a worker that cannot start, or that fails, rejects the
  run with "The table worker failed", and the panel shows the error. The next run tries a new
  worker. The view never moves to the main thread above its main-thread limit.

## Auto-vis row 13 (VIZ-065, T22 §4.7.2)

`autoVis` gains row 13 ("many columns") after row 11 and before row 14. It applies when the
caller's `available` set has `table` and either:

- the result is an instant vector of more than 50 series; or
- `refs` (each ref's own result) has two or more results that are all instant vectors.

The row returns `table`. `autoVis` is generic over the set it is given: a caller passing a
`VisKind` set (boards' `SHIPPED_VIS`, Explore's `EXPLORE_VIS`) still gets a `VisKind`. Neither set
has `table` yet, so no stored `auto` panel switches.

## The board spec: the table version (v19)

Board spec v19 adds the kinds `table` and `bargauge` and their `vis.options` (T22 §4.7.8; the keys
and rules are in [the boards API](../server/boards-api.md#tables-table-and-bargauge-v19)). It
follows v16 to v18 (#370, #372, #170), so the number stacks on them. `checkBoardSpec`
(`boards/spec.ts`) and Go `internal/spec` check the same rules from the shared fixtures
(`v19-table.json`, the `table-` rows of `invalid.json`, and `option-keys.json`, whose `kindTypes`
make a table's `sort` an array of `{field, dir}` and whose `cell` lists a column cell's members).
A bar gauge is stored and validated, but stays a pending kind (`PENDING_KINDS`) until #415 draws
it. An older server's `board.vis.kind.invalid` on either kind reads "This server does not support
table panels yet" (`tableUnsupported`).

## The grid (`charts/table/`)

`TablePanel` is the panel's body: a toolbar, then `TableGrid`. Its data inputs are only the model,
the state and the cell renderer, so the GPU text grid (#419) and the 3D column field (#420) can
replace the grid without an API change.

- **Toolbar.** The caption `<shown> of <n> rows`, the issue chip with `Show issues only`,
  `Columns` (every field with a checkbox; Alt+↑/↓ moves one) and the table actions `Copy as TSV`
  and `Export CSV` (`vis/table/tableExport.ts`: the filtered rows and the visible columns, as raw
  values; CSV through `csvCell`).
- **Grid.** `role="grid"`, with `aria-rowcount` counting the header row plus every shown row, and
  `aria-colcount` counting the visible columns. Rows are virtualised (`@tanstack/react-virtual`,
  28 px, or 24 px in compact density, overscan 10). The virtualiser sits in its own memoised body,
  and each row is memoised too, so a scroll renders the body alone and mounts only the rows that
  come into view. Widths, frozen offsets and row positions are set through CSSOM custom properties.
- **Keys** (`gridKeys.ts`, pure). One cell holds the focus.
  - Arrows move it. Home and End go to the row's ends; Ctrl or Cmd with Home or End go to the
    grid's. PageUp and PageDown move a page.
  - Shift+↑ and Shift+↓ select a range of rows. Enter or Space on a row picks it.
  - Enter on a header opens its menu. Alt+Shift+← and → on a header move its column.
  - Ctrl/Cmd+C copies the selected rows, or the focused cell, as TSV.
  - Shift+T shows `This panel is its own table` in the caption for 2 s.
- **Header.** A click on the name cycles the sort through asc, desc and none. Shift+click adds or
  cycles a secondary key (at most 3), and `aria-sort` is on the first key.
  - Where the table is edited (`formatEditor`), the menu starts with Rename…, on a number column Unit… and
    Decimals…, and Values… except on a time ([below](#setting-them-in-the-editor)). A renamed header has its built-in name in its tooltip.
  - The menu has Sort ascending, Sort descending, Clear sort, `Filter…`, Hide, Freeze columns up
    to here (or Unfreeze), and Move left and Move right.
  - A filtered column shows a funnel. A header can also be dragged onto another; the drop line is
    in `focus`.
- **Widths.** The columns fill the panel: each takes at least its own width and shares the room left over
  in proportion to it (`minmax(<w>px, <w>fr)`), except one whose width the user set, which keeps it. When
  they do not all fit, the table scrolls sideways at their own widths, which the frozen offsets use. The
  header is a `surface-2` strip; over numbers and right-aligned columns its name sits at the end.
- **Resize.** A 4 px `role="separator"` with `aria-valuenow` in px. Drag it, or use the arrows
  (±8 px, ±32 px with Shift), both from the width on screen, which it says while focused; Home and End set 48 and 800. A double click fits the header and the
  shown rows, at most 480 px.
- **Filter popover** (`FilterPopover.tsx`). Pick the operator, enter its operands, then Apply or
  Clear. The view's error for the column shows inline. An expression names columns by their ids: while some are
  renamed, a hint gives the id of each.
- **Rows.** A click or Enter picks a row. Shift+click selects a range and Ctrl/Cmd+click toggles a
  row (`onSelectRows`). Rows that match the page selection (a key or a member; a time row whose
  instant is in the interval) get the `selection` background and a 2 px leading `focus` bar. The
  others are not dimmed.
- **Cells** (`vis/table/cells.ts`, `charts/table/cells.tsx`). `cellContent` is a pure description
  that every renderer draws the same way, and this part draws five types:
  - `auto`: numbers right-aligned, in tabular digits and the field unit; times
    `YYYY-MM-DD HH:mm:ss` in the board zone; strings left-aligned.
  - `colorText`: the text in its state colour, with the glyph and a hidden state name.
  - `colorBackground` (T22-025, Table 5-7): the cell filled behind its text, by its threshold
    state. `basic` (the default) is the state colour at 20 % alpha; `gradient` is the threshold
    ramp up to the state, left to right (the state colours from ok in severity order, `--state-ramp`
    from `stateRampClass`), at the same alpha. The value keeps the `text` colour and the glyph its
    state text colour, so the text reads on every fill in both themes; a hidden state name follows.
    With `row: true` every cell of the row without a fill of its own takes this cell's state
    (`rowTint`: the first such column shown). A cell without a state (no thresholds, or no value)
    is not filled. The cell carries `data-tint` (the state) and `data-tint-mode`. Forced colours
    draw no fill. Fills come from the state tokens only, through `StateEncoding`.
  - `state`: the glyph and the state name.
  - `link`: a template with `${__value}`, `${__value.raw}`, `${<field>}`, `${__from}` and
    `${__to}`, each URL-encoded. Only http(s) and relative URLs are kept, and the link opens with
    `rel="noopener noreferrer"`.

  Any other stored type draws as `auto` until #416 and #417 add it.
- **Themes.** Both themes, plus forced colours: system colours, a `Highlight` focus and selection,
  and `CanvasText` glyphs. Motion uses the tokens, so it is cut under reduced motion.

`tableState.ts` holds the interaction state: the sort, the filters, the columns (shown order,
widths, visibility, cells, alignment), the frozen count and `Show issues only`. `tableState`
reads it from the stored options and the model's fields; stored entries for absent fields are kept
but not shown. `writeOptions` writes it back, and leaves out every key at its default and what a board can't
store (`storable`: an id over 256 characters, columns past the 256th).

## Setting them in the editor

A column's name, unit, decimals, value mappings and no-value text can be set in three places. Each stores the same thing: one
override of the column's id in `vis.fields` (`boards/columnFormat.ts`, pure).

- **From the column's header**, in the panel editor's preview and on a board in Edit mode: Rename…, Unit… and
  Decimals… open `ColumnFormatPopover` on the control asked for. Every valid edit is stored and drawn at once;
  Reset takes back what this column has of its own. A text column has a name and a no-value text.
  Values… opens it on the column's [mappings](fields.md#the-mappings-editor) and no-value text, and Reset is then about those two.
- **From the Columns list** of the panel editor: *Name and format…* goes to the column's card in the Overrides
  section, or to a new one of its id that waits for a value (`useColumnFormat`).
- **In the Overrides section**, which speaks of columns on a table and offers the two dates among the units.

`formatCards` keeps to one card for a column, matched by its id. What is set on the column is what shows: a value
that a later card (a pattern, a type) also sets goes to a card after that one. A card with nothing left goes, and
what another visualisation holds of an override stays with it (`moveHeld`). With 32 overrides, or an id over 256
characters, there is no room for a new one: the popover and the Columns list say so, and a value refused for it
stays as it was.

The Columns list has the preview's columns with the names they show, at most 50 that nothing is stored of; before a
result, what the options give.

## The issue chip (`charts/IssueChip.tsx`, `vis/issues.ts`, T22-023)

The chip is shared by every T22 kind. It reads `■ 3 failing · ◉ 1 degraded · ◐ 2 watch`, counting
over every mark before any cap, worst first, with zero counts left out. It is a button that goes to
the first worst mark; on a table, the first row whose worst cell is that state, in view order.

- A table or bar gauge adds `Show issues only`, a session filter for the non-OK rows.
- With no thresholds there is no chip.
- `issueCounts(states)` is the counter. `tableIssues(model)` counts rows by their worst cell.

## The board panel (`pages/board/TablePanelBody.tsx`)

A `table` panel's view is `{kind: 'table'}` (`panelView`). Its body builds the model from each
ref's own run (`usePanelRuns`' `refs`), because a join needs the refs apart. The model is cached
on the results' identities and the options' values.

- **Saving changes.** In Edit mode, a sort, filter, resize, move, hide or freeze writes the panel's
  `vis.options` (`onVis`, the board's `updatePanel`), so Save keeps it. In View mode the change
  lasts for the session only.
- **Selecting rows.** A pick selects the row's keys (a joined row's members) and opens the
  Inspector on its `tableRow` target (`vis/table/rowTarget.ts`, T25-002). The target holds the
  fields with their text, raw value, unit and state, plus the labels; a time row selects its
  interval [t, t + step). A range or a set of rows selects their keys through `select` with source
  `tableRow`.
- **Full screen and the preview** show the table without inspecting.

## The panel editor (`pages/board/TableOptionsField.tsx`)

The editor's options card for a table (T22 §4.7.9) has:

- `Rows` (Series, Time) and `Labels` (Columns, Name).
- `Reducers`, a checkbox per reducer, at least one.
- `Join by`, shown with two or more refs and offering the preview's labels.
- `Frozen columns`.
- `Columns`. Each column has a handle that Alt+↑/↓ moves (the move animates for 120 ms, and not
  under reduced motion), a visibility checkbox, a `Cell` select (Auto, Coloured text, Coloured
  background, State or Link; the background's Fill, State colour or Threshold ramp, and `Colour
  the whole row`, and the link's URL and Label, in an inline disclosure) and `Width`.

A cell type that needs thresholds says `Needs thresholds` inline. Group by and the footer arrive
with #418.

## For the later table issues

- **#415 (bar gauge).** Remove `bargauge` from `PENDING_KINDS`. Its keys (`mode`, `track`, `sort`
  with `worst`) are in the table version already, and it reuses `IssueChip`, `issueCounts` and
  `Show issues only`.
- **#416 (chart cells).** Add to `DRAWN_CELLS` and wrap `renderCell` (the `CellRenderer` prop).
  `cellContent` gains the chart kinds. `spark` and `base` are in the model.
- **#417 (rich cells).** Add `CellContent` kinds and their DOM renderers. The stored `cell` union
  is validated already.
- **#418 (groups, detail, footer, copy, Parquet).** `View.groups` is computed. `groupBy`,
  `footerScope` and a column's `wrap` and `footer` are stored already. `tableExport.ts` holds TSV
  and CSV.
- **#419 (GPU grid).** Take the same `TableModel`, `TableState`, `View` and `gridKeys` (the
  offscreen mirror's keys), draw `cellContent` with M8 and M9, and keep the DOM header.
- **#420 (3D).** Read the numeric columns from `model.num` and the rows in `View.order`.

## Limits

- The main thread sorts and filters at most 2 000 rows (≤ 16 ms, `unit:table-view-perf`).
- A regex is at most 256 code points, and an expression at most 32 terms.
- At most 3 sort keys are used.
- xxh3 runs on `BigInt`: it is for short keys, not bulk data.
- The DOM grid is for up to 10 000 rows (the GPU grid above is #419). `bench:table-dom`
  (`e2e/bench-table-dom.spec.ts`, Chromium, report only) measures 10 000 × 20 on the gallery page
  `?page=table-10k`: the first paint after the model, the longest task while scrolling end to end
  a page per frame, and a sort's time to the new first row.

## Tests

- `client/src/vis/table/model.test.ts` (`unit:table-model`).
- `view.test.ts` (`unit:table-view` and the expression parser).
- `view.perf.test.ts` (`unit:table-view-perf`, the `perf` project: the 2 000-row sort's 16 ms).
- `viewPerf.test.ts` (`unit:table-view-perf`: the main thread and worker split, the transferred `order`, the model sent once, the newer run aborting the older one).
- `client/src/data/xxh3.test.ts` (Go vectors on every length path).
- `client/src/vis/autovis.test.ts` (`unit:autovis-table` row 13).

- #414: `boards/spec.test.ts` and Go `internal/spec` (`unit:board-spec-table`), `boards/options.test.ts`
  (the key tables), `charts/table/gridKeys.test.ts`, `vis/table/tableState.test.ts` and
  `charts/table/TablePanel.test.tsx` (`unit:table-keys`), `vis/issues.test.ts`,
  `charts/IssueChip.test.tsx` and the table cases of `TablePanel.test.tsx` (`unit:issue-chip`),
  `inspector/tableRow.test.ts` (the `tableRow` target), and the e2e spec `e2e/board-table.spec.ts`
  (`e2e:table-panel`, on the `table-cpu` and `table-mem` transcripts).

The fixtures are in `client/src/dev/tableSynth.ts`. The gallery is `/t/<tenant>/dev/tables`
(`?page=table-basic`, `?page=table-cells`, `?page=table-10k`), in dev and stub builds.
`?page=table-cells` shows the `colorBackground` fills; `golden:gallery table-cells`
(`e2e/golden-gallery.spec.ts`) holds it in dark and light, and
`src/charts/table/colorBackground.test.tsx` (`unit:table-color-background`) the cell and row
fills.

## Designs

- [T22](../../designs/technical/T22-value-categorical-and-table-panels.md) §4.7.2 (T22-024),
  §4.7.11, §4.5.
- [05 Visualisation catalogue](../../designs/product/05-visualisation-catalogue.md): VIZ-100,
  VIZ-065 (row 13).
- [T04](../../designs/technical/T04-wire-format-and-data-plane.md) T04-004 (the xxh3 key hash).
- #414: T22 §4.7.3, §4.7.4, §4.7.8, §4.7.9, T22-023, T22-026; VIZ-041 (sort, filter, frozen,
  resize, reorder, hide, virtual scroll), VIZ-042, VIZ-102;
  [T25](../../designs/technical/T25-inspector-and-pivots.md) T25-002 (the `tableRow` target),
  T25-016; [T24](../../designs/technical/T24-geo-schematic-and-widget-panels.md) §5.0 (the version
  order).
