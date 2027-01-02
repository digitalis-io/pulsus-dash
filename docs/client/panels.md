# Categorical panels: reduce, cap, names, meter, table and facts

The bar chart, the pie and the stat grid ([T22](../../designs/technical/T22-value-categorical-and-table-panels.md))
turn each series of a query result into one **mark**: a key, labels, a display name, one reduced
value, a threshold state and a baseline. Everything that is not drawing is a pure, synchronous
function of the client (`client/src/vis/reduce.ts`), so it is tested without a canvas and shared by
every renderer.

**Status (#173 Part 3b).** The transforms, the bar chart's model and fit (`client/src/vis/barchart.ts`),
the Canvas 2D bars ([charts](charts.md#bar-chart-adr-0028)), `CategoryChart`, the coverage meter
and the interactions (Part 3a: the keys and the brush, `barAction`, the tooltip lines, the table
view `PanelTable`, the `tooSmall` notice and the baseline helpers) are in place. Part 3b opens the
bar chart on boards ([bar chart panels](boards.md#bar-chart-panels-173-part-3b)) and on Explore
([`vis=barchart`](explore.md#the-bar-chart-visbarchart-173-part-3b)), and runs the baseline. A pie
panel is stored (board spec v3) but sends no query and shows "This chart type isn't available in
this version yet."

## The panel view (`boards/panelRun.ts`)

A saved bar chart is a **`category` view**: `{kind: 'category', model, baselineFailed, lang}`
(`categoryView(result, {title, rateApplied, panelVis, lang, baseline})`). Its model is
`barchartModel(result, {title, rateApplied, options: panelVis.options, thresholds:
panelVis.thresholds ?? null, base})`, with `base` the baseline result when the run has one, and
`baselineFailed` true when the baseline run failed. The cache key is every model input: the result
and the baseline (object identity, `WeakMap`s), then
`JSON.stringify([title, rateApplied, options ?? null, thresholds ?? null])`; nothing else is read
(no theme, no size). The view's `data-panel-state` is `frame` and its `data-panel-vis` `barchart`.

**Auto-vis by surface.** A board `auto` panel calls `autoVis` with the default set
(`SHIPPED_VIS`), on the stored spec and on the editor's draft, so it never becomes a `category`
view; Explore passes `EXPLORE_VIS` (`SHIPPED_VIS` ∪ {barchart}) and row 11 can fire there
(T22 §4.5).

**The key's `baselineMs`.** The panel run key is
`['data', 'panel', tenant, id, text, vars, kind, stepMs, fromMs, toMs, baselineMs]` (11 elements;
`PANEL_KEY_HEAD` stays 7). `baselineMs` is `OFFSET_MS[baselineOffset(vis.options, ghost)]` for a
bar chart and null otherwise, so a ghost toggle or an offset edit is a new key whose placeholder is
the previous outcome. The outcome's `baseline` is the shifted result, `'failed'`, or absent (no
baseline run).

**The linked cancellation.** With a `baselineMs`, `usePromPanelRun`'s query function makes one
`AbortController` for the run, aborted when the query's signal aborts; the main request and the
shifted one both use its signal. The main request's failure aborts the run (so the baseline stops)
and rejects with its own error; the baseline's failure resolves `'failed'`, never failing the
panel. `Promise.all` therefore settles with the main request's error first, and a baseline that
settles after the run aborted resolves an unread promise. See
[Boards › The baseline run](boards.md#the-baseline-run).

## No data (#888)

A complete answer with nothing to draw is the message `noData` (VIZ-151), drawn by `kit/NoData.tsx`: two
muted lines in the middle of whatever box it stands in. In a low or narrow box the second line goes from
sight and stays for a screen reader. It is no live region, or every refresh would read it out.

| What | Where |
|---|---|
| Is there nothing? | `noDataOf(kind, result)` (`vis/noData.ts`): `series` for none at all; `values` for a line or bars without a finite value, or a histogram with NaN only, in the **visible** result, not the held span |
| Is that the answer? | `isAnswered(run)`: an outcome that is not `partial` and not `moved` |
| `PanelOutcome.partial` | From `Assembled.partial`, which the range store sets on what `peekFilled` fills in, as placeholder and as the data of a load that was let go; a merge has it when a part does |
| `PanelRun.moved` | The outcome was given to another question (`data/answered.ts`): the key's head and the range as written |
| Its own text | `vis.fields.defaults.noValue`, when there are no series; on a stat as large as a value (`large`) |

- **Not answered** is `loading`, so "No data" never stands for a part of an answer or for another range.
  Older data that still stand are drawn as before.
- **A refresh** keeps the last whole answer: a fill with nothing in it doesn't take its place. A log
  stream's refresh is a new pager; `logs/useKeptEmpty.ts` shows the older one after an empty answer until
  the new one has answered the same question.
- **Data come back:** `BeforeDrawContext` (`charts/beforeDraw.ts`) gives the chart the "No data" that stood
  there as its cover until its first draw, in place of "Loading". That draw makes a pager, a meter line or a
  legend, which resize the chart: for `SETTLE_MS` after it such a cover has no text.
- **Single values are an answer.** A merge leaves scalars and strings out (`PanelOutcome.leftOut`): with nothing
  else in it the message is `notSeries`, not "No data". A table joins the queries' own answers; a string there is
  the message `string`.
- **Explore's alert badge** stays: an answer without series still binds the rules of its query.
- A table and a map stay their own views, with `noData`; they and an empty log list draw `NoData`
  themselves. `data-panel-state` is `noData` for all. A table whose filters hide every row keeps its grid.
- An alert's chart (backtest, rule preview) keeps its axes without series (`framePlan`'s `emptyAxes`):
  the rule's lines and lanes stand on them.

The strings are in `i18n/messages.panels.ts`, read by `tp()` (`boards/t.ts`), apart from the first
load's catalogue.

## The pipeline

For one run (and an optional baseline run over the shifted window, T22-012):

1. `categoryRows(result, base, { reducer, categoryBy, sort, thresholds })` merges duplicate
   series, reduces each to a mark, finds the category label, names the marks, sets each state
   with `stateOf` (`vis/thresholds.ts`), matches the baseline by key, and sorts. It returns every
   row before the cap (`CategoryResult`: `rows`, `label`, `duplicates`, `conflicts`, and the
   baseline run's `{ duplicates, conflicts }` or null).
2. `capMarks(rows, cap)` picks the rows to draw; the cap is `barCap(plotExtentCss)` =
   min(200, ⌊extent / 14⌋) for a bar chart (`BAR_CAP` 200, a 14 px band per bar, T22-004).
3. `categoryCoverage(…)` builds the frame's `Coverage`, and `coverageText(coverage)` the meter
   text.
4. `panelRows`, `panelCsv` and `summaryFacts` read **all** rows, not just the drawn ones.

The seam types live in `client/src/data/frames.ts`: `Reducer`, `Mark`, `CategoryMember`,
`CategoryRow` (a `Mark` with `members`, non-null only on an `other (n)` aggregate, which comes
with the pie in T22 I3) and `Coverage`. Every field is `readonly`. `Mark.anomaly` is null until
anomaly scores exist (Epic #9).

## The bar chart's model and fit (#173 Part 2)

`barchartModel(result, { title, rateApplied, options, thresholds })` runs once per result and
options, without a size. It reads `barchartOptions`, takes the unit `/s` after a rate rewrite
(else none), builds the `BarchartSpec` (orientation and value labels from the options; the
panel's thresholds as seam lines with `thresholdLines`, when the panel has thresholds; `ghost` and
`anomaly` off: `CategoryChart` sets them on the spec, with no refit), and calls
`categoryRows(result, base, { reducer, categoryBy, sort, thresholds })`. `base` is the optional
baseline run's result (`barchartModel(…, { …, base })`, Part 3a): each row's `baseline` is the base
run's reduced value for the same key (null when the key is absent; duplicates keep the max), and
the model's `baseline` is the base run's completeness (null without one). The model keeps every
sorted row (`all`), the label, the merge counts, the run's completeness, `options.min`/`max`, and
the input result for `summaryFacts`.

`fitBarchart(model, { width, height }, measure)` fits the model to a cell, `measure` being the
text width in the axis font:

1. `cap = barCap(categoryExtent(spec, width, height))`. `categoryExtent`
   (`engine/canvas2d/layout.ts`) is the plot's category extent exactly as every engine lays it
   out: horizontal, `height − 8 − (thresholds ? 18 : 0) − 26`; vertical,
   `width − (48 + 8 + 4) − 8 − (thresholds ? 18 : 0)` (the 48 px value band, the gap, the tick,
   the right padding and a glyph column).
2. **`tooSmall`** when the cap is below 2 with 2 or more rows, or 0 with one row: the notice text
   is `tooSmallText(all, unit)` (`too small: 5 bars (min 2.32 3, max 2.31 120)`).
3. Otherwise `capMarks(all, cap)`.
4. With `min` or `max` set, `spec.valueRange = resolveBounds(min, max, auto)`, auto being
   [min(0, drawn finite values, thresholds), max(0, …)]; without them the engine's auto axis
   applies.
5. `outside = outsideCount(drawn, valueRange)`, then `categoryCoverage`.
6. **Value-axis fit.** With the shared `barLayout` (below), while the plot is shorter than
   `minPlotPx` (2 × the width of `MMMM`) along the value axis, the fit hides the names
   (`spec.names = 'hidden'`), then the value labels (`valueLabels: false`), then gives
   `tooSmall`. `hidden` records the stage: `none`, `names` or `namesValues`. No frame mounts with
   a plot that short.
7. `rows = panelRows('barchart', all, drawn, unit)` and `facts = summaryFacts(…)`.

Every `tooSmall` draws nothing, so its coverage has `drawn` 0 (the meter reads `showing 0 of 5`,
never `100 %`) and every table row is `no`.

### The layout (`engine/canvas2d/barLayout.ts`)

`barLayout(spec, rows, cssW, cssH, measure)` returns the plot, the visible names (null when
hidden), the value-label rooms and the name band. The fit calls it with an offscreen measure, the
draw with the layer's context, so both agree.

| | Horizontal (default) | Vertical |
|---|---|---|
| Name band | left: the widest `glyph name` + 8, at most ⌊0.4 · width⌋ | below the plot: the widest name + 8, at most ⌊0.4 · height⌋; text at −90° |
| Plot | x = band + 8 + 4 + left room; y = 8 (+ 18 with thresholds); height = the extent; width = the rest − 8 − right room | x = 48 + 8 + 4; width = the extent; y = 8 + top room; height = the rest − bottom room − band |
| Value labels | right room = the widest non-negative label + 4; left room = the widest negative label + 4 (only with a negative value) | top and bottom rooms of one label line (14 px), the bottom one only with a negative value |

Rooms are 0 with value labels off. The names come from `distinctLabels` (`engine/canvas2d/text.ts`):

1. each name is fitted to the room with `fitMiddle` (`head…tail`, the tail at least half of the
   kept characters; one kept character is the head);
2. labels that are still equal get ` (1)`, ` (2)`, … (1-based among them, in row order), the name
   fitted into the room left after the suffix;
3. labels equal after that get ` (i)`, i being the draw index, until all differ.

Names are never thinned. When a name must be shortened in a room narrower than `MMMM`, or a label
does not fit or keeps no character of its name, **every** name is hidden: the band becomes 0 (or a
glyph column of 18 px when rows have states). Full names stay in the rows, the `mark` event and the
tooltip.

### `CategoryChart` and the meter

`CategoryChart` (`client/src/charts/CategoryChart.tsx`) observes its cell and fits the model at
the cell's whole-pixel size (the caller's `sizeMemo` first). It mounts a `ChartFrame` with the
fit's spec and data, or shows the `tooSmall` text in place of the plot. Under the cell, one line of
the control height holds the meter (when something is missing) and, when names or value labels are hidden by the fit or by
the layout, a note: `Names hidden — panel too narrow`, `Values hidden — panel too narrow` or
`Names and values hidden — panel too narrow`. A resize that keeps the cap and the stage keeps the
fit object, so the frame is not given new data; a 0 × 0 cell keeps the last fit.

`CoverageMeter` (`client/src/charts/CoverageMeter.tsx`) shows `coverageText(coverage)`. When the
run or the baseline run is truncated or has warnings, the text is a ghost button (`Coverage:
<text>`) whose popover has a `This query` and/or a `Baseline (shifted window)` section, each that
run's completeness notice (its warnings, and Narrow the time range when truncated). Otherwise the
text is a status line. `onNarrow` is optional (#216 Part 2a): without it a truncated run's notice
has no Narrow (a Board list that is not a search); with it, Narrow acts and then closes the popover.
`timeZone` (default the browser's) sets the zone of a list's `stale (HH:mm:ss)`.

## Auto-vis row 11 (VIZ-065, T22 §4.5)

`autoVis` gains row 11 after rows 5, 6 and 7 and before row 14: a `series` result with 2 to 50
distinct keys is a bar chart when it is instant with at most one sample per series, or a range
result on a panel with an explicit `options.reducer` (`reducer: true`). The row picks `barchart`
only when the caller's `available` set has it; the default, `SHIPPED_VIS` (line, bars, heatmap,
stat), does not, so boards keep their choice (T22 §4.5, owner). Explore passes `EXPLORE_VIS`
(Part 3b), which has it.

## Tables

The table model, its view and auto-vis row 13 are on their own page: [Table panels](tables.md).

## Options and defaults

The panel's `vis.options` (board spec v3, [the boards API](../server/boards-api.md#visoptions-v3))
holds the reducer, `categoryBy`, `sort`, `orientation`, `valueLabels`, `min`, `max` and
`baselineOffset` of a bar chart. `barchartOptions(options)` (`client/src/boards/options.ts`) fills
the defaults: `last`, no baseline, `''` (use the effective label), `valueDesc`, `horizontal`,
value labels on, and no bounds.

## Reduce and merge (T22-003)

`reduceSeries(series, reducer)` reduces over the **finite** samples: `last` and `first` are the
last and first finite samples, `mean`, `min`, `max` and `sum` are as named (`mean` with the
server's compensated arithmetic, `compensatedMean` in `vis/mean.ts`, #549: a Kahan sum ÷ n that
turns to the incremental mean before it would overflow, so `[1e16, 1, -1e16]` is about 0.333 and
a stable top-k by mean keeps the series shown highest; the legend's Mean column uses it too), and `count` is the
number of finite samples. With no finite sample the result is NaN (`count` gives 0). An instant
result is not reduced: its sample is the value.

Series with the same key are one series (T04-004). `mergeDuplicates(series, source)` groups them
by key, in first-seen order, and combines each group with `mergeKey` (`client/src/vis/merge.ts`),
the same merge the histogram uses (T21), so both count the same conflicts:

| Source | Merge | Conflict |
|---|---|---|
| range | the finite samples joined by timestamp, ascending; the max where several share one | each timestamp shared by 2 or more samples |
| instant | each series' latest finite sample; the latest timestamp wins, the max on a tie | only a tie at that latest timestamp |

`duplicates` is the number of series combined away (Σ group size − 1). The baseline run is merged
the same way, so baselines still match by key. A scalar result is one row keyed
`0000000000000000` (`SCALAR_KEY`).

## The category label and names (T22-004, T22-005)

`effectiveLabel(series, categoryBy)` is `categoryBy` when set; otherwise the one label key
(`__name__` included) whose value varies across the rows, counting an absent key as a value. With
fewer than 2 rows, or with no key or several keys varying, there is none.

`markNames(rows, label, aggregates?)` names every row before the cap:

1. The base is the raw value of the label when it is non-empty, otherwise `seriesName(labels)`.
   A raw value that is `other`, ends in ` (<digits>)`, starts with `"` or holds a control
   character is shown as `JSON.stringify(value)` (`"other"`, `"2.31 (1)"`), so it never reads as
   an aggregate or a suffix.
2. Rows that share a base get the shortest set of label keys that sets each apart: the keys on
   which the row differs from another member are searched breadth-first, by size, each size in key
   order (all of them when more than 16 keys differ). The parts are appended with ` · `: a present
   value is quoted as `seriesName` quotes it (`region="eu"`), an absent key is `region absent`.
   For example `2.31 · region="us"`, `2.31 · region="eu"`, `2.30`.
3. Names still equal, counting the `aggregates` (such as `other (4)`), get ` (1)`, ` (2)`, … in
   key order. Aggregates are never suffixed. Keys, filters and the table are unchanged.

`filterPair(mark, label)` is the board filter a click on a bar applies (Part 3): `{ key, value }`,
or `{ reason: 'noLabel' }` / `{ reason: 'missing', label }`, whose `filterBlockText` is
`Can't filter: no category label` or `Can't filter: <label> missing on this series` (T22-007).

## Sort and cap (T22-006)

`valueDesc` and `valueAsc` put NaN last and break ties by name, then key (code-unit order);
`label` sorts by name, then key; `none` keeps the result's order.

`capMarks(sorted, cap)` draws everything that fits. Over the cap it keeps, in this order: the max
finite row and the min finite row (the first in sort order on a tie), then rows in the worst
non-OK state (by `SEVERITY`: failing, degraded, watch) up to max(1, ⌊cap / 10⌋), then further rows
in sort order. The drawn rows keep the sort order. `cap` ≤ 0 draws nothing; a cap below 2 is the
`tooSmall` notice of Part 2, whose text is `tooSmallText(all, unit)`:
`too small: 250 bars (min 1 1, max 250 250, 1 failing)`.

## The coverage meter (VIZ-027)

`categoryCoverage` records the pre-cap `total`, the `drawn` count, what the cap kept (`keptMin`,
`keptMax`, `keptWorst`), the worst state over all rows (`worstState`, null when none is non-OK)
and how many rows in it were not drawn (`omittedWorst`), the values outside a fixed range
(`outside`, from `outsideCount`), the merge counts, and the run's and the baseline run's
`Completeness` as received.

`coverageText(coverage, timeZone?)` joins the parts that apply with ` · `, in this order; with none
it reads `100 %`, and the chart panels (bar chart, pie, stat, gauge, bullet, bar gauge, histogram) show no
meter: it speaks only when something is missing, and the chart takes its line. A map and a list widget
still show `100 %`. Counts are en-GB grouped (`1,000`).

| Part | Text |
|---|---|
| list widgets (`unknown`) | `coverage unknown`, `tags not yet known for k board(s)`, `all k pages loaded · may have changed while loading` |
| the run | `truncated`; `limited (N warning(s))` |
| geomap counts (`geo`, #184; zeros omitted) | `k not placed`, `k ambiguous`, `locations unavailable`, `k outside the map`, `k without a usable value (a missing, b infinite, c out of range)` |
| the baseline run | `baseline truncated`, else `baseline limited (N warning(s))` |
| the cap (drawn < total) | `showing X of N`, then `; kept min, max, K <state>` (only what was kept), then `; J <state> not shown` |
| fixed bounds | `K value(s) outside the fixed range` |
| the merge | `k duplicate series combined`, then `; c conflicts (max kept)` |
| list widgets (`staleAtMs`) | `stale (HH:mm:ss)` in `timeZone` (default the browser's) |
| map area (`area`, T24-098; zeros omitted) | `k outside the map area`, `k without a location`, `map area not applied to k (locations unavailable)` |

A list widget keeps nothing, so its cap part is just `showing X of N`.

## Bounds (ADR-0022)

`resolveBounds(min, max, auto)` maps `options.min`/`max` onto the auto value range: an absent
bound takes the auto value, except that only `min` with min ≥ auto max gives max = min + span, and
only `max` with max ≤ auto min gives min = max − span (span is the auto span, or 1 when that is 0).
With auto [0, 120]: (500, absent) → [500, 620]; (absent, −10) → [−130, −10]. The server has
already refused |v| > 1e15 and min ≥ max.

## Interactions (#173 Part 3a)

### The pick decision (`vis/barAction.ts`)

`barAction(pick, context)` turns an engine `pick` into what a surface does; `context` is
`{ model, surface: 'board' | 'explore', filters, origin, window }`, `origin` the Inspector origin
without its window and `window` the window the rows were reduced over.

| `pick` | Action |
|---|---|
| `keys` `[]` | `clear`: the selection is cleared |
| `gesture: 'brush'` | `brush` with the selection `{ keys, fromMs: null, toMs: null }` |
| a click on a key not in `model.all` | `none` |
| any other click | `click`: the Inspector `mark` target (the row, its members, `model.spec.unit`, the window, the panel and query of `origin`), `selection = selectionOf(target)` (the row's key, or its members' keys for an aggregate), and `filter` |

`filter` is set only on a board with a filter pair `filterPair(row, model.label)` = {k, v}: `{ key:
k, value: null }` (remove) when the board's filters already hold {k, v}, else `{ key: k, value: v }`.
Without a pair, and on Explore, it is null. `barHint(row, { model, surface })` says why a click
does not filter: on Explore `Filters apply on boards`; on a board without a pair `Can't filter: no
category label` or `Can't filter: <label> missing on this series`; else null. The board panel and
Explore apply the action (Part 3b; [Boards](boards.md#the-panel-body),
[Query](explore.md#the-bar-chart-visbarchart-173-part-3b)).

### Tooltip lines

`CategoryChart` gives `ChartFrame` a `markLines(row)` function; `MarkTooltip` shows its lines, each
a `data-line`, after the name, value and state. In order: with the ghost on, `baseline <v>` for a
finite baseline, or in its place `baseline truncated` or `baseline limited (N warnings)` when the
baseline run is incomplete (T22-006); `barHint(row)` when a `context` is given and the hint is not
null; `Values are reduced over <from> – <to>` (hours and minutes in the page zone; a bar chart has
no crosshair, T22-011); and, with anomaly on and no score on the row, `No anomaly scores for this
query`.

### `CategoryChart` props

Besides the model, title, `onNarrow` and `sizeMemo`: `onPick(pick, returnFocus)` (the listbox is
the focus to return to; a table row's name button picks its row as a click), `context` (for the
tooltip's filter hint), `ghost` and `anomaly` (default false; set on the spec), `table` and
`onTable` (default false and absent; the caller keeps the flag), and `baselineFailed`, which adds
the note `Baseline unavailable: the shifted query failed.` to the line under the cell.

- **Shift+T** anywhere in the chart, with no Ctrl, Meta or Alt and not in an input, textarea,
  select or editable element, calls `onTable(!table)` and is prevented. Without `onTable` nothing
  happens and the key is not prevented.
- **The `tooSmall` notice** is a focusable `role="group"` named `<title>: panel too small — press
  Shift+T for the table`, showing the `tooSmall` text, so Shift+T works from it.
- **The table view:** with `table` on, the cell keeps its size and holds `PanelTable` over
  `fit.rows` instead of the frame or the notice; the meter stays. Opening focuses the grid; closing
  focuses the listbox when a frame is mounted, else the notice.

The gallery keeps one table flag per bar chart.

### The table view (`charts/PanelTable.tsx`, T22-013)

`PanelTable({ rows, title, caption?, closeLabel?, emptyText?, selected, onRow?, onClose })` is a
read-only grid over a `TableView` (`vis/reduce.ts`, re-exported here; #216 Part 2a):
`{columns, rows: {key, drawn, cells}[]}`. A bar chart's `PanelRows` is one (each row also has its
`mark`, whose key is the row's `key`); so is a list widget's table
([Board list](widgets.md#the-board-list-view-part-2a)).

- **Bar:** the caption (`caption`, default `<n> rows · <d> drawn`), then the kit buttons `Export
  CSV` and the way back (`closeLabel`, default `Show chart (Shift+T)`; `onClose`).
- **Null rows:** `rows: null` (a list with nothing to show yet) shows `emptyText` as a
  `role="status"` paragraph instead of the grid, and Export is disabled.
- **Grid:** `role="grid"`, named by the title, `aria-rowcount` n + 1, `aria-colcount` the column
  count, one tab stop, a sticky header row of the columns. It has no border or corners of its own
  (the panel is the card, #282 Part 2a); the header row is 12 px medium `text-muted` on `surface-1`
  over a hairline, and a body row's hover is `surface-hover`. The series table (`SeriesTable`) has
  the same header and hover.
- **Rows:** virtualised (`useVirtualizer`, 28 px rows (`--size-table-row`), overscan 10). Each row
  is `role="row"` with the id `<tableId>-r<i>`, `aria-rowindex` i + 2, `data-row-key`,
  `data-drawn` (`yes` or `no`) and `aria-selected` (its key in `selected`); one `gridcell` per
  cell, the cells as `panelRows` wrote them. With `onRow`, the name cell is a button whose click
  calls `onRow(key, 'keyboard' for a keyboard click (detail 0) else 'pointer', button)`.
- **Keys on the grid** (only when the grid itself has focus; a name button keeps its own Enter and
  Space): the active row starts empty; the first arrow, Home or End sets it; ↑/↓, Home/End and
  PageUp/PageDown (⌊viewport / 28⌋ rows) move it, each scrolling it into view; Enter calls
  `onRow(key, 'keyboard', grid)`. `aria-activedescendant` names the active row; the range
  extractor keeps that row mounted at its own position when it is scrolled away. New `rows` clear
  it.
- **Export:** a `text/csv;charset=utf-8` Blob of `panelCsv(rows)` (any `TableView`) through an object URL and a
  detached `<a download="csvFileName(title)">`; the URL is revoked on the next task. An empty table
  reads `0 rows · 0 drawn` and exports the header.

### Baseline helpers (`boards/baseline.ts`, T22-012)

`baselineOffset(options, ghost)` is `options.baselineOffset`, else `1d` with the ghost on, else
null (no baseline run). `OFFSET_MS` holds 1 h, 1 d, 7 d and 28 d in ms; `shiftWindow(w, offset)`
moves both ends of the window back by it. Part 3b runs the shifted query (`usePanelRun`, above).

## Baseline delta (T22-012)

`deltaText(v, b)` is `▲`, `▼` or `=`, a space, `formatValue(|d|)` and ` %`, with
d = (v − b) / |b| × 100 (70 against 35 → `▲ 100 %`). It is null when b is null, 0 or not finite,
or v is not finite.

## Table rows and CSV (T22-013, T24-026)

`panelRows('barchart', all, drawn, unit)` has the columns `name, value, baseline, state, drawn,
shown as`, and one row per real mark of `all`, in order. A drawn key is `yes` with its own name; a
member of a drawn aggregate is `yes` with the aggregate's name; any other row is `no` with an empty
`shown as`. Numbers are `String(v)`, and NaN or null is an empty cell.

`panelCsv(rows)` writes the header and every row, each cell through `csvCell`
(`client/src/data/csv.ts`), with CRLF line endings. `csvCell` prefixes `'` to a cell that starts
with `=`, `+`, `-`, `@`, TAB or CR, unless the whole cell is a number
(`^[+-]?(?:\d+(?:\.\d+)?(?:[eE][+-]?\d+)?|Infinity)$`, no `m` flag) with no line terminator (LF,
CR, U+0085, U+2028, U+2029): `-6.25`, `+1`, `1e5` and `-Infinity` stay as they are, while `-1+2`
becomes `'-1+2` and `-1` followed by LF is guarded. It then quotes per RFC 4180 when the cell holds
`"`, `,`, CR or LF. `csvFileName(title)` replaces every character outside `[A-Za-z0-9_-]` with
`_` and adds `.csv` (`CPU % host` → `CPU___host.csv`; an empty title gives `panel.csv`).

## Summary facts (VIZ-068, T22-014)

`summaryFacts('barchart', title, result, all, unit, baselineCompleteness)` fills `SummaryFacts`
for the screen-reader summary (its text comes with #160):

- **focus**: among the finite marks, the worst state, else the highest value; ties go to the higher
  value, then the lower key;
- `current`: the focus mark's formatted value and name;
- `change`: the largest |Δ| between consecutive finite samples of the focus key in the merged
  result (the first on ties), with `from`, `to` and `atMs` the time of the later sample; null for
  instant and scalar results and with fewer than 2 finite samples;
- `extent`: the min and max of the finite mark values (every pre-cap mark);
- `baselineRatio`: current ÷ the focus mark's baseline, only when both are finite, the baseline is
  not 0 and the baseline run is complete (not truncated, no warnings).

With no finite mark, all four are null.

## Range data: JSON or DSF (#68 Part D2)

Every panel's range query goes through `HttpApi.queryRange`, and its answer is always the same
`RangeResult` (`data/decode.ts`). Only the transport differs.

| The page | Request | Decode |
|---|---|---|
| no range decoder (ST, Canvas 2D, before the first engine boot) | JSON, unchanged | `decodeRange` in TS |
| an MT engine booted | `Accept: application/vnd.pulsus.dash-stream;v=1, application/json;q=0.1` | the body goes unparsed to the engine, decoded on the pool (see [engine](engine.md#range-data-as-dsf-part-d2)) |

With a decoder:

| Answer | Behaviour |
|---|---|
| status ≠ 200 | the envelope's `ApiError` (`api/queryError.ts`), as before |
| 200 JSON (a BFF that does not serve DSF) | the JSON decode |
| 200 DSF, decoded | `rangeFromDecoded`, then the series array is registered against the engine's chunk |
| 200 DSF, an `error/1` row | `errorFromRow` |
| both engine decodes open | the body waits in the decoder's queue and decodes when a slot frees; at the queue's 32 MiB bound it pauses reading until there is room, and is never sent again (#609; see [engine](engine.md#range-data-as-dsf-part-d2), the decode queue) |
| declined: `limit`, `ids`, `gone`, or `busy` (the engine full with no decode of the decoder's own open) | the reader is cancelled, the mark `rum:dsf_declined` `{route, reason}` is left, and the request is sent once more, as JSON |
| `invalid` (a malformed body, T04-010), or a missing or invalid `dash.planned` | `ApiError('internal')`, shown by `errorView`'s generic text ("The query failed: …"), and the mark `rum:wire_invalid` `{route, message}`; no retry |
| abort | the reader is cancelled, the engine's decode aborted, and the promise rejects with the abort |

**`rangeFromDecoded(m, receivedAtMs)`** (`data/dsfRange.ts`) builds the result from the worker's
message:

| `RangeResult` field | From |
|---|---|
| `startMs`, `endMs`, `stepMs` | the head |
| `series[i]` | the head's key and labels; `timestamps` is the one shared `ts` (the same object for every series), `values` is `vs[i]` over the full grid (absent points NaN) |
| `planned` | `decodePlanned(JSON.parse(head.planned), '/planned')`, the JSON path's own validator; only this few-hundred-byte object is parsed on main |
| `completeness` | the final `coverage/1` row: `truncated`; `warnings` (plus the truncation reason when the writer truncated, for example `wire_limit`); `infos`; `queryId` = `upstream_query_ids[0]`; `readCache` from codes 0–3; `readCacheThroughMs` = `read_cache_through`; `dataAgeMs` = receipt time − `data_end`, at least 0 (null without `data_end`) |

**`errorFromRow(row, coverage, planned)`** rebuilds the envelope the BFF gives the same class before
the header and passes it to the JSON path's `queryError`, so both paths expose the same kind,
message, fields, position, action, query id and planned query. The query id comes from the
coverage's `upstream_query_ids[0]`, and `hint.reason` is not carried (no client code reads it). A
`virtual_unsupported` refusal never reaches a stream: the guard raises it before any request.

| `error/1` code | Envelope |
|---|---|
| 0 bad_query | `invalid`, field `/query` (`query.invalid`), `hint.position.offset` from the row |
| 1 too_broad | `too_broad`, `hint.action: 'narrow'` |
| 3 forbidden_scope | `scope_denied` |
| 4 upstream_unavailable | `unavailable` (the row's 502 or 503) |
| 5 timeout | `unavailable`, `hint.action: 'narrow'` |
| 7 rate_limited | `budget_exhausted` |
| 8 internal | `internal` |

The tests are `client/src/data/dsfRange.test.ts` (every D1 route fixture's decoded message,
`engine/fixtures/range-decoded/`, against the JSON body of the same request) and the `query range
dsf` cases of `client/src/api/HttpApi.test.ts`.

## Limits

- At most 200 bars are drawn (`validateFrameData` refuses more as `cap`); the rest are counted in
  the meter and listed in the table.
- A bar needs a 14 px band; below a cap of 2 the chart shows `tooSmall` instead.
- The name search tries at most 2^16 key subsets per row group; past 16 differing keys every
  differing key is used.
- The transforms allocate per run, not per frame.
- The table view formats nothing: its cells are the raw `panelRows` strings.

## Tests

`client/src/vis/reduce.test.ts` (`unit:category-reduce`, `-cap`, `-tiny`, `-label`,
`-duplicates`, `-subset-names`, `-unique-names`, `-bounds`, `-summary-facts`, `-table`,
`unit:coverage-text`), `client/src/vis/merge.test.ts` (the shared merge and the histogram's
equal conflict count), `client/src/data/csv.test.ts` (`csvCell`), and
`client/src/boards/options.test.ts` (`unit:board-options`). Part 2: `client/src/vis/barchart.test.ts`
and `client/src/charts/CategoryChart.test.tsx` (`unit:barchart-plan`, `unit:barchart-fit-stages`),
`client/src/charts/CoverageMeter.test.tsx` (the meter), `client/src/vis/autovis.test.ts` (row 11)
and the boundary tests in `boards/panelRun.test.ts` and `pages/board/PanelEditorKinds.test.tsx`.
Part 3a: `client/src/vis/barAction.test.ts` (`unit:bar-action`),
`client/src/charts/MarkTooltip.test.tsx` (`unit:mark-tooltip`), `client/src/charts/PanelTable.test.tsx`
(`unit:panel-table`, `-active`, `-button`), `client/src/charts/CategoryChart.test.tsx`
(`unit:category-chart-table`, `unit:category-tiny` (table)), `client/src/dev/GalleryPage.test.tsx`
and `client/src/boards/baseline.test.ts` (`unit:baseline-window`).
Part 3b: `client/src/boards/panelRun.test.ts` (`unit:panel-view-category`, the model cache, the
surfaces case of `unit:autovis-table`, the 11-element key), `client/src/boards/boardRun.test.tsx`
(`unit:panel-run-baseline`, `unit:panel-run-cancel`), `client/src/pages/board/BoardPanelsBars.test.tsx`
(the board and full-screen actions, the `unit:category-duplicates` selection),
`BoardPanelsMenu.test.tsx` (the toggles), `PanelEditorKinds.test.tsx` (the editor),
`BoardPage.test.tsx` (a stored `auto` panel stays a line), `pages/explore/ResultCard.test.tsx` and
`PromPage.run.test.tsx` (Explore), and the e2e spec `e2e/panels-categorical.spec.ts`
([Build and CI](../development/build-and-ci.md)).
The builders `byVersion`, `many`, `threeKeys` and the `barchart-dupes` series are in
`client/src/dev/categorySynth.ts`, shared with the gallery and re-exported by
`client/src/test/categoryFixtures.ts`.

## Stat tiles (#282 Part 2a)

A stat panel (Canvas 2D only: stat never routes to the WASM engine, `engine/route.ts`) is drawn by
`drawStat` (`engine/canvas2d/stat.ts`, its sparkline in `sparkline.ts`) under a DOM header and subline
([ADR-0022](../../designs/adr/0022-chart-thresholds-and-stat-sparkline.md), T02 as amended):

```
┌ header: Error ratio  [■ Failing]          ┐  the tag: StateGlyph variant tag, data-stat-chip, data-state
│          85.4            ← the value: bold, centred, statValuePx(height) (36 %, 32 to 80 px)
│   ■ ≥ 0.05 SLO breach    ← the DOM subline, centred under the value line, 12 px in from each side
│ ╱╲__╱╲  shaded         • ← the sparkline: x 0..width, y statHead(height)..height, a lit dot at now
└───────────────────────────────────────────┘
```

- **Header fit.** `PanelTitles` (`pages/board/PanelTitles.tsx`, the board and the editor's
  preview) gives the title the space first. When the title would be cut, the tag shrinks to its
  glyph (`[data-stat-chip][data-compact]`, `StateGlyph` `compact`: the state's name stays for
  screen readers, a grid's problem counts are dropped); the title is cut only when it does not fit
  even then, and only then carries its full text as a `title` tooltip. The row is measured after
  every render and on every resize, and the word comes back once it fits again
  (`unit:panel-title-fit`). The header's tools (View in 3D for a chart with a 3D form, Open in Query, Full screen, the menu) lie over
  the header's end (`.tools` absolutely placed on `surface-1`), shown on hover and focus, so they
  take no width from the title while hidden.
- **Age of the newest value** (#865, T22-003). `PanelAgeNote` (`[data-age-note]`) puts "2 h behind" after the unit when
  `oldNewest` (`boards/newestAge.ts`) finds the newest finite value older than both two steps and 10 minutes
  before the end of the window its answer was asked for (`asOfMs`), so a refresh on its way changes nothing, on a range that ends now, for a kind that shows a `last` value without its time. The exact time is its name and tooltip.
- **Body.** A stat's body has no padding (`.panel[data-panel-vis='stat'] > .body`, board and
  preview), so the chart fills it. `StatStack` is one grid row, the chart cell; the threshold text
  (`[data-stat-threshold]`) is absolutely placed over it under the value line, whose height it derives in
  `cqh` as the engine does (`data-trend` when there is a sparkline; else the value's middle is at 44 % of
  the tile), 12 px from each side, centred, 12 px text on a 20 px line, one line with an ellipsis, `pointer-events: none`. This row is
  reserved: a stat without thresholds shows no text but keeps the head, and a later delta
  (VIZ-095) will take it.
- **The head.** `STAT_HEAD` = 8 (inset) + 40 (the value line, `ceil(32 × 1.25)`) + 20 (the
  subline) + 4 = 72 px; `statHead(h)` grows it with the value. 72 + `size.chart-sparkline` (32) = `SPARK_MIN_H` (104 px), ADR-0022's
  rule: a frame lower than 104 px draws no sparkline. A 3-row stat (116 px, a body of 80 px) has
  none; 4 rows draw it.
- **The sparkline.** When the first series has at least one finite point in the window and the
  frame is at least 104 px tall: the rect `{x: 0, y: statHead, width, height − statHead}`; x spans the whole
  width; the points' max is at `y + chart-line`, the min at `y + 0.75 × height`, equal values at
  the middle of that band. The line joins the finite points across absent ones (ADR-0022 §4), and
  runs on to the nearest finite point past each end of the window, clipped to the rect, so a point
  gliding in on a refresh enters along its segment ([The range morph › The refresh
  follow](range-morph.md#the-refresh-follow)).
- **The area.** Under the line: the line's path from its first to its last point (the points past
  the window's ends included, clipped), closed straight down to the rect's bottom at the last
  point's x and back at the first point's (never to the window's corners), filled with a vertical
  gradient from
  42 % at the rect's top to clear at its bottom; then the line is stroked (1.4 × `chart-line`, round
  joins, brightening towards now) over a faint wide pass when it is not dense, and the newest point gets a
  lit dot. Table cells and forced colours keep the plain line over `opacity.area` (0.28). One point in the window is a dot,
  with no area.
- **The number.** While it counts, drawn with tabular figures (`engine/canvas2d/tabular.ts` `fillTabular`): a 2D
  context has no `font-variant-numeric`, so each digit is drawn centred in a cell as wide as the
  widest digit of its font, and the other characters (sign, separator, unit) at their own width.
  A number that counts on a refresh keeps its width; at rest the digits space naturally.
- **On a refresh** ([The range morph › The refresh follow](range-morph.md#the-refresh-follow)): the
  number counts from the one on screen to the new one, the sparkline glides with the window and its
  value range eases, all over `motion.range-follow` on `easing-out`; the threshold text's colour and
  the tag's colours crossfade over the same token (`Board.module.css`, 0 ms under reduced motion).
  `withAlpha('#RRGGBB', a)` (`engine/canvas2d/palette.ts`) appends the alpha byte, clamped to
  0..1 and rounded.
- **The tag.** Whenever `panelHealth(view)` is not null (a stat with thresholds: ok, watch,
  degraded, failing or unknown), the header shows the tag after the title and the unit. A failing
  stat panel also takes the failing ring and glow ([Boards](boards.md#panel-chrome-and-the-health-status-line-282-part-2a)).
- **Selection.** The T25-006 focus ring is unchanged.

## Pie and donut (#175)

A saved pie (`vis.kind: 'pie'`) is planned by `piePlan` (`vis/pie.ts`, T22 §4.1,
[ADR-0051](../../designs/adr/0051-chart-seam-stat-tiles.md) decision 8): the parts are the bar
chart's rows (`categoryRows` with the pie's `reducer`, `categoryBy` and `sort`, the thresholds and the
legend name), then **the guard** (T22-009) runs on every part, before anything is merged:

| Parts | Plan | Notice under the chart (`data-pie-notice`) |
|---|---|---|
| more than 6 | a bar chart of the same reducer, label and sort | `N parts: shown as bars` (N before any cap) |
| a negative or missing part | a bar chart | `Negative or missing parts: shown as bars` |
| a total of 0 | a bar chart | `All parts are 0: shown as bars` |
| 2–6 parts, each ≥ 0, total > 0 | a pie | — |

A fallback is a `category` view (the bar chart's cap, meter, keys and table apply), with the notice.
`panelRun.ts`'s `pieView` caches the plan per result and by the JSON of the title, unit, options,
thresholds and legend name. A pie runs no baseline (T22 §4.3: compare parts in the table view).

**The fit** (`fitPie`): the pie area is square (`aspect-ratio: 1`), its radius half the smaller
side less 8 px (`pieRadius`), less what its style puts around it (a dial's scale is 12 px). A part whose arc
2πr × share is under 6 px (`pieArcRadius`; in `3d` counted at the ring's side, where the tilt shortens it) joins one
`other (n)` row (key `other:pie`, value the members' sum, its `members` listed), drawn last; one
thin part alone makes `other (1)`, and a non-OK part never merges (T22-023). Every share comes from
`pieShare` (`pieLayout.ts`): each part is divided by the largest before they are summed, and the
share is divided before it is multiplied, so finite parts never overflow (`[1e308, 1e308]` is two
halves). The layout, the merge, the labels, the legend and the table's `percent` all use it. An
aggregate's share is the sum of its members' (`pieRowShare`), never its value's; its value is the
members' sum (`pieSum`), and when that sum is past the largest double it is the largest member,
shown as `≥ ‹value›` in the legend, the listbox, the labels and the tooltip (`pieValueText`; the donut's total likewise, `pieTotalText`), so the frame
stays valid. The coverage counts
every part as drawn (the merged ones inside the aggregate), so nothing is missing.

**What merges goes by the cell, never by the room that is left** (`pieRoom`, #423). A merge changes the legend's rows and names, and so the room for the pie: near
the 6 px a pie that measured its own area came to rest nowhere and changed its size in every frame. `pieRoom` counts with the greatest legend that the stylesheet allows: under the
pie a row of 24 px for each part and one more, up to 60 % of the cell; beside it the whole width that it may have. The pie so has at least the room that was counted, no arc
is under 6 px, and a part beside a narrow legend joins `other (n)` a little earlier than its arc alone would ask. The numbers of `PieChart.module.css` and of `pieRoom` belong together. The area's measured size
is only what the pie and its hit areas are drawn in.

**Colours** (`withDistinct`, T22-004). No two parts of one pie share a colour, by the rule of every chart ([Charts](charts.md#colours-vl-002-vl-006-t01-010-t02-004-t02-005)),
settled over all parts before any merge. A pie draws six parts at most, so the palette always lasts. `seriesColourIndex` reads the index, so the canvas, the legend's swatch, the lit rim,
the Inspector's accent (`barAction` passes it on) and Explore's series table under the pie (`seriesRows`) agree.

**Drawing** (`engine/canvas2d/pie.ts`, `pieLayout.ts`, `pieStyles.ts`, `pieFace.ts`). Parts clockwise from
12 o'clock in draw order: the state colour with thresholds, else the part's colour, the aggregate
`category-other`, in one of four styles (`PieSpec.style`, T22 §4.2):

| `pieStyle` | Look | Hole, share of the radius |
|---|---|---|
| `dial` (default) | a thin bright ring whose light falls inward; from a radius of 44 px a scale of 100 marks around it | 42 % (its light fades before that) |
| `clean` | flat parts, fine gaps, slightly rounded corners | 62 % |
| `raised` | one closed ring on one shadow, an even edge in each part's deep colour, a light round its rim | 58 % |
| `3d` | a solid ring seen from above (62 % as high as wide), one height all round, the inner wall seen through the hole | 54 % |

`donut: false` draws the same without the hole; a dial's light then reaches the centre. Gaps and seams are at
most a third of a tiny part beside them. `litFace` runs a part's colour from light to deep and gives its label at
least 4.5 : 1 in both themes: where the light or shade would take that away, the part keeps one colour
under the label. A dial's labels are in `text` on its light. A selection takes the other parts toward
the panel's ground (35 %), opaque. A canvas shadow takes no transform, so its blur and offset are multiplied
by the DPR. Under forced colours every style is drawn as a flat, level `clean` with seams, and the DOM
layer lies the same (`PieChart` passes `clean` on).

Under the [Patterns on charts](charts.md#patterns-on-charts-opt-in) preference the part's pattern goes
over it in `pattern-ink`, `CATEGORY_PATTERNS[i]` (`backDiagonal`, `horizontal`, `vertical`, `dots`,
`crossHatch`, `checker`) and `grid` for the aggregate, tiled at 6 × 6 px (on a dial over its light). A
part that holds the whole box of its label carries it (semibold), in its middle or, where the ring is too
thin there, further along it:
`percent` (default), `value`, `name` or `none`; under the patterns preference or forced colours it
sits on a `surface-2` chip. A percent on a part is whole, or has one decimal above 90 %; the legend and the
tooltip have the decimals. A donut's labels are always the percent (`labels: none` still hides
them): its hole holds the total and its legend the names and values. A part too thin for its label
has none, the thin aggregate included: the legend names it. A donut's hole has the total in it, its
figures sized to the hole (at most the display size, semibold), and the caption `total` under them when it
has room; `3d` shows its inner wall there instead.

| Option | Values | Default |
|---|---|---|
| `donut` | bool | `true` |
| `pieStyle` | `clean`, `dial`, `raised`, `3d` ([board spec v35](../server/boards-api.md#pie-style-v35)) | `dial` |
| `labels` | `percent`, `value`, `name`, `none` | `percent` |
| `parts` | bool: the values are parts of a whole (auto-vis) | `false` |
| `reducer`, `categoryBy`, `sort` | as the bar chart's | `last`, the effective label, `valueDesc` |

**The DOM layer** (`charts/PieWedges.tsx`). An SVG over the canvas holds one transparent path per
wedge on the drawn shape (`pieOutline.ts` over the same `pieLayout`; in `3d` the tilted top with its part of the
outer wall and of the inner wall seen through the hole, in `raised` the top with its edge); it takes every pointer event over the pie, so the time camera
under it never brushes. Hover lights a wedge and opens the readout card outside the panel. A lit
wedge (under the pointer, its legend entry hovered or focused, or the keyboard's focus wedge;
`data-lit` on the path and the SVG) gets a rim (`data-pie-rim`) 5 px out of the pie (3 px on a dial, 4 px in `3d`) in its own
colour, fading in over `motion.hover` (no motion under reduced motion), and the other wedges
recede under `surface-1` at 45 %; forced colours keep only the `Highlight` outline. The readout: name, value, state, percent, each member's name and value for `other (n)`, the filter
hint and the window the parts are reduced over. The pie's one tab stop is a visually hidden
listbox (`data-pie-list`): ←/↑ and →/↓ move the focus wedge (outlined 2 px `focus`, `Highlight` in
forced colours), Home and End to the ends, Enter or Space picks it, Escape goes to the T25 ladder.

**The legend** (`charts/PieChart.tsx`): beside the pie, the pair centred in the cell (under it
when the cell is under 360 px wide and not wider than 5 : 4), one grid whose columns every entry
shares (subgrid): a 10 px swatch (its colour; with the patterns preference on, the CSS gradients
of the same patterns), the name (with the state glyph when non-OK), the value in `text` and the
percent in `text-muted`, both in tabular figures and right-aligned. Under the pie the legend keeps its rows whole (at most 60 %
of the cell, then it scrolls) and the pie takes the rest. Beside the pie it takes what its names need, at most
half of the cell, and the pie the rest; under 340 px the value
column goes and under 260 px the percent too; under it, the value goes below 220 px (both stay on
the wedges, in the tooltip and in the table view). Where value mappings can give a text of more than 8 characters (`data-long-texts`, by the
[mappings](fields.md#value-mappings-v43) and not by the values of the moment, so that no refresh moves it), the names come first: that text is cut before a name is, the
legend beside the pie may take 60 % of the cell, and it stands under the pie up to a width of 520 px. In a cell at most 200 px tall the rows take the small type but
keep the 24 px target height (`size-target-min`), so a legend of six fits a 144 px tile and a
shorter one scrolls. Under the pie the coverage meter shows only when it is not
`100 %`, as the stat's does (`data-coverage-meter`). Hovering or focusing
an entry lights its wedge, and a lit wedge lights its entry (`data-hot`);
the aggregate reads `Other (a, b, c)` on one line and, while it holds a share, lists its members
as their own buttons under it; a part with no share reads muted (`data-zero`). A pick is the bar chart's `PickEvent`, decided by
`barAction` with the drawn wedges: a wedge or member sets the selection to its key, inspects it and,
on a board, toggles its `f=` pair; `other (n)` selects every member key, opens the Inspector on the
members (the first shown `(in other)`) and filters nothing, with the tooltip `Can't filter: other
(n) — pick a member from the legend or table` (T22-007).

**Table view** (Shift+T, or the panel menu): `PanelTable` over `panelRows('pie', …)`, columns
`name, value, percent, state, drawn, shown as`; every part is a row, a merged one `drawn` `yes`
and `shown as` `other (n)`. `Export CSV` writes the same rows.

**Auto-vis row 11** (T22 §4.5): with `pie` in the caller's set and a whole (`parts: true`, or the
planner's `partition`, [the planner](../server/pulsusdb.md)), 2–6 series whose last finite values
are ≥ 0 with a total above 0 are a pie; else the row stays a bar chart. Explore passes `EXPLORE_VIS`
(the default set, the bar chart and the pie) and the planned `partition`; a board `auto` panel keeps
the default set. Explore's Vis control lists Pie, and draws a guarded pie as bars with the notice.

**The editor** (`PieOptionsField`): Reducer, Category label, Sort, Style (`PieStylePicker`: one radio
group of four small pies with their names, drawn by `drawPreview` with the panel's own drawing code, as a donut or a
full pie as the panel is), Labels (Percent, Value, Name,
None), Donut and Values are parts of a whole, with the hint that more than 6 parts, a negative part
or a total of 0 is drawn as bars.

**Gallery** (`dev/galleryPies.ts`), in the default style: `pie-six` (six large parts, patterns 0…5), `pie-small` (90, 6,
1.5, 1, 1 and 0.5 in a 136 px cell: `other (4)`) and `pie-guard` (nine parts as bars);
each in dark and light, and whole (legend included) in greyscale.

**Engine marks and 3D (D16).** The GPU engine draws pies once #69 adds M5 wedges and M8 text, with
the same `pieLayout`; until then pies draw on Canvas 2D behind the `ChartFrame` seam in every engine
mode. The 3D form is T29-007's **comparison rings**: one M5 wedge prism per (wedge, layer), `now` at
Z = 0 and `−1d`, `−7d` behind, never a tilted disc (#456).
## Stat tiles in a grid, modes and the delta (#174)

A board stat is planned by `statPlan` (`vis/stat.ts`, T22 §4.1,
[ADR-0051](../../designs/adr/0051-chart-seam-stat-tiles.md)) whenever its answer has a series or is a
scalar; an answer with no series is [No data](#no-data-888). `panelRun.ts`'s `statView` caches the plan
per result and baseline result (identity) and per unit, options, thresholds and legend name (JSON),
and puts `stat` on the frame view: every tile, the layout, the notice, the coverage, the table rows
and the summary facts.

| Step | What it does |
|---|---|
| Options | `statOptions` (`boards/options.ts`): `last`, no baseline, `valueDesc`, `auto` orientation, `single`, `value` colour, `auto` text, `sparkline`, `range` |
| Tiles | `statTiles`: duplicates merged (T22-003), one tile per key with its reduced value, its name as the bar chart's (T22-004, the legend name template first), `stateOf`, the baseline run's value by key (null when unmatched) and, for a range answer, its merged series as `spark` |
| Cap | `capTiles`: at most 400, keeping the max, the min and then every problem, the worst states first (T22-006) |
| Layout | more than one tile is a grid, also of a `single` stat; where its text is `value` the spec's becomes `valueAndName` (the saved options are unchanged) |
| Bounds | `min`/`max` resolve over the drawn tiles' sparkline samples (`resolveBounds`, ADR-0022); samples outside count in the meter (`K values outside the fixed range`) |
| Spec | `colourMode`, `textMode` (effective), `graphMode` (`none` for an instant stat), `orientation`, `valueRange` when bounded, `baselineOffset` when the baseline run answered |

**Drawing** (`engine/canvas2d/stat.ts`). One tile draws as the section above, with a non-OK glyph
before the value and the delta and the name (`valueAndName`) on one line at its foot, `▲ 20 % · api`, or
beside the value when the tile is too short. Several tiles sit in
`statLayout` (`engine/canvas2d/statLayout.ts`; [below](#small-stat-panels-423)): ⌈√n⌉ columns where they have room (`horizontal` one row, `vertical` one
column), whole-pixel edges and a 4 px gap. A grid tile is a `surface-2` card with 4 px corners and 8
px padding, everything centred: the name (12 px; names too long are cut where they still differ), the value
at `statValuePx` fitted to the tile (at least 12 px), the delta, and the sparkline in the lower 40 % when at least 16 px is left.
With `textMode` `name` the name takes the value's place at the same fitted size; the size steps down
until the glyph and the name fit, and a name is cut (`fitText`, a prefix and `…`) only when it does
not fit at 12 px. `fitText` (`engine/canvas2d/text.ts`) returns a text that fits whole, so no caller
cuts a short name.

| `colourMode` | Tile | Value | Sparkline |
|---|---|---|---|
| `background` (the default) | filled with its state's colour, or its own without thresholds; a single tile's panel header too (`useStatGround`) | white, dark on watch and degraded | as the value |
| `value` | the plain card | the state's or its own colour, bright on dark and deep on light | as the value |
| `none` | the plain card | `text` | its own colour |

The colours come from `engine/canvas2d/statGround.ts`: `groundOf` for a filled tile, `lightOf` for a plain one,
each at least 4.5:1 (VL-009). A tile's own
colour is its series'; a total (no labels) or a tile on its own takes a calm one (never amber, coral or olive)
from its panel's title, so it is the same on every load.

Every non-OK tile draws its glyph before the value in every mode; forced colours draw no washes. A selection (T25-006) dims the tiles it does not hold to `dimmed` and rings the ones it does.

### Small stat panels (#423)

`statLayout(spec, tiles, w, h)` takes the first step that has room ([ADR-0097](../../designs/adr/0097-a-stat-grid-steps-down-to-a-wall.md)), so a stat with an
answer always draws. The canvas and the buttons over it both call it.

| Step | Room for each tile | What it shows |
|---|---|---|
| Name over value | 43 px high; the value's reserved width, at least 40 px, and 8 px a side | name, value, delta, sparkline |
| Value alone | 18 px high; the reserved width without decimals and 3 px a side, at least 36 px in all | the value, 8 px from the sides where it has the room; beside its name where both fit whole |
| Wall | any | a cell of one size for each series, 8 px off the panel's sides and foot |

- **Name mode** (`textMode` `name`) has one step before the wall: 18 px high, and room for the whole name or five letters and "…", with 8 px a side.
- **Columns.** A step keeps the orientation's or ⌈√n⌉ columns if they have room. Else it takes those with the largest values. A frame under 90 px high is
  one row if the values have room in it, with a problem's glyph where the panel can have states: eight percentages at 500 × 57 px are, and eight durations with thresholds are two rows. `horizontal` and `vertical` go before the names, not before the values.
- **Reserved widths** (`reservedTexts`). No value is asked, so a refresh moves nothing. A unit reserves its usual longest text: "88.8k", "88.8 ms", "88.8 MiB/s", "88.8 req" with
  its prefix, "88.8 %" and, alone in a tile, "100%". The panel's decimals count for the first step. Of value mappings the longest text counts, up to 40 px, as longer ones are cut. The rare longer value is
  written shorter (`shorterValueTexts`): "-1.2k", "1.2k%". What isn't zero never reads as zero: it is "<0.01", then "<1" (">-0.01", ">-1"), unless the panel's own decimals say "0.00". The button has it in full.
- **Problems keep their value.** Where the panel can have states (`StatSpec.states`: thresholds, or a mapping with a state), values alone first look for columns with 13 px more, a glyph's room.
  Otherwise a problem's value is shorter; where even that has no room, as may be in a wished row or column, its glyph stands alone.
- **The wall.** The cells are as large as their smaller side can be, 2 px apart from 10 px on, 1 px from 3 px on, else side by side. A cell has its state's colour or its
  tile's own; in `none` only problems have one, and the others are a neutral grey (`ThemeColours.neutral`). A series without a value is hollow. Forced colours ink the
  problems' cells and leave the others neutral. Hovering, focusing and clicking a cell is as on a tile; its button takes half of the gaps around it.
- **Marks.** From 11 px on a problem has its glyph. From 6 px on it has a mark of the same form: failing a square, degraded a ring, watch a half, unknown a bar. At 4 and 5 px every problem
  has the same dot, and under that only its colour: there the tooltip, the header's tag and counts, and the table view say which problem it is.

**The delta** (`vis/statDelta.ts`, T22-012): `statDelta(v, b, baselineRun)` gives `▲ 20 %`, `▼`
or `= 0 %` (3 significant digits), qualified `(baseline limited)` or `(baseline truncated)` when the
baseline run warned or was cut, with the readout note `baseline limited (1 warning)` or `baseline
truncated`; with no delta it gives the reason: `No delta: no baseline value for this series`, `No
delta: the baseline is 0` or `No delta: no current value`. The table rows carry the unqualified
delta.

**The delta's room** (#828): with a baseline run the spec has `baselineOffset`, with `comparison`
`'out'` or `'failed'` while there is no answer, and the tiles keep the room of a delta whether one is there or
not, so nothing moves when it comes: a single tile the room of a usual delta (`DELTA_ROOM`) beside
its value or before its name (a longer delta still moves them a little), and every tile of a grid the
delta's line. A grid tile too short for the line and a value of at least 12 px gives up the line: it shows its value and no
delta, which its readout has. A gauge's and bullet's delta and tick take no room of their own. The
note of a failed run takes a line under the tiles. A name that doesn't fit after the delta's
room is drawn from its start.

**The tiles' DOM layer** (`charts/StatTiles.tsx`). `ChartFrame` places a button over each tile of a
`stats` frame (`data-stat-tile`, `data-key`, `data-state`, `data-delta`) inside a group named `<title>:
<n> tiles`. The buttons are one tab stop; ←/↑ and →/↓ move in reading order, Home and End to the
ends. A button's name is `<name>: <value>[, <state>][, <delta>]` (one tile is named by the title).
Click, Enter or Space sends the Inspector a `mark` target of kind `stat`, so the selection becomes
the tile's key and the Inspector shows the value, the baseline, the state and the window it was
reduced over. Hover or focus opens the readout card outside the panel (`data-stat-tooltip`): the
name, the value, the state, then the delta and `<baseline> 1 d ago`, or the reason there is none.

**The panel** (`pages/board/PanelFrame.tsx`). The threshold subline stays for one tile; a grid has
none. Under the tiles, one line (`statNotes.tsx`, `data-stat-footer`) holds `Baseline unavailable: the shifted query failed.`
and the coverage meter when it is not `100 %` (`data-stat-notice`, `[data-coverage-meter]`). In a body under 120 px high or 240 px wide there is no such
line: the header has a sign, "Notes on ‹title›" (`data-stat-note`), whose tooltip has the texts and whose popover has the warnings in full. A cut or warned query is left to the header's badge; the editor's preview has none, so there
the sign says it. The
header tag of a grid with thresholds is the worst tile's state (the one-tile tag), followed by the
counts in `text-muted` when any tile is non-OK (`■ 1 failing · ◐ 1 watch`, worst first, zeros left
out; `data-stat-issues`). The baseline
run (`usePanelRun`) runs for a stat with a saved `baselineOffset`, beside the main request under
one controller, as the bar chart's; a stat has no ghost toggle.

**The editor** (`StatOptionsField`): Query type, Reducer, Layout (Single, Grid), Colour (Value,
Background, None), Text (Auto, Value, Value and name, Name; Value only for a single layout, and Grid
drops it), Graph (Sparkline, None; fixed to None for an instant stat), Orientation (Auto,
Horizontal, Vertical), Baseline (None, 1 h, 1 d, 7 d, 28 d), Min and Max. Choosing a default removes
its key.

**Gallery** (`dev/galleryStats.ts`): `stat-grid`, six services' p99 latency in a 3 × 2 grid with
watch and failing thresholds (also in greyscale), and `stat-delta`, one rate against its value a
day before (`▲ 20 %`).

**Engine marks and 3D (D16).** The GPU engine draws `stats` frames once #69 adds M8 text, M1
sparklines, M3 tile fills and M9 glyphs, with the same `statLayout`; until then stats draw on Canvas 2D
behind the `ChartFrame` seam in every engine mode. The 3D form is T29's **stat columns**: an M11 box
per tile on the ⌈√n⌉ floor grid, height = value on the tiles' shared scale, the sparkline as a
history ribbon behind it, and a translucent ghost box at the baseline with the `▲ 20 %` billboard
(#454).

## Legend chips (#282 Part 2a)

A compact legend's item (`LegendCompact`, `[data-legend-item]`) is a chip: 24 px high
(`size.target-min`), padding 0 8 px, an 8 px gap, 4 px corners, 12 px text. It is tinted with its
series colour at `opacity.chip` (0.12) through the [tint pattern](visual-design.md#the-tint-pattern-part-2a):
`data-series="N"` (the colour index + 1) sets `--tint: var(--series-N)`; without a colour index
there is no tint. The name is `text`; the last value is mono `text-muted`. A value beyond a
threshold is `text` with its state glyph (in the state colour, `aria-hidden`) and the hidden state
name, never state-coloured text on the tint. An isolated item (`aria-pressed="true"`) has a 1 px
inset `accent` ring. The list wraps with a 4 × 8 px gap and is at most two rows high
(`min(2 × 24 + 4 px, 40cqh)`), scrolling past that.

## Bar gauge (#415)

A **bar gauge** ([T22](../../designs/technical/T22-value-categorical-and-table-panels.md) §4.7.6,
[ADR-0047](../../designs/adr/0047-chart-seam-bar-gauge.md)) draws one row per reduced series on
one shared scale. It reads the same rows as the bar chart (`categoryRows`: reducer, category label,
names, thresholds) and adds the scale, the modes, the track and 2 000 virtualised rows.

### The model and fit (`vis/bargauge.ts`)

- **`bargaugeModel(r, {title, unit, options, thresholds, legendFormat})`**, once per result and
  options, without a size: `bargaugeOptions` (defaults `last`, `''`, `valueDesc`, `horizontal`,
  auto bounds, `gradient`, the track on), `categoryRows`, and `sort: 'worst'` (`sortWorst`: failing,
  degraded, watch, ok, then unknown; within a state the value descending, NaN last, then name and
  key). The spec carries the scale, the threshold steps (`thresholdLines`) and their `direction`.
- **The scale (T22-028, `bargaugeScale`).** `resolveBounds(min, max, auto)` over every pre-cap row:
  the auto minimum is 0, or the least finite value when it is negative; the auto maximum is
  `niceMax` (`vis/scale.ts`): 100 for `percent`, 1 for `percentunit`, otherwise the smallest 1, 2
  or 5 × 10^k at least 1.1 × the largest finite |value| or step, and 1 for 0. A bound pair with no
  span keeps min and takes max = min + 1.
- **`fitBargauge(model, size, measure)`**: the cap is `gaugeCap` (2 000 rows horizontally; the 24 px
  columns that fit in the width less 2 × 8 px vertically) through `capMarks`, which keeps the max,
  the min and the worst rows (T22-006). While the track is shorter than 24 px the names are hidden,
  then the fit is `tooSmall`; a cell shorter than one row is `tooSmall` too. Every `tooSmall` draws
  nothing and counts no row as drawn.
- **Table view and CSV (T22-030, `bargaugeRows`).** `name, value, min, max, state, drawn`, one row
  per pre-cap row, numbers raw (`String(v)`, NaN empty), `min` and `max` the scale.
- **`lcdStates(spec, trackPx, value)`**: the LCD rule as data, 4 px segments with 2 px gaps; a
  segment is lit when its centre on the scale is at or below the value and then takes the state of
  that centre (`ok` without thresholds); an unlit one is null.

### The layout (`engine/canvas2d/gaugeLayout.ts`)

One layout for the panel's fit and every engine (ADR-0047 §3). Horizontal: the names from 8 px in
a column of at most 40 % of the width (middle-fitted with `distinctLabels`, else hidden); the track;
a glyph slot when any row is not OK; the value right-aligned in the mono face, its column as wide as
the longest value by the mono advance. Rows share the cell's height, 24 px apart at least (20 in compact
density) and 44 at most, the track 54 % of a row thick (4 to 20 px). Rows that overflow scroll inside the frame, with a 4 px
scrollbar gutter. Vertical: columns 24 to 64 px apart from 8 px, the value above, the names below
reading bottom to top in a band of at most 40 % of the height. The LCD helpers (`lcdCount`,
`lcdValue`) and `specThresholds` live here too, so the Canvas 2D draw does not import the panel
code.

### `BarGaugeChart` (`charts/BarGaugeChart.tsx`)

The board body (`pages/board/GaugePanel.tsx`) and the gallery mount it. It measures its cell and
refits as `CategoryChart` does, and mounts one `ChartFrame` with the fit's spec and every drawn
row. Its props: `model`, `title`, `onNarrow`, `sizeMemo`, `onPick` (the board decides with
`barAction`: select, inspect, toggle the filter of the effective label), `context` (the tooltip's
filter hint and window), `table` and `onTable` (Shift+T and the panel menu's table view), and
`density`.

- **Issue strip (T22-023).** With thresholds and any non-OK row before the cap, a strip above the
  cell holds `IssueChip`: `■ 3 failing · ◉ 1 degraded · ◐ 2 watch`, worst first, zeros left out.
  The chip finds the first drawn row of the worst state, calls `setFocusMark(key)` on the frame and
  focuses the mirror listbox, so the row is the keyboard focus, scrolled into view, with its
  tooltip. **Show issues only** keeps the non-OK rows (a session filter on the same scale; the
  counts stay the pre-filter counts).
- **Drawing.** The track is a groove (`grooveFill`: shaded along one edge, faintly lit along the other),
  each step a 2 px tick across it, and the fill is lit across its thickness as every bar is.
- **Under the cell.** The coverage meter when something is missing, and `Names hidden — panel too narrow` when the fit or
  the layout hid the names.
- **Tooltip lines.** The filter hint (`barHint`) and the window the values are reduced over.

`BarContext.model` reads only `all`, `label` and `spec.unit` (`BarModel`), so `barAction` and
`barHint` serve the bar chart and the bar gauge alike. The Inspector's target is the bar chart's
`mark` target; Explore opens the query on Auto (it has no bar gauge).

### The panel view

A saved bar gauge is a **`bargauge` view**: `{kind: 'bargauge', model, lang}`, built by
`bargaugeView` and cached per result and inputs as `categoryView` is. PromQL and a LogQL series
answer both reach it. `data-panel-state` is `frame` and `data-panel-vis` `bargauge`. The panel menu
has the table view; the baseline ghost and the anomaly toggle are the bar chart's only.

### The editor (`BargaugeOptionsField`)

**Mode** (Basic, Gradient, LCD), **Orientation**, **Sort** (with **Worst first**), **Min** and
**Max** (a finite number or empty; the validator's message under the field) and **Track**, each
writing its own option key and removing it when set back to empty.

### Gallery and gates

`/t/demo/dev/bargauge?page=bargauge-lcd` (2 000 hosts in percent, watch 80 and failing 90, worst
first, LCD) and `?page=bargauge-gradient` (twelve hosts on the threshold ramp, and the same hosts
as columns in their series colours). Gates: `unit:bargauge-plan`, `unit:bargauge-canvas`,
`unit:bargauge-chart`, `unit:bargauge-options-field`, `unit:panel-view-category` (the bargauge
view), `e2e:bargauge-panel`, `golden:gallery` and `golden:interim-gallery` `bargauge-lcd` and
`bargauge-gradient` (dark, light, greyscale; Canvas 2D for both until #69's marks), and
`bench:frame-gallery` `bargauge-2000` (report only: a 2 000-row scroll on Canvas 2D).

## Gauge and bullet (#430)

A **gauge** and a **bullet** ([T22](../../designs/technical/T22-value-categorical-and-table-panels.md)
§4.8, [ADR-0057](../../designs/adr/0057-chart-seam-gauge-and-bullet.md)) read the stat's tiles: one
per reduced series, named, sorted, capped at 64 and with the baseline run's values (`tilesOf` in
`vis/stat.ts`). The kinds are stored from board spec v26 (#430) and drawn from #431, on Canvas 2D in
every engine mode until #69 adds an arc mark (M5) with the bar, text and glyph marks; neither is in
`ENGINE_KINDS`.

### The plans (`vis/gauge.ts`)

- **`gaugePlan(r, o)` and `bulletPlan(r, o)`** take the stat plan's inputs (title, resolved unit,
  options, thresholds, legend template, baseline result). They give the spec (the scale, the
  layout, the threshold steps and `direction`, the baseline offset with a baseline run; a gauge's
  `bands`, a bullet's `orientation` and `target`), the bands, the `stats` frame data, each drawn
  tile with its band index and `vs target`, every pre-cap tile, the layout (`grid` with more than
  one tile),
  the coverage (with the tiles outside a fixed range) and the baseline's completeness.
- **Options (`gaugeOptions`, `bulletOptions` in `boards/options.ts`).** As the stat's: `last`, no
  baseline, `valueDesc`, auto bounds, `single`, a `range` query. A gauge adds `bands` (on); a bullet
  `orientation` (`horizontal`) and `target` (none).
- **The scale (`gaugeScale`).** `resolveBounds(min, max, auto)`: the auto minimum is 0, or the least
  finite value or target when it is negative; the auto maximum is `niceMax` over the values, the
  target and the threshold steps. For `percent` it stays 100 (1 for `percentunit`) unless a value or
  the target is above it. 87 % gives 0–100, 3.2 gives 0–5, 87 with a target of 120 gives 0–200.
- **The bands (`gaugeBands`, `bandAt`, `bandAlpha`).** The finite steps inside the scale cut it
  into bands in the state a value there has (above: from the band's lower edge; below: from its
  upper edge), neighbours of one state merged; no thresholds, no bands. Watch 80 and failing 90
  over 0–100 give `[0, 80)` ok, `[80, 90)` watch and `[90, 100]` failing. `bandAt` is the band
  holding a value (the end bands for a value off the scale, −1 for NaN). A gauge draws a state band
  at 26 % with a full-strength edge and the value's band at 100 %; a bullet's ranges are 18 % with the value's at 30 %; OK
  bands are opaque surface tokens.
- **`vsTarget(v, target, thresholds)`** is `▲ 12.5 % vs target`, `▼ …` or `= 0 % vs target`
  from (v − target)/|target| (`deltaText`). Its tone is the tile's state when the miss is on the
  thresholds' bad side (above: over the target; below: under it) and the state is not OK, else
  `secondary` (`text-secondary`). No target, a zero target or no value gives none.

### Drawing (`engine/canvas2d/gauge.ts`, `gaugeTiles.ts`)

- **Layout (`gaugeTileRects`).** Gauges on the stat's ⌈√n⌉ grid (`statGrid`); bullets one per row
  (horizontal) or column (vertical), wrapping into more lanes so each stays at least 24 px thick.
  The DOM tile buttons use the same rectangles.
- **Gauge tile.** `arcGeometry`: the arc's stroke is 10 % of the tile's smaller side (6 to 30 px,
  about a fifth of the radius), with `FOOT_GAP` (4 px) between the arc's ends and the foot;
  below 64 × 64 px, or when the arc's inner radius would be under 16 px (`MIN_INNER`), no arc (the
  frame's quiet bottom-corner chip says `Arc hidden: tile too small`; `arcHidden` takes the spec).
  The track and the value arc have round ends; the track is the text colour at 9 % (`surface-2`
  under forced colours) and carries the threshold bands (`trackBands`): each non-OK band's stretch
  in its state colour at 26 % with a full-strength edge along the outer rim, clipped to its own sector so the
  round ends stay at min and max. Unless colours are forced, the track is a groove, a lit disc with a
  fine rim is the dial's face, and the value arc is a tube in its colour (the state's, or the series'
  without thresholds): deep at min, its own colour from about half way, brighter at the value, where a
  white-hot bead sits in its own bloom. The arc carries a halo in its colour (a shadow blur of 1.5 × the
  stroke, 8 to 20 px) and a radial wash inside it at a fifth of the halo's alpha: 35 % watch, 45 %
  degraded, 60 % failing, and 24 % when OK or without a state, so a problem always outshines the rest
  (VL-004); 60 % of that on a light ground. On an arc of radius 72 px or
  more, eleven ticks inside the track in `chart-axis` and the threshold steps longer in their
  state's text colour. The value sits in the bowl 8 % of the inner radius above the centre, fitted
  to 64 % of the inner diameter (at most 64 px): its figures semibold and the unit (`splitValue`)
  after them at half the size in `text-muted`. A non-OK state is named: a single tile captions it
  over the value (`◐ Watch` in the state's text colour), a grid tile puts the glyph before its name;
  a tile without an arc keeps the glyph before its value. The baseline is a short 2 px `text-muted`
  tick across the track at b (the readout names it), and the delta under the value reads
  `▲ 20.8 % vs 1 d ago` in the small size (the delta alone when that does not fit). The foot holds
  min and max under the ends and, in a grid, the name between them; min and max give way when the
  name needs their room. Grid tiles sit on `surface-2` cards at `radius.md` with a `hairline` ring
  and a 1 px `card-highlight` top light.
- **Bullet tile.** The ranges at full thickness (OK `surface-2`, state bands at 18 %, the value's
  at 30 %, each with a 2 px edge in its full colour), the bar a groove, the measure a third thick through the shared bar fill (with its sheen), the target a
  2 px `text` line two thirds thick, the baseline a dashed tick; the name left (under when
  vertical), the value right (on top) with its glyph and `vs target` under it, its arrow in the
  state's text colour when the miss is on the bad side. A single bullet draws a 5-tick axis.
- **Selection.** The other tiles dim and the selected ones get the focus ring (T25-006).

### The panel (`boards/panelRun.ts`, `pages/board/PanelFrame.tsx`)

A saved gauge or bullet is a `frame` view (`gaugeView`, cached per result, baseline and inputs as
the stat's) whose `stat` member holds the tiles, notice, coverage, rows and facts. It runs the stat's
queries: an instant query with `queryType: 'instant'`, and the baseline run with a
`baselineOffset`. The body is the stat's stack: the frame, the notices and the coverage meter, and
in a grid with thresholds the **issue chip** above the tiles (`IssueChip`, T22-023), which focuses
the first tile of the worst state. **Shift+T** swaps the tiles for `PanelTable` with
`name, value, target, min, max, state, baseline, delta, drawn` (`gaugeRows`) and back.

- **Tiles (`charts/StatTiles.tsx`).** One button per tile from `gaugeTileRects`: its name is the
  tile's name, value, state, `target <v>` and `vs target`, and it carries `data-value`,
  `data-state`, `data-delta` and `data-baseline`. A click, Enter or Space inspects a `mark` target
  of kind `gauge` or `bullet` with `target` and `scale`; Shift+arrows brush from the focused tile
  (`onBrushKeys`, the page selection); Esc clears. The group is described as `Values are reduced
  over <window>`.
- **Inspector.** The mark's facts add **Target** and **Scale**; Explore opens the query on Auto.
- **Editor (`GaugeOptionsField`, `BulletOptionsField`).** Query type, Reducer, Layout, Baseline,
  Min and Max (the preview's scale as the placeholder), then Bands (gauge), or Target (labelled
  with the panel unit, its error inline) and Orientation (bullet). On Auto, the note `Auto shows a
  bullet: the panel has a threshold` (or `a target`) appears under the kind when the preview draws
  one.
- **3D.** Neither kind has a 3D button yet: their 3D forms are #432's.

### Gallery and gates

`/t/demo/dev/gauges?page=gauge`, `gauge-grid`, `bullet`, `bullet-grid` and `gauge-64`
(`dev/galleryGaugeTiles.ts`, instant answers). Gates: `unit:gauge-plan`, `unit:bullet-plan`,
`unit:gauge-canvas`, `unit:gauge-tiles`, `unit:gauge-tiles-dom`, `unit:gauge-options-field`,
`unit:panel-view-gauge`, `unit:inspector-model (gauge and bullet)`, `e2e:board-gauge`,
`golden:gallery` and `golden:interim-gallery` `gauge`, `gauge-grid`, `bullet`, `bullet-grid` (dark,
light, greyscale; Canvas 2D for both until #69's marks), and `bench:frame-gallery` `gauge-64`
(report only: 64 tiles redrawn on Canvas 2D against the 8 ms p95 budget).

### Auto-vis row 7 (T22-031)

`autoVis` takes `thresholds` (the panel has steps) and `target` (it has `options.target`). A
scalar, or an instant result of one series with one sample, is a `bullet` when either is set and
the caller's `available` set has `bullet`, else a `stat`. Gauge is never automatic. A board's
stored `auto` panel passes the default set (`SHIPPED_VIS`, no bullet), so it stays a stat until
`legacyAuto` (#237); the editor's draft preview passes `EDITOR_VIS` (`panelView(…, 'preview')`) and
Explore `EXPLORE_VIS`, both with `bullet`. A board panel runs range queries, which row 7 never
matches, so the preview shows a bullet for an instant or scalar answer.

## Grouped and stacked bars (#434)

A bar chart with `groupBy` (board spec v30, the [options](boards.md#grouped-and-stacked-bar-charts-the-options-434))
splits each category into groups: side by side (`groupMode: 'grouped'`), stacked (`stacked`) or
stacked to 100 % (`percent`). Implements T22-035 to T22-037 (the model of [T22
§4.9](../../designs/technical/T22-value-categorical-and-table-panels.md#49-grouped-and-stacked-bar-charts-167),
VIZ-005, VIZ-037). Without `groupBy` nothing changes: `model.groups` is null and the fit is
today's. Drawing (patterns, legend, keys, filters, Inspector, editor) is E2 (#435), 3D E3 (#436).

**The model** (`barchartModel`, once per result and options, pure, inside `panelRun.ts`'s model
cache). `categoryRows` runs with `exclude: groupBy`, so the effective label (T22-005) is found
without the group label (`version` on `sum by (version, region)`); mark names stay T22-004's. Then
`vis/barGroups.ts`:

1. `groupMarks(rows, by, label)` gives each mark structural keys: the category `['c', id]` of its
   label value (`['s', pairs]`, its sorted label pairs without `by`, when there is no label) and
   the group `['g', id]` of its `by` value, `id` being `['a']` (absent), `['e']` (`''`) or
   `['v', raw]`. Marks sharing a (category, group) slot get `['d', id, [[k, id], …]]` from their
   shortest distinguishing labels (T22-004), plus the series key when another mark in the slot has
   the same labels (a multi-query panel's refs):
   each becomes its own group, and marks are never summed. Names are display only and never keys:
   a literal value `eu · pod="a"` and a generated one stay two groups (`(1)`, `(2)` in key order).
2. `groupOrder(marks, by)`: groups by Σ|v| over their finite marks (descending), then name, then
   key. Names: the raw value (`shownRaw`, quoted when it equals `<label> absent`), `<label>=""`,
   `<label> absent`, or the base and ` · ` with its parts.
3. `capGroups(marks, groups, mode)` (T22-036): grouped mode with more than 7 groups keeps, while
   slots remain, the group of the maximum finite value, then the minimum's, then the groups with a
   mark in the worst non-OK state (by their count, then group order), then the rest in group order.
   Drawn groups keep group order. Stacks draw every group.
4. `categoryPlans(marks, cap, mode, sort, label)`: one plan per category of the drawn groups' marks
   (a category with only omitted marks is dropped). Grouped: the value is the largest-|v| finite
   mark's; stacks: the overflow-safe total. The state is the worst of its marks. Sorted by `sort`
   on the totals (`compareScaled`, NaN last), by name, or in first-seen order.

**Overflow-safe totals** (`Scaled`, as the pie's `pieWhole`): a value is `scale × sum` with `scale`
the largest |part|. `scaledSum`, `compareScaled` (a total order at every magnitude: signs first, an exact
zero apart, then log magnitudes, and the ratio of the smaller scale to the larger only when those
are within 1e-12, so a cancelled 1e308 pile still sorts below a 1e-100 one), `scaledValue` (±`MAX_VALUE` and `atLeast` when it overflows; a total reads `≥`) and
`inUnits`. A pile of two 1e308 parts sorts, caps and lays out without ∞.

**The fit** (`fitBarchart` → `fitGrouped`, per cell size):

| Step | Rule |
|---|---|
| Band, cap | grouped: max(14, 6 × drawn groups) px, stacks 14 px; `cap = barCap(extent, band)`; `tooSmall` as today over the categories |
| Category cap | `capMarks(categories, cap, compareScaled on totals)` (T22-006: max, min, worst, then sort order) |
| Percent fallback | a drawn part negative or not finite → the panel is `stacked`, `percentFallback` (`Negative values: shown as stacked`) |
| Domain ends | fixed `min`/`max` (`resolveBounds`) else min(0, …), max(0, …) over the thresholds and the drawn marks (grouped) or the pile ends Σ⁺ and Σ⁻ (stacked); percent always [0, 1] (shares: no thresholds, no fixed bounds) |
| Value scale | auto: M, the largest of the ends, the drawn marks and the pile ends; fixed bounds: the larger fixed end alone, every mark and pile end clamped to the bounds (unclamped Scaled compares count `outside`) before it is put in units, so a nonzero fixed span never underflows; `{1, 1}` when 0. `domain` is in units of M, so within [−1, 1] |
| Positions | `pos(u) = clamp((u − domain.min) / spanUnits × along, 0, along)`; 0 with no span; never NaN |
| Label stages | names, then value labels, then `tooSmall`, on one axis row per drawn category |

`stackPile(plan, groups, options)` (T22-037), per part in group order: a non-finite part goes to
`noData`; positive values pile up from 0 and negative down from 0. An OK part of group index ≥ 7,
or thinner than 6 px (percent: share × along) unless clipped by the fixed bounds, merges into
`other + (n)` at the top or `other − (n)` at the bottom (key `other+:<category key>`, state null,
its members). A non-OK part never merges and keeps its true extent; any segment under 6 px has a
leader. Percent extents are shares of the finite parts' whole.

**The interim until E2.** Every grouped fit (all three modes) is `notice: 'groupedPending'` (or
`tooSmall`): nothing counts as drawn, so the meter reads `showing 0 of N` and every table row
`no`. `CategoryChart` shows the focusable `[data-grouped-pending]` notice ("Grouped and stacked bars
arrive in a later build; open the table view for the values", label `<title>: grouped bars not
drawn yet`) in place of a `ChartFrame`; Shift+T opens the table of every mark. The fit's `grouped`
(`GroupedFit`: mode, band, domain, value scale, drawn groups, bars or piles per category) and
`planned` (the drawn rows in draw order, their table rows and coverage) are what E2 draws.

**The meter.** `Coverage.categories` (the category cap's counts) and `Coverage.groups` (the group
cap, absent when no group was omitted) replace the mark-level part: `showing 2 of 5 categories;
kept min, max` (if cut), then `groupCoverageText`: `showing 7 of 10 groups; kept max (r9), min (r0),
1 of 1 group with failing`, `kept max and min (us)` for one group, and `; 3 groups with failing not
shown`. `other ±` members count as drawn.

**Limits.** 7 groups drawn (grouped), 200 categories (`BAR_CAP`), 6 px least segment, a 14 px
least band, 6 px per drawn group. `barchartModel` with groups and its fit over 2 000 series:
≤ 16 ms (`vis/barchart.perf.test.ts`, the `perf` project, run after the other test files).

| T22 | Here |
|---|---|
| T22-035 groups and slots | `groupMarks`, `groupOrder`, `categoryPlans`, the band and the category cap |
| T22-036 the group cap | `capGroups`, `groupCoverageText` |
| T22-037 stacks and `other ±` | `stackPile`, the percent fallback |
| T22-006 the meter | `Coverage.categories`, `Coverage.groups`, `coverageText` |

**Tests.** `unit:grouped-plan` (`vis/barchart.test.ts`: groups and order, slot duplicates, absent
vs literal, empty vs absent category, literal = generated, the category cap on totals, range with a
reducer, ungrouped; `vis/barGroups.test.ts`: the scaled cap and order; `vis/barchart.perf.test.ts`:
2 000 series), `unit:group-cap` (`barGroups.test.ts`, and the table and stacked cases in
`barchart.test.ts`), `unit:stack-other` (piles, index ≥ 7, tiny and zero spans, stack-small;
1e308, mixed-sign, fixed bounds, percent and the table in `barchart.test.ts`), `unit:coverage-text`
(`reduce.test.ts`), `unit:grouped-pending` (`charts/CategoryChart.test.tsx`) and
`unit:grouped-pending-board` (`pages/board/PanelFrame.grouped.test.tsx`). Fixtures `GROUPED`,
`GROUPED_PODS`, `GROUPED10`, `grouped10Marks` and `grouped10FailingMarks` are in
`dev/categorySynth.ts`.

## Designs

- [T22](../../designs/technical/T22-value-categorical-and-table-panels.md): T22-003, T22-004
  (names, visible labels), T22-005, T22-006 (cap, drawn cap, `tooSmall`, meter), T22-007 (the
  filter decision), T22-011 (tooltip lines), T22-012 (the baseline window and run), T22-013 (rows,
  CSV and the table view), T22-014 (facts), §4.1, §4.2, §4.3, §4.5 row 11 (by surface), §5.1,
  §5.2, §6.1, §10.3; T22-031 (row 7), T22-032 and T22-033 (the gauge and bullet plans), §4.8;
  T22-035 to T22-037 and §4.9 (grouped and stacked bars, #434).
- [ADR-0029](../../designs/adr/0029-bar-chart-keys-and-brush.md) (the keys and the brush).
- [ADR-0051](../../designs/adr/0051-chart-seam-stat-tiles.md) (the stat tiles' seam, grid and
  modes); T22 §10.4 (I2).
- [ADR-0051](../../designs/adr/0051-chart-seam-stat-tiles.md) decision 8 (the pie's seam, layout
  and validation); T22-009 and §10.5 (I3).
- [T25](../../designs/technical/T25-inspector-and-pivots.md) T25-002 (the `mark` target).
- [ADR-0028](../../designs/adr/0028-chart-seam-bar-chart.md) (the bar chart seam, the extent and
  the layout).
- [ADR-0047](../../designs/adr/0047-chart-seam-bar-gauge.md) (the bar gauge seam, the layout and
  the row scroll); T22-021 to T22-023 and T22-028 to T22-030 (the bar gauge); VIZ-101, VIZ-102.
- [T24](../../designs/technical/T24-geo-schematic-and-widget-panels.md) T24-026 (`csvCell`).
- [05 Visualisation catalogue](../../designs/product/05-visualisation-catalogue.md): VIZ-004,
  VIZ-005, VIZ-027, VIZ-065 (row 11), VIZ-066 (rows and CSV text), VIZ-067, VIZ-068 (facts),
  VIZ-069.
- [ADR-0022](../../designs/adr/0022-chart-thresholds-and-stat-sparkline.md) (the value range; the
  stat sparkline's 104 px rule and its join across absent points).
- [T02](../../designs/technical/T02-vis-engine.md) (the stat row as amended by #282 Part 2a) and
  [08 Visual language](../../designs/product/08-visual-language.md) VL-007, VL-009 (the chips'
  contrast).
- Range data as DSF: [ADR-0034](../../designs/adr/0034-grid-part-joined-into-one-chunk.md),
  [T04](../../designs/technical/T04-wire-format-and-data-plane.md) §5.2, T04-010, T04-012,
  [T03](../../designs/technical/T03-browser-runtime.md) T03-003.

## Stable top-k (#543)

Implements [SRF-079](../../designs/product/04-surfaces.md#srf-079--stable-top-k-over-the-visible-range),
[T27-015](../../designs/technical/T27-time-series-style-axes-and-overlays.md) and the client side of
[T07-032](../../designs/technical/T07-scene-query-planner.md)
([ADR-0070](../../designs/adr/0070-stable-top-k-in-the-bff.md)). A board panel whose PromQL text
holds a `topk` or `bottomk` draws one set of k series over the visible range: the server selects it
([PulsusDB: stable top-k](../server/pulsusdb.md#stable-top-k)) and says so in `planned.rank`.

**What a run sends** (`client/src/boards/rank.ts`). `rankToSend(kind, rankBy, text, options)` is
the statistic a range run sends, or null to run per step (no `rank`, the request as before);
`options` is the panel's `vis.options`:

| Case | `rank` |
|---|---|
| kind `auto`, `line`, `bars`, `heatmap` or `stateTimeline` (`RANKED_KINDS`), `mayRank(text)`, `rankBy` not `step` | `rankBy`, mean when absent |
| kind `barchart`, `pie`, `bullet`, `gauge`, `bargauge` or `stat` (`REDUCING_KINDS`, #549), `mayRank(text)`, `rankBy` not `step` | `rankBy` when set, else `reducerRank(options.reducer)` |
| kind `table` (#549), as above | `rankBy` when set, else `reducerRank(options.reducers[0])` |
| `rankBy: 'step'`, or no top-k in the text | none |
| histogram, geomap; any instant run (`runsInstant`: a panel of the eight `INSTANT_KINDS` with `queryType: 'instant'`, #551; `refRanks` gives its refs no rank and no note) | none |
| an expression ref | none |
| a data ref an expression ref names in the text it runs (its run text, not an unrun draft) | none: it runs per step, as the expansion does, so the expression is computed over the series the panel shows |

A reducing kind that ranks by its reducer (no `rankBy`) also sends `rankFinite: true`
(`rank_finite`, `rankFinite(kind, rankBy)`): the server then skips NaN and ±Inf as the reducer
does, so a series whose last sample is +Inf ranks by its last finite value, the one the panel
shows. The run key's rank is `rankKey(rank, finite)` (`last:finite`). An explicit `rankBy` keeps
the server's own statistics. `reducerRank` maps the panel's reducer to the statistic, so the k items the server keeps are the
k items the panel shows (before #549 every series in the top k at any step survived the reduction,
14 bars for a top 10 over 7 d):

| Reducer | `rank` |
|---|---|
| `last` (the default, also when absent) | `last` |
| `mean` | `mean` |
| `max` | `max` |
| `first`, `min`, `sum`, `count` | `last` |

`mayRank` is permissive: a `topk` or `bottomk` token, in any case, outside strings and `#`
comments, whatever the grouping syntax or nesting; the server decides and declines what it cannot
rank. Alerts and backtests send no `rank`. Explore ranks only the `RANKED_KINDS`: its bar chart,
pie and stat run as written.

**Keys and the store.** `panelRunKey` is `['data', 'panel', tenant, id, text, vars, rank, kind,
step, from, to, baseline]` (`PANEL_KEY_HEAD` 8: the rank is in the head, so a ranked answer is never
the placeholder of a per-step one). A ranked run is not store-eligible
([range store](range-store.md)): one direct request through the page's scheduler, its baseline and
comparison-layer requests with the same `rank`.

**How many series show** (VIZ-153, T07-044). `boards/shown.ts` has the choices and the kinds they are for; `boards/panelTop.ts` cuts a line's or bars' view, `boards/panelMarks.ts` the
rows of the kinds with one value of each series and of a table. The view is planned over all series first and cut then, so colours, axes and names stay, and a renderer is given
the same lists for the same choice. `resolveShown` is the one place that says what a panel offers and what of it shows, for the head and the editor. `standingsOf` (`vis/style.ts`) says of each series which axis, stack and side of zero it is drawn on: what is left out becomes one part for each of those and each sign (`partsOf`), and a range one band for each query, axis and side. Nothing is ranked unless some are left out. `vis/madeUp.ts` makes the series that no source has: `otherOf` (the colour index 8, `OTHER_COLOUR`) and `rangeOf`, whose band is the stack mode `band` of
`LineStyle`. Nobody can inspect those (`isMadeUp`). `usePanelShown` keeps what was chosen in the panel's head over the panel's own `vis.shown`, which `ShownField` writes. The
menu stands at the end of the header (`.headEnd`), and the tools before it; it takes the place of the rank note. The alert window shows all series.

**The saved option** (board spec v28, `query.rankBy` and `queries[i].rankBy`). `mean` (the default,
written as no key), `max`, `p95`, `last` or `step`. The server and `checkBoardSpec` refuse another
value (`board.query.rankBy.invalid`) and a `rankBy` on a LogQL query or an expression ref
(`board.query.rankBy.lang`). The panel editor's **Rank series by** (`pages/board/RankByField.tsx`, a
`Select` under each PromQL query, `Rank series by (B)` on a multi-query panel) shows when the text
may hold a top-k and the kind is one of the `RANKED_KINDS`; hidden, the saved value is kept, so
a reducing panel's `rankBy` (or `step`) is set in the board JSON. Choosing Mean removes the key;
switching the panel to LogQL drops it. Open in Query carries a non-mean `rankBy` as `&rank=`.

**The note** (`pages/board/PanelRankNote.tsx`). Beside the completeness badge in the panel header
and in the editor's preview: one span per ref with an entry, in ref order, joined by ` · `, each
`A: …` when there is more than one (an expression's source always names its ref). The text is
`rankNote(planned.rank)`:

| `planned.rank` | Note |
|---|---|
| applied | `Top 10 by mean over the range`, `Bottom 3 per group by last value` |
| `reason: k` | `Per step: k must be a number from 1 to 1000` |
| `reason: shape` | `Per step: this query shape is ranked at each step` |
| `reason: too_many` | `Too many series to rank over this range (577+); showing per step` |
| an expression's source | `A: Per step: used by expression B` |

It has the header badge's look (`role="note"`, `data-rank-note`), ends in an ellipsis when the
header is narrow, and keeps its full text in its `title` and accessible name.

**Refresh** ([T27-015](../../designs/technical/T27-time-series-style-axes-and-overlays.md)). A
refresh chooses the set again for the new window. When a follow's series keys differ from the keys
drawn (`sameKeys` in `engine/controller/morph.ts`, any order), the line data goes with
`transition: 'crossfade'` (ADR-0039) on the engine path (`engine/controlled.ts`) and on Canvas 2D:
the set drawn before fades out while the camera glides; the same keys glide alone, and reduced
motion cuts. Colours and 3D lanes are keyed by series key, so a series that stays keeps both.

**Tests.** `unit:rank-note` (`boards/rank.test.ts`), `usePanelRun.test.tsx` (rank mean, no store,
step through the store, keys), `usePanelRuns.test.tsx` (expression sources), `PanelFrame.rank.test.tsx`
(every grouping syntax), `PanelRankNote.test.tsx`, `RankByField.test.tsx`, `morph.test.ts` and
`Canvas2DEngine.follow.test.ts` (the crossfade), `e2e:board-stable-topk`; `unit:rank-reducing`
(`boards/rank.test.ts`: each reducing kind and reducer) and `e2e:board-stable-topk-categorical` (a
bar chart and a pie of `topk(3, cat_cpu)` over the `topk-cat-*` transcripts, #549).
