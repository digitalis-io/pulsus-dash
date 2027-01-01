# T22 — Value, categorical and table panels

| | |
|---|---|
| **Status** | Review |
| **Version** | 1.49-rc · 2027-01-01 |
| **Milestone** | M-UI1 (stat delta), M-UI2 (bar chart), M-UI5 (pie, stat grid, table, bar gauge, gauge); M-UI1 (bullet) |
| **Related ADRs** | [ADR-0007](../adr/0007-in-house-vis-engine.md), [ADR-0014](../adr/0014-typescript-react-web-client.md), [ADR-0022](../adr/0022-chart-thresholds-and-stat-sparkline.md), [ADR-0023](../adr/0023-chart-event-markers.md), [ADR-0025](../adr/0025-chart-frame-selection.md), [ADR-0028](../adr/0028-chart-seam-bar-chart.md) (the I1 seam, #173 Part 2), [ADR-0029](../adr/0029-bar-chart-keys-and-brush.md) (the bar chart's keys and brush, #173 Part 3a), [ADR-0051](../adr/0051-chart-seam-stat-tiles.md) (the I2 and I3 seam: stat tiles, #174; the pie, #175) |
| **Source draft** | plans/151/plan.md (not tracked) |

## 1. Context & problem

[05](../product/05-visualisation-catalogue.md) §5 lists the bar chart, the pie and donut, and the
stat, but no technical design exists for these kinds. This document covers bar chart, pie and stat
(#151). Grouped and stacked bars follow in #167, gauge and bullet in #165, table and bar gauge in
#155 (§4.7), and the category matrix, 3D columns and Segments in #157 (§4.6). From #155, every metrics
kind renders on the GPU engine and morphs between 2D and 3D (owner decision D16, VIZ-031 as amended;
T22-021 to T22-023; the other kinds of §4.2 in #404).

## 2. Goals / non-goals

**Goals.** The TS panel component reduces, sorts, caps and evaluates thresholds. The engine
draws the resulting `categories` or `stats` frames in data order. Every mark carries its labels, series
key, baseline and anomaly score, and the table view, CSV and summary facts use all marks before the cap.
The 3D forms of the bar chart, pie and stat are #404's (§4.2); the category matrix's 3D columns are
#157's.

**Coordination:**
- New IDs come from VIZ-095–099. This design follows #150, which adds VIZ-086.
- No ADR number is reserved. Each issue that changes the seam writes its own ADR amending ADR-0014 §3/§4 (as 0022 and 0023 did); I1's is [ADR-0028](../adr/0028-chart-seam-bar-chart.md) (#173 Part 2).
- Rows are additive; on a rebase conflict, keep both sides and re-run `check.py --write`.
- §4.6 belongs to #157 and §4.7 to #155; their rules follow T22-014, as do #165's (gauge and bullet).
- **Depends on #164** (Inspector and pivot chips). I1–I3 ship after it.
- `SummaryFacts` is the T21 type from #150; #160 renders its text.

**Non-goals:**
- #157: matrix, 3D columns and Segments (`plans/157/draft-from-151.md`).
- Not covered here: field config, import pipeline (#17), radar, value-mapped text, derived baselines (T13), anomaly scores (Epic #9), and engine `select` for line.

## 3. Satisfies

| Requirement | Satisfied by (§) | Verification (T05 gate) |
|---|---|---|
| [VIZ-003](../product/05-visualisation-catalogue.md#viz-003--universal-interactions-on-every-vis) | T22-007, T22-010, T22-011, §4.3; Inspector and pivots via #164 | `e2e:categorical-interactions`, `e2e:bars-inspect` |
| [VIZ-004](../product/05-visualisation-catalogue.md#viz-004--scale-targets-per-vis) | §7 | `bench:frame-interim-categories` (report only until #68) |
| [VIZ-005](../product/05-visualisation-catalogue.md#viz-005--lod-never-hides-signal-silently), [VIZ-027](../product/05-visualisation-catalogue.md#viz-027--coverage-meter-on-every-viewport) | T22-006 (cap, clipping, query completeness, `100 %`) | `unit:category-cap`, `unit:coverage-text`, `e2e:categorical-coverage` |
| [VIZ-031](../product/05-visualisation-catalogue.md#viz-031--3d-only-when-it-encodes-a-dimension), [VIZ-086](../product/05-visualisation-catalogue.md#viz-086--true-3d-only), [VIZ-057](../product/05-visualisation-catalogue.md#viz-057--field-configuration-parity) | T22-001, T22-002, §6 | `unit:board-spec` |
| [VIZ-037](../product/05-visualisation-catalogue.md#viz-037--bars-are-filters) | T22-007 | `e2e:bars-filter` |
| [VIZ-038](../product/05-visualisation-catalogue.md#viz-038--pie-guard) | T22-009 | `unit:pie-guard`, `e2e:pie-guard` |
| [VIZ-065](../product/05-visualisation-catalogue.md#viz-065--auto-vis-rules) | §4.5 (row 11 fires in Explore only in I1; board `auto` panels keep the pre-bars set until map-sync's `legacyAuto`, #237, [T24-099](T24-geo-schematic-and-widget-panels.md#t24-099--auto-vis-row-8-import), covers rows 8 and 11) | `unit:autovis-table` |
| [VIZ-060](../product/05-visualisation-catalogue.md#viz-060--standard-panel-types-import-11) | §4.5 | `unit:import-options` (in the import issue) |
| [VIZ-066](../product/05-visualisation-catalogue.md#viz-066--table-view-and-csv-for-every-vis) | T22-013 | `e2e:categorical-table-view` |
| [VIZ-067](../product/05-visualisation-catalogue.md#viz-067--colour-is-never-the-only-channel), [VIZ-069](../product/05-visualisation-catalogue.md#viz-069--gallery-is-the-vis-test-corpus) | T22-004, §10 | `unit:category-colour`; `golden:interim-gallery` with greyscale variants |
| [VIZ-068](../product/05-visualisation-catalogue.md#viz-068--screen-reader-summary-per-viewport) | T22-014 (facts; text in #160) | `unit:category-summary-facts` |
| [VIZ-095](../product/05-visualisation-catalogue.md#viz-095--stat-baseline-delta) | T22-012 | `e2e:board-stat-delta` |
| [SRF-030](../product/04-surfaces.md#srf-030--metrics-auto-vis-and-multiple-queries) (board panels: queries A–D and expressions, #204) | §6.6; [T07](T07-scene-query-planner.md) §4.14 v1 | `unit:board-spec-queries`, `unit:expr-expand-line-comment`, `unit:panel-merge`, `itest:planner-expressions`, `e2e:board-two-queries` |
| [VIZ-151](../product/05-visualisation-catalogue.md#viz-151--a-panel-without-data-says-so) (every kind, and Explore, #888) | §4.1 | `e2e:panel-no-data` |
| [VIZ-040](../product/05-visualisation-catalogue.md#viz-040--table-cell-types), [VIZ-100](../product/05-visualisation-catalogue.md#viz-100--tables-from-query-results) | T22-024, T22-025 (#155) | `unit:table-model`, `unit:table-cells`, `golden:gallery` |
| [VIZ-041](../product/05-visualisation-catalogue.md#viz-041--table-interactions), [VIZ-042](../product/05-visualisation-catalogue.md#viz-042--rows-are-selection-sources) | T22-026 (#155) | `unit:table-view`, `unit:table-keys`, `e2e:table-panel`, `itest:export-parquet` |
| [VIZ-043](../product/05-visualisation-catalogue.md#viz-043--gpu-text-grid-above-10k-rows) | T22-027 (#155) | `e2e:table-grid`, `bench:table-grid-1e6` |
| [VIZ-101](../product/05-visualisation-catalogue.md#viz-101--bar-gauge-modes-and-headroom) | T22-028 to T22-030 (#155) | `unit:bargauge-plan`, `e2e:bargauge-panel` |
| [VIZ-090](../product/05-visualisation-catalogue.md#viz-090--histogram-and-cumulative-overlay) (instant on boards, #551) | T22-020, §6.5.2 | `unit:board-spec-instant-kinds`, `unit:instant-kinds`, `unit:instant-ignored`, `unit:query-type-field`, `itest:board-spec-old-binary`, `e2e:board-instant-kinds` |
| [VIZ-102](../product/05-visualisation-catalogue.md#viz-102--problems-stand-out) | T22-023 (#155; every later T22 kind and T21's status history) | `unit:issue-chip`, `e2e:bargauge-panel`, `golden:3d-forms` |
| [VIZ-039](../product/05-visualisation-catalogue.md#viz-039--bullet-preferred-for-value-vs-threshold), [VIZ-065](../product/05-visualisation-catalogue.md#viz-065--auto-vis-rules) (row 7) | T22-031 (#165) | `unit:autovis-table` |
| [VIZ-096](../product/05-visualisation-catalogue.md#viz-096--gauge), [VIZ-097](../product/05-visualisation-catalogue.md#viz-097--bullet-with-target-and-ranges) | T22-032 to T22-034, §4.8 (#165) | `unit:gauge-plan`, `unit:bullet-plan`, `unit:board-spec-gauge`, `e2e:board-gauge` |
| [VIZ-037](../product/05-visualisation-catalogue.md#viz-037--bars-are-filters), [VIZ-005](../product/05-visualisation-catalogue.md#viz-005--lod-never-hides-signal-silently), [VIZ-067](../product/05-visualisation-catalogue.md#viz-067--colour-is-never-the-only-channel) (grouped and stacked bars) | T22-035 to T22-039, §4.9 (#167) | `unit:grouped-plan`, `unit:group-cap`, `unit:stack-other`, `e2e:bars-filter`, `e2e:grouped-table-view`, `golden:greyscale` |
| [VIZ-001](../product/05-visualisation-catalogue.md#viz-001--gpu-rendering-by-one-shared-engine), [VIZ-031](../product/05-visualisation-catalogue.md#viz-031--3d-only-when-it-encodes-a-dimension), [VIZ-086](../product/05-visualisation-catalogue.md#viz-086--true-3d-only) (D16) | T22-021, T22-022, §4.7.7 (#155) | `golden:gallery`, `golden:3d-forms`, `e2e:morph-3d`, `bench:morph-3d` |
| [VL-012](../product/08-visual-language.md#vl-012--numbers-for-humans), [VIZ-057](../product/05-visualisation-catalogue.md#viz-057--field-configuration-parity) (the units subset of Table 5-10) | T22-015, T22-016, T22-017, §6.2 (#290) | `unit:unit-catalogue`, `unit:panel-units`, `unit:unit-picker`, `unit:board-spec-units`, `unit:number-format`, `e2e:board-units` |

New gates are defined in §10. Each issue adds its gates to [T05](T05-testing-and-performance.md) §7.1.

## 4. Design

§4.6 (category matrix, 3D columns and Segments) is reserved for #157; §4.7 is the table and bar
gauge (#155).

### 4.1 Pipeline (panel React component, main thread)
1. Reduce, sort, apply `stateOf` and match baselines → `all`. If the kind is pie, run the T22-009 guard on `all`; on fallback, the kind becomes barchart.
2. Bar chart (amended by #173 Part 2): `barchartModel(result, { title, rateApplied, options, thresholds })` once per result and options, size-free → the spec and `all`.
3. `fitBarchart(model, cellSize, measure)` per measured cell: the cap `barCap(categoryExtent(spec, w, h))` ([ADR-0028](../adr/0028-chart-seam-bar-chart.md): the extent every engine lays out exactly), `capMarks` → the drawn marks, the fixed range, the coverage, the value-axis fit (names hidden, then value labels, then `tooSmall`, so no frame mounts with a plot shorter than `minPlotPx`), `rows: panelRows(all)` and `facts: summaryFacts(all)`. Every `tooSmall` counts no row as drawn. Pie and stat plan the same way when they ship (I2, I3).
4. The baseline request uses the same key plus the offset, under the same AbortSignal.
5. A `pick` runs T22-007.
6. A new run cancels both requests; a late baseline for an old key is dropped.

### 4.2 Per-type sheet
All three accept PromQL instant/range and LogQL metric results; stat also takes a scalar. Canvas 2D now, the engine at I4.

| Kind | Marks (T02 §4.2) | 3D (VIZ-031, VIZ-086) |
|---|---|---|
| barchart | M3, M8, M1 thresholds | Comparison layers, [T29](T29-3d-forms-of-the-metrics-kinds.md) §4.2 (grouped: §4.9.1; #157's matrix keeps its own) |
| pie / donut | M5 wedges, M8 | Comparison rings, never tilted ([T29](T29-3d-forms-of-the-metrics-kinds.md) T29-007; VIZ-031, VIZ-038) |
| stat tiles | M8, M1 sparkline, M3 fill | Stat columns and history ribbons, [T29](T29-3d-forms-of-the-metrics-kinds.md) §4.2 |

- **Value mark:** state colour with thresholds, else the series colour (T22-004).
- **Stat tile** (owner decision 2026-12-22): everything is centred. The value is 36 % of the tile's height, 32 to
  80 px, and never wider than the tile, its unit at 55 % of that size; it sits over the sparkline, or with
  no trend at 44 % of the height; the delta and the name share a line at the foot, or sit beside the value
  in a short tile. The sparkline brightens towards now over a rich area (75 % at its top) and ends
  in a lit dot. **Colour** (owner decision 2026-12-25, `statGround.ts`): a tile is a plain card, and its
  figures, glyph and trend shine in one hue, its state's with thresholds, else its own: bright on a dark
  card, deep on a light one, at least 4.5:1 (VL-009). A tile on its own, or one whose series has no labels,
  takes a calm series colour (never amber, coral or olive, which would read as a warning) from its panel's
  title, the same on every load. `none` leaves the figures in `text`.
- **Stat `background`:** the whole tile is filled with its state's colour, or its own without thresholds,
  on a board the panel's header too: solid at the head, a neighbouring hue at the foot and a soft light
  in the far corner. A ground is just deep enough for white text (the light theme's `text-on-tint`, in both
  themes); watch and degraded stay bright under dark text (the dark theme's), because yellow and orange go
  brown under white. They are the only bright grounds and failing the only red one, so problems stand out
  (T22-023). The value, the glyph, the small text, the trend and the header's title and tag are all in that
  text colour, at least 4.5:1 on the ground's head and foot. A series without a name writes none (no `{}`).
- **Pie and donut finish** (amended 2026-12-27, owner decision): the panel's `pieStyle` (§6.5.3) is one
  of four looks, for a donut and, without the hole, for a full pie. Edges are crisp, no part is pulled out
  and every colour is the part's own, lighter where the light comes from and deeper away from it.
  - `dial` (the default): a bright ring, 6.5 % of the radius and at least 3 px, whose light falls inward over
    the panel (at most 46 % of the colour on a dark ground, 32 % on a light one), and from a radius of 44 px
    a scale of 100 fine marks around it. A full pie's light reaches the centre.
  - `clean`: flat parts with fine gaps (up to 3 px) and slightly rounded corners, hole 62 %.
  - `raised`: one closed ring on one soft shadow, with one even edge (up to 6 px) in each part's deep
    colour, a light that runs round the whole rim, and fine seams across the top only; hole 58 %.
  - `3d`: a solid ring seen from above (T22-001), one even height of 24 % of the radius, lit from the
    upper left, its inner wall seen through the hole, seams on the top only; hole 54 %.

  A gap or seam is at most a third of a tiny part beside it, and one part alone has none. A shadow is
  never cut by the cell's edge. A label sits straight on its part with at least 4.5 : 1 (where the light
  or the shade would take that away, the part keeps one colour under the label), and on a chip only under
  the "Patterns on charts" preference or forced colours; its box lies inside
  its part, and a part without the room has none. A percent on a part is whole (one decimal above 90 %); the
  legend has the decimals. Forced colours draw every style as flat, level parts with seams.
  A donut's labels are
  the percent whatever `labels` names (but `none`): its hole holds the total and its legend the
  names and values. A part with no share reads muted in the legend. A donut's hole holds the total in figures sized to the
  hole (at most the display size) with the caption `total` under them when there is room; in `3d` the hole
  shows the inner wall instead, and the total is the legend's values. The
  legend is one grid (swatch, name, the value in `text`, the percent in `text-muted`, both in
  tabular figures, right-aligned) and is never clipped
  while it fits the cell: a narrow, tall cell puts it under the pie with its rows whole (the pie
  takes the rest); beside the pie a narrow cell drops the value column (under 340 px) and then the
  percent (under 260 px), under it the value below 220 px (they stay on the wedges, in the tooltip
  and in the table view); a short cell (200 px or less) packs the rows to 18 px. A lit wedge
  (under the pointer, its legend entry hovered or focused, or the keyboard's focus wedge) stands
  its rim out of the pie (5 px; 3 px on a dial, inside its scale; 4 px in `3d`, along the wall's foot) in its own colour while the other wedges recede under the panel's
  ground at 45 %, and its legend entry is lit; the rim fades in over `motion.hover`, not at all
  under reduced motion, and forced colours keep the `Highlight` outline only. A pie shows its
  coverage meter only when it discloses something (a whole of every part shows no `100 %`).
  What joins `other (n)` MUST depend on the cell and the parts alone, with the legend counted at its greatest size, and never on
  the room that the drawn legend leaves: the two would feed each other, and the pie change its size in every frame.

### 4.3 Universal interactions (VIZ-003), table view (VIZ-066) and summary (VIZ-068)
Quoted n/a lines are tooltip text.

| Kind | Time crosshair | Brush | Baseline ghost | `Shift+T` / CSV columns |
|---|---|---|---|---|
| barchart | n/a "Values are reduced over <window>" | bars spanned | hollow dashed bar at b | name, value, baseline, state, drawn, shown as |
| pie | n/a (as above) | n/a "A pie has no axis to brush" | n/a "Compare parts in the table view" | name, value, percent, state, drawn, shown as |
| stat | sparkline value at the crosshair instant | grid: tiles in the rectangle; single: n/a "One value: nothing to brush" | delta (T22-012) | name, value, baseline, delta, state, drawn, shown as |

- **Inspector and pivot chips ([T25](T25-inspector-and-pivots.md), #164):** Click or Enter sends `{type:'mark', target}` (target = `InspectTarget`) to the T25 host's `inspect`. T25 owns the host, the chips and the shared payload, and `InspectTarget` travels unchanged under `type:'mark'` (T25-002). Aggregate members are listed per T25-011. Acceptance once T25 I1 lands (`e2e:bars-inspect`; tiles in I2, wedges in I3):
  - the Inspector shows the labels, the value with its unit, the state and the baseline;
  - each label pair is a chip that opens Explore with `{k="v"}` added. This label chip is T25's Label filter chip (`f=<k>=<v>` added; T25 I3, #193, which makes Explore apply `f=`), so `e2e:bars-inspect` asserts it enabled with `f=version=2.31`.
- **Anomaly toggle:** a VL-004 glow on marks with `anomaly` > 0. Without scores, the tooltip reads `No anomaly scores for this query`.
- **Bar tooltip lines** (amended by #173 Part 3a): after the name, value and state, in order: with the ghost on, `baseline <v>`, or in its place `baseline truncated` or `baseline limited (N warnings)` when the baseline run is incomplete (T22-006); on a board without a filter pair the T22-007 reason, on Explore `Filters apply on boards`; the crosshair n/a line `Values are reduced over <from> – <to>` (T22-011); with anomaly on and no score, `No anomaly scores for this query`.

### 4.4 Design rules

#### T22-001 — True 3D or honest 2D
**MUST** — (VIZ-086.) A 3D form MUST be a real scene: depth geometry, a perspective camera with orbit, pan and dolly, depth-tested occlusion, and VL-023 light. A 2D kind MUST NOT fake depth: no extrusion, tilt, perspective or isometric skin, and nothing that changes a length, an angle or an area. Its marks are lit in their own colour (owner decision 2026-12-22, [VL-004](../product/08-visual-language.md#vl-004--a-problems-glow-outshines-the-rest)); the look belongs to the theme and is never an option (T22-002). A **bar** ramps its own colour's alpha along the value axis (full at the value end, at least 70 % at the base), with a 1 px lighter edge at the value end, corners of at most 3 px there, and, from 6 px across, a light across it: bright along one side, deep along the other. A **track** (a bar gauge's, a bullet's, a gauge's) is a **groove**, the inverse of the bar in it: shaded along its upper or left edge, clear in the middle, faintly lit along the other, the shade much weaker on a light ground. A pie's or donut's parts are lit by their style (§4.2, amended by owner decision 2026-12-27). **One exception:** the pie's style `3d` is a drawing tilted by a fixed angle, without a camera (owner decision 2026-12-27). It is allowed only as a style a person chooses, never as the default, in auto-vis or in place of another kind; a tilted ring's angles and areas mislead, so each part's percent MUST be written on it or in the legend; and the DOM hit areas and the focus ring MUST follow the drawn shape, walls included. Every other style is level, so its angles and areas stay true. A gauge's value arc is a tube in the same light: a lit crown with both edges turning away, deeper than its colour at min, its own colour from about half way and brighter at the value, opaque throughout. Forced colours draw every mark plain

#### T22-002 — No depth options on 2D kinds
**MUST** — A 3D form MUST be its own kind, or (amended by #155) the 3D view of its kind under T22-022, which is view state and never an option. No T22 kind's options MAY include `perspective`, `projection`, `depth`, `tilt`, `shadow` or `3d`; each is `board.json.unknownKey`

#### T22-003 — One reduction path
**MUST** — `reduceSeries` MUST reduce over finite samples: `last`/`first` is the last/first finite sample, `mean`, `min`, `max` and `sum` are computed as named, and `count` is the number of finite samples. With no finite samples the result is NaN (`count` gives 0). An instant sample is returned as is. **Duplicate label sets:** series with the same label set have the same key (T04-004), so they are one series. Before reducing, they MUST be combined into one: their finite samples are merged into one strictly increasing series, so no timestamp ever has two samples. Where several duplicates have a finite sample at the same timestamp, the merged value is the largest (deterministic, and the worst for an above-threshold reading). For a range result, each timestamp shared by two or more series counts as one conflict. For an instant result, each series contributes its latest finite sample and the latest timestamp wins, so only a tie at that latest timestamp counts as a conflict (amended by #173 Part 1: the shared `mergeKey` of `client/src/vis/merge.ts`, T21 parity). The reducer, `summaryFacts` and the baseline all read this merged series. The combined series keeps the shared key. Coverage discloses the number of series combined (`duplicates`) and the number of conflicting timestamps (`conflicts`). The baseline run's duplicates are combined the same way, so baselines still match by key

A panel that shows its last value as the current one says when that is clearly out of date (#865): the stat, gauge, bullet, bar gauge, bar chart, pie, geomap and table with `last`, and the
state timeline. The header has "2 h behind" (the end of the range), in the unit subtitle's look, with the exact time in its name and tooltip; at full screen it stands beside Close. Only over a range that ends now, when the newest finite value of all
its series is older than both two steps and 10 minutes before the end of the window that answer was asked for, so a refresh on its way changes nothing: the database leaves the newest part out of long answers, about 5 minutes at 24 h, 10 to 20 minutes at 7 d and 2 to 3 h at 30 d. No query is added for it.

#### T22-004 — Colour and identity
**MUST** — State MUST come from `stateOf` (`vis/thresholds.ts`, T02-018). With thresholds, colour and glyph come from `StateEncoding` (T02-003, VIZ-067). Without thresholds, **every** mark MUST use its own series colour, `series-{1 + seriesColourIndex(mark)}`, from the existing `engine/canvas2d/palette.ts` (T02-005: `key_hash mod 8`, honouring level labels). **The marks of one chart** (owner decisions 2026-12-27 for a pie and 2026-12-28 for every kind, [ADR-0095](../adr/0095-the-series-of-one-chart-are-told-apart.md)): two marks MUST NOT share a colour by accident while the palette's eight last (T02-005). It is settled over every mark before the cap or any merge, so the panel's size changes none, and a mark in its state's colour keeps its place among the others. A stat's tiles are told apart within their five calm colours, where a level has none of its own; a histogram's groups among those drawn. A colour that a person gave a mark ([T28](T28-field-configuration-and-import.md) T28-004) stays. The row carries the index (`Mark.colourIndex`), which the canvas, the legend, the Inspector and a series table in the same card read; another panel may show the same series in its own colour. Every series on screen MUST also be told apart by a visible non-colour channel (T02-003). For **bars**, every drawn bar shows its name on the category axis, and labels are never thinned. **Visible labels** (amended by #173 Part 2): a name is fitted in the middle (`head…tail`) to the name band; visible labels that are still equal get a display-only ` (k)`, and any still equal after that ` (i)` with the draw index, until all differ. When a name must be shortened in a room narrower than `MMMM`, or a label does not fit or keeps no name character, every name is hidden (never clipped or overlapping) and one note says so (`Names hidden — panel too narrow`; with the fit's value-label stage, `Values hidden …` or `Names and values hidden …`); full names stay in the rows, `mark` and the tooltip. Each category band is at least 14 px, and the axis holds at most ⌊plot extent / 14 px⌋ bars. **Duplicate names:** if two drawn bars, wedges or tiles would show the same name, each gets the shortest set of label keys whose values tell it apart from the others, appended as `2.31 · region="eu"`. Sets are tried by size, then by key order (breadth-first, over the keys on which the mark differs from another colliding mark; with more than 16 such keys, all of them are used). The keys come from the union of the colliding marks' label keys. Names are computed over every row before the cap, so a mark's name does not change with the cap (amended by #173 Part 1). A **present** value is always quoted and escaped the same way as `seriesName` (`region="eu"`, `region="∅"`). An **absent** key is written unquoted as `region absent`. No present value can therefore look like an absent one, and a series whose label set is a subset of another's is always told apart. **Final uniqueness pass:** after that, every displayed name in the panel is checked, including names that were never disambiguated and aggregate names such as `other (n)`. (1) A raw category value that equals `other`, ends with ` (<digits>)`, starts with `"` or holds a control character is shown as `JSON.stringify(value)` (`"other"`, `"2.31 (1)"`, `"\"x\""`), so a quoted name never equals a plain one (amended by #184, [T24-090](T24-geo-schematic-and-widget-panels.md#t24-090--identity), which adds the map's reserved form `‹L› absent`). (2) Names that are still equal get a display-only suffix ` (1)`, ` (2)`, … in key order. Keys, selection, filters and the table are unchanged, and the aggregate is never suffixed. One pass is enough: suffixed names differ from each other by their number. They cannot equal a name without a suffix, because the only unquoted names that end in ` (n)` are `other (n)`, and a suffixed name never has the bare base `other`. Patterns come from #150's shared `client/src/engine/patterns.ts` (T21-003). `HEALTH_PATTERN` (`solid`) is used for health states only, always with their glyph. `CATEGORY_PATTERNS` = backDiagonal, horizontal, vertical, dots, crossHatch, checker, dashes, and is never repeated. `OTHER_PATTERN` (`grid`, token `category-other`) is the "other" mark. `NO_DATA_PATTERN` (`hatch`) is for no data. Bars and stat tiles carry no pattern; their identity is the visible name. **Patterns are opt-in** (owner decision, 2026-11-30, amending the wedge decision below): the identity channel of wedges, histogram groups, state timeline categories and geomap groups is the visible name (wedge labels or leader labels, the legend and the tooltip); charts draw clean colour fills (bars keep their sheen). Category patterns are the "Patterns on charts" accessibility preference (default off; on under forced colours or `prefers-contrast: more`; [T21-003](T21-time-and-distribution-panels.md#t21-003--encoded-twice)); when on, the wedge patterns below and the legend swatch patterns return exactly as they were. **Wedges** (owner decision, 2026-11-25): pie wedges 0–6, in sort order, use `CATEGORY_PATTERNS[i]` (drawn under the preference). Any wedge whose arc would be under 6 CSS px (in `3d` as it would be at the ring's side, where the tilt shortens it most) MUST be merged into a single `other (n)` wedge. That mark is a `CategoryRow` with `members` (§5.1). Its key is `other:pie`, its name is `other (n)` and its value is the sum of its members (pie parts are non-negative and additive). It uses `OTHER_PATTERN` and is drawn last. If `other` is itself under 6 px it carries no label of its own (amended 2026-12-03: the legend names it, so no outside label can sit on a neighbour). Its members are listed in the legend (`Other (a, b, c)`, and as their own buttons while the aggregate holds a share), in its tooltip (name and value each) and in the table view (see `panelRows`, §5.2). Selection, filtering and the Inspector for aggregates follow T22-007 and T22-008. Patterns tile at 6 × 6 CSS px. **Grouped spatial marks** (amended by #184, [T24-090](T24-geo-schematic-and-widget-panels.md#t24-090--identity)): a geomap with `groupBy` gives colour and pattern per group, not per series; the series of one group differ in the tooltip, the table and the Inspector, and state stays on every marker. **Spatial overflow:** on a map the `other (n)` aggregate is a legend entry only: its members keep their own positions and marks (in `OTHER_PATTERN`), the aggregate's key is `other:geo`, and a click on a member's mark targets that member. For **stat**, the name shows on every tile of a grid: `textMode: 'value'` is invalid with `layout: 'grid'` (`board.options.textMode.invalid`), and an import maps it to `valueAndName`, with a note

**Small stat tiles** (owner decision 2026-12-28; amended by #423, [ADR-0097](../adr/0097-a-stat-grid-steps-down-to-a-wall.md)): a stat with an answer MUST
draw at any size, and a grid tile's text MUST NOT touch the tile's edge. The grid takes the first of three steps that has room. (1) Name over value:
tiles at least 43 px high, with the value's reserved room, at least 40 px, and 8 px a side. (2) The value alone (a percentage rounded, where its decimals have no
room): 18 px high and at least 36 px wide, with 3 px a side. (3) A **wall**: a cell of one size for each series, 8 px off the panel's sides and foot. In name mode a
tile has room for its whole name, or for five letters and "…", at 8 px a side; else the grid is a wall. A step keeps the panel's orientation or ⌈√n⌉ columns if they have room,
else takes the columns with the largest values; a frame under 90 px high is one row where the values, and a problem's glyph beside them, have room, so eight percentages in a wide, low panel are.

**What a layout reads.** The size, the number of tiles and the panel's configuration, and in name mode the names. It MUST NOT read a value, a state of the
moment or the layout before, so that no refresh moves a tile. A value's room is its unit's ("88.8 ms", "88.8 MiB/s", "100%"), with the panel's decimals where its name stands over it; of the mappings the longest
text counts, up to 40 px, with a glyph where its state is a problem's. A value longer than that is written shorter (two digits, "1.2k%"), never as another number: one that isn't zero is "<0.01", "<1", ">-0.01" or ">-1", never "0.00", unless the panel's own decimals write it so. The tile's button has it in full. The second step first takes columns with room for a
glyph beside the value where the panel can have states (thresholds, in percent or of a field's own too, or a mapping with a state), then columns without. A wished orientation goes before that room: a problem's value is then shorter, or its glyph stands alone.

**Cells.** A cell is in its state's colour or its own, and under `none`, or where its thresholds can't judge it (T22-032), in a neutral of at least 3:1 (VL-009). One without a value is hollow, an edge in that neutral. A problem has its glyph from 11 px on; from 6 px on a
mark after the glyph's form (failing a square, degraded a ring, watch a half, unknown a bar). In cells of 4 and 5 px a dot tells a problem from none, and under 4 px the colour alone: **which** problem it is, VIZ-067 is then met by the
cell's tooltip and name, the header's tag and counts, and the table.
A name cut to a stub isn't shown. All tiles of a grid decide alike, and each tile's or cell's button has name, value and state in full. What a panel says besides its tiles (coverage, a
failed comparison) takes at most one line under them, and in a body under 120 px high or 240 px wide is a sign in its header, which has the warnings in full.

#### T22-005 — Category label
**MUST** — The *effective label* is `categoryBy`. If that is unset, it is the one label key whose value varies across rows (absent counts as a value). With zero or several varying keys there is none. Rows are named by the effective label's value, or by `seriesName(labels)` when that value is empty or absent. Duplicate names get the T22-004 disambiguator. Rows MUST NOT be merged, except into the T22-004 `other (n)` display mark, which still keeps every member's row and key; the row key is the series key

#### T22-006 — Caps keep the signal
**MUST** — Caps are 200 barchart rows (and at most the T22-004 label fit) and 400 stat tiles (64 of a gauge or a bullet). Over a cap, `capMarks` MUST keep, in this order: (b) the min and max finite rows; (a) rows in the worst non-OK state, up to max(1, ⌊cap/10⌋), while slots remain; (c) further rows in sort order, up to the cap. Kept rows draw in sort order. **Tiles** (#423, ADR-0097): after min and max, every non-OK tile, the worst states first, before any other. **Tiny plots (bars):** with a cap c of exactly 2, only min and max are drawn. With c below 2 (a category extent under 28 px), `framePlan` mounts no frame and returns the notice `tooSmall` instead. The notice shows, in place of the plot, `too small: N bars (min <name> <v>, max <name> <v>[, K <state>])`, and the table view and CSV still list all N rows. The single-bar case (N = 1, c = 1) draws normally. The component MUST put the result into the frame's `coverage` (§5.1), and every renderer copies it into `FrameSummary` (`seriesTotal` = `coverage.total`, `seriesShown` = `coverage.drawn`, `coverage` as is) without computing it. `coverage.query` and `coverage.baseline` hold the run's and the baseline run's existing `Completeness` (T04-012), unchanged. `coverageText(coverage)` is the VIZ-027 meter text: the applicable parts below, joined by ` · `. (1) `truncated` when `query.truncated`; the meter offers the one-click Narrow of the existing `CompletenessNotice`. (2) `limited (N warnings)` when `query.warnings` is non-empty; the popover lists each warning verbatim. (3) For the baseline run: if it is truncated, `baseline truncated`, and the stat delta reads `▲ 20 % (baseline truncated)` and the ghost tooltip says `baseline truncated`; if it is not truncated but has warnings, `baseline limited (N warnings)`, and the delta reads `▲ 20 % (baseline limited)` and the ghost tooltip says `baseline limited (N warnings)`. Either way the baseline is incomplete and `baselineRatio` is null (T22-014). (4) The cap text, built only from what was really kept: `showing X of N; kept <list>`, where the list names `min`, `max` and `K <state>` only when kept, then `; J <state> not shown` for worst-state rows left out. (5) `K values outside the fixed range`. (6) `k duplicate series combined`, with `; c conflicts (max kept)` added when c > 0. With none of these, `coverageText` is `100 %`, and the bar chart, pie, stat, gauge, bullet, bar gauge and histogram hide the meter (owner decision 2026-12-22, VIZ-027; a map and a list still show it); any warning or truncation in either run suppresses it. **List widgets** ([T24-024](T24-geo-schematic-and-widget-panels.md#t24-024--list-snapshot-and-meter)) set two optional `Coverage` members (§5.1; absent = today): `unknown` adds a leading part, `coverage unknown` (reason `oldServer`), `tags not yet known for k board(s)` (reason `tagsStale`, k = `count`) or `all k pages loaded · may have changed while loading` (reason `paged`, k = `pages`, [T24-033](T24-geo-schematic-and-widget-panels.md#t24-033--snapshot-and-meter)), and `staleAtMs` adds a trailing `stale (HH:mm:ss)`; each suppresses `100 %`. A list keeps nothing, so its cap text is `showing X of N` (an empty kept list adds no `; kept`). **Geomap** ([T24](T24-geo-schematic-and-widget-panels.md) §4.11, #184): the optional `Coverage.geo` counts (§5.1; absent = today), counted before the cap, add their parts after (2) and before (3), in this order with zeros omitted: `k not placed` (not counting the ambiguous), `k ambiguous`, `locations unavailable`, `k outside the map`, `k without a usable value (a missing, b infinite, c out of range)`; each suppresses `100 %`. **Map area** ([T24-098](T24-geo-schematic-and-widget-panels.md#t24-098--map-area), #184 step 2): the optional `Coverage.area` counts (§5.1; absent = today) add their parts after the existing parts, in this order with zeros omitted: `k outside the map area`, `k without a location`, `map area not applied to k (locations unavailable)`; each suppresses `100 %`. **Grouped bars** (T22-035, T22-036, #434): with the optional `Coverage.categories` (§5.1) part (4) is the category cap, `showing X of N categories; kept …` (only when categories were cut), then, with `Coverage.groups`, the group cap (T22-036's text), joined by ` · `; there is no mark-level part, and `other ±` members count as drawn. `PanelRows` keeps every row, with `drawn` set **Narrow on a board** (#173 Part 3b): the meter's Narrow opens Explore with the panel's query (`vis=barchart`), or zooms in when the panel has no Explore link yet.

#### T22-007 — Click selects, inspects, filters
**MUST** — A click or Enter on a mark MUST set the Context selection to the mark's key (T22-008) and send `InspectTarget` to the #164 Inspector. On a bar or wedge it MUST also apply the mark's effective-label pair: if it is already a board filter it is removed; otherwise it is set, replacing any filter with the same key. The board re-runs once. With no pair the click does not filter, and the tooltip says `Can't filter: no category label` or `Can't filter: <label> missing on this series`. On Explore the tooltip says `Filters apply on boards`. **Aggregates:** clicking `other (n)` sets the Context selection to all member keys and sends `InspectTarget` with `members`. It applies **no** filter, and the tooltip says `Can't filter: other (n) — pick a member from the legend or table`. Each member entry in the legend and each table row is clickable and acts as that member's own click. **Maps** (amended by #184, [T24-092](T24-geo-schematic-and-widget-panels.md#t24-092--selection-and-inspector)): a geomap applies no filter on any click; its `other (n)` legend entry selects the members' keys and opens the `aggregate` target (`other:geo`), and a member's mark is that member's own click **I1 interim** (#173 Part 3b): the board filter is written now, with its chip; the board re-runs once panel queries read `f=` (a later issue: #193 makes Explore apply `f=`, not board panels), so until then nothing re-runs and `e2e:bars-filter` asserts no request. **Full screen:** the modal dialog makes the Inspector inert, so a click there closes the dialog, then inspects (a brush and a clear act in place).

#### T22-008 — Selection
**MUST** — Panels MUST use the shared Context selection (T02 §4.6, T02-025), which is a set of keys; #150's T21-009 board store holds it. Key mapping: a mark's key is its source series key (`key_hash`). That same key is the `PanelRows` row key, `InspectTarget.mark.key` and #164's payload series key. A click writes {key}, a brush writes the covered keys, and a selection written by any other source (a line panel, a table row, the Inspector) is read the same way. A brush and a legend or table member selection write through the T25 host's `select` (T25-006). A mark matches only when its key is in the set; labels are never compared. **An empty selection (the initial state, and after Esc) MUST leave every mark undimmed.** **Relevance (T25-006):** a frame with no selected key in its own data does not dim. Otherwise, marks that do not match are drawn at the `dimmed` alpha (0.35, T25-006). An aggregate matches when **any** of its member keys is in the set

#### T22-009 — Pie guard
**MUST** — The guard MUST run on **all** reduced parts, before any cap. A pie MUST be planned as a barchart, with a notice, in three cases: more than 6 parts (`N parts: shown as bars`, where N is the pre-cap count); a negative or non-finite part (`Negative or missing parts: shown as bars`); or a total of 0 (`All parts are 0: shown as bars`). On fallback the barchart cap and `capMarks` (T22-006) apply. `validateFrameData` returns `parts`

#### T22-010 — Keyboard
**MUST** — Arrows and Home/End MUST move mark focus in draw order. Enter = click; Shift+arrow brushes; Esc clears. Each move emits `mark` (`source:'keyboard'`)

Amended by #173 Part 3a ([ADR-0029](../adr/0029-bar-chart-keys-and-brush.md)): the bar chart's keys arrive on its mirror listbox (`keyTarget`). n = drawn rows, f = the focus index, a = the brush anchor.

| Input | Effect | Emits |
|---|---|---|
| `focus` | f = min(f ?? 0, n − 1) | `mark` {source `keyboard`, f} |
| ArrowRight / ArrowDown, ArrowLeft / ArrowUp | f ± 1, clamped to [0, n − 1]; a = null | `mark` |
| Home / End | f = 0 / n − 1; a = null | `mark` |
| Shift + any of the above | a ??= f, then f moves | `mark`, then `pick` {rows a…f in draw order, `brush`, `keyboard`} |
| Enter, Space | — | `pick` {[key f], `click`, `keyboard`} |
| Escape | a = null | nothing; not prevented, so the T25 ladder clears the selection |
| `focusout` | f = a = null | `mark` null |

Ctrl, Meta or Alt: ignored and not prevented; handled keys are prevented. With n = 0 nothing is emitted. New data clamps f to n − 1 (null at n = 0) and sets a = null. The focus mark is a 2 px `focus` stroke around band f, from the name band's left edge to the plot's right edge (horizontal) or from the plot top to the name band's bottom (vertical), drawn in the overlay pass.

#### T22-011 — Universal interactions
**MUST** — Each kind MUST implement the §4.3 matrix. An n/a gesture or toggle is accepted without error and shows its quoted tooltip

#### T22-012 — Baseline
**MUST** — When `baselineOffset` is set, or the ghost is on (offset `baselineOffset ?? '1d'`), the panel MUST run the same query over the window shifted by the offset, in the same run and under the same AbortSignal. Baselines match marks by series key; an unmatched mark gets null. Delta = (v − b)/\|b\| × 100, drawn as `▲`/`▼`/`=` with a signed 3-significant-digit percent in `text-secondary`, never in a state colour (VL-003). If b is missing, 0 or non-finite, no delta is shown and the tooltip says why. If the baseline request fails, all baselines are hidden and `panel.baselineFailed` is shown **I1** (#173 Part 3b): the baseline runs for barchart panels on PromQL (stat in I2, LogQL later), in the panel's one query function under one run controller linked to the query's signal: the query's abort aborts both requests, a failed main request aborts the baseline, and a failed baseline never fails the panel. The value MUST show as soon as the main request answers, and the baselines when theirs does, with no change of the layout (#828; on a refresh over a picture that has its baselines the value may wait up to 5 s for its own); a value MUST NOT be compared with the baseline of another run; a refused (429) baseline is asked for again like the main request. The offset is the run key's last element, outside its head. Ghost and anomaly are per-panel session toggles in the panel menu (never saved); Explore has neither.

#### T22-013 — Table view and CSV
**MUST** — `Shift+T` MUST show `PanelRows`: all N rows before the cap, with the §4.3 columns and `drawn` (`yes`/`no`). The view is virtualised (`@tanstack/react-virtual`, 28 px rows, overscan 10), so every row is reachable by scroll and keyboard. `Export CSV` writes the same rows in the same order as RFC 4180 with a header row, every cell through `csvCell` ([T24-026](T24-geo-schematic-and-widget-panels.md#t24-026--table-csv-facts), `client/src/data/csv.ts`; amended by #173 Part 1): numbers as `String(v)`, NaN or absent as an empty field, states by name. The file is named after the panel title with `[^A-Za-z0-9-_]` replaced by `_`

Amended by #173 Part 3a: the view is `PanelTable`, a read-only `role="grid"` named by the title (`aria-rowcount` n + 1) under a bar with the caption `<n> rows · <d> drawn`, `Export CSV` and `Show chart (Shift+T)`. Each row has the stable id `<tableId>-r<i>` and `aria-rowindex` i + 2; the grid's active row (set by the first arrow, Home or End; moved by ↑/↓, Home/End, PageUp/PageDown; Enter picks it) is named by `aria-activedescendant` and kept mounted by the range extractor when scrolled away. A row's name button keeps its own Enter and Space. The view keeps the panel cell's size and the meter. When the fit gives `tooSmall`, the notice is a focusable `role="group"` named `<title>: panel too small — press Shift+T for the table`, so `Shift+T` works from it; opening the view focuses the grid, closing it focuses the chart's listbox, else the notice

Amended by #216 Part 2a: `PanelTable` shows any `TableView` (§5; `PanelRows` is one). A caller may give its own caption and close label (a list widget: `‹n› boards · ‹d› shown` and `Show list (Shift+T)`, [T24-026](T24-geo-schematic-and-widget-panels.md#t24-026--table-csv-facts)). Null rows (a list with no snapshot) show the caller's state text as a status in place of the grid, with `Export CSV` disabled

Where a value mapping gives a text (T28-005), the table has a last column `text` with it, or with the text of a missing value; `value` stays the number, in the view in the mark's unit and in the CSV raw,
`state` is the one the mark shows, and `delta` is empty beside a text.

#### T22-014 — Summary facts
**MUST** — `summaryFacts` MUST fill `SummaryFacts` (VIZ-068). `subject` = title. *Focus mark* = the single tile, else the worst state (ties: higher value, then lower key). `current` = the focus mark's reduced value (formatted) and name. `change` is **one event** in the focus series: the largest \|Δ\| between consecutive finite samples in the window (first on ties); `from` = the value before it, `to` = the value after it, `atMs` (onset) = the time of the after sample. It is null for instant results and for fewer than 2 finite samples. `extent` = min and max of the **reduced mark values** (every pre-cap mark), not raw samples; null if none is finite. `baselineRatio` = current / the focus mark's baseline, when both are finite, the baseline ≠ 0 and the baseline run is complete (not truncated and no warnings, T22-006); otherwise null. #160 writes the text

#### T22-015 — One stored unit per panel
**MUST** — A data panel stores at most one unit, `vis.unit` (§6.2), and every panel plan MUST resolve it with one pure function, `panelUnits(vis, kind, rateApplied)` (`client/src/vis/units.ts`, main thread), on the drawn kind after Auto resolution (an Auto histogram is a heatmap). It gives the value unit and a heatmap's count unit. With no stored unit: `/s` after the planner's rate rewrite, else none (a heatmap's bounds: none). With one: its unit, rated (T22-017) after the rewrite on every kind but the heatmap, whose bucket bounds are never rated; the count unit is `/s` after the rewrite, else none. Line, bars and stat use the value unit, the heatmap both; the bar chart's model and the geomap the value unit. A frame view carries its resolved units, so a series isolation re-plans with them, and every plan or model cache is keyed by the resolved unit, never by the rate alone. A log volume frame and the log stream ignore `vis.unit`; Explore stores none. Every surface (axes, legends, the stat tile, tooltips, accessible text, the Inspector, the header chip) formats from the spec's unit; thresholds stay raw base-unit values ([ADR-0022](../adr/0022-chart-thresholds-and-stat-sparkline.md)). Per-query units (#204) and field overrides (#158) keep `vis.unit` valid.

#### T22-016 — The unit catalogue and its rules
**MUST** — The catalogue is 19 ids in five groups (General `count`, `none`, `custom`; Time `seconds`, `milliseconds`, `microseconds`, `nanoseconds`; Data `bytes` (IEC), `bytesSI`, `bits` (SI), `bitsIEC`; Rate `perSecond`, `reqPerSecond`, `bytesPerSecond`, `bytesSIPerSecond`, `bitsPerSecond`, `bitsIECPerSecond`; Percent `percent`, `percentUnit`), equal to `api/fixtures/board-spec/unit-ids.json`. Each maps to a `Unit` of `client/src/i18n/format.ts`, which owns the rules: `none` SI-prefixed; `plain` no prefix; IEC bytes `B KiB MiB GiB TiB PiB` (1024ⁱ), SI bytes `B kB MB GB TB PB`, SI bits `b kb Mb Gb Tb Pb`, IEC bits `b Kib Mib Gib Tib Pib`; per second appends `/s` to every scale (`1.5 KiB/s`, `0.5 B/s`); time `ns µs ms s min h d`, zero `0 s` (with fixed decimals, an axis's or a field's, `0.00 s`: T27-006, T28-003); three significant digits or the rounded integer from 100, trailing zeros dropped, carried while the digits reach the next size; the out-of-range form and the compact form with the unit's tail (bytes ` B`/` B/s`, bits ` b`/` b/s`, plain none). `tickBase` is 1 024 for IEC bytes and bits, else 1 000; `unitLabel` is the header chip. The Rust `dash-units` MUST mirror the union and the rules byte for byte on the shared fixtures (`format.json`, `layout.json`; `unit:number-format`, `unit:layout-parity`), so #69's engine text needs no other source.

#### T22-017 — A rate makes units per second
**MUST** — When the planner rates a query, the panel's value unit MUST become per second for data and count units, never for time or percent: none → `/s`; a suffix `x` not ending in `/s` → `x/s`; bytes and bits → per second; seconds, the percents and `plain` are kept. The panel editor's Unit field says so when the preview's query is rated and the unit changes (`Shown per second (B/s): the query is rated`).

#### T22-018 — Legend name template
**MUST** — A data panel MAY store one legend name template, `vis.legendFormat` (§6.3), such as `{{instance}} select`. Every series name a panel shows MUST then be the template with each `{{label}}` (a PromQL label name, with optional spaces inside the braces) replaced by that series' value of the label, and by the empty string when the series has no such label; a value is inserted as it is and never read as a template, a repeated placeholder is replaced each time, and any other brace text is literal (`renderLegendFormat`, `client/src/vis/legendFormat.ts`, main thread). Without a template, or when its placeholders leave nothing to read, the name is the full label set (`seriesName`), and `(no labels)` for a series that has none or only empty ones (`shownSeriesName`), so that every name can be pointed at (#883). The shown name applies to the legend table and its compact chips, the tooltip and the crosshair text (both engines' hover rows are renamed by series key), the Inspector's point and value targets, a bar chart's and a map's mark names (the template replaces the category label as the base name, before T22-004's disambiguation), and so the accessible bar list, the table view and the CSV cells. Only the name changes: keys, isolation, the Context selection (T22-008) and every sort tie-break stay on the series key, so two series that render one name stay two rows, two hover rows and two selectable series. A heatmap's buckets and the log panels name no series; the panel editor's Legend name field (Line, Bars, Stat, Bar chart, Map and Auto) lists the label names of the preview's result as its hint.

#### T22-019 — List legend and table legend
**MUST** — A line or bars panel MAY store the legend mode `list` (§6.4, VIZ-057) with a placement, `bottom` (default) or `right`, and a value, `last` (default) or `none`. Its legend MUST then be one item per series (at most 50, the table's rows and order): a swatch in the series colour, the shown name (T22-018) and, with `last`, the last value in the panel's unit with a threshold state's glyph and name, as the table's Last. At the bottom the items wrap under the plot in at most two lines of one target height (24 px), then scroll; at the right they are one column of a fixed third of the body's width, whatever the entries say, scrolling past its height; in a body under 360 px wide the list is at the bottom. The plot takes the rest of the body. The list is the same at every panel height (no table layout and no table popover). An item isolates its series locally as a table row does, and shows the crosshair's value while the chart is hovered. A value is refused on another mode.

A legend `table` MAY store a `placement`, 1 to 4 `columns` of min, mean, max and last (by default mean, max and last; always drawn in that order), and a table or a list a first `sort`, by the name or a value, shown or not (§6.4.1). A press on a table's header goes before the stored sort until that one changes, and is never saved. While the pointer or the keyboard's focus is in a legend of any form, its rows MUST keep their places through a refresh, with the new values, and take their order when it leaves; another sort counts at once. At the `right` the table MUST stand beside the plot, at the body's full height, only where it fits: a name keeps 120 px of text, a value has 96 px, the plot at least 280 px of width and 128 px of height, names and values at most 56 % of the width. Otherwise, and always in a window of at most 480 px, it is below as without a placement, and the editor says so. The place and the widths MUST follow from the body's size and the number of columns alone, so no refresh, hover, longer value or series more moves the plot or a column. A name or a value that is too long ends in an ellipsis and is whole in the row's title. Beside the plot the rows have no Select toggle ([T25-016](T25-inspector-and-pivots.md#t25-016--table-row-source)). A pie, bar chart and histogram have legends of their own and ignore these members.

#### T22-020 — Instant query
**MUST** — A stat panel MAY store `vis.options.queryType` `instant` (§6.5; `range` is the default). It MUST then send one instant query at the end of the window (the panel's step) for every run, refresh, window or variable change, instead of a range query, and show the value of the answer's first series (or its scalar) with no sparkline (`graphMode` `none` on the spec), its threshold chip and text as usual. `range` and an absent key keep today's range query, reduction and sparkline. A table panel MAY store the same key (§6.5.1, board spec v25): with `instant` each of its query refs sends one instant query at the end of the window, on the same triggers, and the table model (T22-024) builds its rows from the instant answers: one row per series (a scalar one row), each reducer reading the series' one sample, and `rows` `time` read as `series`. `range` and an absent key keep the range queries. A gauge and a bullet MAY store it as a stat does (§4.8.2, v26). A bar chart, pie or bar gauge MAY store it (§6.5.2, board spec v29, #551): with `instant` each query ref sends one instant query at the end of the window, on the same triggers, and each series' value is its one sample (`source: 'instant'`); the reducer is kept in the spec and unused; a bar chart's baseline (T22-012) is one more instant query at the end less the offset. A histogram MAY store it too: with `instant` it bins one value per series per [T21-012](T21-time-and-distribution-panels.md#t21-012--values) (`countBasis: 'series'`). An instant run of any kind sends no stable top-k rank and shows no rank note ([T07-032](T07-scene-query-planner.md#t07-032--stable-top-k-is-selected-once-over-the-window); one instant query is one set); a saved `rankBy` is kept and applies again under `range`. Instant is PromQL's: no LogQL instant route exists, so a LogQL query on a panel of any of these kinds with `instant` runs its range (log) query and the panel header shows "Over the time range: Instant is for PromQL"; the editor disables Instant on a LogQL panel of the four v29 kinds and keeps a saved `instant` (no rule checks the language, so a language switch never makes a save invalid).

### 4.5 Auto-vis (Table 5-13) and import (VIZ-060)
| Row | Condition | Result |
|---|---|---|
| 11 | *reduced categories*: 2 ≤ N ≤ 50 distinct series keys (any number of varying label keys; names follow T22-005), and either an instant vector (`source === 'instant'`, every series at most one sample) or a range result on a panel with an explicit `options.reducer` | `pie` if (`options.parts` or `planned.partition`), N ≤ 6, every value ≥ 0 and total > 0 (I3, #175); else `barchart` |

Rows 5, 6, 7 and 8 (the geomap, #184) still come first: a histogram gives a heatmap, a rate rewrite a line, a single value a stat, and placed series a geomap. Row 11 picks only a kind in the caller's `available` set (#173 Part 2). **By surface (owner, #173 Part 3b):** a board `auto` panel passes the default set (without `barchart` or `pie`), on the stored spec and on the editor's draft alike (the draft preview included), so no stored `auto` panel switches and the bar chart and the pie are chosen in the editor; map-sync's `legacyAuto` ([T24-099](T24-geo-schematic-and-widget-panels.md#t24-099--auto-vis-row-8-import), #237) brings rows 8 and 11 to boards together. Explore passes `EXPLORE_VIS` (the default set, `barchart`, `pie` and `stateTimeline`): it stores nothing, so no stored choice can switch; it sends vectors on the range route without a reducer, so a vector query stays a line until Explore runs instant vectors. A range result without a `reducer` falls through to row 14 (line). Row 7 picks `stat` only while the Bullet kind is not implemented (VIZ-065: auto-vis is limited to the kinds available). Once #165's Bullet ships, a single value with a threshold or a `target` MUST select `bullet` (VIZ-039, T02 §4.7), and a single value with neither still selects `stat` (T22-031, §4.8).

**Parts of a whole.** When it is uncertain whether the values are parts of a whole, the panel shows bars. A whole is recognised in two ways:
- the panel option `parts: true`;
- the new OpenAPI field `PlannedQuery.partition`, which the Go planner sets from its `MetricTypes`.

`partition` is true only for a top-level `count by (L)`, or a top-level `sum by (L) (rate|increase(m[…]))` where `KindOf(m, types) == MetricCounter`. A `_total` suffix alone is not enough. In both cases L is exactly one label. It is false for gauges, for missing metadata, for other aggregations and for LogQL.

**Import mapping:**
- Reduce: lastNotNull/last → `last`, firstNotNull/first → `first`; mean, min, max, sum and count keep their names; anything else → `last` with a note.
- Stat colour, text and graph modes and orientation keep their keys (graph `area` → `sparkline`).
- Pie: type → `donut`, the first label → `labels`, and `parts: true`.
- `min`/`max` → `options.min`/`options.max` on barchart and stat (pie: dropped, with a note).
- Bar orientation and show-values → `orientation`, `valueLabels`; a stacked or grouped bar panel imports per §4.9.2 (#167).
- Thresholds → board thresholds.
- A multi-value stat → `layout: 'grid'`.

### 4.7 Table and bar gauge (#155)

Two kinds: `table` and `bargauge`. Both read one **table model** (§4.7.2), built on the main thread up
to 2 000 rows and in the table worker above. The table is a DOM grid up to 10 000 rows
([05](../product/05-visualisation-catalogue.md) §6), with its chart cells drawn by the engine, and
the GPU text grid above (VIZ-043). The bar gauge is a GPU vis. T22-021 to T22-023 hold for every
metrics kind from this part on: gauge and bullet (#165), grouped and stacked bars (#167) and status
history ([T21](T21-time-and-distribution-panels.md), #166). Units, thresholds and value mappings are
the panel's field configuration: [T28](T28-field-configuration-and-import.md) (#158) owns units,
thresholds, overrides and value mappings (T28-001 to T28-005), which every column reads per field;
nothing here redefines them.

#### 4.7.1 Rules shared by the metrics kinds

#### T22-021 — GPU first
**MUST** — Every kind of this part and its successors MUST draw through the `ChartFrame` seam on
the WASM engine when it is active (T1 WebGPU or T2 WebGL2, [ADR-0031](../adr/0031-gpu-engine-default-renderer.md)),
and on Canvas 2D only as the capability fallback. `engine/route.ts` replaces its line-only test with
the set `ENGINE_KINDS`. A kind joins that set in the issue that adds its engine marks, and that
issue is done only when `golden:gallery` matches on T1 and T2 (T02-029) and the Canvas 2D fallback
draws the same fixtures (`golden:interim-gallery`). Both renderers get the same `FrameData`. Reducing,
joining, sorting, capping and state stay in TS (§4.1). The marks come from #69 (M1, M3, M5, M8 text
and axes, M9 glyphs) and #94 (M11 boxes, the 3D camera); each kind lists its own marks.

#### T22-022 — 3D form and morph
**MUST** — (VIZ-031 as amended, owner decision D16.) Every kind MUST have one true 3D form (T22-001),
given in its part's 3D table, and morph to it and back exactly as the time kinds do:
[T27-011](T27-time-series-style-axes-and-overlays.md#t27-011--every-style-has-a-3d-form) (the front
orthographic pose equals the 2D picture) and [T27-012](T27-time-series-style-axes-and-overlays.md#t27-012--the-morph)
(`T` or the 3D button, `motion.morph-3d`, reversal mid-morph, the reduced-motion cut, the URL view
state, and the disabled button on Canvas 2D). 2D is the default (VIZ-077), and the 3D view is never a
spec key, so T22-002 stands. Keys, colours, selection, focus, the table view and the meter are unchanged
across the morph. Every 3D form meets VIZ-078 and VL-023/VL-024; over its 3D budget it uses its row's
LOD and the meter says so; its `a11y` summary is the 2D one plus `3D view`. [T29](T29-3d-forms-of-the-metrics-kinds.md) gives the forms of the
other metrics kinds and the shared rules (T29-002 to T29-006) these forms also follow.

#### T22-023 — Problems stand out
**MUST** — (VIZ-102; the categorical counterpart of
[T27-009](T27-time-series-style-axes-and-overlays.md#t27-009--problems-stand-out) for time charts.)
Every kind with thresholds or states MUST (a) draw non-OK marks in the state
colour with the glyph at full alpha, never dropped by LOD (caps keep the worst, T22-006); (b) show
the header **issue chip** when any pre-cap mark is non-OK, e.g. `■ 3 failing · ◉ 1 degraded · ◐ 2
watch` (worst first, zero counts left out), a button that focuses the first worst mark in draw order
and scrolls to it; a table or bar gauge adds `Show issues only`, a session filter keeping non-OK
rows; (c) in 3D keep non-OK marks fully lit with a glyph billboard (VIZ-076) and fog OK marks to 60 %
(VL-024), as VIZ-085's outlier lanes; (d) use state colours only for states (T02-004). A state that a value
mapping gives is one of them (T28-005), and one by thresholds of a field's own (T28-003), before the order by the worst and the cap; a panel of tiles is ok only when a tile has a value and every one with a value is ok (T28-005 has the other cases). Without
any state there is no chip. In forced colours the chip (`CanvasText`) and marks keep their glyphs.

#### 4.7.2 The table model (`client/src/vis/table/model.ts`)

#### T22-024 — Rows from results
**MUST** — `tableModel` MUST build the rows, columns, keys and states of the table below from every
result shape, with no user transformation; `tableView` MUST filter, sort and group them as specified.


| Result | `rows: 'series'` (default) | `rows: 'time'` |
|---|---|---|
| Instant vector | One row per series: label columns, then `Value` | As series |
| Range matrix, LogQL metric | One row per series: label columns, then one column per entry of `reducers` (default `['last']`; headers `Last`, `Mean`, …, T22-003) | One row per timestamp of the union, ascending: `Time`, then one column per series, named by T22-018 |
| Scalar | One row, `Value` | One row, `Time` and `Value` |
| 2–4 refs (#204), `joinBy` unset | Each ref's rows in ref order, after a `Query` column | Outer join on the timestamp |
| 2–4 refs, `joinBy` set | Outer join on the tuple of `joinBy` values: one row per distinct tuple, the `joinBy` columns, then `<Reducer> #<ref>` per ref | As unset |

- **Labels to columns.** With `labels: 'columns'` (default), the label keys of the union are the
  columns, `__name__` first, then by the number of rows that have them (descending), then by key. A
  key a row lacks is an empty cell. With `labels: 'name'`, there is one `Series` column (T22-018).
- **Duplicates.** Series are merged by T22-003 first. In a join, two series of one ref with the same
  tuple keep the larger value, and `Coverage.conflicts` counts them. A series that lacks a `joinBy`
  label joins under that label's absent value and shows its cell empty.
- **Keys.** A series row's key is the series key. A joined row's key is `j:` + the xxh3 of its
  canonical tuple, with `members` = its series keys. A time row's key is `t:<ms>`.
- **Names and formats** (v36, [T28](T28-field-configuration-and-import.md) T28-001). A column's header is its built-in
  name, or an override's display name; its `id` is stable and never translated or renamed, and the stored `columns`,
  `sort`, `filters` and link templates name it. It goes by the kind of the answer (instant or range), so it MUST NOT
  change while a query has no series. Its `format` is its own unit, decimals and no-value text over the
  panel's. The unit MUST be per second only when the column's own query was rated (T22-017); the one value column of
  several queries' rows is when any of them was.
- **Cell values.** Value columns take their format's unit (else the panel's, T22-015) and the threshold state (`stateOf`,
  T22-004). Numbers are kept as `Float64Array` and strings in a dictionary (`Uint32Array` codes), so
  the worker can transfer them.
- **Auto-vis row 13** ("many columns"): when `table` is in `available`, an instant vector of more
  than 50 series, or two or more refs that each return an instant vector, is a table. Board `auto`
  panels keep the pre-table set (§4.5).
- **Import (VIZ-060, VIZ-062):** organise fields → `columns`; labels to fields → `labels`; reduce
  and series to rows → `rows: 'series'`, `reducers`; join by field → `joinBy`; cell display mode →
  `cell`; filter and footer → `filters`, `footer`; the bar gauge's display mode, orientation, show
  unfilled, min and max → `mode`, `orientation`, `track`, `min`, `max`; anything else → a note. An
  unknown plugin imports as a table (VIZ-062).

```ts
// client/src/vis/table/model.ts
export type FieldType = 'string' | 'number' | 'time' | 'json';
export interface ColumnFormat extends FieldFormat { readonly date: 'ms' | 's' | null }  // unit, decimals, noValue
export interface TableField { readonly id: string; readonly name: string; readonly header: string; readonly type: FieldType;
  readonly unit: Unit | null; readonly ref: QueryRef | null; readonly reducer: Reducer | null;
  readonly format?: ColumnFormat; readonly labels?: Labels }
// columns.ts: the columns as T28 fields, and the model with their headers and formats
export function columnInfos(m: TableModel, refs: readonly ColumnSource[]): readonly FieldInfo[];
export function withFormats(m: TableModel, vis: Pick<PanelVis, 'kind' | 'unit' | 'fields'>, refs: readonly ColumnSource[]): TableModel;
export interface TableModel { readonly fields: readonly TableField[]; readonly n: number;
  readonly keys: readonly string[]; readonly members: readonly (readonly string[] | null)[];
  readonly num: ReadonlyMap<string, Float64Array>; readonly str: ReadonlyMap<string, Uint32Array>;
  readonly dict: readonly string[]; readonly states: ReadonlyMap<string, Uint8Array>;  // State index, 255 = none
  readonly spark: ReadonlyMap<string, SeriesFrame> | null; readonly coverage: Coverage }
export interface TableOptions { readonly rows: 'series' | 'time'; readonly reducers: readonly Reducer[];
  readonly labels: 'columns' | 'name'; readonly joinBy: readonly string[] }
export function tableModel(results: readonly RefResult[], base: ExploreResult | null, o: TableOptions,
  ctx: { unit: Unit; thresholds: Thresholds | null; legendFormat: string | null }): TableModel;
export interface View { readonly order: Uint32Array; readonly total: number; readonly shown: number;
  readonly groups: readonly { value: string; from: number; to: number; worst: State | null }[] | null }
export function tableView(m: TableModel, q: TableQuery): View;   // filter → sort → group; ≤ 2 000 rows on main, else worker
export interface TableQuery { readonly sort: readonly { field: string; dir: 'asc' | 'desc' }[];   // ≤ 3
  readonly filters: readonly ColumnFilter[]; readonly issuesOnly: boolean; readonly groupBy: string | null }
export type ColumnFilter = { field: string } & (
  | { op: 'contains'; text: string } | { op: 'regex'; pattern: string }
  | { op: 'cmp'; cmp: '>' | '>=' | '<' | '<=' | '=' | '!='; value: number }
  | { op: 'between'; from: number; to: number } | { op: 'expr'; expr: string });
```

- **Sorting.** Sorting is stable. Nulls go last in both directions, and ties are broken by the row
  key.
- **Filters.** `contains` ignores case and NFC-normalises both sides. A `regex` pattern is matched
  by our own matcher in counted steps (T09-029), never by the browser's engine, and may be at most
  256 code points; one that is invalid, not known there or too much work shows an inline error. What is too much
  work for the main thread MUST go to the worker, which leaves it once another view is asked for;
  new data wait for the end of the run, and the rows shown last stay until then. A filter that isn't used MUST be told at its column's head and over the table, and
  never be called filtered; the same while the worker is at it. An `expr` is
  `<field> <cmp> <literal>` joined by `and`, `or`, `not` and parentheses, read by our own parser
  (`vis/table/expr.ts`): no functions, at most 32 terms.
- **Groups.** Groups are ordered by worst state (descending), then by value (ascending) (T22-023).

#### 4.7.3 Cell types (VIZ-040, Table 5-7)

#### T22-025 — Cell types
**MUST** — Every column MUST render with its `cell` type (inferred: `auto`) as in the table below,
drawing chart cells on the engine (T22-021). No cell MAY execute markup (T02-019). A number is written in its
column's format; one with a date unit (v36) reads `YYYY-MM-DD HH:mm:ss` in the board's zone, and an empty cell
of any column shows the column's no-value text. Sorts, filters, `${__value.raw}`, copy and export keep the raw value.
Where a value mapping takes a cell's value (T28-005), its text is the cell's; an `auto` cell shows a mapped state as `colorText` does and a mapped series colour as a
swatch before the text, and the other types show the mapped state. A `state` cell whose state gave way to a series colour shows its text with the swatch.
In the Inspector a row's state is the worst of all its cells, those of texts too, as in the table's issue count (T22-023), and a mapped number stands beside its text.


DOM text cells are React. Gauge, sparkline and mini-heatmap cells are drawn by one `tableCells`
frame per table body: a canvas under the virtualised rows that receives the visible cell rectangles
and scrolls as a camera translation (T22-021). In the GPU grid (§4.7.5) the engine draws every cell.
A cell that needs DOM (Markdown, JSON, image, action, entity preview) shows its one-line text there
and opens a popover on Enter or a click.

| `cell.type` | Draws | Engine marks |
|---|---|---|
| `auto` | Numbers right-aligned with tabular digits in the field unit; time in the board zone (`YYYY-MM-DD HH:mm:ss`); strings left; JSON compact | M8 |
| `colorText` | Text in the state colour with the glyph (thresholds or a mapped colour needed; without either the editor notes `Needs thresholds`) | M8, M9 |
| `colorBackground` `{mode: 'basic' \| 'gradient', row?: boolean}` | The state colour at 20 % alpha, or the threshold ramp up to the value; `row` colours the whole row by this cell's state; the glyph is kept | M3 |
| `gauge` `{mode: 'basic' \| 'gradient' \| 'lcd'}` | The bar gauge row (T22-030) inside the cell, on the column's scale | M3, M8 |
| `sparkline` | The row's series over the window, 1 px, min/max per pixel, with the last point as a dot (series rows of a range only) | M1, M4 |
| `json` | One line; a popover with the field tree (T26, #369) | M8 |
| `tags` | Up to 4 tags of the comma-split value or JSON array, then `+k`; 4 px radius, `surface-2` | M3, M8 |
| `markdown` | Sanitised by `security/sanitise` (ADR-0024, lazy), 2 lines, popover with the whole text | DOM |
| `image` | `<img loading=lazy referrerpolicy=no-referrer>` for a URL that the CSP `img-src` allows (T18); otherwise `Image blocked by policy` | DOM |
| `link` `{url, label?}` | A data link: `${__value}`, `${__value.raw}`, `${<label>}`, `${__from}`, `${__to}`, URL-encoded; http(s) or relative only; `rel="noopener noreferrer"` | M8 |
| `action` `{label, url}` or `{label, pivot}` | A button that opens a link template or a T25 pivot. It sends no request of its own; server-side actions are out of scope | DOM |
| `entity` | A chip with the health glyph, resolved from labels by T12 identity; hover or focus opens the Lens preview (once the Lens exists; until then the labels and health) | M3, M8, M9 |
| `state` | The glyph and state name | M8, M9 |
| `heatmap` | The row's series in at most 32 cells on the sequential ramp | M3 |
| `delta` | Against the T22-012 baseline: `▲ 20 %` in `text-secondary`; with at least 5 finite baseline samples and sd > 0, z = (v − mean_b)/sd_b, and \|z\| ≥ 3 adds a bold arrow and `3.4σ` | M8 |
| `pivots` | T25 pivot chips for the row's labels, with unavailable pivots disclosed (T25-009) | DOM |

#### 4.7.4 Interactions (VIZ-041, VIZ-042)

#### T22-026 — Table interactions
**MUST** — The table MUST provide every interaction below, reflected in copy and export, and its rows
MUST be selection sources.


| Feature | Behaviour |
|---|---|
| Sort | A header click cycles asc → desc → none; Shift+click adds or cycles a secondary key (at most 3); `aria-sort` on the first |
| Filter | The header menu's `Filter…` popover (contains, regex, comparison, between, expression); a filtered header shows a funnel glyph; the caption reads `<shown> of <n> rows` |
| Width | The columns share the panel's width: a column takes at least its own width and a share of the room left over in proportion to it; one whose width the user set keeps it. When they do not all fit, the table scrolls sideways at their own widths (owner decision 2026-12-22). A header sits over its values: at the end over numbers and right-aligned columns |
| Frozen | The first `frozen` columns (0–3) are sticky |
| Resize | A 4 px handle (`role="separator"`, `aria-valuenow` in px): drag, ±8 px by arrow, ±32 px with Shift, all from the width on screen; min 48 px, max 800 px; a double click fits the header and the visible rows (at most 480 px) |
| Reorder | Drag a header (drop line in `focus`), Alt+Shift+←/→ on a focused header, or the menu's `Move left` and `Move right` |
| Name and format | Where the table is edited (a board in Edit mode, the panel editor's preview), the header menu has `Rename…` and on a number column `Unit…` and `Decimals…` ([T28](T28-field-configuration-and-import.md) §4.2). Copy and export have the shown names in their header row |
| Hide | The menu's `Hide`; the toolbar's `Columns` popover lists every field with a checkbox and keyboard reorder |
| Group | `groupBy`: group header rows with the count, the worst glyph and footer values; ←/→ collapse and expand |
| Nested | A row's chevron (or → on the row) opens its detail, 160 px: a line chart of its series (`Chart`) or its samples (`Samples`), as tabs; a time row has no detail |
| Footer | A per-column `footer` of `sum`, `mean`, `min`, `max`, `count`, `p95` (nearest rank) or `last`, over the filtered rows (`footerScope: 'filtered'`, default) or all rows |
| Virtual scroll | `@tanstack/react-virtual`, 28 px rows (24 px in compact density), overscan 10; wrapped cells are measured, at most 5 lines |
| Copy | Ctrl/Cmd+C copies the selected rows (or the focused cell) as TSV; the table menu has `Copy as TSV` and `Copy as Markdown` (`\|` escaped) for the filtered rows and visible columns |
| Export | `Export CSV` (T22-013 `csvCell`: raw values, filtered rows, visible columns in shown order); `Export Parquet` through `POST /api/v1/export/parquet` (an Arrow IPC body of the same rows; at most 10⁶ rows and 64 MiB; Apache Arrow Go writes the file; the response is the download) |

- **Selection (VIZ-042, T25-016).** A row click, or Enter, sets the selection to the row's keys (a
  joined row's members) through the T25 host's `select` with source `{kind:'tableRow', panelId}`. It
  also opens the Inspector with `{type:'tableRow', target: TableRowTarget}` (a new T25-002 member:
  fields, values, units, states and labels). Shift+click or Shift+↑/↓ selects a range of rows (the
  union of their keys, as a brush), and Ctrl/Cmd+click toggles one row. Esc follows T25-007.
- **Matching rows.** Rows that match the page selection get the `selection` background and a 2 px
  leading `focus` bar. The others are not dimmed, so the text stays readable. A time row selects its
  interval [t, t + step) with no keys.
- **Grid keyboard (T08).** `role="grid"`; `aria-rowcount` and `aria-colcount` count every row and
  column. Arrows move the cell focus; Home/End go to the row's ends and Ctrl+Home/End to the grid's;
  PageUp/PageDown move a page. Enter on a header opens its menu.
- **Universal interactions (T22-011).** `Shift+T` is accepted with the tooltip `This panel is its
  own table`. A line panel's crosshair highlights the matching time row (time mode), else n/a `A
  table has no time axis`.

#### 4.7.5 The GPU text grid above 10 000 rows (VIZ-043)

#### T22-027 — The GPU grid
**MUST** — Above 10 000 rows the table MUST draw as below, keeping T22-026, with no main-thread task
over 16 ms for a sort or filter.


When the model has more than 10 000 rows (after transforms, before filters), the body becomes one
`tableGrid` frame; the header row stays the DOM component, so sort, filter, resize and reorder are
identical. The engine draws M8 MSDF text (T02-006), M3 backgrounds, selection, tracks and gauges, M1
sparklines and M9 glyphs; Canvas 2D draws the same visible rows as the fallback. Rows live in
`vis/table/table.worker.ts` as the model's typed arrays; sort, filter and group run there and return
`order` (a transferred `Uint32Array`). The frame holds pages of 256 rows; scrolling is a camera
translation, pages within ±2 of the view are requested ahead, and a missing page draws `skeleton`
rows (no spinner, T02-007). An offscreen `role="grid"` mirror holds the visible rows and the active
one (`aria-rowcount` N + 1, `aria-activedescendant`), as the bar chart's mirror listbox
([ADR-0029](../adr/0029-bar-chart-keys-and-brush.md)). At most 10⁶ rows, then `capMarks` (T22-006)
and the meter `showing 1 000 000 of N rows`.

#### 4.7.6 Bar gauge

#### T22-028 — Bar gauge rows and scale
**MUST** — A `bargauge` panel draws one row per mark (`categoryRows`, T22-005, reducer, sort; `sort`
also takes `worst`: the worst state first, then the value descending). All rows without a scale of their own (T22-032) share the scale
[min, max] = `resolveBounds(min, max, auto)` (§6.1). The auto minimum is 0, or the least value when it
is negative. The auto maximum is `niceMax(values, steps, unit)`: 100 for `percent`, 1 for
`percentUnit`, otherwise the smallest 1, 2 or 5 × 10^k that is at least 1.1 × the largest finite
\|value\| or threshold step, and 1 when that is 0. #165 reuses `niceMax` (`client/src/vis/scale.ts`).

#### T22-029 — Bar gauge layout and virtualisation
**MUST** — Horizontal (default): the name on the left in at most 40 % of the width, middle-fitted
(T22-004); the track; the value on the right in tabular digits. Rows share the panel's height, 24 px
(20 px in compact density) to 44 px apart, with a track of 54 % of the pitch, 4 to 20 px thick
(owner decision 2026-12-22), and scroll on the engine camera, as in §4.7.5. Up to 2 000 rows are virtualised; above
2 000, `capMarks` keeps min, max and the worst (T22-006). Vertical: columns at least 24 px wide,
capped by the extent with `capMarks`. Each threshold step is a 2 px tick on the track.

#### T22-030 — Bar gauge modes
**MUST** — `basic`: the fill is the state colour with thresholds, else the series colour (T22-004).
`gradient`: the fill ramps through the threshold steps' colours from the scale start to the value (a
value-axis ramp, T22-001); without thresholds, the series colour from 70 % to full alpha.
`lcd`: segments of 4 px with 2 px gaps; a lit segment takes the state of its own scale position, and an
unlit one is the `track` colour. The **track** (`track: true`, default) is the unfilled remainder up
to max, a groove (T22-001) in `surface-2`. It shows the headroom. Every non-OK row also draws its glyph before the value
(T22-023). A bar **by value** (T28-004, #422) without a state has the value ramp's colours (T30-002) in place of its series': `basic` the colour of its value between the ends of its scale, `gradient` the ramp along
the whole track, `lcd` a lit segment that of its place. Forced colours draw plain fills, glyphs and a `CanvasText` outline on the track.

The bar gauge's interactions are the bar chart's (T22-007 to T22-011, the mirror listbox,
[ADR-0029](../adr/0029-bar-chart-keys-and-brush.md)). The table view and CSV have the columns
`name, value, min, max, state, drawn`.

#### 4.7.7 Marks and 3D forms (T22-021, T22-022)

| Kind | 2D marks (#69) | 3D form | X | Y (up) | Z | 3D budget, LOD |
|---|---|---|---|---|---|---|
| table (DOM) | `tableCells`: M1, M3, M4 | Column field: an M11 box per (row, numeric column) | the visible numeric columns as lanes, each with its own scale label | the value on its column's [min, max] | the rows in view order | 500 rows × 16 columns; past that the first 500 rows of the view, with the meter `showing 500 of N rows in 3D` |
| table (grid) | `tableGrid`: M8, M3, M1, M9 | as above | | | | as above |
| bargauge | M3, M8, M9 | Bar gauge columns: an M11 box per row on a ⌈√n⌉ floor grid in sort order (row-major), with a translucent track box up to max | grid column | the value on the shared scale | grid row | 2 000 boxes |

- **Table row in 3D.** Enter or a double click on a row flies to it (a camera transition of at most
  250 ms) and replaces its boxes with its **series ribbon**: an M2 ribbon along X = time at that row's
  Z, with height = value on the first numeric column's scale. A row without a series (a time row, a
  scalar) has no ribbon. Esc closes the ribbon.
- **The morph** (T22-022): the boxes rise out of their 2D cells or bars; for the bar gauge, each bar
  slides to its grid cell as it rises.
- **2D dimming in 3D.** Under the shared selection, the unmatched boxes dim to `dimmed` (T22-008).

#### 4.7.8 Board spec: the table version

The **table version** is the next free board spec version ([T24](T24-geo-schematic-and-widget-panels.md)
§5.0). It is an identity upcast from the version before it. The kind enum gains `table` and
`bargauge`. An older server refuses the kinds with `board.vis.kind.invalid`, which the client shows as
"This server does not support table panels yet".

| Key | Values | Default | Kinds |
|---|---|---|---|
| rows | `series`\|`time` | `series` | table |
| reducers | 1–7 distinct `Reducer`s | `['last']` | table |
| labels | `columns`\|`name` (table only; other kinds keep their values) | `columns` | table |
| joinBy | 1–8 distinct `FILTER_LABEL` keys | absent | table |
| columns | ≤ 256 `{field, width?, hidden?, cell?, align?, wrap?, footer?}`: `field` 1–256 code points, unique; `width` 48–800; `align` `auto`\|`left`\|`right`\|`center`; `footer` a footer calc | absent | table |
| sort | table: ≤ 3 `{field, dir}`; bargauge: `Sort` or `worst` | none; `valueDesc` | table, bargauge |
| filters | ≤ 32 `ColumnFilter`s | absent | table |
| footerScope | `filtered`\|`all` | `filtered` | table |
| frozen | integer 0–3 | 0 | table |
| groupBy | a field id | absent | table |
| reducer, categoryBy, orientation, min, max | as §6.1 | as §6.1 | bargauge |
| mode | `basic`\|`gradient`\|`lcd` (bargauge's values) | `gradient` | bargauge |
| track | bool | true | bargauge |

The keys are validated in TS `checkBoardSpec` and Go `internal/spec` from the shared fixtures
(`v‹N›-table.json`, `table-` rows of `invalid.json`), in `OPTION_ORDER` after `queryType`. `cell` is
validated against the §4.7.3 union (`board.options.columns.invalid` at the entry); a T28 override
(T28-001, T28-002) MAY set the same `cell`, and T28-001's precedence puts it above the column entry,
which is above the inferred type. The table's `sort`
object form and the bar gauge's `mode` take per-kind value tables, as `statOrientation` does.

#### 4.7.9 The panel editor

Both kinds get an options field (like `BarchartOptionsField`), in a card of the editor's side column.
- **Table:** `Rows` (segmented: Series, Time); `Reducers` (a multi-select, shown for range results);
  `Labels` (Columns, Name); `Join by` (a label multi-select from the preview's labels, shown with two
  or more refs); `Columns` (a list with a visibility checkbox, a drag handle with Alt+↑/↓, a `Cell`
  select with the type's own sub-options in an inline disclosure, `Width` and `Name and format…`, which goes to
  the column's override, [T28](T28-field-configuration-and-import.md) §4.2); `Frozen` (0–3);
  `Group by`; `Footer scope`.
- **Bar gauge:** `Mode` (Basic, Gradient, LCD); `Orientation`; `Sort` (with `Worst first`);
  `Min`/`Max` with the T22 §6.1 errors; `Track`.

Quality bar: dense 28 px controls, 4–6 px control radii, 8 px cards, tokens only (`ci:token-lint`);
dark and light themes; forced colours with system colours and a `Highlight` focus ring; every control
labelled and keyboard-operable with visible focus; the preview redraws on each change; reorder
animates for 120 ms, cut under reduced motion; a cell type that needs thresholds says so inline.

#### 4.7.10 Performance budget

| Case | Target | Gate |
|---|---|---|
| DOM table 10 000 × 20, first paint after the model | ≤ 150 ms; no long task > 50 ms while scrolling end to end | `bench:table-dom` (PR, report until the lab) |
| Sort or filter at 2 000 rows (main) / 10 000 rows (worker) | ≤ 16 ms on main / ≤ 50 ms to the new order | `unit:table-view-perf`, `bench:table-dom` |
| `tableCells` 60 visible rows × 3 chart columns | ≤ 4 ms per frame (engine), p95 ≤ 8 ms (Canvas 2D) | `bench:frame-gallery`, `bench:frame-interim-categories` |
| GPU grid 10⁶ rows, scroll end to end | median 60 fps, p99 ≥ 45 fps on (b); sort ≤ 1 s with no main-thread task over 16 ms | `bench:table-grid-1e6` (lab, merge) |
| Bar gauge 2 000 rows, scroll | median 60 fps, p99 ≥ 45 fps on (b) | `bench:frame-gallery` |
| Morph to 3D: 500 × 16 table boxes, 2 000 gauge boxes | T27-012 (≤ 300 ms, ≥ 55 fps p50, no upload during the morph); orbit median 60 fps on (b) | `bench:morph-3d` (lab, merge) |
| Parquet export of 10⁶ rows | ≤ 3 s at the BFF; ≤ 64 MiB body | `itest:export-parquet` |

#### 4.7.11 Tests

| Gate | Expected |
|---|---|
| `unit:table-model` | Instant `{instance, job}` × 3 → 3 rows, columns `instance`, `job`, `Value`; range with `reducers` [last, max] → `Last`, `Max`; `rows: 'time'` with 2 series over 4 steps → 4 rows, `Time` and 2 columns; refs A (3 instances) and B (2 of them) with `joinBy` [instance] → 3 rows with B's empty cell blank; without `joinBy`, 5 rows with `Query`; a join conflict counted; `labels: 'name'` → one `Series` column; keys as §4.7.2 |
| `unit:table-view` | Multi-sort (job asc, Value desc), stable and nulls last; `contains` (case, NFC), `regex` (invalid → error), `cmp`, `between`, `expr` `Value > 5 and not job = "api"`; issues only; `groupBy` ordered worst first |
| `unit:table-view-perf` | 2 000 rows sort on main ≤ 16 ms; a 10 000-row view goes through the worker |
| `unit:table-cells` | Each §4.7.3 type: formats, `colorText` glyph, `colorBackground` row mode, gauge modes, `delta` 3.4σ, a `link` with `${instance}` encoded and a `javascript:` URL refused, an image blocked by policy, Markdown sanitised (a `<script>` dropped) |
| `unit:table-keys` | Arrows, Home/End, Ctrl+Home/End, PageUp/PageDown, Enter (pick), Shift+↓ (range), Ctrl+click; header Enter opens the menu; the resize separator ±8/±32 px; Alt+Shift+→ moves a column |
| `unit:board-spec-table` | The table version's fixtures round-trip with the same hash in TS and Go; each `table-` invalid row (a duplicate `field`, width 40, 4 sorts, `frozen` 4, a bad `cell`, `mode: lcd` on barchart); the previous version upcasts unchanged |
| `unit:bargauge-plan` | `niceMax`: 87 % → 100, 0.4 `percentUnit` → 1, 3.2 → 5, 0 → 1; `sort: 'worst'`; 2 500 rows → `capMarks` keeps min, max and the failing; the lcd segment states at watch 80 and failing 90 |
| `unit:issue-chip` | T22-023: counts over pre-cap rows, worst first, zeros left out; the click focuses the first failing row; no thresholds → no chip |
| `golden:gallery` + `golden:interim-gallery` `table-cells`, `bargauge-lcd`, `bargauge-gradient`, `table-grid-1e6` (also greyscale) | T1 = T2 = Canvas 2D within T05-005; in greyscale, states differ by glyph |
| `golden:3d-forms` `table-3d`, `bargauge-3d` | T1 = T2; the occlusion check of VIZ-086 between two poses; non-OK boxes lit with glyphs, OK ones fogged |
| `e2e:table-panel` | A board table on the join fixture: sort, filter, resize, reorder, hide and save → reload keeps them; `Copy as TSV` equals the filtered rows; `Export CSV` has only the filtered rows (VIZ-041); a row click highlights the matching line series in a second panel and opens the Inspector with its labels (VIZ-042) |
| `e2e:table-grid` | 10⁶ synthetic rows: End reaches row 1 000 000; sorting by `Value` keeps the main thread free of tasks over 16 ms (probe) |
| `e2e:bargauge-panel` | 300 hosts with 3 failing: the chip `■ 3 failing`, its click focuses the first failing row; `Show issues only` leaves 3; clicking a row sets `f=host=…` |
| `e2e:morph-3d` | T27-012's checks on a table and a bar gauge, with the same selection after the round trip |
| `itest:export-parquet` | 10 000 rows round-trip through the route; 64 MiB + 1 B → 413 |
| `bench:table-dom`, `bench:table-grid-1e6`, `bench:morph-3d` | §4.7.10 |

#### 4.7.12 Implementation issues (build order)

| # | Issue | Depends | Covers |
|---|---|---|---|
| B1 (#413) | Table model, transforms, view and worker | — | VIZ-100; §4.7.2; `unit:table-model`, `unit:table-view`, `unit:table-view-perf` |
| B2 (#414) | Table panel (DOM): text cells, sort, filter, resize, reorder, hide, frozen, row selection and the `tableRow` target, the issue chip, the table version, the editor | B1, #164 | VIZ-041 (part), VIZ-042, VIZ-102, T22-023; `unit:table-keys`, `unit:board-spec-table`, `unit:issue-chip`, `e2e:table-panel` |
| B3 (#415) | Bar gauge panel on the engine with the Canvas 2D fallback ([ADR-0047](../adr/0047-chart-seam-bar-gauge.md): the seam, the layout and Canvas 2D; `bargauge` joins `ENGINE_KINDS` with #69's M3, M8 and M9) | B1, #69 (M3, M8) | VIZ-101, T22-021, T22-028 to T22-030; `unit:bargauge-plan`, `e2e:bargauge-panel`, its goldens |
| B4 (#416) | Table chart cells on the `tableCells` frame (gauge, sparkline, mini-heatmap, coloured text and background, state, delta) | B2, B3 | VIZ-040 (part); `unit:table-cells`, `table-cells` golden |
| B5 (#417) | Table rich cells: JSON, tags, Markdown, image, link, action, entity, pivots | B2 | VIZ-040 (rest) |
| B6 (#418) | Table groups, row detail, footer, wrap, copy as TSV and Markdown, Parquet export | B2 | VIZ-041 (rest); `itest:export-parquet` |
| B7 (#419) | GPU text grid above 10 000 rows | B4, #69 | VIZ-043; `e2e:table-grid`, `bench:table-grid-1e6` |
| B8 (#420) | 3D forms and morph for the table and bar gauge | B3, B4, #94 | VIZ-031, VIZ-086, T22-022; `golden:3d-forms`, `e2e:morph-3d`, `bench:morph-3d` |

Each issue also ships its gallery pages, a `docs/client/panels.md` section (and `docs/user/boards.md`
for B2, B3 and B8) and its [T05](T05-testing-and-performance.md) §7.1 rows.

### 4.8 Gauge and bullet (#165)

Two kinds over the stat's `stats` frame (§5.1: `StatTile`, `reduceSeries`, `capMarks` at 64 tiles,
`layout`, `reducer`, `sort`, `queryType`, the baseline of T22-012): **gauge**, a radial arc kept for
parity and imports, and **bullet**, the default for a value against a threshold or target (VIZ-039).
Both are GPU vis under T22-021 to T22-023. The scale is `resolveBounds(min, max, auto)` with the auto
range [0 or the least negative value, `niceMax`] (T22-028); `target` is one of `niceMax`'s inputs, and
for a percent unit the maximum stays 100 unless a value or the target is above it.

#### T22-031 — Bullet before gauge
**MUST** — Auto-vis row 7 (§4.5) MUST give `bullet` for one series with one value, or a scalar, when
the panel has thresholds **or** a `target`, and `stat` when it has neither (VIZ-039). Gauge is never
automatic. Row 7 picks only from `available`: a board `auto` panel keeps the pre-bullet set until
map-sync's `legacyAuto` ([T24-099](T24-geo-schematic-and-widget-panels.md#t24-099--auto-vis-row-8-import),
#237) covers rows 7, 8, 11 and 13, so no stored board switches; the editor's draft preview and Explore
pass the set with `bullet`.

#### T22-032 — Gauge
**MUST** — A gauge tile draws a 240° arc, open at the bottom, from `min` (left) to `max` (right):
- a **track** with round ends in the text colour at 9 % (so it reads on the panel and on a grid's
  card alike; `surface-2` under forced colours), and a **value arc** with round ends from min to the
  value: the state colour with thresholds, else the series colour (T22-004), with the T22-001 ramp
  and light; a value outside the scale fills to the end and adds `K values outside the fixed range`
  (§6.1), and ends in a white-hot **bead** in its own small bloom. The arc carries a halo in its
  colour and a faint wash of it inside the arc: in a **non-OK** state stronger with severity (watch
  35 %, degraded 45 %, failing 60 %), otherwise 24 %, below any problem's (VL-004); 60 % of that on a
  light ground. The track is a groove, and a lit disc with a fine rim, clear by the arc's ends, is the
  dial's face;
- with `bands` (default on), the **threshold bands on the track itself**, one continuous scale:
  each non-OK band's stretch of the track, from its step to the next step or the scale end, in its
  state colour at 26 % alpha with a full-strength edge along the outer rim (a fifth of the stroke, at
  least 2 px; OK bands keep the neutral track), the round ends only at min and max; the value arc over it is the band holding the value at full strength (T22-023);
- on an arc of radius 72 px or more, **ticks** inside the track: eleven at every tenth of the scale
  in `chart-axis`, and each threshold step inside the scale longer, in its state's text colour;
- the **value** in the arc's bowl, a little above its centre (8 % of the inner radius, the optical
  centre of the open arc), scaled with the dial (the stat's type, fitted to 64 % of the inner
  diameter, at most twice the display size): the figures in the value face and the unit after them
  at half the size in `text-muted`; a non-OK state is named, never a bare glyph: a single tile
  shows its glyph and state word (`◐ Watch`) over the value in the state's text colour, a grid
  tile its glyph before its name; and a **foot** clear of the arc's ends: `min` and `max` under the
  ends in `text-muted` and, in a grid, the **name** between them (T22-004); min and max give way
  when the name needs their room or when they would meet; a tile without an arc keeps the glyph
  before its value;
- with the baseline ghost on, a short 2 px `text-muted` **tick** across the track at b (the tile's
  readout names it, `72 % 1 d ago`), and the delta under the value in the small size,
  `▲ 20.8 % vs 1 d ago` (the delta alone when the line has no room) (T22-012).

Grid tiles sit on `surface-2` cards at `radius.md` with a hairline ring and a 1 px top light (no
shadow). The arc's stroke is 10 % of the tile's smaller side (about a fifth of the arc's radius), 6 to
30 px (owner decision 2026-12-22). Below 64 × 64 px, or when the arc's inner radius would be under 16 px, the tile keeps
the value and glyph (and its name in a grid) and drops the arc, with the note `Arc hidden: tile too
small` as a quiet chip in the frame's bottom corner (amended 2026-12-03).

**A scale of its own** ([T28](T28-field-configuration-and-import.md) T28-003, v39; a gauge's or bullet's tile, a bar gauge's bar). One
whose override sets a `min` or `max`, or a unit of another dimension than the panel's, MUST be drawn on its own scale: the
kind's rule over its value alone, in its unit. Its value leaves the shared scale. Its bands, ticks, `min` and `max` texts, table cells and
the count of values outside go by it. Where the panel has thresholds or a target that do not apply to it, it is
**unjudged**: it MUST NOT have a state, band, step tick or target, nor look healthy: its arc or bar is `text-muted` without
halo, wash or bead, and "No thresholds" ("No target" where the panel has only that) stands in the place of the state: over a single
gauge's value, after the name in a grid and on a bar, under a bullet's value, and in the accessible name, the tooltip, the Inspector, the
table view and the CSV. It counts in no issue chip and gives the header no state.
**Percents without limits** (#422, T28-003) are such thresholds: they are set and none is in force. Every mark that they are for MUST be unjudged in the same way, on the shared scale too; a target that
applies stays. A **stat**'s tile then MUST NOT have a coloured ground, figure or trend, a colour of its own neither: the figure is in the text's colour and the trend `text-muted`, a cell of a wall is the neutral (T22-004), and "No thresholds" stands
in the accessible name, the tooltip, the Inspector, the table view and the CSV. A colour or a state by a value mapping stays.
Such a mark MUST keep its panel from being ok, whatever the others are.

#### T22-033 — Bullet
**MUST** — A bullet tile is a horizontal (default) or vertical bar on the scale:
- **qualitative ranges**: the threshold bands, full thickness, in their state colours at 18 % alpha
  (OK bands `surface-2`), with the value's band at 30 %, each non-OK one with a 2 px edge in its full
  colour; without thresholds, one `surface-2` range; the whole bar is a groove (T22-001);
- the **measure bar**, one third of the thickness, centred: the state colour or the series colour;
- the **target**, a 2 px line, two thirds of the thickness, in `text-primary`, with the label
  `target <v>` in the tooltip and the table view;
- the baseline ghost as a dashed `text-muted` tick of full thickness;
- the name left (horizontal) or under (vertical), the value right with the glyph when non-OK, and, with
  a target, `▲ 12 % vs target` or `▼ 12 % vs target` in `text-secondary`; the arrow is in the state
  colour only when the miss is on the threshold's bad side (`direction`).

Bullet tiles in a grid share one scale, but for those with their own (T22-032); a single tile has a 5-tick value axis.

#### T22-034 — Gauge and bullet interactions
**MUST** — Both follow the stat's row of §4.3: a click, Enter or Space selects the tile's key
(T22-008) and sends `{type:'mark'}` with `kind: 'gauge' | 'bullet'`, `target` and the scale; there
is no filter (a single value has no category). In a grid, arrows move the tile focus in reading
order, Shift+arrows brush tiles (`pick` `brush`), and Esc clears (T22-010). The crosshair is n/a with
`Values are reduced over <window>`. The table view and CSV have `name, value, target, min, max,
state, baseline, delta, drawn`. On a panel with field formats or own scales ([T28](T28-field-configuration-and-import.md), v39) the
table view of every kind here shows its numbers as the marks do, in the order of the raw values, and the CSV keeps them raw. Summary facts as T22-014, with `target` in the current-value text.

#### 4.8.1 Marks and 3D forms (T22-021, T22-022)

| Kind | 2D marks (#69) | 3D form | X | Y (up) | Z | 3D budget |
|---|---|---|---|---|---|---|
| gauge | M5 track, value arc and band ring; M1 ticks; M8; M9 | **Extruded arcs in an entity grid**: each tile's arc an M11 ring-segment prism standing upright (depth 15 % of its radius), the band ring a lower prism behind it | grid column | the arc's plane | grid row | 64 tiles |
| bullet | M3 ranges, measure and target; M1 axis; M8; M9 | **Extruded bullets in an entity grid**: the measure an M11 box along X, the ranges low translucent slabs, the target a thin upright plane | the value | the measure's thickness | grid row (one bullet per row) | 64 rows |

The entity grid is ⌈√n⌉ columns in sort order, row-major (bullets: one per row). The stat's own 3D
form is [T29](T29-3d-forms-of-the-metrics-kinds.md)'s stat columns, on the same floor grid. The morph (T22-022: T27-011, T27-012) raises
each 2D tile into its prism; selection, focus and the issue chip carry over, non-OK tiles stay lit and
the others fog (T22-023). A single tile is a grid of one.

#### 4.8.2 Board spec: the gauge version

The **gauge version** is the next free board spec version ([T24](T24-geo-schematic-and-widget-panels.md)
§5.0), an identity upcast. The kind enum gains `gauge` and `bullet`; an older server refuses them with
`board.vis.kind.invalid` ("This server does not support gauge panels yet").

| Key | Values | Default | Kinds |
|---|---|---|---|
| reducer, sort, layout, baselineOffset, queryType | as §6.1 and §6.5 | as stat | gauge, bullet |
| min, max | as §6.1 | auto (T22-028) | gauge, bullet |
| target | number, \|v\| ≤ 1e15 | absent | bullet, auto |
| bands | bool | true | gauge |
| orientation | `horizontal`\|`vertical` | `horizontal` | bullet |

`target` outside an explicit [min, max] (both set) is `board.options.target.invalid`. A kind change
keeps the valid keys (`keepOptions`): stat ↔ gauge ↔ bullet keep `reducer`, `layout`, `min`, `max`;
`target` survives only to bullet or auto.

**Import (VIZ-060):** a gauge panel → `gauge`, with min, max and thresholds; show-threshold-markers →
`bands`; several values → `layout: 'grid'`; text size and orientation are dropped with a note. A
single-value panel with a target field maps `target` to bullet.

#### 4.8.3 The panel editor

`GaugeOptionsField` and `BulletOptionsField`, in the editor's side column like the stat's: Reducer,
Query type, Layout, Min/Max (number fields with the §6.1 errors and the auto value as placeholder),
and Bands (gauge), or Target (a number field with the panel unit as suffix, and the error inline) and
Orientation (bullet). A notice under the kind select when Auto would give a bullet: `Auto shows a
bullet: the panel has a threshold`. The T22 §4.7.9 quality bar applies (dense, 4–6 px radii, both
themes and forced colours, keyboard, reduced motion).

#### 4.8.4 Performance budget

| Case | Target | Gate |
|---|---|---|
| 64 gauge or bullet tiles | ≤ 4 ms per frame (engine); p95 ≤ 8 ms (Canvas 2D) | `bench:frame-gallery`, `bench:frame-interim-categories` |
| Morph and orbit, 64 tiles | T27-012 (≤ 300 ms, ≥ 55 fps p50); orbit median 60 fps on (b) | `bench:morph-3d` |

#### 4.8.5 Tests

| Gate | Expected |
|---|---|
| `unit:autovis-table` (row 7) | With `bullet` available: one value with thresholds → `bullet`; with only a `target` → `bullet`; with neither → `stat`. Without `bullet`: all three → `stat`. A board `auto` panel stored before the gauge version stays `stat` |
| `unit:gauge-plan` | 87 % → scale 0–100; 3.2 → 0–5; −4 with max 10 → −4–10; value 87 and `target` 120, no unit → 0–200; 87 % with target 95 % → 0–100; bands for steps watch 80, failing 90 over 0–100 → [80, 90) watch, [90, 100] failing, with the value's band at full alpha |
| `unit:bullet-plan` | value 70, target 80, thresholds below (watch 75): the measure in the watch colour, `▼ 12.5 % vs target` with the arrow in the watch colour; above direction, same numbers → the arrow in `text-secondary` |
| `unit:board-spec-gauge` | The gauge version's fixtures in TS and Go; `target` on stat → `board.json.unknownKey`; `target` 150 with min 0 and max 100 → `board.options.target.invalid`; `bands` on bullet → unknown; the previous version upcasts unchanged |
| `golden:gallery`, `golden:interim-gallery` `gauge`, `gauge-grid`, `bullet`, `bullet-grid` (and greyscale) | T1 = T2 = Canvas 2D; in greyscale, bands and states differ by glyph and alpha |
| `golden:3d-forms` `gauge-3d`, `bullet-3d` | T1 = T2; occlusion between two poses; non-OK tiles lit, others fogged |
| `e2e:board-gauge` | A gauge panel draws a gauge; the same query on `auto` with a threshold in the editor preview draws a bullet; a tile click opens the Inspector with value, target and state; `Shift+T` lists `target`; the ghost tick sits at b |
| `e2e:morph-3d` | Gauge and bullet panels morph and return as T22-022 |

#### 4.8.6 Implementation issues (build order)

| # | Issue | Depends | Covers |
|---|---|---|---|
| D1 (#430) | Gauge and bullet model, auto-vis row 7, the gauge version | #413 (`niceMax`: whichever of #415 and D1 lands first adds it) | VIZ-039, VIZ-065 r7; T22-031; `unit:autovis-table`, `unit:gauge-plan`, `unit:bullet-plan`, `unit:board-spec-gauge` |
| D2 (#431) | Gauge and bullet panels on the GPU engine with the Canvas 2D fallback, Inspector, table view, editor | D1, #69 (M5, M3, M8, M9), #415 | VIZ-096, VIZ-097, VIZ-102; T22-021, T22-023, T22-032 to T22-034; goldens, `e2e:board-gauge` |
| D3 (#432) | 3D forms and morph for gauge and bullet | D2, #94, #420 | VIZ-031, VIZ-086; T22-022; `golden:3d-forms`, `e2e:morph-3d`, `bench:morph-3d` |

### 4.9 Grouped and stacked bar charts (#167)

A bar chart with `groupBy` splits each category into groups: side by side (`groupMode: 'grouped'`),
stacked (`stacked`) or stacked to 100 % (`percent`). It keeps everything of §4.1 to §4.4: one mark
per series, keyed by its series key, reduced, named, capped, selected and filtered as T22-003 to
T22-014 say, with the additions below. Without `groupBy` nothing changes. The ungrouped bar chart's
own 3D form is #404's.

#### T22-035 — Groups and slots
**MUST** — A mark's **category** is its effective label's value (T22-005) and its **group** is its
`groupBy` value, or the absent marker `groupBy absent` (T22-004 form). `groupBy` equal to the
effective label is `board.options.groupBy.invalid`. The effective label is found without `groupBy`
(T22-005 skips the group label), so `sum by (version, region)` grouped by `region` has `version`.
Categories, groups and slots are told apart by **structural keys**, never by names (#434): a value
is absent, `''` or its raw text, so an empty value is its own category or group, named
`<label>=""` (an absent one `<label> absent`, a literal `region absent` quoted), and a group
generated by the slot rule below never meets a literal value with the same name (names still
equal get T22-004's ` (1)`, ` (2)`). Groups are ordered by the sum of \|value\| over the panel
(descending, overflow-safe), then by name, then by key. If two series fall into one (category, group) **slot**, their
group names are told apart by T22-004's shortest distinguishing label set (`eu · pod="a"`,
`eu · pod="b"`), so they become two groups. Marks are never merged, except into the `other ± (n)`
segments of T22-037. The group cap (T22-036) runs first, once per result; the categories are built
from the drawn groups' marks only (a category whose marks are all in omitted groups is dropped, and
an empty slot draws nothing). The category cap (T22-006) then runs on categories: a category's value
is its stacked total (stacked, percent) or its largest \|value\| (grouped), compared overflow-safe,
and its state is the worst of its marks. Each category band is at least max(14 px, 6 px × drawn
groups) (grouped) or 14 px (stacked).

#### T22-036 — The group cap keeps the signal
**MUST** — Grouped mode draws at most 7 groups (`CATEGORY_PATTERNS` holds 7). Over 7, the drawn
set is chosen in this order, each step adding groups only while slots remain:
1. the group holding the panel's maximum finite value, then the group holding its minimum;
2. the groups holding a mark in the worst non-OK state present, by their count of such marks
   (descending), then group order;
3. the remaining groups in group order.

Drawn groups keep group order. The meter (VIZ-005, VIZ-027) states only what was kept:
`showing 7 of 10 groups; kept max (us), min (ap), 5 of 8 groups with failing; 3 groups with failing
not shown`. When one group holds both extremes it reads `kept max and min (us)`. Omitted groups stay
in the table view and CSV, with `drawn` = `no`. Stacked and percent modes have no group cap: they
merge by T22-037.

#### T22-037 — Stacks and `other ±`
**MUST** — In a stack, positive values pile up from 0 and negative values pile down from 0, each in
group order, so a +2 and a −2 never cancel. A segment of group index ≥ 7, or one thinner than 6 px,
merges into **`other + (n)`** at the top of the positive pile or **`other − (n)`** at the bottom of
the negative pile, with `OTHER_PATTERN` and members (T22-004). The exception is a segment in a non-OK
state: it is never merged, is drawn at its true size (at least 1 device px), and has its glyph on a
leader line (T22-023). An `other ±` thinner than 6 px gets a leader-line label. In `percent` mode each
segment is its share of the category's total; a negative or non-finite drawn part makes the whole
panel `stacked` (one value axis), with the notice `Negative values: shown as stacked`. A non-finite
part is never piled (it is listed as no data). An `other ±` is keyed `other+:`/`other-:` and the
category key, with state null. Totals are overflow-safe (#434): a sum is kept as `scale × sum`
(`scale` the largest \|part\|), the value scale bounds every domain end, mark and pile end so
every position and extent is at most 1 in units (with fixed bounds, the fixed ends alone set it and
every mark and pile end is clamped to them before it is put in units, so a nonzero fixed span never
underflows), pixel positions are clamped to the axis after
the ratio, so a 1e308 pile, a tiny span or a fixed range far below the values lays out finite;
`outside` counts compare the unclamped totals, and a clipped part is never merged by its size. A
total that overflows reads `≥`. The stacked total is a `text-secondary` label at the end of each
pile when `valueLabels` is on.

#### T22-038 — Group identity
**MUST** — (VIZ-067.) Each drawn group i has `CATEGORY_PATTERNS[i]` and, without thresholds, the
colour `series-{1 + (xxh3(group value) mod 8)}`; with thresholds, every mark takes its state colour
(T22-004) and keeps its group's pattern over the fill at 35 % alpha. The legend lists the groups
(swatch, pattern, name) and `other ±: a, b, c` with their members. A grouped bar also shows its
group's name in its value label when the band is at least 48 px wide. In greyscale every group and
state stays distinct.

#### T22-039 — Grouped interactions
**MUST** — Clicking or pressing Enter on a bar or segment applies its **pair set**, the category
label pair and the `groupBy` pair, as one board filter action (T22-007): if both are already filters,
both are removed; otherwise both are set, each replacing a filter with the same key, with one re-run.
Without a category label or a `groupBy` value the click filters on the pair that exists, and the
tooltip names the missing one. `other ± (n)` filters nothing (T22-007 aggregates). Selection,
dimming and the Inspector follow T22-008 (`InspectTarget` gains `group: string | null`).
- **Keyboard** (T22-010): arrows along the category axis move between categories; the perpendicular
  arrows move through the category's bars or segments in draw order; Shift extends the brush in both.
- **Tooltip:** category, group, value, and in a stack `total 140 (3 parts)`.
- **Table view and CSV:** `name, group, value, baseline, state, drawn, shown as`, one row per mark
  before any cap. `shown as` is `other + (3)` for a merged member.

**Until E2 (#435) draws them** (#434), a grouped, stacked or percent bar chart shows the focusable
notice `Grouped and stacked bars arrive in a later build; open the table view for the values` in
place of the frame (never flat bars): nothing counts as drawn, the meter reads `showing 0 of N`,
and Shift+T opens the table of every mark. The fit already plans what E2 draws (`GroupedFit`).

#### 4.9.1 Marks and 3D forms (T22-021, T22-022)

| Mode | 2D marks (#69) | 3D form | X | Y (up) | Z | 3D budget |
|---|---|---|---|---|---|---|
| grouped | M3 bars with the shader patterns; M8; M1 thresholds and ghost | **Grouped 3D columns**: an M11 box per mark | category | value | group lane | 200 categories × 7 groups |
| stacked, percent | M3 segments; M8; M1 | **Stacked 3D columns**: a box per segment piled as in 2D, on one row; the **Spread** preset moves each group's segment to its own lane (the grouped form), and **Stack** brings it back | category | stacked value | one row, or group lane after Spread | 200 × 8 piles |

Threshold lines become translucent planes across X and Z. The morph (T22-022) raises each bar into its
box and, for grouped bars, slides each group back to its lane as it rises. `other ±` boxes keep
`OTHER_PATTERN` on their faces. Non-OK boxes stay lit and the others fog (T22-023). The category
matrix's 3D columns (VIZ-080) are #157's: two category labels without groups.

#### 4.9.2 Board spec: the grouped-bars version

The **grouped-bars version** is board spec v30 (#434;
[T24](T24-geo-schematic-and-widget-panels.md) §5.0), an identity upcast; an older server refuses the
keys with `board.json.unknownKey` ("This server does not support grouped bars yet"). The bar
chart's keys in rule order are `…, max, groupBy, queryType, groupMode`; its modes are
`OPTION_VALUES.barGroupMode` (Go `barGroupModes`), and the histogram keeps its own `stack` and
`overlay` (T21 §5), so neither kind takes the other's values. `groupBy` `''`, not a label name, or
equal to a non-empty `categoryBy` is `board.options.groupBy.invalid`; a non-string `groupMode` is
`board.json.type`. A kind change keeps valid values only, then drops a `groupBy` equal to the kept
`categoryBy` and a `groupMode` left without `groupBy`.

| Key | Values | Default | Kinds |
|---|---|---|---|
| groupBy | absent, null or a `FILTER_LABEL` key (not the effective label) | absent (ungrouped) | barchart |
| groupMode | `grouped`\|`stacked`\|`percent` (only with `groupBy`) | `grouped` | barchart |

`groupMode` without `groupBy` is `board.options.groupMode.invalid`. A kind change to pie drops both.
**Import (VIZ-060):** a bar chart's stacking off, normal or percent → `groupMode` `grouped`, `stacked`
or `percent`, with `groupBy` the second label of its series; a stacked time series is T27's.

#### 4.9.3 The panel editor

`BarchartOptionsField` gains a **Group by** select (the preview's label keys other than the category
label, with `None`) and, once set, a **Mode** segmented control (Grouped, Stacked, 100 %). With more
than 7 groups in grouped mode the field shows `10 groups: 7 drawn (max, min and failing kept)`. The
T22 §4.7.9 quality bar applies.

#### 4.9.4 Performance budget

| Case | Target | Gate |
|---|---|---|
| 200 categories × 7 groups (1 400 bars) | ≤ 4 ms per frame (engine); p95 ≤ 8 ms (Canvas 2D) | `bench:frame-gallery`, `bench:frame-interim-categories` |
| `barchartModel` with groups, 2 000 series | ≤ 16 ms on the main thread | `unit:grouped-plan` |
| Morph and orbit, 1 400 boxes | T27-012; orbit median 60 fps on (b) | `bench:morph-3d` |

#### 4.9.5 Tests

Fixture `grouped`: versions 2.29–2.33 × regions eu, us, ap (15 series), values from `byVersion`
scaled by region 1, 0.5 and 0.25; `grouped10`: 5 versions × 10 regions r0…r9 where r0 holds the minimum, r8
the only failing value and r9 the maximum.

| Gate | Expected |
|---|---|
| `unit:grouped-plan` | `grouped` → 5 categories, 3 groups in order eu, us, ap; bands 18 px; each bar keyed by its series key. Two series in slot (2.31, eu) differing by `pod` → groups `eu · pod="a"` and `eu · pod="b"` |
| `unit:group-cap` | `grouped10` → 7 groups: r9 (max), r0 (min), r8 (failing), then the first 4 other groups in group order; text `showing 7 of 10 groups; kept max (r9), min (r0), 1 of 1 group with failing`. Ten groups of which eight hold failing values and a ninth the maximum → max, min, 5 failing groups; `5 of 8 groups with failing; 3 groups with failing not shown` |
| `unit:stack-other` | Stack [80, 15, +2, −2, −30] at 1 px per unit → `other + (1)` on top and `other − (1)` below, each with a leader label and its member; the same with the +2 segment failing → drawn at 2 px with its glyph, not merged. Percent with a −2 part → stacked, with the notice |
| `unit:category-colour` (grouped) | Without thresholds, each group's colour is `series-{1 + hash mod 8}` and its pattern `CATEGORY_PATTERNS[i]`; with thresholds, state colours and group patterns |
| `unit:barchart-keys` (grouped) | ArrowDown within a category moves through eu, us, ap; ArrowRight moves to the next category's first bar; Shift brushes across both |
| `unit:board-spec-grouped` | The version's fixtures in TS and Go; `groupMode` without `groupBy` → `board.options.groupMode.invalid`; `groupBy` equal to `categoryBy` → `board.options.groupBy.invalid`; the previous version upcasts unchanged |
| `e2e:bars-filter` (grouped) | With `f=version=2.31` set, clicking (2.31, eu) sets both pairs; clicking again removes both; with `f=region=us` set, clicking (2.31, eu) → `version=2.31`, `region=eu`; clicking `other + (1)` adds nothing and shows the T22-007 text |
| `e2e:grouped-table-view` | `Shift+T` on `grouped10` lists 50 rows with `group`; the 15 rows of r5, r6 and r7 read `drawn` `no`; the CSV matches |
| `golden:gallery`, `golden:interim-gallery` `barchart-grouped`, `barchart-stacked`, `stack-small`, `barchart-percent` (and greyscale) | T1 = T2 = Canvas 2D; in greyscale, groups differ by pattern and name; `stack-small` (80, 15, 2, 2, 1 at 100 px) shows one `other + (3)` segment with a leader label |
| `golden:3d-forms` `barchart-grouped-3d`, `barchart-stacked-3d` | T1 = T2; occlusion between two poses; Spread puts each group on its own lane; non-OK boxes lit |
| `e2e:morph-3d` | Grouped and stacked panels morph and return (T22-022); Spread and Stack keep the selection |

#### 4.9.6 Implementation issues (build order)

| # | Issue | Depends | Covers |
|---|---|---|---|
| E1 (#434) | Grouped and stacked bar model: groups and slots, the group cap, stacks and `other ±`, names, the grouped-bars version | #173's bar chart (landed) | VIZ-005, VIZ-037; T22-035 to T22-037; `unit:grouped-plan`, `unit:group-cap`, `unit:stack-other`, `unit:board-spec-grouped` |
| E2 (#435) | Grouped and stacked bars on the GPU engine with the Canvas 2D fallback: patterns, legend, filters, keys, Inspector, table view, editor, import | E1, #69 (M3 with patterns, M8) | VIZ-037, VIZ-066, VIZ-067, VIZ-102; T22-021, T22-023, T22-038, T22-039; goldens, `e2e:bars-filter`, `e2e:grouped-table-view` |
| E3 (#436) | Grouped and stacked 3D columns with Spread and Stack, and the morph | E2, #94, #420 | VIZ-031, VIZ-086; T22-022; `golden:3d-forms`, `e2e:morph-3d`, `bench:morph-3d` |

## 5. Interfaces

### 5.1 Seam types (every field `readonly` in the files)
```ts
// client/src/data/frames.ts — additions
export type Reducer = 'last' | 'first' | 'mean' | 'min' | 'max' | 'sum' | 'count';
export interface Mark { key: string; labels: Record<string, string>; name: string; value: number;
  state: State | null; baseline: number | null; anomaly: number | null }  // anomaly: null until Epic #9
export interface CategoryRow extends Mark {
  members: { key: string; labels: Record<string, string>; name: string; value: number }[] | null }  // non-null only on other (n)
export interface StatTile extends Mark { spark: { timestamps: Float64Array; values: Float64Array } | null }
export type FrameData = /* existing */
  | { kind: 'categories'; categories: CategoryRow[]; coverage: Coverage }
  | { kind: 'stats'; tiles: StatTile[]; coverage: Coverage };
export interface Coverage { total: number; drawn: number;            // pre-cap N, drawn X
  keptMin: boolean; keptMax: boolean; keptWorst: number; omittedWorst: number; worstState: State | null;
  outside: number; duplicates: number; conflicts: number;                                                   // values outside a fixed range
  query: Completeness; baseline: Completeness | null;                // decode.ts Completeness, as received
  unknown?: { reason: 'oldServer' } | { reason: 'tagsStale'; count: number } | { reason: 'paged'; pages: number };   // list widgets (T24-024, T24-033); absent = today
  staleAtMs?: number | null;                                          // list widgets: a failed refetch kept the snapshot
  geo?: Record<'notPlaced' | 'ambiguous' | 'locationsUnavailable' | 'outsideMap' | 'noValue' | 'infinite' | 'outOfRange', number>;  // geomap (T24 §4.11); absent = today
  area?: { outside: number; unlocated: number; unapplied: number };  // the map area (T24-098, §4.15); absent = today
  categories?: CapCounts;                                             // a grouped bar chart's category cap (T22-035, #434); absent = today
  groups?: GroupCoverage }                                            // its group cap (T22-036); absent = no group omitted
type CapCounts = Pick<Coverage, 'total' | 'drawn' | 'keptMin' | 'keptMax' | 'keptWorst' | 'omittedWorst' | 'worstState'>;
interface GroupCoverage { total: number; drawn: number; keptMax: string | null; keptMin: string | null;
  worstState: ThresholdState | null; worstGroups: number; keptWorstGroups: number }  // names of the kept groups
// FrameDataIssue adds { code: 'parts'; parts: number } | { code: 'cap'; count: number; max: number }

// client/src/engine/api.ts — additions
export type VisKind = 'line' | 'bars' | 'heatmap' | 'stat' | 'barchart' | 'pie';   // barchart in I1 (ADR-0028), pie in I3; #155 adds table, bargauge (§4.7), #165 gauge, bullet (§4.8)
type Ov = { ghost: boolean; anomaly: boolean };                              // §4.3 toggles
export type VisSpec = /* existing line | bars | heatmap */
  | ({ kind: 'stat'; title: string; unit: Unit;                              // absent keys = today
      colourMode?: 'value' | 'background' | 'none'; textMode?: 'auto' | 'value' | 'valueAndName' | 'name';
      graphMode?: 'sparkline' | 'none'; orientation?: 'auto' | 'horizontal' | 'vertical';
      valueRange?: ValueRange;                                                // sparkline value axis; absent = auto
      baselineOffset?: '1h' | '1d' | '7d' | '28d' } & Partial<Ov>)            // the tile readout's `<b> 1 d ago` (ADR-0051)
  | ({ kind: 'barchart'; title: string; unit: Unit; orientation: 'horizontal' | 'vertical';
      valueLabels: boolean; names?: 'hidden';                                 // names: set by the fit (ADR-0028)
      valueRange?: ValueRange; thresholds?: ThresholdLine[] } & Ov)           // ghost: dashed `text-muted` (no `text-secondary` token)
  | ({ kind: 'pie'; title: string; unit: Unit; donut: boolean; style?: 'clean' | 'dial' | 'raised' | '3d'; labels: 'percent' | 'value' | 'name' | 'none' } & Ov);
export interface MarkEvent { source: 'pointer' | 'keyboard'; key: string; index: number;
  xCss: number; yCss: number; rows: HoverRow[] }
export interface PickEvent { keys: string[]; gesture: 'click' | 'brush';
  source: 'pointer' | 'keyboard' }                                          // keys [] = an empty click (source: ADR-0029)
// FrameEvents adds  mark: MarkEvent | null;  pick: PickEvent
// FrameSummary.valueAxis: a stat with a sparkline reports its sparkline axis (was null for stat)
// FrameSummary gains coverage?: Coverage (copied from categories/stats data; absent for other kinds),
//   namesHidden?: true and valuesHidden?: true (barchart; ADR-0028)

// Payload for the T25 Inspector host: the InspectorTarget member {type:'mark'; target: InspectTarget}; members per T25-011
// In client/src/inspector/types.ts (amended by #173 Part 3a): panelId null on Explore, query null before a run;
// `kind` is 'barchart' in I1; I2 adds 'stat' (a tile, ADR-0051); I3 adds 'pie'
export interface InspectTarget { panelId: string | null; kind: 'barchart' | 'stat' | 'pie'; title: string; mark: Mark;   // stat in I2 (#174), pie in I3 (#175); #167 adds group: string | null (T22-039)
  members: CategoryRow['members'];   // aggregate: the Inspector shows members[0] as `<name> (in other)` plus the list
  unit: Unit; window: TimeWindow; query: { lang: 'promql' | 'logql'; text: string } | null }
```

| Kind | Accepts |
|---|---|
| barchart | `categories`, at most 200 |
| pie | `categories`, at most 6, each ≥ 0 (amended by #175, [ADR-0051](../adr/0051-chart-seam-stat-tiles.md): the `other (n)` aggregate keeps the key `other:pie`; a pie part that is negative or not finite is the issue `parts`; every engine lays out with `pieLayout`, wedges clockwise from 12 o'clock, a donut's hole and the tilt by `style`; a non-OK part never merges into `other (n)`, T22-023) |
| stat | `scalar` or `series` (as today), or `stats` with 1–400 tiles (ADR-0097) |

Tiles are laid out in ⌈√n⌉ columns, or as T22-004's steps say where those have no room. `horizontal` puts them all in one row and `vertical` all in one column (amended by #174, [ADR-0051](../adr/0051-chart-seam-stat-tiles.md): `statGrid`, whole-pixel edges and a `space-1` gap, shared by every engine and the tiles' DOM buttons; with `colourMode: 'value'` every value shines in its state's hue, and `background` fills the tile with it, §4.2).

### 5.2 TS transforms (`client/src/vis/reduce.ts`)
```ts
export type Sort = 'valueDesc' | 'valueAsc' | 'label' | 'none';
export function reduceSeries(s: SeriesFrame, r: Reducer): number;
export function effectiveLabel(series: readonly SeriesFrame[], categoryBy: string): string | null;
export function mergeDuplicates(series: readonly SeriesFrame[], source: 'instant' | 'range'):
  { series: SeriesFrame[]; duplicates: number; conflicts: number };   // T22-003 via the shared mergeKey (vis/merge.ts)
export interface CategoryResult { rows: CategoryRow[]; label: string | null; duplicates: number; conflicts: number;
  baseline: { duplicates: number; conflicts: number } | null }
export function categoryRows(r: ExploreResult, base: ExploreResult | null, o: { reducer: Reducer;
  categoryBy: string; sort: Sort; thresholds: Thresholds | null }): CategoryResult;
export function statTiles(r: ExploreResult, base: ExploreResult | null, o: { reducer: Reducer;
  layout: 'single' | 'grid'; sort: Sort; thresholds: Thresholds | null }): StatTile[];
export function resolveBounds(min: number | undefined, max: number | undefined, auto: ValueRange): ValueRange;
export function capMarks<M extends Mark>(sorted: M[], cap: number): { drawn: M[]; kept: { min: boolean; max: boolean; worst: number } };
export interface TableView { columns: string[]; rows: { key: string; drawn: boolean; cells: string[] }[] }   // #216 Part 2a
export interface PanelRows extends TableView { rows: { key: string; mark: Mark; drawn: boolean; shownAs: string; cells: string[] }[] }   // key = mark.key
// panelCsv(t: TableView): string — the same output for PanelRows
export type TableKind = 'barchart';                     // I2 adds 'stat', I3 'pie'
export function coverageText(c: Coverage, timeZone?: string): string;   // default: the browser's zone
export function panelRows(kind: TableKind, all: Mark[], drawn: readonly (CategoryRow | StatTile)[], unit: Unit): PanelRows;
// member→aggregate map = every drawn row's members; drawn = yes if the key is drawn itself or is a member of a drawn aggregate;
// `shown as` = its own display name, the aggregate's name (e.g. `other (4)`) for members, or empty when not drawn
export function summaryFacts(kind: TableKind, title: string, r: ExploreResult, all: Mark[], unit: Unit,
  baseline: Completeness | null): SummaryFacts;   // current, change, extent and baselineRatio all null when no mark is finite
```

## 6. Data & storage

### 6.1 Board spec v3 (OpenAPI `Vis.options`, Go `internal/spec`, TS `boards/spec.ts`)
`Vis` gains `options` (`additionalProperties: false`). The kind enum adds barchart and pie. The validators check `options` against the shape of its kind first, when the `vis` object closes (so `options` may come before `kind`): a key the kind does not allow is `board.json.unknownKey` before any type check of its value; an invalid kind skips the check, and the rules report the kind (amended by #173 Part 1).

| Error | When |
|---|---|
| `board.json.unknownKey` | the key is not allowed for the kind |
| `board.options.<key>.invalid` | a bad enum value; a `min`/`max` that is not finite or has \|v\| > 1e15; a non-empty label key that fails `FILTER_LABEL` |
| `board.options.max.invalid` | both set and `min` ≥ `max` |

**A kind change** (amended by #173 Part 3a) keeps only the options the new kind allows with a valid value: `optionValueValid(kind, key, value)` (the validator's own shape and rules on that key alone), then `max` is dropped when `min` ≥ `max`, and `textMode` when it is `value` with the `grid` layout (`keepOptions`, `boards/options.ts`). A stat's `orientation: 'auto'` is not kept on a change to the bar chart.

**Bounds mapping:** `resolveBounds(min, max, auto)` gives the `valueRange` that a barchart and a stat sparkline (VisSpec `valueRange`) use. The auto bounds are the ADR-0022 auto domain: drawn values and thresholds, or the stat's spark values.
- An absent bound takes its auto value.
- Only `min` set and `min` ≥ auto max: max = min + (auto max − auto min, or 1 when that is 0).
- Only `max` set and `max` ≤ auto min: min = max − (the same span).
- Both set: they are already valid (`min` < `max`).
- Values outside the range draw clipped at the edge, and the coverage note says `K values outside the fixed range`.
- A user camera pin (#93) wins for the session.
- A pie drops the bounds, with an import note.

A later key addition bumps `schema_version`, with an identity upcaster (T11-016) and a `vN-full.json` fixture.

| Key | Values | Default | Kinds |
|---|---|---|---|
| reducer | Reducer | `last` | barchart, pie, stat, auto (§4.5 row 11) |
| baselineOffset | `1h`\|`1d`\|`7d`\|`28d` | absent | barchart, stat |
| categoryBy | absent or `''` (= unset, use the effective label), else a `FILTER_LABEL` key | absent | barchart, pie |
| sort | Sort | `valueDesc` | barchart, pie, stat |
| orientation | `horizontal`\|`vertical`; stat also `auto` | barchart `horizontal`, stat `auto` | barchart, stat |
| valueLabels | bool | true | barchart |
| min, max | number, \|v\| ≤ 1e15, each optional | absent (auto) | barchart, stat |
| donut, labels | bool; `percent`\|`value`\|`name`\|`none` | true; `percent` | pie |
| pieStyle | `clean`\|`dial`\|`raised`\|`3d` (§4.2, from board spec v35) | `dial` | pie |
| parts | bool (values are parts of a whole) | false; true on an imported pie | auto, pie |
| layout | `single`\|`grid` (`single` with more than one series after reduction is planned as `grid`; if `textMode` is `value`, it is promoted to `valueAndName`) | `single` | stat |
| colourMode | `value`\|`background`\|`none` | `background` (`value` before 1.35-rc) | stat |
| textMode | `auto`\|`value`\|`valueAndName`\|`name` (`auto`: `value` for one tile, `valueAndName` in a grid; `value` with `layout: 'grid'` is invalid) | `auto` | stat |
| graphMode | `sparkline`\|`none` | `sparkline` | stat |

### 6.2 Board spec v8, the units version (OpenAPI `Vis.unit`, Go `internal/spec`, TS `boards/spec.ts`)
`Vis` gains `unit`, a `PanelUnit` (`additionalProperties: false`): `id` required, `suffix` optional. The rules, in Go `vis()` and TS `checkBoardSpec`, after the legend and before the options:

| Condition | Pointer | Key |
|---|---|---|
| a unit on a widget kind | `…/vis/unit` | `board.json.unknownKey` |
| `id` not in the catalogue (T22-016) | `…/vis/unit/id` | `board.unit.id.invalid` |
| `id` `custom` without a suffix; or another `id` with one | `…/vis/unit` (absent); `…/vis/unit/suffix` | `board.unit.suffix.invalid` |
| a suffix of 0 or more than 16 code points, or with a Unicode `White_Space` or `Cc` code point | `…/vis/unit/suffix` | `board.unit.suffix.invalid` |

Versions 1 to 7 decode unchanged into the units version (the identity upcast, [T11-016](T11-postgres-schema.md#t11-016--document-upcasters-are-golden-tested)); an older server reads none of it (`ErrSchemaTooNew`) and refuses a `vis.unit` with `board.json.unknownKey` at the panel's `…/vis/unit`, which the client shows as "This server does not support panel units yet". The number is the next free one ([T24](T24-geo-schematic-and-widget-panels.md) §5.0; v8 when it landed).

### 6.3 Board spec v10, the legend-name version (OpenAPI `Vis.legendFormat`, Go `internal/spec`, TS `boards/spec.ts`)
`Vis` gains `legendFormat`, a string (T22-018). The rules, in Go `vis()` and TS `checkBoardSpec`, after the unit and before the options:

| Condition | Pointer | Key |
|---|---|---|
| a template on a widget kind | `…/vis/legendFormat` | `board.json.unknownKey` |
| not a string | `…/vis/legendFormat` | `board.json.type` |
| 0 or more than 256 code points | `…/vis/legendFormat` | `board.legendFormat.invalid` |

The editor removes the key when the field is cleared. Versions 1 to 9 decode unchanged into the legend-name version (the identity upcast, [T11-016](T11-postgres-schema.md#t11-016--document-upcasters-are-golden-tested)); an older server reads none of it (`ErrSchemaTooNew`) and refuses a `vis.legendFormat` with `board.json.unknownKey` at the panel's `…/vis/legendFormat`, which the client shows as "This server does not support legend names yet". The number is the next free one ([T24](T24-geo-schematic-and-widget-panels.md) §5.0; v10 when it landed).

### 6.4 Board spec v11, the legend-list version (OpenAPI `Legend`, Go `internal/spec`, TS `boards/spec.ts`)
`Legend.mode` gains `list`, and `Legend` the optional `placement` (`bottom`, `right`) and `value` (`last`, `none`) (T22-019). The rules, in Go `legend()` and TS `checkBoardSpec`, in the legend's place (after the thresholds, before the unit):

| Condition | Pointer | Key |
|---|---|---|
| `mode` not `table`, `list` or `hidden` | `…/vis/legend/mode` | `board.legend.mode.invalid` |
| `placement` or `value` not a string | `…/vis/legend/placement`, `…/vis/legend/value` | `board.json.type` |
| `placement` or `value` with another mode | the member | `board.json.unknownKey` |
| `placement` not `bottom` or `right` | `…/vis/legend/placement` | `board.legend.placement.invalid` |
| `value` not `last` or `none` | `…/vis/legend/value` | `board.legend.value.invalid` |

The editor stores only non-defaults (`{ "mode": "list" }` for a bottom list with values). Versions 1 to 10 decode unchanged into the legend-list version (the identity upcast, [T11-016](T11-postgres-schema.md#t11-016--document-upcasters-are-golden-tested)); an older server reads none of it (`ErrSchemaTooNew`) and refuses a list legend with `board.legend.mode.invalid` at its `…/vis/legend/mode`, which the client shows as "This server does not support list legends yet". The number is the next free one ([T24](T24-geo-schematic-and-widget-panels.md) §5.0; v11 when it landed).

### 6.4.1 Board spec v41, the legend-table version (OpenAPI `Legend`, Go `internal/spec`, TS `boards/spec.ts`)
`Legend` gains `columns` (1 to 4 of `min`, `mean`, `max`, `last`, none twice; mode `table`) and `sort` (`by`: `series` or a column; `order`: `asc` or `desc`; modes `table` and `list`), and takes `placement` with `table` too (T22-019). After the rules of §6.4, whose third row holds for `placement` with `hidden` alone:

| Condition | Pointer | Key |
|---|---|---|
| `columns` with another mode than `table`; `sort` with `hidden` | the member | `board.json.unknownKey` |
| `columns` empty, with another name or with one twice | `…/vis/legend/columns` | `board.legend.columns.invalid` |
| another `by` or `order` | `…/vis/legend/sort` | `board.legend.sort.invalid` |

A total is left out: over a range it depends on the step. The editor stores only non-defaults. Versions 1 to 40 decode unchanged; an older server refuses `columns`, `sort` and a table's `placement` with `board.json.unknownKey`, which the client shows as "This server does not support this legend setting yet".

### 6.5 Board spec v14, the stat-instant version (OpenAPI `VisOptions.queryType`, Go `internal/spec`, TS `boards/spec.ts`)
`VisOptions` gains `queryType`, a string `range` or `instant`, on kind `stat` only (T22-020): another kind refuses it (`board.json.unknownKey`), another value is `board.options.queryType.invalid` at `…/vis/options/queryType`, after the other option keys. The editor stores only `instant`. Versions 1 to 13 decode unchanged (the identity upcast, [T11-016](T11-postgres-schema.md#t11-016--document-upcasters-are-golden-tested)); an older server refuses the key with `board.json.unknownKey`, which the client shows as "This server does not support instant stat panels yet". The number is the next free one ([T24](T24-geo-schematic-and-widget-panels.md) §5.0; v14 when it landed).

### 6.5.1 Board spec v25, the table-instant version (OpenAPI `VisOptions.queryType`, Go `internal/spec`, TS `boards/spec.ts`)
`queryType` (`range`, `instant`; T22-020) is allowed on kind `table` as well, with the same rules: another value is `board.options.queryType.invalid` at `…/vis/options/queryType`; on any kind but `stat`, `table` (and the gauge kinds of §4.8.2, and from v29 the bar chart, pie, bar gauge and histogram of §6.5.2) it is `board.json.unknownKey`. The editor's table options store only `instant`. Versions 1 to 24 decode unchanged (the identity upcast, [T11-016](T11-postgres-schema.md#t11-016--document-upcasters-are-golden-tested)); an older server refuses the key on a table with `board.json.unknownKey`, which the client shows as "This server does not support instant table panels yet". The number is the next free one ([T24](T24-geo-schematic-and-widget-panels.md) §5.0): v25, after v22 to v24 taken by the line draw styles, interpolation and axes (#406, #407, #408).

### 6.5.2 Board spec v29, the instant-kinds version (OpenAPI `VisOptions.queryType`, Go `internal/spec`, TS `boards/spec.ts`)
`queryType` (`range`, `instant`; T22-020) is allowed on the kinds `barchart`, `pie`, `bargauge` and `histogram` as well (#551), with the same rules: not a string is `board.json.type`; another value is `board.options.queryType.invalid` at `…/vis/options/queryType`; on any kind but `stat`, `table`, `gauge`, `bullet` and these four (`line`, `bars`, `heatmap`, `logs`, `geomap`, `stateTimeline`, `auto` and the widgets) it is `board.json.unknownKey`. No rule checks the query language. The editor's Query type (first in the four kinds' options) stores only `instant`. Versions 1 to 28 decode unchanged (the identity upcast, [T11-016](T11-postgres-schema.md#t11-016--document-upcasters-are-golden-tested)); no SQL migration. An older server refuses the key on these kinds with `board.json.unknownKey`, which the client shows as "This server does not support instant bar charts, pies, bar gauges or histograms yet", and answers 503 on a v29 head. The number is the next free one ([T24](T24-geo-schematic-and-widget-panels.md) §5.0): v29, after v28, the rank version (#543).

### 6.5.3 Board spec v35, the pie-style version (OpenAPI `VisOptions.pieStyle`, Go `internal/spec`, TS `boards/spec.ts`)
`pieStyle` (`clean`, `dial`, `raised`, `3d`; §4.2) is allowed on the kind `pie`: not a string is `board.json.type`; another value is `board.options.pieStyle.invalid` at `…/vis/options/pieStyle`; on any other kind it is `board.json.unknownKey`. Absent is `dial`, for boards of every version, and the editor stores only another one. Versions 1 to 34 decode unchanged (the identity upcast, [T11-016](T11-postgres-schema.md#t11-016--document-upcasters-are-golden-tested)); no SQL migration. An older server refuses the key with `board.json.unknownKey`, which the client shows as "This server does not support these style options yet", and answers 503 on a v35 head. The editor shows the four as small pies with their names in one radio group.

### 6.6 Board spec v15, the multi-query version (OpenAPI `Panel.queries`, `PanelQueryRef`, Go `internal/spec`, TS `boards/spec.ts`)
A data panel holds one query (`query`, unchanged) or 2 to 4 refs in `queries` (SRF-030, #204), following the `options` convention of §6.1: an optional member, validated on both sides from the shared fixtures, with an identity upcast. `PanelQueryRef` is `{ref, lang, text, legendFormat?}` (`additionalProperties: false`): `ref` `A`–`D`; `lang` `promql`, `logql` or `expression`; `text` as `query.text`; `legendFormat` the ref's series name template (T22-018 rules). The list's order is the draw and legend order; the ref is the identity and moves with its query. An `expression` names the panel's other refs and runs in the panel's data language, expanded by the client ([T07](T07-scene-query-planner.md) §4.14 v1); the server parses none of it (ADR-0015). The rules, in Go `queries()` and TS `checkBoardSpec`, after `query` and before `vis.kind`:

| Condition | Pointer | Key |
|---|---|---|
| `queries` on a widget kind (nothing else checked) | `…/queries` | `board.panel.query.forbidden` |
| both `query` and `queries` (nothing else checked) | `…/queries` | `board.panel.queries.conflict` |
| neither on a data panel | `…/query` | `board.panel.query.required` |
| fewer than 2 or more than 4 | `…/queries` | `board.queries.count` |
| on a `logs` panel | `…/queries` | `board.queries.kind` |
| a ref not `A`–`D`; else a repeated ref | `…/queries/<i>/ref` | `board.queries.ref.invalid`, `board.queries.ref.duplicate` |
| a lang outside the three; else a data lang unlike the first data ref's | `…/queries/<i>/lang` | `board.query.lang.invalid`, `board.queries.lang.mixed` |
| a text over 16 384 bytes | `…/queries/<i>/text` | `board.query.text.tooLong` |
| a legend name of 0 or more than 256 code points | `…/queries/<i>/legendFormat` | `board.legendFormat.invalid` |
| every ref an expression | `…/queries` | `board.queries.expression.only` |

One query stays `query` (the editor writes `query` for one data ref and `queries` for two or more), so versions 1 to 14 decode unchanged into the multi-query version (the identity upcast, [T11-016](T11-postgres-schema.md#t11-016--document-upcasters-are-golden-tested)); an older server reads none of it (`ErrSchemaTooNew`) and refuses `queries` with `board.json.unknownKey` at the panel's `…/queries`, which the client shows as "This server does not support multiple queries yet". The number is the next free one ([T24](T24-geo-schematic-and-widget-panels.md) §5.0; v15 when it landed, after #292's v14 (§6.5)). **Owner-level choices taken in #204:** `query` kept beside `queries` (no migration), one language per panel, no expression over an expression, no per-ref hide (a follow-up).

The panel runs each ref as its own planned query (one result set per ref) and shows them overlaid: ref A keeps its series keys, B–D take theirs XOR a per-ref constant (still `KEY_PATTERN`); a series is named by its ref's legend name, else `vis.legendFormat`, else its label set, with ` · R` when two refs give one name (`SeriesFrame.name`, read by every surface T22-018 lists). Scalars and strings are left out of the overlay. A blank ref is skipped; the first blocked or failed ref is the panel's state; an expression that names an unknown ref, an expression or no ref is the panel state `expression`.

## 7. Performance budget

Targets: 200 bars, 6 wedges, 64 tiles. `bench:frame-interim-categories` takes 50 timed draws per T22 gallery page and reports p50/p95 (report only until #68). Engine gates come with I4 (§11).

## 8. Security, tenancy & RBAC

Validated options, plain-text labels (T02-019), `f=` filters, no storage.

## 9. Failure modes & degradation

| Risk | Handling |
|---|---|
| A query lacks the filter label | Board `f=` semantics are unchanged |
| The baseline doubles query load | Runs only with an offset or the ghost on; visible-only gating and cancellation apply |
| A pie with no whole | The §4.5 rule; bars otherwise |
| The interim engine outgrows the real one | I4 gates the swap |
| #164 slips | I1–I3 wait for it |
| Tenancy | No new storage or route |

## 10. Testing

### 10.1 Test files

| Gate | File |
|---|---|
| `unit:category-*`, `unit:stat-*` | `client/src/vis/reduce.test.ts` |
| `unit:autovis-table` | `client/src/vis/autovis.test.ts` |
| `unit:barchart-plan`, `unit:barchart-fit-stages` | `client/src/vis/barchart.test.ts`, `client/src/charts/CategoryChart.test.tsx` |
| `unit:category-colour`, `unit:barchart-layout`, `-labels`, `-events`, `-selection`, `-ghost` | `client/src/engine/canvas2d/barchart.test.ts` |
| `unit:frame-coverage`, `unit:frame-data-categories` | `client/src/engine/canvas2d/Canvas2DEngine.test.ts`, `client/src/data/frames.test.ts` |
| `golden:interim-gallery`, `golden:greyscale` (bar charts) | `client/e2e/golden-gallery.spec.ts` |
| `unit:board-spec` | `client/src/boards/spec.test.ts` and Go `internal/spec` |
| `itest:planned-partition` | `server/internal/pulsusdb/prom/plan_test.go` |
| `e2e:*` | `client/e2e/panels-categorical.spec.ts`, stub BFF |

### 10.2 Fixtures
- `byVersion`: `{version=2.29…2.33}` = 40, 7, 120, 3, 15.
- `many`: 250 series with values 250…1; only the value-10 series is failing.
- `threeKeys`: 4 instant series `{a, b, c}` = {1,x,p}, {2,y,p}, {3,x,q}, {4,y,q}, values 4, 3, 2, 1 (three keys vary).
- `stat3`: thresholds above, watch 5 and failing 8; series `s1` = 9, `s2` = 5, `s3` = 1.

### 10.3 I1: Bar chart, frames, filters, selection, table view

| Test | Expected |
|---|---|
| `unit:category-reduce` | [1, NaN, 3] → last 3, first 1, mean 2, min 1, max 3, sum 4, count 2; all NaN → NaN, count 0 |
| `unit:category-cap` | `capMarks(many, 200)` (the label fit is not applied in this unit test) draws 200 rows, including the failing value-10 row and the min 1. `coverage` = {total 250, drawn 200, keptMin true, keptMax true, keptWorst 1, omittedWorst 0, worstState failing, outside 0}. The note reads `showing 200 of 250; kept min, max, 1 failing` |
| `unit:category-tiny` | `capMarks(many, 3)` keeps max 250, min 1 and the failing 10, with text `showing 3 of 250; kept min, max, 1 failing`. `capMarks(many, 2)` keeps 250 and 1, with `coverage` {drawn 2, keptMin true, keptMax true, keptWorst 0, omittedWorst 1} and text `showing 2 of 250; kept min, max; 1 failing not shown`. A plot 20 px tall (c = 1) and one 10 px tall (c = 0) both give notice `tooSmall` with the text `too small: 250 bars (min 1 1, max 250 250, 1 failing)` and no frame mounted, while `Shift+T` still lists 250 rows. `byVersion` filtered to one series at 20 px draws its one bar |
| `unit:frame-coverage` (`Canvas2DEngine.test.ts`) | Draw `many` planned as a barchart on a plot 2 800 px tall, so the label fit is 200. The `a11y` FrameSummary has `seriesTotal` 250, `seriesShown` 200, and a `coverage` equal to the data's. I4 runs the same check on the WASM engine (`unit:frame-summary-parity`) |
| `unit:coverage-text` | complete, uncapped, in range, no baseline → `100 %`; warnings [`series limit reached`], not truncated → `limited (1 warning)`, not `100 %`; current truncated → `truncated`; baseline truncated → `baseline truncated`; baseline with 2 warnings and not truncated → `baseline limited (2 warnings)` (not `baseline truncated`); `many` → `showing 200 of 250; kept min, max, 1 failing`; truncated and capped → `truncated · showing 200 of 250; …` |
| `e2e:categorical-coverage` | Four `byVersion` stubs. Complete: no meter. Warning only: `limited (1 warning)`, and the popover lists `series limit reached`. Truncated: `truncated`, and the meter's Narrow opens Explore (`/t/<tenant>/query/promql`) with the panel's query and `vis=barchart` (the bar rows, #173 Part 3b). A stat whose baseline stub is truncated: meter `baseline truncated`, delta `▲ 20 % (baseline truncated)` (I2) |
| `unit:category-colour` | `byVersion` without thresholds: every bar's colour index equals `seriesColourIndex` of its own key, and bars carry no pattern. A 300 px horizontal plot holds 21 bars, all labelled. With thresholds: state colours, `solid` and glyphs |
| `golden:interim-gallery` `barchart`, `barchart-thresholds`, `barchart-dupes`, `barchart-subset`, `barchart-cap` (each also in greyscale, `golden:greyscale`; #173 Part 2) | `barchart`: `byVersion` in series colours with names and values. `barchart-thresholds`: `byVersion` plus a −20 row, watch 30 and failing 100: state colours and glyphs, two dashed lines, the `120` and `-20` labels whole. In greyscale: `barchart-dupes` (`categoryBy: version`, series {2.31, eu} 50, {2.31, us} 70, {2.30, eu} 20) reads `2.31 · region="us"`, `2.31 · region="eu"` and `2.30` on the axis, so the bars can be told apart without colour. `barchart-subset`: case B of `unit:category-subset-names`. `barchart-cap`: `many` at ⌊extent / 14⌋ bars with min, max and the failing row |
| `unit:category-label` | `byVersion` → `version`; two varying keys → null, and a click shows `Can't filter: no category label`; the `barchart-dupes` series → names `2.31 · region="us"`, `2.31 · region="eu"`, `2.30` |
| `unit:category-duplicates` | Instant: two {version=2.31} series (key K) at the same `atMs`, 50 and 70, plus {version=2.30} = 20 → 2 rows, 2.31 = 70 with key K, `duplicates` 1, `conflicts` 1, text `1 duplicate series combined; 1 conflicts (max kept)`. Range without overlap: [1, 3] at t0, t2 and [2] at t1 → [1, 2, 3], strictly increasing, `conflicts` 0. Range with overlap: [1, 5] at t0, t1 and [4, 2] at t1, t2 → [1, 5, 2], one sample per timestamp; `summaryFacts` change is 1 → 5 at t1, with no 5 → 4 step. Selection: clicking 2.31 writes {K}, and a second panel holding K highlights it. Baseline: a duplicate pair 30 and 35 at one instant → 35 (conflict counted), matched to K, delta `▲ 100 %` |
| `unit:category-subset-names` | `categoryBy: version`. Case A: {version="2.31"} = 40 and {version="2.31", region="eu"} = 60 → `2.31 · region="eu"` and `2.31 · region absent`. Case B (a value that looks like a marker): {version="2.31"} = 40 and {version="2.31", region="∅"} = 60 → `2.31 · region="∅"` and `2.31 · region absent`, which differ. Both cases give the same names as bars (axis), as pie wedges (legend) and as a stat grid (tile names). Greyscale golden `barchart-subset` runs case B |
| `unit:category-unique-names` | `categoryBy: version`, rows A {version="2.31", region="eu"}, B {version="2.31", region="us"} and C {version='2.31 · region="eu"'}, keys ordered A < C. After disambiguation, A and C both read `2.31 · region="eu"`. The final pass gives A `2.31 · region="eu" (1)`, C `2.31 · region="eu" (2)` and B `2.31 · region="us"`. A value `other` beside an `other (4)` aggregate reads `"other"`. A value `2.31 (1)` reads `"2.31 (1)"`. All displayed names are pairwise distinct. The same holds for bars (axis), pie (legend) and a stat grid (tiles). Clicking A still selects key A only |
| `unit:board-spec` (TS and Go, same fixtures) | v3 round-trips; `options.perspective` on barchart → `board.json.unknownKey` at `/panels/0/vis/options/perspective`; `categoryBy` absent, `''` and `version` are valid, `bad key` → `board.options.categoryBy.invalid`; `min` 0 with `max` 500 is valid, `min` 5 with `max` 5 → `board.options.max.invalid`, `max` 1e16 → `board.options.max.invalid` |
| `unit:category-bounds` | auto [0, 120]: (absent, absent) → [0, 120]; (0, 500) → [0, 500]; (500, absent) → [500, 620]; (absent, −10) → [−130, −10]; auto [5, 5], (10, absent) → [10, 11] |
| `e2e:bars-bounds` | A board fixture shaped like import output: a barchart, `options` {min: 0, max: 500}, data `byVersion`. Save and reload → `FrameSummary.valueAxis` = {0, 500, manual true}. Only `max` 500 → {0, 500}. Only `min` 500 → {500, 620}, with the note `5 values outside the fixed range` |
| `unit:autovis-table` | instant `byVersion` → barchart (rule 11; pie not yet available); instant `threeKeys` → barchart, named by `seriesName`; range `byVersion` with `reducer: 'last'` → barchart; the same range without `reducer` → line (rule 14); a range histogram with `reducer` → heatmap (rule 5); a rate-rewritten bare counter with `reducer` → line (rule 6) |
| `e2e:bars-filter` | `byVersion`: bars ordered 120, 40, 15, 7, 3; click `2.31` → `f=version=2.31` and its chip, with one re-run (I1 interim, #173 Part 3b: no request until panel queries read `f=`, #193); click again → removed. With `f=version=2.30` set, clicking `2.31` → `f=version=2.31` (replaced) |
| `e2e:bars-inspect` | clicking `2.31` opens the Inspector with `version=2.31` and `120`; its chip opens Explore with `{version="2.31"}` (the label chip needs T25 I3) |
| `e2e:categorical-interactions` | `byVersion` focused with Tab → focus index 0 (`2.31`); ArrowRight ×2 → `mark` index 2 (`2.33`) and the mirror's `aria-activedescendant` follows; Home → 0; End → 4 (`2.32`); Shift+ArrowRight ×2 from 0 → `pick` {[2.31, 2.29, 2.33], brush} and a second `byVersion` barchart dims the other two; Esc clears; Enter on `2.31` → `f=version=2.31`; a line panel's crosshair → `Values are reduced over`; ghost on with the baseline stub at half of `byVersion` → a canvas probe at bar `2.31`, value 60, finds the dashed `text-muted` outline, and the tooltip shows `baseline 60` |
| `e2e:selection-empty` | Two `byVersion` barcharts. On load, a canvas probe at each bar's centre equals the bar colour at full alpha in both panels. A brush over [2.31, 2.29] dims the other three bars in the second panel. After Esc, all five bars are back at full alpha |
| `e2e:selection-keys` | Two series share labels: A {version=2.31, region=eu} = 50 and B {version=2.31, region=us} = 70. Panel 1 is a barchart with `categoryBy: version`, whose bars read `2.31 · region="eu"` and `2.31 · region="us"`; panel 2 is a line panel of the same query. Clicking A in panel 1 dims B in panel 1 (label inclusion would have matched both). Selecting B in the line panel (T21-009 `select`, through its legend's Select toggle, T25-016) dims A and highlights B in panel 1. The Inspector opened from A shows series key `A.key`, and the `Shift+T` row for A has `A.key` |
| `e2e:categorical-table-view` | `many` (the fake's `bars_many`: `{n=1…250}` = n, with one NaN series, n = 1) on a horizontal barchart whose plot is 600 px tall (588 to 602 px), so the label fit is 42 bars: `Shift+T` scrolls to row 250, and `drawn` = `no` on 208 rows; the CSV has header `name,value,baseline,state,drawn,shown as` and 250 rows; NaN is an empty field |
| `unit:category-summary-facts` | range series `2.31` = [100, 100, 400, 120] at t0…t3 (failing, baseline 60), `2.30` = [5, 7], `2.29` = [40, 40]; reducer `last` → marks 120, 7, 40. Facts: current `120` `2.31`; change from 100 to 400 at t2; extent 7…120; baselineRatio 2. The same as an instant result → change null, extent unchanged; the same data with a warning-only baseline run → baselineRatio null |
| Gallery | `barchart`, `barchart-dupes`, `barchart-cap` |

### 10.4 I2: Stat tiles, modes, baseline delta

| Test | Expected |
|---|---|
| `unit:stat-defaults` | a stat panel without `options` → spec `colourMode: 'background'`, `textMode: 'auto'`, `graphMode: 'sparkline'`, `orientation: 'auto'`; its frame equals today's `stat-sparkline` golden; in a grid the text is value and name |
| `unit:stat-grid-text` | `unit:board-spec`: `layout: 'grid'` with `textMode: 'value'` → `board.options.textMode.invalid`; `layout: 'single'` with `textMode: 'value'` is valid. Import of a multi-value stat with value-only text → `valueAndName`, plus an import note |
| `unit:stat-tiles` | `stat3`, grid → keys s1, s2, s3; values 9, 5, 1; states failing, watch, ok; labels kept. 102 series → 102 tiles. 500 values at a cap of 100, 60 failing and 20 on watch at the end of the order → all 80, the min and the max |
| `unit:stat-steps`, `unit:stat-wall`, `unit:stat-notes` | T22-004: ⌈√n⌉ columns with room; 8 series at 500 × 57 px → one row; 102 at 195 × 57 px → 102 cells, each at least 6 px, off the edges, a problem marked; 2 to 400 series at five sizes all have a place; no value, state or missing value moves a tile, in eight units and with mappings; four marks of four shapes from 6 px on; the neutral is 3:1. `unit:stat-short-values`: every short text, read back, is its value within its own rounding, from 1e-6 to 1e15 in ten units. `unit:stat-text`: layout and canvas together, over 54 sizes, three text modes and name mode: every tile has a text. The notes: a line, or the header's sign |
| `e2e:stat-wall` | T22-004, T22-006: the wall on a board: hover, keys and click; the row of eight; 450 series with 29 problems → 400 cells with all 29; twelve panels refreshed three times keep every tile's place; the same at a pixel ratio of 1.5 |
| `golden:stat-wall` | T22-004: walls with glyphs and with marks, one in `none` with series without a value, and names, in dark, light and greyscale |
| `unit:stat-single-multi` | `layout: 'single'` on `stat3` (3 series), with a baseline run of the same 3 series at 6, 5, 2 → planned as a grid of 3 tiles in sort order s1, s2, s3. Each tile's baseline is matched by key (s1 9 vs 6 → `▲ 50 %`; s2 5 vs 5 → `= 0 %`; s3 1 vs 2 → `▼ 50 %`). `summaryFacts` focuses on s1 (failing). A single series stays `single` |
| `unit:stat-single-value-multi` | `layout: 'single'` with `textMode: 'value'` (valid) on `stat3` → a 3-tile grid in which every tile shows name and value. The saved options are unchanged: after reload, `textMode` is still `value`. One series → one tile, value only |
| `unit:autovis-table` (row 7, before #165) | with the available-kinds set lacking `bullet`, a single value with thresholds → `stat` and a single value without → `stat`. The same fixture with `bullet` in the set → `bullet` (this case runs once #165 lands: §4.8, T22-031, `unit:autovis-table` row 7 of §4.8.5) |
| `e2e:stat-bounds` | An imported stat: `options` {min: 0, max: 200} over series [100, 120, 150]. Save and reload validate. `FrameSummary.valueAxis` = {0, 200, manual true}. The sparkline point for 100 is at half the sparkline height (canvas probe, ±1 px). `min` 300 alone → axis {300, 350} and the outside note |
| `unit:stat-delta` | 120 vs 100 → `▲ 20 %`; vs 0 → no delta, with the reason; equal → `= 0 %`; unmatched key → null; complete baseline 100 → `▲ 20 %`, ratio 1.2; baseline with 1 warning, not truncated → `▲ 20 % (baseline limited)`, ghost tooltip `baseline limited (1 warning)`, ratio null; truncated baseline → `▲ 20 % (baseline truncated)`, ratio null |
| `e2e:board-stat-delta` | shifted window stubbed at 100/s → `▲ 20 %`, tooltip `100/s 1 d ago`; baseline HTTP 500 → value kept, delta hidden, `panel.baselineFailed`; a tile click opens the Inspector |
| `golden:interim-gallery` `stat-grid` (also in greyscale) | Every tile shows its name |
| Gallery | `stat-grid`, `stat-delta` |

### 10.5 I3: Pie and donut with the guard

| Test | Expected |
|---|---|
| `unit:pie-guard` | 9 parts → bars with `9 parts: shown as bars`; a part of −1 → bars; [0, 0, 0] → bars with `All parts are 0: shown as bars`; an explicit pie over `many` (250 parts) → barchart with notice `250 parts: shown as bars`, coverage note `showing 200 of 250; kept min, max, 1 failing`, and `seriesTotal` 250 |
| `unit:pie-auto-zero` | auto, `parts: true`, instant [0, 0, 0] → barchart |
| `itest:planned-partition` | true: `sum by (route) (rate(http_requests_total[5m]))` with counter metadata; `count by (a) (up)`. False: `sum by (region) (rate(temperature[5m]))` with gauge metadata; the counter query without metadata; `avg by (a) (x)`; `sum by (a, b) (rate(c[5m]))` |
| `unit:autovis-table` | the true cases, instant or range with `reducer`, → pie for N ≤ 6; a 7-part partition → bars; temperature → bars, but → pie with `parts: true` |
| `e2e:pie-guard` | A board pie on a 9-series instant stub (values 9…1) → a barchart in order 9…1, notice `9 parts: shown as bars`. A 3-series stub with a −1 part → bars, notice `Negative or missing parts: shown as bars` |
| `unit:category-other` | `pie-small` aggregate: `members` = 4 entries, each with a distinct key and `version` label. Clicking it selects those 4 keys; a second panel holding one of them highlights it; the aggregate matches when one member key is selected; no `f=` is added and the tooltip shows `Can't filter: other (4) — pick a member from the legend or table`. Clicking member `2.40` in the legend adds `f=version=2.40`. `InspectTarget.members` has length 4. `panelRows` for `pie-small`: 6 rows; 2.36 and 2.37 have drawn `yes` and their own name as `shown as`; 2.38–2.41 have drawn `yes` and `shown as` = `other (4)`. The CSV has the same 6 rows and values |
| `e2e:pie-table-view` | A board pie on `pie-small`. `Shift+T` shows the visible column `shown as`: rows 2.36 and 2.37 read their own names, and 2.38–2.41 read `other (4)`. `Export CSV` has the header `name,value,percent,state,drawn,shown as`, 6 rows, and `other (4)` in the last column of those 4 rows |
| `golden:interim-gallery` `pie-six`, `pie-small` (each also in greyscale) | In greyscale:<br>`pie-six` (6 large parts): wedges use `CATEGORY_PATTERNS[0..5]`, each matching a named legend swatch, and none uses `solid` or `hatch`.<br>`pie-small` (6 parts `version=2.36…2.41` = 90, 6, 1.5, 1, 1, 0.5 in a pie of 60 px radius, so 1.5 % is a 5.7 px arc): the 4 wedges under 6 px merge into one `grid` wedge, `other (4)`, of 15 px; the legend reads `other: …` with 4 names, and the tooltip lists 4 values.<br>Clicking `other` in `pie-small` opens the Inspector on the first member, shown as `(in other)` |
| Gallery | `pie`, `pie-guard` |

### 10.6 I4: Engine marks for the T22 kinds

| Test | Expected |
|---|---|
| `golden:gallery` | each T22 page matches on T1 and T2 (T02-029) |
| `unit:frame-summary-parity` | extended to the new kinds |
| `bench:frame-gallery` | each page at its target, p99 ≥ 45 fps on (b) |

## 11. Rollout

The table and bar gauge (#155) are filed in the order of §4.7.12, gauge and bullet (#165) in §4.8.6, grouped and stacked bars (#167) in §4.9.6. #151's four implementation issues,
filed in this order:

- **I1 — Bar chart, frames, filters, selection, table view.** 2D now; depends on #164. Covers VIZ-037, -065 r11, -003, -005, -027, -066, -068 (facts); rules T22-002, -003, -005…-008, -010, -011, -013, -014. Writes the seam ADR (`categories`, `barchart`, `mark`, `pick`, interim coverage, "every engine implements T22 kinds before replacing `engine/index.ts`") and board spec v3.
- **I2 — Stat tiles, modes, baseline delta.** 2D now; depends on I1. Covers VIZ-095, -057; rules T22-004, -012, -014. Writes the seam ADR (`stats`).
- **I3 — Pie and donut with the guard.** 2D now; depends on I1. Covers VIZ-038, -065 r11 (pie); rule T22-009. Writes the seam ADR (pie) and adds the OpenAPI `partition` field.
- **I4 — Engine marks for the T22 kinds.** Engine; depends on #68, #69 and I1–I3. Covers VIZ-001, -002, -004.

**Every issue also ships:**
- gallery pages (VIZ-069; `golden:interim-gallery` in dark, light and greyscale; `GALLERY_SEED`; baselines from CI);
- a `docs/client/panels.md` section (I1 creates the page), a `docs/server/boards-api.md` note and its T05 rows.

## 12. Alternatives considered

- pie in DOM SVG (breaks VIZ-001);
- waiting for the engine (the owner's priority is query dashboards);
- a 3D flag on bar or pie (forbidden by VIZ-031);
- reducing in the engine (breaks T02-018).

## 13. Open questions

None.

## 14. Change log

| Version | Date | Change |
|---|---|---|
| 1.0-rc | 2026-11-24 | #151: bar chart, pie and stat; rules T22-001 to T22-014; VIZ-095. Code review r1: §4.5 row 7 picks Stat only until Bullet ships (VIZ-039); I2 `unit:autovis-table` row 7 case |
| 1.1-rc | 2026-11-25 | #164 ([T25](T25-inspector-and-pivots.md)): §4.3 and §5.1 send `{type:'mark', target}`; T22-008 gains the T25-006 relevance rule (a frame with no selected key does not dim) and writes brush and legend selection through `select`; aggregate members per T25-011; the `e2e:bars-inspect` label chip needs T25 I3. Code review r1: T22-008 uses the T25-006 `dimmed` token |
| 1.2-rc | 2026-11-25 | #181 ([T24](T24-geo-schematic-and-widget-panels.md) part B1): T22-006 and §5.1 `Coverage` gain the optional list-widget members `unknown?: { reason: 'oldServer' } \| { reason: 'tagsStale'; count: number }` and `staleAtMs?: number \| null` (absent = today), with their meter parts (`coverage unknown`, `tags not yet known for k board(s)`, `stale (HH:mm:ss)`); a list's cap text is `showing X of N` |
| 1.3-rc | 2026-11-25 | #181 ([T24](T24-geo-schematic-and-widget-panels.md) part B2): T22-006 and §5.1 `Coverage.unknown` gain the reason `{ reason: 'paged'; pages: number }`, whose leading part reads `all k pages loaded · may have changed while loading` and suppresses `100 %` (the Change feed after k ≥ 2 complete pages, T24-033) |
| 1.4-rc | 2026-11-25 | #184 ([T24](T24-geo-schematic-and-widget-panels.md) part E step 1b, the geomap): T22-004 quotes a raw value with `JSON.stringify` (also when it starts with `"` or holds a control character) and gains the grouped spatial marks and the spatial overflow (`other:geo`, members keep their positions); T22-006 and §5.1 `Coverage` gain the optional `geo` counts and their meter parts; T22-007 gains the map click rules |
| 1.5-rc | 2026-11-25 | #173 Part 1 (I1, the categorical foundations): §5.2 gains `mergeDuplicates(…, source)`, `CategoryResult`, `TableKind`, `coverageText(c, timeZone?)` and `summaryFacts(…, baseline)` with null facts when no mark is finite; T22-003 states the range and instant conflict counts of the shared `mergeKey`; T22-004 names over the pre-cap rows, breadth-first, all differing keys past 16; §6.1 checks the kind's shape first, so `unknownKey` precedes type errors; T22-013 sends every CSV cell through `csvCell` |
| 1.6-rc | 2026-11-25 | #184 ([T24](T24-geo-schematic-and-widget-panels.md) part E step 2, the map area): T22-006 and §5.1 `Coverage` gain the optional `area` counts (`outside`, `unlocated`, `unapplied`) and their meter parts (`k outside the map area`, `k without a location`, `map area not applied to k (locations unavailable)`), after the existing parts |
| 1.7-rc | 2026-11-26 | #173 Part 2 (I1, the bar chart's seam and drawing): new [ADR-0028](../adr/0028-chart-seam-bar-chart.md) (header, §2); §4.1 steps 2–3 are `barchartModel` and `fitBarchart` at `categoryExtent`, with the value-axis fit and an empty drawn set on every `tooSmall`; §4.5 row 11 follows row 8, its instant branch needs `source === 'instant'`, and it picks only a kind in the caller's `available` set (none holds `barchart` until Part 3); T22-004 gains the visible labels (middle fit, suffixes, hidden names with a note); §5.1: `VisKind` gains `barchart` (pie in I3), `BarchartSpec.names`, `FrameSummary.coverage` optional with `namesHidden`/`valuesHidden`, `PickEvent.keys` `[]` is an empty click, the ghost is `text-muted` (there is no `text-secondary` token; also in `e2e:categorical-interactions`); `Coverage` keeps `geo` and `area`, which `EMPTY_COVERAGE` omits; §10.3 names the five gallery bar charts |
| 1.8-rc | 2026-11-26 | #173 Part 3a (I1, the bar chart's interactions at unit and component level): new [ADR-0029](../adr/0029-bar-chart-keys-and-brush.md) (header); T22-010 gains the key table on the mirror listbox and the focus mark; §4.3 the bar tooltip lines (the crosshair n/a line of T22-011, the baseline run's gaps, the filter hint, the anomaly note); T22-013 the `PanelTable` ids, the pinned active row, the caption and the focusable `tooSmall` notice; §5.1 `PickEvent.source` and `InspectTarget` in `inspector/types.ts` (`panelId: string \| null`, `kind: 'barchart'`, `query` nullable); §6.1 a kind change keeps only valid values |
| 1.9-rc | 2026-11-27 | #173 Part 3b (I1, the board and Explore surfaces): §3 VIZ-065 row 11 staging; T22-006 the meter's Narrow on a board; T22-007 the I1 interim (the filter is written, nothing re-runs until #193) and the full-screen click; T22-012 the I1 baseline run (PromQL barchart, one run controller linked to the query signal, a failed baseline never fails the panel; ghost and anomaly as session toggles; none on Explore); §4.5 by surface (board `auto` keeps the default set, the draft preview included; Explore passes `EXPLORE_VIS`); §10.3 the `e2e:categorical-coverage` bar rows (Narrow), `e2e:bars-filter` (interim), `e2e:selection-keys` (the legend's Select toggle), `e2e:categorical-table-view` (`bars_many` with one NaN series) |
| 1.10-rc | 2026-11-27 | #216 Part 2a ([T24](T24-geo-schematic-and-widget-panels.md) I2, the Board list view): §5 `TableView` (`columns`, rows of `key`, `drawn`, `cells`), `PanelRows` rows gain `key` (the mark's key), `panelCsv` takes a `TableView`; T22-013 a caller's caption and close label, and null rows (the state text, Export disabled) |
| 1.11-rc | 2026-11-27 | #290 (panel units): T22-015 one stored unit per panel, resolved by `panelUnits` on the drawn kind (isolation and the caches keyed by the resolved unit); T22-016 the catalogue and the format rules in `format.ts`, mirrored by `dash-units` on shared fixtures; T22-017 a rate rewrite makes data and count units per second, never time or percent; §6.2 the units version (`vis.unit`); §3 VL-012 and VIZ-057 (units subset) |
| 1.12-rc | 2026-11-28 | Bar fill polish: T22-001 allows a bar's own-colour alpha ramp along the value axis, a 1 px lighter value edge and a value-end radius of at most 3 px; forced colours draw plain fills |
| 1.13-rc | 2026-11-28 | #204 (legend names, the panel-level part): T22-018 the legend name template (`{{label}}` replaced by the series' value, empty when absent; the name only, keys and selection unchanged) on every surface that names a series; §6.3 the legend-name version (`vis.legendFormat`, 1 to 256 code points) |
| 1.14-rc | 2026-11-29 | #295 (list legends): T22-019 the list legend (swatch, name and optional last value; bottom in at most two lines or a right column; the same at every height; local isolation); §6.4 board spec v11, the legend-list version (`Legend.mode` `list`, `placement`, `value`) |
| 1.15-rc | 2026-11-29 | #292 (instant stat): T22-020 a stat's `queryType` `instant`, one instant query at the window's end, no sparkline; §6.5 board spec v14, the stat-instant version |
| 1.16-rc | 2026-11-29 | #204 (multiple queries per panel): §6.6 board spec v15, the multi-query version (`queries` A–D beside `query`, `PanelQueryRef`, the rules and keys, identity upcast from v14, the old-server text); §3 SRF-030 row (board panels) with gates `unit:board-spec-queries`, `unit:expr-expand-line-comment`, `unit:panel-merge`, `itest:planner-expressions`, `e2e:board-two-queries`; the run, key and naming rules of a multi-query panel |
| 1.17-rc | 2026-11-29 | #193 (T25 I3; numbered after #204's 1.16-rc): §4.3 the label chip is T25's enabled Label filter chip (`e2e:bars-inspect` asserts `f=version=2.31`); T22-007's I1 interim: #193 makes Explore apply `f=`, board panels still do not |
| 1.18-rc | 2026-11-29 | #159: §4.2's 3D column points to #404 (VIZ-031 and VIZ-086 amended by owner decision D16: every metrics chart morphs between 2D and 3D) |
| 1.19-rc | 2026-11-29 | #155: §4.7 the table and bar gauge: T22-021 GPU first (`ENGINE_KINDS`), T22-022 the 3D form and morph and T22-023 problems stand out (owner decision D16; the morph by T27-011 and T27-012; VIZ-102), for every later metrics kind; T22-024 to T22-027 the table (model and transforms, cell types, interactions, the GPU grid), T22-028 to T22-030 the bar gauge; the table version; §3 rows; §11 issues B1 to B8 |
| 1.20-rc | 2026-11-29 | #165: §4.8 gauge and bullet over the `stats` frame: T22-031 bullet before gauge (auto-vis row 7, boards through `legacyAuto`), T22-032 the gauge, T22-033 the bullet, T22-034 their interactions; their marks and the 3D forms of gauge and bullet (extruded, in an entity grid); the gauge version; §3 rows (VIZ-039, VIZ-065 row 7, VIZ-096, VIZ-097); §10.4 points at §4.8 instead of a planning file; §11 issues D1 to D3 |
| 1.21-rc | 2026-11-29 | #167: §4.9 grouped and stacked bar charts: T22-035 groups and slots (duplicate slots told apart, the category cap on totals), T22-036 the group cap keeping max, min and the worst groups with exact disclosure, T22-037 stacks with `other + (n)` and `other − (n)` (non-OK segments never merged; percent falls back on negatives), T22-038 group identity (patterns, colours, legend), T22-039 the pair-set filter, keys, tooltip, Inspector `group` and table rows; marks and the grouped and stacked 3D columns with Spread; the grouped-bars version; §3 row; §11 issues E1 to E3 |
| 1.22-rc | 2026-11-29 | #404: §4.2's 3D column, T22-022 and §4.8.1 point to [T29](T29-3d-forms-of-the-metrics-kinds.md) for the bar chart, pie and stat; the table grid's mirror in 3D is T29-008 |
| 1.23-rc | 2026-11-30 | #174 (I2, stat tiles): new [ADR-0051](../adr/0051-chart-seam-stat-tiles.md) (header); §5.1 the stat spec's `baselineOffset` (the tile readout), `InspectTarget.kind` `stat` for a tile, the tile grid `statGrid` and the OK value in the text colour under `colourMode: 'value'` |
| 1.24-rc | 2026-11-30 | #175 (I3, pie and donut; numbered after #174's 1.23-rc): [ADR-0051](../adr/0051-chart-seam-stat-tiles.md) decision 8 (header); §5.1 `InspectTarget.kind` `pie`, the `pie` row's aggregate key, `parts` issue and shared layout, and a non-OK part never merged; §4.5 row 11 and its surface text: the pie ships, chosen in the editor on boards and in Explore's `EXPLORE_VIS` |
| 1.25-rc | 2026-11-30 | The instant table: T22-020 extends `queryType` `instant` to the table (one instant query per ref, rows from the instant answers); §6.5.1 board spec v25, the table-instant version |
| 1.26-rc | 2026-11-30 | Owner decision 2026-11-30 (T22-004): the identity channel of wedges, histogram groups, state timeline categories and geomap groups is the visible name; charts draw clean colour fills; category patterns, wedges and legend swatches included, are the opt-in "Patterns on charts" preference (T21-003), on automatically under forced colours or high contrast |
| 1.27-rc | 2026-11-30 | #430 and #431 (D1, D2, gauge and bullet): new [ADR-0057](../adr/0057-chart-seam-gauge-and-bullet.md); §4.5 row 7 now gives `bullet` where the caller's set has it (the editor preview's `EDITOR_VIS` and Explore's; boards keep the default set); §4.8 the gauge version is v26; `InspectTarget` gains `target` and `scale` for these kinds; the OK band ring is the raised surface and `text-secondary` is `text-muted` (the token set has neither name); a board's auto panel runs range queries, so row 7 fires there only for an instant or scalar answer |
| 1.28-rc | 2026-12-02 | #551 (instant kinds): T22-020 retitled Instant query and extended to the bar chart, pie and bar gauge (one instant query per ref, the one sample, reducer unused, baseline at end less offset) and the histogram (T21-012); no top-k rank on an instant run (T07-032); Instant is PromQL's (a LogQL panel runs its range query with a header note; the editor disables Instant there); §6.5.2 board spec v29, the instant-kinds version; §6.5.1 lists the refusing kinds; §3 VIZ-090 row with its gates |
| 1.29-rc | 2026-12-02 | #434 (E1, the grouped and stacked bar model): T22-035 finds the effective label without `groupBy`, tells categories and groups apart by structural keys (an empty value is its own category, `<label>=""`), and runs the group cap before the category cap, on the drawn groups' marks; T22-006 reads a grouped chart's category cut as `showing X of N categories` with no mark-level part; T22-037's percent fallback is panel-wide, non-finite parts are not piled, `other ±` keys and state null, and totals are overflow-safe (the value scale, clamped positions, unclamped `outside`, `≥`); §4.9 the `groupedPending` notice until E2; §4.9.2 is board spec v30 with `barGroupMode` (the histogram keeps `stack`, `overlay`); §5.1 `Coverage.categories` and `Coverage.groups` |
| 1.30-rc | 2026-12-02 | #421: T22-016 a zero time with fixed decimals (an axis's or a field's) is `0.00 s` |
| 1.31-rc | 2026-12-03 | Gauge and pie finish: T22-001 lets a ring mark take the bar's light across its thickness and a gauge's arc its value-axis ramp; T22-032 the neutral round-ended track carrying the threshold bands, the non-OK halo and wash by severity, the ticks, the value's figures and unit at the optical centre, the named state (caption or glyph by the name), the foot with min, max and the name, the baseline tick, the cards, a 3 % stroke (4 to 10 px), the 16 px inner radius rule and the arc note's chip; §4.2 the pie and donut finish (seams, labels on the fill, the total and its caption, the legend grid and its narrow rules, the lit wedge, the meter only when it discloses) |
| 1.32-rc | 2026-12-22 | Owner decision 2026-12-22 ([VL-004](../product/08-visual-language.md#vl-004--a-problems-glow-outshines-the-rest)): T22-001 lit marks and grooves in 2D; §4.2 the stat tile centred, its size, wash and colour; T22-006 a chart panel's meter is hidden when nothing is missing; T22-026 columns share the panel's width; T22-029 the bar gauge's pitch (24 to 44 px), track and 2 px ticks; T22-032 the dial's 10 % stroke (6 to 30 px), groove, face, bead and calm halo; T22-033 the bullet's groove and band edges |
| 1.33-rc | 2026-12-23 | #828: T22-012 the value shows before its baseline, and a refused baseline is asked for again |
| 1.34-rc | 2026-12-26 | #865: T22-003 a panel says how old its newest value is when it is clearly out of date |
| 1.35-rc | 2026-12-27 | Owner decision 2026-12-25: §4.2 a stat's figures and trend shine in the tile's hue on a plain card; under `background`, now the default, that colour fills the tile and its header; a pie's wedges are cut facets, a donut's hole 70 % |
| 1.36-rc | 2026-12-27 | Owner decision 2026-12-27: §4.2 a pie has four styles (`dial` the default, `clean`, `raised`, `3d`), in place of the cut facets; T22-001 allows the tilted `3d` as a chosen style only; T22-004 two parts of one pie never share a colour while the palette lasts; §6.5.3 board spec v35, the pie-style version |
| 1.37-rc | 2026-12-27 | #888: §3 VIZ-151 (a panel without data says so) for every kind |
| 1.38-rc | 2026-12-27 | #888: T22-024 a column's header, format and the rate of its own query, the id unchanged; T22-025 dates and no-value texts; T22-026 and §4.7.9 name and format from the header and the Columns list (board spec v36, [T28](T28-field-configuration-and-import.md) §6) |
| 1.39-rc | 2026-12-28 | #565 part C: T22-028, T22-032, T22-033 a tile or bar on a scale of its own and the unjudged look; T22-034 the table view in the marks' formats (board spec v39, [T28](T28-field-configuration-and-import.md) §6) |
| 1.40-rc | 2026-12-28 | Owner decision 2026-12-28: T22-004 what small stat tiles show |
| 1.41-rc | 2026-12-28 | #888 part D3: T22-019 a legend table beside the plot, its columns and the first sort of a table or a list; a list at the right is a fixed third of the width, and at the bottom under 360 px; §6.4.1 board spec v41, the legend-table version |
| 1.42-rc | 2026-12-28 | #888 part D4: T22-004 a slice with a colour given (T28-004) |
| 1.44-rc | 2026-12-29 | #423 part B1: T22-013 a column `text`; T22-023 states from value mappings, and when a panel of tiles is ok; T22-025 cells with mappings (T28-005); §4.2 what joins `other (n)` goes by the cell |
| 1.43-rc | 2026-12-28 | #888: T22-004 the marks of every kind are told apart, as the parts of a pie were; one in a state colour keeps its place (ADR-0095) |
| 1.45-rc | 2026-12-29 | #423: T22-004 the steps of a stat grid down to a wall of cells, and where its notes go; T22-006 up to 400 stat tiles, every problem before the rest (ADR-0097) |
| 1.46-rc | 2026-12-29 | #422 part D: T22-023 states by thresholds of a field's own; T22-032 marks under percents without limits are unjudged, a stat's tile without any colour; T22-004 such a cell is the neutral, and what counts as "can have states" |
| 1.47-rc | 2026-12-29 | #422 part E: T22-030 a bar by value, in the three modes |
| 1.48-rc | 2026-12-29 | #883: T22-018 no empty names: the label set, else `(no labels)` |
| 1.49-rc | 2027-01-01 | §4.7.2 a `regex` filter is matched by our own matcher, in counted steps |
