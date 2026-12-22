# Histogram panel

A histogram panel bins the raw values of a query's series. It draws the bins as bars on a linear
or log value axis, optionally grouped by a label, stacked or overlaid, with a CDF or an exact ECDF
on a 0–100 % right axis. It has no time axis: the board window only scopes the query. It
implements [T21](../../designs/technical/T21-time-and-distribution-panels.md) T21-012 to T21-016
(VIZ-090, VIZ-028, VIZ-003, VIZ-005, VIZ-066, VIZ-067, PRF-005) and the seam decision
[ADR-0045](../../designs/adr/0045-histogram-seam.md). The pure transforms (bins, groups, hit
regions, worker) are in [Charts: Histogram transforms](charts.md#histogram-transforms-208-part-1).

## Where the code is

| Path                                                       | What it does                                                                                                                                                      |
| ---------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `src/boards/panelRun.ts` `histogramView`                   | A saved histogram panel's view: its series, options and resolved unit. A scalar answer shows "A histogram bins series values: this query returns a single value." |
| `src/charts/HistogramChart.tsx`                            | The panel body: the run, the frame, the notices, legend, meter, tooltip, table, selection and Inspector                                                           |
| `src/charts/useHistogramRun.ts`                            | One worker run per input change through `runHistogram`; each mounted chart has its own worker slot, so a panel and its full screen never cancel each other        |
| `src/charts/HistogramParts.tsx`                            | The coverage meter (exclusion parts open the per-group popover) and the legend (pattern swatches when stacked, dash swatches when overlaid)                       |
| `src/charts/BinTooltip.tsx`, `src/charts/BinList.tsx`      | The bin tooltip, and the visually hidden bin listbox that is the frame's key target                                                                               |
| `src/engine/canvas2d/histogram.ts`, `histInput.ts`         | The Canvas 2D drawing and input behind the `ChartFrame` seam                                                                                                      |
| `src/vis/transforms/histogramRows.ts`                      | The table and CSV rows                                                                                                                                            |
| `src/vis/transforms/binTarget.ts`                          | The `bin` hover item, the bin's members, the `bin` Inspector target and the member resolver                                                                       |
| `src/inspector/binModel.ts`                                | The Inspector body of a bin                                                                                                                                       |
| `src/pages/board/HistogramOptionsField.tsx`                | The panel editor's histogram options                                                                                                                              |
| `src/dev/HistogramGalleryPage.tsx`, `galleryHistograms.ts` | `/dev/histograms`, the gallery the goldens and `e2e:hist-inspect` run on                                                                                          |

## What is drawn

- **Stack** (the default): each drawn group's segment in the shared bar fill (`barFill.ts`), with its
  pattern when the preference is on, in draw order from the bottom. The stack shades as one bar, and its
  top has 2 px corners on bins at least 6 px wide.
- **Overlay**: each group at a 12 % fill under a 1.5 px step outline in its colour and dash.
- **Groups** (`groupBy`): the 7 largest groups by drawable values, each with its own colour,
  pattern and dash. The rest are merged into `other (n)`, drawn in `category-other` with the `grid`
  pattern. Colour is never the only channel, so the groups stay distinct in greyscale.
- **Axes**: a nice-rounded count axis on the left with value guides. The edge labels come from
  `binLabels`; they are thinned to fit and the last edge is always kept. A label is centred on its
  edge's tick; one that would cross the frame moves in and its tick stays. With a CDF or ECDF, a
  right 0–100 % axis has ticks at 25 %. The panel's CDF is drawn in `text` when stacked; each
  group's curve is drawn in its colour and dash when overlaid.
- **Outliers stand out**: a bar with values is never thinner than 2 px. The bins of an isolated
  tail carry a small caret above their bars, and the tooltip says "Isolated from the main
  distribution". An isolated tail is a run of bins separated from the body by empty bins, holding
  at most 5 % of the values.
- **Selection**: a page selection whose keys match the frame's series dims every bar. The selected
  counts are redrawn at full strength under a 2 px `focus` step outline. The counts are read in
  8 ms steps.
- **Value brush band**: the `selection` token behind the bars.
- **Forced colours**: flat full fills and system colours for the legend swatches. Reduced motion
  changes nothing: the histogram has no motion.

## Using it

| Action                                   | What happens                                                                                                                                                                                                                                                                                  |
| ---------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Hover a bar                              | The tooltip shows the range, the group, the count and share, the group share, the cumulative share (every group's when overlaid, for example "A ≤ 2: 75 %"), and "Values pooled over 12:00 – 13:00" (instant queries: "Values at 13:00"). Other panels draw no time cursor                    |
| Click a bar, or Enter or Space on a bin  | Its series are selected, and the Inspector opens on "Bin 1 – 4" with the count, share, group share, cumulative share, the raw range and how values are counted. A grouped bin lists its series; an `other` bin lists its member groups with their counts. Lists over 8 entries show "+k more" |
| Enter on an empty bin                    | "empty bin" is announced; nothing is selected                                                                                                                                                                                                                                                 |
| Click above or between bars              | Clears the selection                                                                                                                                                                                                                                                                          |
| Drag across bins, or Shift+← / Shift+→   | A value brush over whole bins: the band shows, and the series of those bins in every group are selected                                                                                                                                                                                       |
| ← / →, ↑ / ↓, Home / End                 | Move by bin, by drawn group, to the first or the last bin (the bin listbox has focus)                                                                                                                                                                                                         |
| Esc                                      | Clears the brush band, then the selection, then closes the Inspector                                                                                                                                                                                                                          |
| Shift+T, or Show table in the panel menu | The table: per source group, one row per bin with values (group, shown as, from, to, count, share, group share, cumulative), then its exclusion rows. Export CSV keeps the raw numbers                                                                                                        |

The panel menu says "Time crosshair: not available on a histogram: no time axis". With Baseline
ghost or Anomaly overlay on, it and the tooltip say they are not available either; nothing is
drawn for them.

## Notices and the meter

| Result                      | Plot                                                                                              | Meter                       |
| --------------------------- | ------------------------------------------------------------------------------------------------- | --------------------------- |
| No values                   | "No values in this window"                                                                        | the query parts, or none    |
| Nothing drawable            | "No values shown: 3 ≤ 0 not shown (log) · …", and the legend lists each group "(no values shown)" | the parts, with the popover |
| More than 2 000 000 samples | "N samples exceed the 2 000 000-sample limit: narrow the query or the window"                     | the query parts             |
| A series with an `le` label | "Histogram buckets: choose Heatmap; bucket histograms come with #212"                             | the query parts             |

When nothing is missing there is no meter, and the chart takes its line.

The meter's `≤ 0`, `infinite` and `out of range` parts are buttons. Each opens a popover with one
line per source group, for example "B: 1 ≤ 0, 1 infinite". Members of `other (n)` read
"(in other (n))".

## Configuration

The board spec keys (v21, [Board API](../server/boards-api.md)) are in `vis.options`:

| Key          | Values                                                                     | Default  |
| ------------ | -------------------------------------------------------------------------- | -------- |
| `binMode`    | `auto`, `count`, `width`                                                   | `auto`   |
| `binCount`   | a whole number 1 to 200, only with `count`                                 | 20       |
| `binWidth`   | 0 < w ≤ 1e15; required with `width`; not with another mode or `scale: log` | —        |
| `scale`      | `linear`, `log`                                                            | `linear` |
| `groupBy`    | `''` or a label name                                                       | none     |
| `groupMode`  | `stack`, `overlay`                                                         | `stack`  |
| `cumulative` | `none`, `cdf`, `ecdf`                                                      | `none`   |
| `queryType`  | `range`, `instant` (v29, #551)                                             | `range`  |

`queryType` picks the source (T21-012, T22-020): `range` pools every sample over the window
(`countBasis: 'samples'`, "Values pooled over …"); `instant` sends one instant PromQL query per ref
at the window's end and bins one value per series (`source: 'instant'`, `countBasis: 'series'`,
"Values at …"), a small download for a large estate. On a LogQL query Instant is disabled and a
saved instant runs over the range with a header note
([instant panels](boards.md#instant-bar-charts-pies-bar-gauges-and-histograms-551)).

A histogram has no `thresholds`: the spec refuses them (`board.json.unknownKey`), and changing a
panel to a histogram in the editor drops them.

## Limits and errors

- At most 2 000 000 samples; at most 200 bins × 8 drawn groups.
- **The worker** starts through the application worker policy (`spawnAppWorker('histogram')`,
  T03-026, [ADR-0042](../../designs/adr/0042-app-worker-policy.md)), which the production CSP's
  `pulsus-app-workers` Trusted Types policy admits. A worker that cannot start (its constructor
  throws, or it fires an `error` event) or that fails while running (an `ErrorEvent`, or an error
  reply) shows "The histogram could not be computed: …", and the next run starts a new worker.
  There is no silent fallback to the main thread. The early results (`le` series, the sample cap,
  no series) are still decided on the main thread without a worker.
- The selection read and the bin member scan run in 8 ms steps; a newer one aborts the older.

## Engine port and 3D

The Canvas 2D drawing stands in for the GPU engine, behind the unchanged seam. The engine port
(I-F2, #209) needs these marks:

- instanced rectangles with a per-instance pattern id and alpha, for the bars, the band and the
  selection (M3);
- polylines with dashes, for the step outlines, the CDF and ECDF curves and the focus outline (M1);
- text for the edge labels, the axes and the carets (M8).

The instant histogram's 3D form is design issue #404. The range histogram's 3D form is the
waterfall of distributions (VIZ-081, #203). Both are in
[T21 §4.3](../../designs/technical/T21-time-and-distribution-panels.md#43-3d-forms-engine-only-t21-001).

## Tests

`unit:dist-bins` (`histogramRows.test.ts`), `unit:inspector-model` (`binTarget.test.ts`,
`binModel.test.ts`), `unit:hist-frame` (`Canvas2DEngine.histogram.test.ts`), `unit:hist-panel`
(`HistogramChart.test.tsx`), `unit:hist-worker` (including the refused worker),
`unit:board-spec` H19 (TS and Go), `unit:panel-view-histogram`, `e2e:hist-inspect` and
`e2e:table-csv` (`e2e/hist-inspect.spec.ts`), and the gallery goldens in
`e2e/golden-gallery.spec.ts`.
