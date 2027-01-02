# T27 — Time-series style, axes and overlays

| | |
|---|---|
| **Status** | Review |
| **Version** | 1.52-rc · 2027-01-02 |
| **Milestone** | M-UI1 (2D styles, axes, overlays, cursor sync) · M-UI3 (the 3D forms and the morph, with #94) |
| **Related ADRs** | [ADR-0014](../adr/0014-typescript-react-web-client.md), [ADR-0022](../adr/0022-chart-thresholds-and-stat-sparkline.md), [ADR-0023](../adr/0023-chart-event-markers.md), [ADR-0031](../adr/0031-gpu-engine-default-renderer.md), [ADR-0036](../adr/0036-line-spec-area.md), [ADR-0043](../adr/0043-line-spec-style.md) |
| **Source draft** | plans (not tracked) |

## 1. Context & problem

Line panels draw one look today: one stroke width with the ADR-0036 gradient under 1–4 series. There
is no fill choice, no stacking, no points, width, dash or interpolation, no null handling, no log or
symlog axis, no soft or hard limits, no second axis, threshold lines only, and no time regions or
board cursor sync. Common dashboard shapes (stacked area, 100 % stacked, bars over time, step lines,
latency on log) cannot be built, and imported time-series panels lose their look (VIZ-010, VIZ-011
of [05](../product/05-visualisation-catalogue.md) §1).

This design adds the style, axis and overlay options of the time kinds. Each is drawn by the GPU
engine first (T1 WebGPU, T2 WebGL2) with Canvas 2D as the fallback, has a 3D form reached by the #94
morph (owner decision D16, 2026-11-29), and makes problems stand out. This design owns the style and
axis properties; T28 (#158, field configuration) matches them to series.

## 2. Goals / non-goals

**Goals.** The style keys of `line` and `bars`, `vis.axes`, threshold display, time regions and board
cursor sync (§6); problem emphasis; one picture on three renderers; the 3D form and morph of each
style and overlay (§4.3); the editor (§4.4); import (§4.5).

**Non-goals.** Field matching, units per field, value mappings, links (T28). Stacked lanes (VIZ-017,
M-UI2) and more than two Y axes per side. Baseline ghost, anomaly band, forecast, exemplars (their own
issues; T27-008 binds them to axes when they land). The 3D forms of stat, bar chart, pie, gauge,
histogram and the state kinds ([T29](T29-3d-forms-of-the-metrics-kinds.md), #404). Fill between two series.

## 3. Satisfies

| Requirement | Satisfied by (§) | Verification (T05 gate) |
|---|---|---|
| VIZ-010 | T27-001 to T27-005, §6 (overrides with T28) | `unit:style-geometry`, `unit:board-spec-style`, `golden:engine-style`, `golden:tier-parity`, `golden:interim-gallery` |
| VIZ-011, VIZ-022 | T27-007, T27-008 | `unit:overlays`, `e2e:board-cursor-sync`, `golden:engine-overlay` |
| VIZ-013, VIZ-014, VIZ-019 | T27-006 (two Y axes, log/symlog, limits) | `unit:axis-scales`, `golden:engine-style` |
| VIZ-005 | T27-002, T27-006 (disclosed exclusions) | `unit:style-geometry`, `unit:axis-scales` |
| VIZ-145, VIZ-067 | T27-009 | `golden:engine-breach`, `golden:greyscale` |
| VIZ-146 | T27-010 | `golden:tier-parity`, `golden:engine-style`, `golden:interim-gallery` |
| VIZ-147, VIZ-031, VIZ-085 | T27-011, T27-012, §4.3 | `golden:3d-style-forms`, `golden:3d-occlusion`, `bench:morph-3d`, `replay:3d-linked-2d` |
| VIZ-148 | T27-008 | `e2e:board-cursor-sync` |
| VIZ-003, VIZ-146 | T27-014 (the hover emphasis on both renderers, linked with the legend) | `unit:hover-emphasis`, `unit:hover-parity`, `golden:engine-hover`, `golden:interim-gallery`, `e2e:hover-emphasis` |
| ALR-092, ALR-093 | T27-013 (with [T16](T16-alert-evaluator.md) §4.17) | `golden:panel-alert-overlays`, `e2e:panel-alert-overlays`, `unit:alert-under-parity`, `AlertLayer.test.tsx` |
| VIZ-149 | §4.4 | `e2e:panel-style-editor`, `golden:panel-style-editor`, `e2e:panel-tooltip` |
| PRF-001 | §7 | `bench:frame-line-1e8`, `bench:frame-style-stack` |
| VIZ-057, INT-033 | T27-016 (the tooltip's mode and sort on `line`; `hidden` keeps the value text) | `unit:tooltip-options`, `unit:tooltip-single`, `unit:board-spec-style`, `unit:hover-parity`, `e2e:panel-tooltip`, `e2e:keyboard` (K8), `golden:panel-style-editor` |
| SRF-079 | T27-015 (the ranked set's change on refresh, and the note; the selection is [T07](T07-scene-query-planner.md) T07-032) | `unit:rank-note`, `unit:rank-reducing`, `sameKeys` crossfade (`morph.test.ts`, `Canvas2DEngine.follow.test.ts`), `e2e:board-stable-topk`, `e2e:board-stable-topk-categorical` |

## 4. Design

### 4.1 Design rules

#### T27-001 — Draw styles
**MUST** — `drawStyle` `line` strokes the series (M1); `bars` draws one M3 bar per sample, `barWidth`
(0.1–1, default 0.8) of the step, aligned `before`, `centre` (default) or `after` the sample time, from
the axis floor (0, or the axis minimum when 0 is outside it); `points` draws M4 circles only. `lineWidth`
is 0–10 CSS px in 0.5 steps (default the `chart-line` token); 0 draws no stroke. `lineStyle` `solid`,
`dash` (`dash: [on, off]`, each 1–64 CSS px, default [8, 4]) or `dot` (round caps, gap 2 × width + 1),
in screen space, the pattern continuous across columns. `showPoints` `auto` draws points only when the
drawn mean sample spacing is ≥ 3 × `pointSize` + 4 CSS px; `always` draws them at every sample that is
not decimated away (a decimated column draws its first, last, min and max); `pointSize` 1–40 (default 5).
A stroke or a point at the edge of its axis is drawn whole, over the plot's edge; bars end at the plot, and so
does everything where a pin or a hard limit fixes an axis (#883).

#### T27-002 — Interpolation and missing data
**MUST** — `interpolation` `linear` joins samples straight; `stepBefore` holds the next value from the
previous sample; `stepAfter` holds each value to the next sample; `smooth` is monotone cubic
(Fritsch–Carlson) over finite samples and never overshoots a local extreme. Interpolation applies to the
joins between drawn columns; a decimated column keeps its min/max capsule (T02-015), so the coverage is
still lossless. `smooth` with spacing < 4 CSS px joins linearly (the curve is within 0.5 px there).
`nulls` `gap` (default) keeps ADR-0036 decision 3. `connect` bridges a NaN run whose time span is
< `connectBelowMs` (absent = always). `zero` draws a NaN as 0 and the tooltip shows "no value".
`gapAboveMs` breaks a join between two finite samples further apart than it, as a NaN would.
Owner decision 2026-12-01, LogQL counts: a LogQL metric query whose values count log lines
(`count_over_time`, `rate`, `bytes_over_time`, `bytes_rate`, and the vector aggregations over them,
`sum by (…)` included) returns no sample for a step with no log line, and there a missing sample
means 0. Its answer is put on the full step grid (NaN at every step without a sample, before the
first and after the last included), and a line panel with no `nulls` set draws it as `zero`, on
the board, in the editor preview and in Explore, on every renderer; an explicit `nulls` (`gap` or
`connect`) still wins, and the board spec is unchanged. `unwrap` range aggregations
(`avg_over_time … | unwrap`, `quantile_over_time`, `max_over_time`), other range functions,
comparisons, `and`/`unless` and arithmetic between two queries keep their samples: there absence
is missing data. Kinds that reduce over the samples (stat, table, gauge and the like) are unchanged.

#### T27-003 — Fill and gradients
**MUST** — `fillOpacity` 0–100 (absent = `auto`: the ADR-0036 picture, unchanged). With a value, every
shown series is filled (no 1–4 cap, no selection cut-off; under a selection unmatched fills dim with
their line). A fill of either kind ends at its series' **floor**: a stacked series' at its base (T27-004);
any other's on a linear axis at 0 where the axis has it, else at the plot's edge nearest to 0 (the bottom for
positive values, the top where all are negative); on any other scale at the plot's bottom (#888).
`gradientMode`: `none` flat at the opacity; `opacity` from 0 at the floor to the opacity at the plot's edge
farthest from it, the same above and below, so that a mirrored series (T27-005) has the mirror image of the
paint; `hue` the series hue at the opacity, shifted ±12° in OKLCH the same way. A stack's paint runs from the
plot's bottom to its top. `scheme`
the field colour scheme (T28) or, with thresholds, each band of the line and fill in its step's state
colour. The fill follows the ADR-0036 gap and piecewise edge rules on every renderer. Forced colours or
reduced transparency set every fill to none (ADR-0036 decision 5).

#### T27-004 — Stacking
**MUST** — `stack` `none` (default on line), `normal` (default on bars) or `percent`; `stackGroup`
(1–40 chars, default `A`) partitions the stacked series. Stacks build in f64 on the CPU (L2), in legend
order per group and axis, on the union of the group's sample times: a series without a sample at a time
adds 0 there, while its own band shows its gap. `percent` divides each value by the group's sum of
absolute values at that time (sum 0 → every share 0) and the axis shows 0–100 %. Negative values stack
downward from 0 in their own pile, and so does a 0 of a negated series (T27-005), on every renderer (#888). Tooltips, the table view and the CSV show the raw value, plus
"stacked total" for each stack (axis, mode and group) of two or more series, in its axis's unit (a
`percent` stack's in its series' unit): the sum of the raw values shown, a negated series' too. Its name
has the axis only when both have a total, the group when its axis has several, and "100 %" when a
`percent` stack shares its group's name with another. A stacked series' fill runs from its base to its top. On a log axis,
which has no 0, the base of the first pile is the axis's floor, for bars and fills alike (#883).

The renderers' own mode `band` (never in a board spec) adds nothing up: every series keeps its values, and each of the group but the first
is filled as far as the first. A range (VIZ-153) is the lowest first and then the highest, both in a fine stroke, with the average as a plain
line drawn after them, all in one colour; on a log axis a lowest of 0 or less is the axis's floor. It has no stacked total. The colour index
8 is `category-other`, for what a stack leaves out: no series has it by itself. Tests: `unit:style-geometry`, `unit:made-up`.

#### T27-005 — Negative-Y
**MUST** — `transform: 'negativeY'` draws −v; tooltips, the legend's Last, the table view and the CSV
show v. Used with stacking it builds the mirrored in/out picture (rx above, tx below). Series of one
axis may differ in it (T28 `style`): 0 is the axis's top only when its drawn maximum is below 0 and a
series on it is negated.

#### T27-006 — Axes
**MUST** — A panel has the default Y axis `left` and an optional `right` axis (`vis.axes`). A series
binds by its `axisPlacement` (T28 overrides; default `left`); `hidden` draws the series on the left
scale with no tick band. Each axis has `scale` `linear`, `log` (base 2 or 10) or `symlog` (base 10,
`linearThreshold` c > 0, default 1: sign(v)·log₁₀(1 + |v|/c)), `softMin`/`softMax` (widen the auto
domain only), `min`/`max` (fixed: values outside draw clipped at the edge with the T22 note "K values
outside the fixed range"), a `label` (≤ 64 chars) and `decimals` (0–10 on tick labels). A log axis
omits values ≤ 0, and the coverage meter reads "N ≤ 0 not shown". The camera pin (#93) wins for the
session; double-click on a band restores the stored limits. With two axes each takes its first series'
colour and the legend shows the ownership glyph (VIZ-019). Tick labels with `decimals` keep a zero
time as `0.00 s` (T22-016). An axis whose ticks are closer together than its `decimals` shows as few
more (at most 10 in all, then the unit's own digits) as tell every tick apart, the same on each; values elsewhere keep theirs. Each axis's ticks are in the unit of its first visible field (T28-003,
ADR-0071's `AxisSpec.unit`); the field `min`/`max` of every field on its scale (a hidden field is on
the left scale) give its least min and greatest max where `vis.axes` stores none, and none when
min ≥ max. When no field on the left is visible, the left axis is `hidden` whatever its stored
placement: no band and no reserved width. Auto-configuration (VIZ-014) applies while no field is placed
right, with or without a stored right axis (which gives that side only its scale, limits, label and
decimals, so opening the drawn axis to edit it moves no series, #565): the *dimension* of a unit is what a raw value means (bytes
and bits, any prefix, each split by per second; time by base; `percent`; `percentunit`; `none` and
`plain` together; a suffix by its text); among the visible left fields in field order the first
dimension stays left, the unplaced fields of the second go right, and a third or later stays left with
the header note "Some series use other units than their axis" (any side mixing dimensions). In a percent
stack those of each further dimension have a stack of their own there and are plain lines, as right-axis series are (#883). A field
an override placed keeps its side. It sets a log left axis when what is drawn on its scale
(never the right axis's series, #883) spans more than 3 decades and the axis is not stored. A series' own style never changes how the others are stacked, which axis they are on
or how they look, and never puts two units into one percent stack: the sides are first those of the
units alone. Then, with no field on the right, the unplaced fields that their own style takes out of the
panel's percent stack, or into one, go right (those of the first one's dimension). With the right axis
taken they stay, and the note shows. Such a field gives its axis only the `min`/`max` set on itself, not those of
`defaults`, unless its unit is a percent too. With an own style in play each axis's unit is written for it:
percent when the first visible field on it that stayed as the panel stacks (else the first) is in a
percent stack.

A right-axis series beside left ones is a plain line of the panel's width, stack, transform and missing
data: no fill, area, points, dashes or bars, whatever the panel's style, on every renderer. An override's
`style` (T28) changes just the keys it sets. Alone on its axis it has the panel's style.

#### T27-007 — Thresholds and time regions
**MUST** — `vis.thresholds.display` `lines` (default, today's dashed lines), `areas`, `linesAndAreas` or
`off`. Steps sorted ascending; with `above`, step i fills [vᵢ, vᵢ₊₁) in its state colour at
`opacity.threshold-area` and the last step to the plot top; with `below`, step i fills (vᵢ₋₁, vᵢ] and the
first step to the plot bottom. Areas draw behind the series, clipped to the plot, on the left axis, or on
the bucket axis of a heatmap. A time region (`vis.overlays.timeRegions`, ≤ 8) repeats on its weekdays
from `from` to `to` (HH:MM, `to` < `from` crosses midnight) in the board's time zone, DST-correct (a local
time that does not exist starts at the next valid minute), drawn behind the marks in the `region` token
with its label in the event band. A ranged event (`endMs` ≠ null, ADR-0023) draws a band from `atMs` to
`endMs` in its kind's colour at `opacity.threshold-area`.

#### T27-008 — Overlays declare their axis; cursor sync
**MUST** — Every threshold, region, event and future overlay names its axis (thresholds `left`, regions
and events the time axis) and moves only with it (T02-010). Board `cursorSync`: `crosshair` (default)
draws the hovered time as the crosshair on every other visible time panel of the board in the same
animation frame; `tooltip` also opens their tooltips; `off` draws none. The hovered time lives in a board
page store, cleared on pointer leave, Esc and route change; a panel whose window excludes the time draws
none. Heatmap, line, bars, the state kinds and the 3D views (a plane, VIZ-085) all take it.

#### T27-009 — Problems stand out
**MUST** — With thresholds, every sample beyond the first step (by direction) is a **breach**. In 2D:
(a) breached spans of the line and fill take the step's state colour and are 0.5 px wider; (b) a breach
ribbon, 3 px under the plot on the time axis, marks each breached interval in its worst state colour
with the state hatch (T02-003), and its first instant carries the state glyph; (c) a **problem series**
(any breach in the window, or a band outlier, T02-017; later an anomaly score, Epic #9) draws above the
other series and leads the legend's sort ties. In 3D: breach planes stay at full alpha, problem lanes are
lifted and lit while the others recede in depth fog (VL-024, VIZ-085), and the ribbon lies on the
floor's front edge. `display: 'off'` turns (a) and (b) off; the legend glyph stays.

#### T27-010 — One picture on three renderers
**MUST** — Every style, axis and overlay is drawn by the GPU engine on T1 and T2 and by Canvas 2D, from
the same resolved `LineStyle` and shared geometry fixtures (`engine/fixtures/style-*.json`: joins, step
corners, smooth control points, stack bases, region intervals). T1 and T2 agree within the
`golden:tier-parity` threshold; Canvas 2D agrees with the engine within ±1 device px on every fixture
vertex. A renderer that cannot draw a resolved style is a defect, never a silent fallback. Interpolation
and stacking are computed once in TS (`vis/style.ts`) for Canvas 2D and in Rust (`dash-scene::style`)
for the engine, on the same fixtures.

Series with styles of their own ([ADR-0090](../adr/0090-a-line-style-per-series.md)) are drawn in passes
over **all** series: (1) fills, then automatic areas; (2) bars; (3) strokes and points, group by group,
the groups being the series of one side and one style, left before right, then the panel's own style, then
by first series; (4) the problem series. So no fill or bar covers a line, and a panel of one style is
drawn as before. The automatic area counts all shown series and is drawn under the plain ones. The
legend's and tooltip's swatches show each series' look once one has a style: a short line,
dashes, dots, a disc (points only) or a square (bars, a fill alone); otherwise, and under Colour by, a
square.

#### T27-011 — Every style has a 3D form
**MUST** — The 3D form never changes x or y: it adds z and a camera (§4.3). At the front orthographic
pose (yaw 0, pitch 0) it is pixel-equal to the 2D picture within the `golden:tier-parity` threshold, so
the morph is continuous. Every mark is depth-tested world geometry (VIZ-086). Kinds whose 2D vertical is
a category use the top pose instead ([T29](T29-3d-forms-of-the-metrics-kinds.md) T29-002).

#### T27-012 — The morph
**MUST** — `T` or the 3D button morphs in over `motion.morph-3d` (300 ms, `motion.easing-smooth`): the
camera moves from the front orthographic pose to the default pose (perspective, yaw −30°, pitch 20°)
while z = lane × spacing × p grows with progress p; overlay planes fade in over p ∈ [0.5, 1]; DOM axis
labels hand over to billboards at p = 1. Morph-out is the reverse. `T` or Esc during a morph reverses
from the current p. Data arriving during a morph is applied with the crossfade after it. Reduced motion:
an instant cut both ways. The view (2D or 3D, the pose) is panel view state in the URL (#94). Canvas 2D
draws no 3D: the button is disabled with "3D needs the GPU engine".

#### T27-013 — Alert overlays are not display thresholds
**MUST** — Alert rules linked to a panel ([07](../product/07-alerting.md) ALR-092, ALR-093; data from
[T16](T16-alert-evaluator.md) T16-035) draw as their own overlay layer, never through `vis.thresholds`:
(a) an **alert line** per threshold rule, solid `size.alert-line` (1.5 px) in the rule's severity
health colour (T16-005), on the left axis (T27-008), with a chip at the plot's right edge
("⚠ SEV2 > 1.5 s · 5m", `surface-2`, radius `xs`) and a 6 px handle notch on the axis; a range rule
draws two lines and a band at `opacity.alert-band` (inside) or the two outer areas (outside);
(b) an **alert lane** per rule, 4 px, directly under the plot and above the breach ribbon (T27-009,
which moves down by the lanes' height plus 1 px): Pending hatched in `text-muted`, Firing solid,
Firing·Silenced at 40 % with 🔇, NoData and Error the Unknown hatch, ⚠ at onsets and ✓ at Resolved;
at most three lanes, then one "+n" lane of the worst state; (c) each Firing interval tinted across
the plot behind the series at `opacity.alert-span`; (d) in edit mode (ALR-095) the backtest's
would-have-fired intervals hatched in the lane and the line's notch the drag handle (VIZ-059); as
built (#673) this is a DOM layer over the plot (`ChartFrame`'s `overlay`, line and bars, 2D only,
placed from the frame summary as the stale hatch is), never drawn by the renderer, and the same
`ValueHandle` gives a board panel's display threshold steps their drag-to-create handles (a hollow
notch and a dashed ghost; the alert line keeps a filled notch and a solid line). Display
threshold lines stay dashed (T27-007), so in greyscale and forced colours the alert line is the only
solid horizontal line. In 3D the alert line is a plane edge at full alpha and the lanes lie on the
floor's front edge with the breach ribbon. Until the overlay layer ships (#526), the standalone rule
editor's preview (#528, not a panel) draws its draft condition as `ThresholdLine`s on its own line
`VisSpec`, in the severity's state; linked overlays on panels still never use `vis.thresholds`.

As built for a board line panel (#526 part B; 3D follows; bars below): (a) the lines are the same DOM
`overlay` as (d), a `StaticValueLine` per bound with the filled 12 px notch mark at the plot's right
edge and one chip a rule at that edge (its line, else the edge its value is off with ↑ or ↓; a range
at its upper drawn bound, ↑↓ when it straddles the plot), chips pushed 2 px apart; the axis is never
widened and a value off it draws no line; at most 8 rules draw lines, "+n more" lists the rest;
(b) the renderer reserves the lanes' band between the plot and the time axis (`rows × (size.alert-lane
+ 1) + 1` CSS px, 0 in 3D; the time axis moves down by it) and the DOM layer draws the lanes, their
⚠/✓ marks (a 12 px row on the plot's bottom), the 🔇/🛠 cues (grouped, never dropped), the "+n" fold
label and one listbox over them (an option per span, named from its rule's own span and count);
(c) the tint (rasterised per pixel column: each column the worst state touching it, runs of one
state a rect) and a range's areas at `opacity.alert-band` are drawn by both renderers behind the
series through the line `VisSpec`'s `alerts` (§5), in the under-series pass with T27-007's shapes.
(b) *presses, as built (#793, line panels and Explore):* a press on a span, up to 7 px under the lanes, or on a ⚠ or ✓ opens the
alert it shows (T16-043); of several the reader chooses; Enter in the listbox does the same. The overlay
claims a press that didn't travel, by its point, before the chart selects; it has no DOM target over the plot, so a drag from a mark
stays the chart's. ⚠ is a badge filled in its rule's health and ✓ one outlined in Ok, so that they are seen over the series; at most 16 are
drawn, each for all that lie there. What the pointer or the keyboard is on is said in the chart's own card. With more than
three line rules only the lines of those that fire now (at most three) and of the chip in use are drawn, and the chips take at
most half the plot. Drawing the marks reads nothing beside the board's one overlay read. A board that was opened for an alert brackets
that alert's time in its rule's lane.
*Bars, as built (#646):* time buckets (`bars`) have the line's tint, lanes, marks and presses. Their bars are a stack: with more than one series the
axis has a sum that no condition compares, so no alert line or range area is drawn and the chips stand at the top. The same holds on a log
volume and when a bar adds up several steps (`FrameSummary.binned.by` is `sum`). A bar that is the highest of several (T02 §4.4) is a value of its series and keeps them. A bar chart by category has no time
axis: it draws the alert line on its value axis, in either orientation, and its chip, and no lane, mark or tint; unless each bar is a
value of its series (`last`, `first`, `min`, `max`, or an instant answer), the chip alone. The chip stands where the bars and their values leave room, between two of them too (#883), else there is none. Over bars the alert line has a 1 px edge of `surface-1` on each side. No problem series is drawn on bars.
*Cells, as built (#856):* on a heatmap and a state timeline the whole plot is cells, so nothing is drawn over it. The marks have a row of `space.3` under the plot and the lanes hang from its foot:
the band is `space.3 + rows × (size.alert-lane + 1) + 1`, the time axis below it. No line, area, chip or problem series: these axes don't have the compared value. A press down to the
plot's bottom is the chart's, for a finger too. The tint lies behind a heatmap's cells, whose colours stay exactly their values'; a state timeline has none, as its rows are in the same colours. Where the
cells would keep under min(48 px, 16 px a row of a timeline) no band is left (`FrameSummary.alertBand` 0) and the layer draws nothing. Canvas 2D draws both kinds.
T27-009 (c) as built: each problem series is stroked again, on its drawn geometry (stack tops) with
its own style, after every other series, unless a selection or a hover emphasis is active.

#### T27-014 — Hover emphasis, linked with the legend
**MUST** — Owner request 2026-11-30 (#535). On a 2D line chart (boards, Explore, the panel editor's
preview; engine and Canvas 2D alike) the **hovered series** is the one whose drawn line passes
nearest the pointer within 8 CSS px (its segments between consecutive finite samples and its finite
samples, the samples within 8 px of the pointer in time and one either side; ties to the earlier
series; the same arithmetic on both renderers, `unit:hover-parity`); the hover event names it
(`lane`). It is drawn 1.5× its width at full alpha over the other series, which are composited once
at 60 % (as the selection's dim layer, ADR-0032), in the same frame and with no motion; its legend
row (table, list or compact legend; Explore's series table) is highlighted. A legend row under the
pointer or holding focus emphasises its line the same way, and the keyboard crosshair's selected
row does too. The pointer's own line wins over a legend row; an active selection that dims
(T25-006) wins over every hover emphasis; the hover clears when the pointer leaves the plot or the
line. The crosshair tooltip in `all` mode (T27-016) lists every series at that time, the hovered row
marked; the list doesn't move with the pointer. The draw styles that replace the stroke (dashes, dots, bars) and a solid
line's points are not emphasised. Where series differ in style, the plain ones on the hovered one's
axis dim; fills, areas, bars and the styled strokes stay. On the engine no data is uploaded or decimated again: the
emphasis is the Line item's passes and their uniforms, from the cached layer. Moves between two frames MUST give one
pick and one draw, the last one's, and on WebGL2 a move MUST NOT draw the other lines again: they are kept as a picture, dimmed, under the
one in hand, the crosshair and the dot. Brush, zoom and the
refresh glide are unchanged. In 3D the keyboard crosshair's selected row, stepped with ↑ and ↓,
emphasises its lane exactly as the pointer hover does (§4.3 (b)), with its marker and label.

#### T27-015 — A ranked set changes by crossfade
**MUST** — #543 ([ADR-0070](../adr/0070-stable-top-k-in-the-bff.md), [T07](T07-scene-query-planner.md)
T07-032). A line chart of a stable top-k (SRF-079) shows one set over the window. On a refresh
follow (ADR-0048) whose series keys differ from the keys drawn (another top k), the set drawn before
MUST fade out under the new one (`transition: 'crossfade'`, ADR-0039) while the camera glides, on
the engine and Canvas 2D alike; a follow with the same keys glides alone; under reduced motion the
change cuts. Series colours and 3D lanes are keyed by the series key, so a series kept in the set
keeps both; the legend lists the set in the server's order. The panel header (and the editor's
preview and Explore, after the Rate chip) shows the server's note: `Top {k} by {statistic}`
(`per group` after `{k}` for a grouped top-k), or why the query ran per step; a multi-query panel
names each ref (`A: …`), joined by ` · `. The note has the header badge's look, ends in an ellipsis
when it does not fit, and keeps its full text in its title and accessible name. A panel that reduces
each series to one value (a bar chart, pie, bullet, gauge, bar gauge, a range stat or table; #549)
shows the set ranked by its reducer (T07-032) and the same note, `Top 3 by last value`.

#### T27-016 — Tooltip mode and sort
**MUST** — #583 (VIZ-057, INT-033). A `line` panel's `vis.options.tooltip` sets its crosshair
tooltip's **mode** (`single`, `all`, `hidden`; absent = `all`) and **sort** (`none`, `asc`, `desc`;
absent = `desc`); every other kind of panel keeps `all`, `desc`. The metrics page (T09 §4.9) has `single` on its
lines, bars and heatmap. The card by mode:

| Mode | 2D pointer | 2D keyboard | 3D |
|---|---|---|---|
| `all` | the first rows in `sort` order, in up to four columns of 20, no taller than the room over or under the plot, always the same while the pointer moves up or down; "+N more"; the hovered line's row beside it when it isn't among them | the same columns around the selected row | the lane row, the time, up to 5 near lanes in `sort` order, "+N more" |
| `single` | one series in detail, no stacked total or row range: the hovered line's (`lane`, T27-014), else `nearest`; neither: no card | the selected row's detail | the lane's detail |
| `hidden` | no card | no card | no card |

In `single` the card MUST be about the one series: its value first and large, the time, then its labels in two aligned
columns, those that tell it from the chart's other series first, those all share after them and quieter, long ids last and cut
in the middle, at most 14 and how many more there are. It names the query's letter and the metric where there are several,
gives the value of the same line at another time where that is drawn, and says how many lines lie on it there. It stands
beside the pointer, or over or under it in a narrow window, covering neither the pointer nor the dot, and inside the window: it lists as many labels as
its drawn height has room for there. A value MUST NOT lose its end, which may be all that tells two series apart: it wraps, and a label without room is left out. That series alone has a dot on the crosshair, and it is the one that stands out (T27-014) and whose row is
lit, `nearest` as well as `lane`; of bars only the row is lit. `all` keeps its place and every dot. The card of a range (VIZ-153) has all its sides, the highest
value first, of how many series they are and the time, and stands beside the pointer as that of one series does; a panel's `hidden` stays.

`desc` orders by value descending, `asc` ascending, both with a missing value last and equal values
by name; `none` keeps the draw order (the legend's). One order serves the card, the keyboard's rows
(↑/↓, Enter to Inspect), the slider's value text, the colour bar's caret and the 3D near lanes, so the
keyboard steps every series in the order the card shows. `nearest` is, of the hover's rows with a
finite drawn value (a stack's top, T27-004), the one drawn nearest the pointer's y and at most 40 CSS px from it, each series on
its own axis (T27-006), ties to the earlier row; the click picks the same row, whatever the distance (T25-005). Of stacked bars it is the
segment under the pointer, else the nearest one, of a heatmap the bucket. For lines both
renderers compute it with the same arithmetic (`unit:hover-parity`, T27-010): the engine's 2D pick
holds the second axis group as drawn, and its 3D hover's rows are every drawn lane's (beyond the 2D
cap and on a late axis group too) at the picked sample's time, each series at its sample within half
its own step, the picked lane's always. In every mode the crosshair, the time pill, the emphasis
(T27-014) and its legend link, the caret and the value text stay; `hidden` hides only the card, so
the values are still announced (INT-033). The tooltip is the host's: a change of it never changes the layer
and keeps the hover; the renderer is told only whether the crosshair has one dot. Board cursor sync's `tooltip` (T27-008) opens each receiving panel's
card in its own mode: none for `hidden`, its first row for `single`.

**C** while a card shows opens its values as text, selected (`unit:value-grab`, `unit:grab-row`, `unit:value-grab-dialog`,
`e2e:value-grab`): as JSON at the start, as text or as CSV, and the format chosen last from then on. JSON MUST always be valid,
with each label on a line of its own in the card's order and whole, where the card cuts it, the value as stored with the unit it is stored in, and the time once; what is copied is
what is seen. A stack's total MUST stand apart from the series. Long values wrap: nothing runs out of the window.

### 4.2 Pipeline

On the main thread, `resolveStyles` turns the options and the T28 overrides into one `LineStyle` per
series key; the line `VisSpec` carries them with the axes, thresholds, regions and `breach` (§5). The
engine builds the geometry in `dash-scene::style` (T1 compute decimation, T2 the CPU pool, the same
passes); Canvas 2D uses `vis/style.ts`. Region intervals are resolved to absolute ms by the app
(`vis/regions.ts`, `Intl` zone rules), so no engine needs zone data.

### 4.3 3D forms (engine T1 and T2)

| 2D style | 3D form (z = ) | Marks |
|---|---|---|
| line, ≥ 2 series | one lane per series in legend order: the fleet line stack (VIZ-085). Owner decision 2026-11-30: the 3D view opens in the 3D workspace, a large modal that zooms from the panel (T08 §4.4); the board panel and Explore's chart stay 2D. The default look is an oblique waterfall that fills the plot: x and the value axis stay parallel to the screen, the front lane's bottom left at the plot's bottom left and the deepest lane's top right at its top right, every lane offset by the same step, the offset growing with the lane count (`oblique_rise`). Its back lanes are thin lines at `opacity.waterfall-lane` that shade across depth, cyan at the front through teal to blue at the back (`waterfall-near`, `waterfall-mid`, `waterfall-far`; owner decision 2026-11-30), never a series colour and never darkened or mixed toward the background; a click-selected series is the front lane in `waterfall-selected` (white on the dark scene), thicker (see (a) below); the comparison lane (the −1d layer of one series) is the warm accent (`waterfall-compare`). The colours crossfade from the series colours over the morph, so its 2D end is the 2D picture. Each waterfall lane hides the lanes behind it under its line (an opaque background fill to the floor) and has a baseline in its hue at 0.35 opacity; the floor is a faint accent-tinted plane (`scene-floor-plane`) carrying `scene-grid` depth lines at the time ticks. The Perspective look (the workspace's toggle, beside Close) is a level floor seen from 20° above and 10° round, the pitch taken as a vertical lens shift so the value axis stays exactly vertical: the lanes keep their series colours, lifted toward `scene-lift` against the scene, the back lanes slightly fainter (`opacity.depth-fade` at the deepest) and thinner, never darkened. The selected series moves to the front lane (the lanes before its own one lane back each, keeping its axis, over `motion.morph-3d`, cut under reduced motion). A click on a lane selects its series; the engine picks on the lanes as presented, the one drawn in front winning where lines overlap. Owner decision 2026-11-30, the scene: the 3D view stands on a backdrop, a vertical gradient from `scene-top` (a deep accent-tinted navy; a pale cool-blue wash in light) to the lighter `scene-floor` with a soft radial vignette (`scene-vignette`); every lane has a soft halo in its hue, one wide low-alpha pass of its instances reaching `size.chart-glow` past the stroke (`opacity.glow`, fewer as lanes crowd; the selected lane `opacity.glow-selected`), blended so overlaps never add up, none under forced colours; the axis labels and ticks take `scene-label`. Backdrop, halo, palette and floor come in with the look (none at a front pose or the morph's start, which stay the 2D picture) and leave on close. Owner decision 2026-11-30, the lane labels: each lane's name — the 2D legend's display name (the legend format or the query's own legend name), else the shortest set of label values that tells the lanes apart (labels equal on every lane dropped, host domains, shared prefixes, suffixes and ports stripped while the lanes stay apart, joined with " · ") — sits at its right-hand end on the floor (along the waterfall's diagonal depth edge; the back end of each lane on the perspective floor), small muted mono text facing the camera, fading in with the scene; as many as fit without overlap: the selected lane, the hovered lane and every lane breaching a threshold always, the rest thinned evenly, "+N more" past the deepest; long names cut in the middle with an ellipsis; a label is its lane's pick target (hover shows its row, click selects it); the screen-reader summary names the lanes. Owner decision 2026-11-30, a design rule: the Waterfall look's camera is fixed to the oblique pose — drag, wheel, pinch and reset do nothing there and the cursor is a plain arrow; hover, click-select, label clicks and the keyboard crosshair keep working. The Perspective look keeps orbit, pan and dolly from its pose; reset returns to it. Owner decision 2026-12-01, the pan: Shift + left drag (the primary modifier), a right or middle drag, a two-finger drag (touch, or a trackpad's scroll) and Shift + an arrow key on the focused chart (5 % of the plot a step) slide the view without changing the camera's angle or distance: the camera and its target move together, parallel to the view plane, so the point grabbed at the target's depth stays under the pointer (1:1); the pan is clamped so at least 20 % of the data box's extent stays in view on each axis (a pan at the edge slides along it), the cursor is `move` while panning, the browser's context menu is suppressed on the chart's canvas only, the double-click reset clears the pan with the pose, and the pan is a View record only (no data upload); hover re-picks once the pan ends; the Waterfall look's camera stays fixed — a Shift drag or another pan there changes nothing and shows "View is fixed in Waterfall" over the chart for 1 s. Owner decisions 2026-11-30, later the same day: (a) no default emphasis — with nothing selected every lane, the front one included, takes the look's palette (no white front lane, no extra glow, no always-on front label); only a click-selection is drawn as selected (`waterfall-selected`), and the selected lane moves to the front as before. (b) The hover emphasises the lane under the pointer, by the same depth-aware pick as the tooltip: brighter in its own hue, opaque, about 1.5× thicker and a stronger glow, the other lanes at about 60 % of their alpha, coming in over 120 ms (cut under reduced motion), cleared when the pointer leaves the lanes; a uniform only, no upload; its label shows at full contrast. (c) The lanes are squeezed together: the waterfall's lane step is 28 % of the earlier one (`oblique_rise`, `oblique_rise_y`) so a lane's peaks overlap the lanes behind it, and the perspective floor a third as deep (`floor_z_scale`, the world box scaled in depth), both easing back to the earlier spacing between 9 and 200 lanes so a fleet never collapses into a wall; the 2D end of the morph is unchanged. (d) The lane labels are a viewer option of the workspace, "Labels": **Along lanes** (the default) lays each label in its lane's plane along the lane — upright at the lane's right-hand end in the waterfall, flat on the floor at the lane's back end in the perspective view (laid out 2.5× deep so the slant does not crush it), scaled in its plane so it reads at its size (at most 3×), each axis turned so it reads left to right and upright from any camera; owner decision 2026-12-01 (superseding the 2026-11-30 bug fix that turned it to face the camera and moved it inwards): a label along the lanes never faces the camera and never leaves its lane — where it would leave the canvas it slides along its own lane toward the lane's start, to the place nearest the lane's end where it shows whole (else where most of it shows, clipped by the canvas), and it is hidden where no place on its lane shows it or its plane is edge-on or too small there (below 6 px); the hover tooltip still names a hidden lane; the front lane keeps its label wherever its lane shows, by sliding; the labels kept 4 px apart so close lanes thin more. Owner bug 2026-12-03, every lane that can be read is labelled at every camera angle: the labels are placed again as the camera moves (for a morph, its end pose); placement is greedy — the always-labelled lanes, then the hovered lane, then the lanes labelled last time, then the rest, each front to back — so each region thins only as much as it needs (a crowded far region never removes a near label) and a crowded run keeps each lane that fits after the last kept; two labels clash only when their quads as drawn (slanted in their planes) come within 4 px, never by their screen boxes; labels already shown keep their places until they touch, so a slow camera move changes a label only where it must; a label near a limit of legibility (its plane nearly edge-on, its run steep into the screen, its em near the minimum) fades out rather than popping, sliding first to a place on its lane where it is fully legible when there is one, and a truly edge-on or mirrored plane stays hidden; a label is dropped only when no place along its lane shows it whole; the labels of the back lanes and "+N more" are never cut by the view's far plane; "+N more" counts the lanes left without a label on screen and takes a label's place only when no free place past the deepest lane or below it shows it; **Facing you** keeps the camera-facing billboards. The choice is remembered for the session, a view preference only (no board spec change). The front, selected and hovered lanes are always labelled. (e) In 3D the hover tooltip sits beside the pointer (14 px down and right, flipped left or above near the modal's edges, never over the pointer's point) with the hovered lane first (its name, colour, value and time) and the nearest five lanes by value ("+N more"); the keyboard crosshair shows it at its marker. 2D keeps its placement outside the plot (#382). Owner decision 2026-12-01, the lane colours (superseding the waterfall's depth palette, the selected lane's `waterfall-selected` and the perspective lift above): every lane is drawn in its own series colour, the legend's and the 2D chart's (the same colour slot and palette, theme-correct), in the Waterfall and the Perspective look alike; depth changes only the alpha (the waterfall's back lanes at `opacity.waterfall-lane`, the perspective's back lanes slightly fainter) and the glow, never the hue; the one-series comparison lane, not a legend series, keeps `waterfall-compare`. With a threshold step the 3D colour source defaults to Series + thresholds (T30-001): the series colour below the first threshold and each threshold's state colour above it. | M1 line strips per lane |
| line, 1 series | comparison layers: now, −1d, −7d (the panel query at those offsets, T07 offset), front to back; while they load or if they fail, the one lane as a value-extruded ribbon of one lane's depth, with a notice | M1, M2 |
| fill / gradient | a ribbon per lane from the floor (or stack base) to the line, the gradient vertical. #410: the 2D fill's triangles of each series in its lane's plane (a selection's dimming at the morph's 2D end; a single series' comparison layers filled too); drawn under the strokes in the 2D order at the morph's start, and, as the look comes in, over the lanes behind it, nearest first by the lanes as presented, the nearest fill per pixel only (no overdraw however many lanes), just behind its own stroke away from the eye (no z-fighting from either side); in the waterfall laid over the scene at 0.65, so each lane softly hides the lanes behind it, fading in within its own line's stroke and halo; its geometry uploaded once (no upload on a view change), within the device's buffer size. ADR-0036's `auto` area ribbon only where 2D draws the area | M2 strip in world space |
| stack normal / percent | depth layers: each layer keeps its 2D base and top and moves to its own z; the group total is a `text-muted` dashed line on the front lane. #410: one total per stacked group and axis, on the union of its members' drawn times the sum of their drawn values (each band's top less its base, a member without a value adding 0; a `percent` stack's shares), along the stack's joins, `chart-line` wide, dashed [6, 4] on screen, on the group's front lane (the primary group's whichever series moves there); it shows only as the view leaves the front pose (none at the morph's 2D end) and is no pick target | M2, M1 |
| bars (draw style or kind) | an M11 box per sample at its lane, its 2D base and height. #410: the 2D bars of each series (a dense series' column bars included, the bars' opacity, the colour source's colour, a selection's dimming) as boxes 0.6 lanes deep centred on their lanes, lit by facing (the front face the bar's colour, the top lighter, the sides darker), drawn farthest first, depth-tested (a comparison layer's fading in kept in that order, unwritten); at the morph's 2D end the 2D bars in the 2D order, fading out as the look comes in; a bar past a hard limit clipped to the plot as in 2D; the lane draws no stroke; a single series' comparison layers get theirs; uploaded once (no upload on a view change), within the device's buffer size; the pick hits the marks as presented (the 2D shapes in the 2D order while they show, the boxes drawn over them as the scene comes in; the lanes at the morph's spacing, only those shown at the presented progress, a comparison layer's as it fades in; the hover's row and lane the hit's) and reads the bar's own sample, its own value as the hover's row does. Known limitations of the CPU pick (a GPU id-buffer pick is to replace it): during a morph into Perspective the 2D rect's coverage near the far corner of a faint, wide bar is approximated on the screen, and a dashed or dotted stroke is picked as solid. The bars kind is not drawn by the engine (#69), so only the draw style has this form | M11 |
| points | M4 sprites at (t, v, lane). #410: the 2D points of each series (`points` alone or over its line, `auto` decided as 2D decides it) as sprites of their diameter in CSS px on screen in every look, just before their lane's plane (over its own stroke), clipped to the plot in that plane, drawn and picked as the bars' boxes are (the pick reads the sample nearest its time) | M4 |
| interpolation, nulls, dash, width, negative-Y | the same 2D curve per lane; width and dash in screen space. #410: each lane's samples are the 2D marks' path (its joins bent); width in screen px; a dash or dots cut by the renderer along the presented path in CSS px on screen (butt dash ends), continuous across columns and restarting after a gap, in every look and at any distance; the pick hits the drawn path and reads the data; nulls and negative-Y are the data as drawn | M1 |
| log / symlog / soft / hard limits | the axis cube's Y scale and range (VIZ-078) | M8 ticks |
| two Y axes | left-axis lanes in front, right-axis lanes behind a one-lane gap; the right scale on the cube's right wall in its axis colour | M8 |
| threshold lines / areas | Owner decision 2026-12-01: no fill. Each threshold line is a net spanning x and z at its value, in its state colour: its outline (the front edge strongest, about 1.25 px on screen with a soft glow when the scene glows; the side and back edges at about 70 % alpha) and inside it a faint dashed grid at about 22 % alpha, a line along time at every lane (every k-th lane when they crowd, so the lines stay about 24–40 px apart on screen) and one across the lanes at each major time tick; the rules are drawn at a fixed width on screen and come in with the look (none at a front pose, where the picture is the 2D one, T27-011). Threshold areas (the bands between thresholds) have no 3D form: their 2D fill fades out as the look comes in. The front edge is the 2D dashed threshold line the net collapses to at the morph's 2D end. The threshold labels and the colour bar are unchanged | M2 |
| time regions, ranged events | vertical slabs over the x interval, the full y and z | M2 |
| event markers, cursor | vertical planes through all lanes | M1, M2 |
| heatmap | the latency surface (VIZ-079) | M11 height field |

### 4.4 Panel editor: the Style section (line and bars)

A collapsible section after Unit, dense (24 px rows, 6 px control radius, 8 px card), from theme tokens
in both themes. **Shape presets** (one row of chips: Line, Area, Stacked, 100 %, Bars, Points, Step) set
several keys at once; editing any key after a preset deselects the chip. Groups, each with a "Reset" and a
dot on non-default values:

| Group | Controls |
|---|---|
| Graph | Draw style segmented (Line, Bars, Points); with Bars, Bar width stepper and Bar alignment segmented (Before, Centre, After); Negative Y checkbox |
| Line | Interpolation segmented with glyphs; Width stepper; Style select (Solid, Dash with on/off, Dot) |
| Fill | Opacity slider + number (blank = Auto); Gradient select |
| Stack | segmented (None, Normal, 100 %); Group field |
| Points | segmented (Auto, Always, Never); Size stepper |
| Missing data | Gaps / Connect / Connect below [duration] / Zero; Break above [duration] |
| Axes | per axis: Scale (Linear, Log 2/10, Symlog + threshold), Soft min/max, Min/max, Placement, Label, Decimals; Add right axis, then an Axis choice (Left, Right) and Remove right axis while a right axis is stored |
| Tooltip | Mode segmented (Single, All, Hidden); Sort segmented (None, Ascending, Descending), enabled in every mode (it orders the keyboard's rows); presets never touch it (T27-016) |
| Thresholds | Show as (Lines, Areas, Lines and areas, Off) |
| Regions | list of ≤ 8 (label, days, from, to) |

Segmented controls are ARIA radio groups (arrows move, Space selects); every field is in tab order with a
visible focus ring; invalid values show the T22 field message under the field and are not applied; the
preview redraws in the next frame (number typing debounced 150 ms; the draft itself is written on every
keystroke). Board settings gain Cursor sync.

The presets write these keys and clear the other preset keys (`drawStyle`, `fillOpacity`, `gradientMode`,
`stack`, `stackGroup`, `lineInterpolation`):

| Preset | Keys |
|---|---|
| Line | none (the defaults) |
| Area | `fillOpacity` 35, `gradientMode` `opacity` |
| Stacked | `fillOpacity` 60, `stack` `normal` |
| 100 % | `fillOpacity` 70, `stack` `percent` |
| Bars | `drawStyle` `bars` |
| Points | `drawStyle` `points` |
| Step | `lineInterpolation` `stepAfter` |

The section is for `line` panels; `bars` panels gain it when bars take the style keys (#69). With nothing
stored, Missing data shows the query's own default (Gaps, or Zero for a LogQL count of log lines,
T27-002) and Scale shows the scale drawn (`Auto (Log 10)` under VIZ-014's auto log), and Tooltip
shows All and Descending. Thresholds' Show as and Regions arrive with I-5 (#409), Colour by with #486.

### 4.5 Import (VIZ-010, with T28, #158)

The standard time-series keys map by name: draw style, interpolation, line width and style, fill
opacity, gradient mode, show points, point size, bar alignment and width factor, stacking mode and
group, and the negative-Y transform go to the same-named `vis.options` keys; span nulls (never, always,
a duration) to `nulls` gap, connect, or connect with `connectBelowMs`; insert nulls to `gapAboveMs`;
scale distribution, soft and hard limits, placement and label to `vis.axes.<side>` (per-field limits
merged per axis, T28); thresholds style to `display` (dashed and solid both `lines`); time regions to
`timeRegions`; the shared crosshair or tooltip to board `cursorSync`; the tooltip's mode (single,
multi, none) to `tooltip.mode` `single`, `all`, `hidden` and its sort (none, ascending, descending)
to the same-named `tooltip.sort` (I-7b, #582). A `scheme` gradient without a scheme imports as
`opacity`, noted in the report.

## 5. Interfaces

```ts
// client/src/engine/api.ts (the seam; the I-1 ADR, ADR-0043, amends ADR-0014 §3)
export interface LineStyle {
  readonly draw: 'line' | 'bars' | 'points';
  readonly interpolation: 'linear' | 'smooth' | 'stepBefore' | 'stepAfter';
  readonly width: number;                                  // CSS px, 0–10
  readonly dash: readonly [number, number] | 'dot' | null; // null = solid
  readonly fill: 'auto' | null | { readonly opacity: number; readonly gradient: 'none' | 'opacity' | 'hue' | 'scheme' };
  readonly points: 'auto' | 'always' | 'never';
  readonly pointSize: number;
  readonly nulls: { readonly mode: 'gap' | 'zero' } | { readonly mode: 'connect'; readonly belowMs: number | null };
  readonly gapAboveMs: number | null;
  readonly negateY: boolean;
  readonly stack: { readonly mode: 'normal' | 'percent'; readonly group: string } | null;
  readonly bar: { readonly width: number; readonly align: 'before' | 'centre' | 'after' };
  readonly axis: 'left' | 'right' | 'hidden';
}
export type AxisScale = { readonly kind: 'linear' } | { readonly kind: 'log'; readonly base: 2 | 10 }
  | { readonly kind: 'symlog'; readonly linearThreshold: number };
// One axis type for both renderers: the side and label of the per-group axes (#69 Part 1) with the
// scale, limits, decimals and placement of #408; an absent member is its default (linear, no limits,
// the unit's digits, auto).
export interface AxisSpec {
  readonly side: 'left' | 'right';
  readonly label?: string;
  readonly scale?: AxisScale;
  readonly softMin?: number | null; readonly softMax?: number | null;
  readonly min?: number | null; readonly max?: number | null;
  readonly decimals?: number | null; readonly placement?: 'auto' | 'hidden';
}
export interface RegionBand { readonly id: string; readonly label: string; readonly fromMs: number; readonly toMs: number }
// The line VisSpec gains (all optional; absent = today's picture):
//   style?: LineStyle; seriesStyle?: Readonly<Record<string, SeriesStyle>>; axes?: readonly AxisSpec[];
//   (SeriesStyle = { axis?; own?: LineStyle }: its side, and its complete style where an override sets
//   one, ADR-0090; each axis's series draw in that axis's scale units)
//   thresholdDisplay?: 'lines' | 'areas' | 'linesAndAreas' | 'off'; thresholdDirection?: 'above' | 'below';
//   regions?: readonly RegionBand[]; breach?: boolean;
//   tooltip?: { mode: 'single' | 'all' | 'hidden'; sort: 'none' | 'asc' | 'desc' };  // T27-016,
//     host only (ChartFrame never sends it to a renderer); absent = { mode: 'all', sort: 'desc' }
// TimeHoverEvent gains nearest?: string (T27-016; a 2D line pointer hover's nearest row).
//   alerts?: AlertPaint;   // T27-013 (b), (c), T27-009 (c), #526 part B; absent = today's picture; 2D only.
//     AlertPaint = { tint: readonly { fromMs: number; toMs: number | null; state: ThresholdState }[];
//       (firing, disjoint, uncapped; null = the right edge) areas: readonly { lo: number | null;
//       hi: number | null; state: ThresholdState }[]; (≤ 16, left axis; null = the edge)
//       laneRows: number; (0–4) problem: readonly string[] }  (series keys stroked last)
//   The lines, chips, lanes, marks and cues are the DOM overlay's (T27-013 (a), (b)).
//   bars, heatmap and stateTimeline have `alerts` too, each with what it draws of it (T27-013); FrameSummary gains
//   alertBand?: number (heatmap, stateTimeline with alerts: the px left under the plot; 0: no room).
// bars and heatmap gain thresholdDisplay, thresholdDirection, regions; bars gains style.
// ChartFrame gains setCursor(tMs: number | null): void (I-5, board cursor sync, no event back)
// and setView(view: '2d' | '3d', motion: 'morph' | 'cut'): void (I-6 with #94, T27-012).
```

```ts
// client/src/vis/style.ts (main thread; mirrored by dash-scene::style)
export function resolveStyles(kind: 'line' | 'bars', options: VisOptions, overrides: ReadonlyMap<string, Partial<LineStyle>>, keys: readonly string[]): ReadonlyMap<string, LineStyle>;
export function stackSeries(series: readonly SeriesFrame[], styles: ReadonlyMap<string, LineStyle>): StackedFrame;
export function joinPath(cols: ColumnPoints, s: LineStyle): Float64Array;   // x,y pairs in plot px
// client/src/vis/regions.ts
export function regionBands(regions: readonly TimeRegion[], window: TimeWindow, zone: string): readonly RegionBand[];
```

## 6. Data & storage

Board spec, the **style version** (the next free one, [T24](T24-geo-schematic-and-widget-panels.md)
§5.0; v16 at the time of writing; I-1 took v20, #405; I-2 took v22, #406; I-3 took v23, #407; I-4 took v24, #408; the tooltip took v32, #583). Each implementation issue that adds keys takes the next free
version, with the identity upcast ([T11-016](T11-postgres-schema.md#t11-016--document-upcasters-are-golden-tested))
and a `vN-….json` fixture; an older server refuses the new keys with `board.json.unknownKey`, shown as
"This server does not support these style options yet". The editor stores only non-defaults, except where
the default depends on the data or the query: every axis choice (Linear, placement Auto) and every Missing
data choice (Gaps, Zero) is stored as chosen, so a stored choice never changes with the data or the query;
the group's Reset returns to the automatic default.

| `vis.options` key | Values | Default | Kinds |
|---|---|---|---|
| drawStyle | `line` \| `bars` \| `points` | `line` | line |
| lineInterpolation | `linear` \| `smooth` \| `stepBefore` \| `stepAfter` | `linear` | line |
| lineWidth | 0–10, multiple of 0.5 | `chart-line` | line |
| lineStyle, dash | `solid` \| `dash` \| `dot`; [on, off] integers 1–64 (only with `dash`) | `solid`; [8, 4] | line |
| fillOpacity | integer 0–100 | absent (auto) | line, bars |
| gradientMode | `none` \| `opacity` \| `hue` \| `scheme` (only with fillOpacity) | `none` | line, bars |
| stack, stackGroup | `none` \| `normal` \| `percent`; 1–40 chars `^[A-Za-z0-9 _-]+$` | line `none`, bars `normal`; `A` | line, bars |
| showPoints, pointSize | `auto` \| `always` \| `never`; integer 1–40 | `auto`; 5 | line |
| nulls, connectBelowMs | `gap` \| `connect` \| `zero`; integer ms ≥ 1 (only with `connect`) | `gap` | line |
| gapAboveMs | integer ms ≥ 1 | absent | line |
| transform | `none` \| `negativeY` | `none` | line, bars |
| barWidth, barAlignment | 0.1–1; `before` \| `centre` \| `after` | 0.8; `centre` | line (bars draw style), bars |
| tooltip | `{ mode?: single \| all \| hidden, sort?: none \| asc \| desc }`, at least one member (`board.options.tooltip.invalid`) | absent (`all`, `desc`) | line |

`vis.axes` (line, bars, heatmap's value axis: `scale` only): `{ left?: Axis, right?: Axis }`, `Axis` =
`{ scale?: {kind:'linear'} | {kind:'log', base: 2|10} | {kind:'symlog', linearThreshold: number}, softMin?,
softMax?, min?, max?, label?, decimals?, placement?: 'auto'|'hidden' }`. Numbers finite, |v| ≤ 1e15;
`min` < `max`, `softMin` < `softMax`; on log, every set limit > 0 (`board.axes.<key>.invalid`).
`vis.thresholds.display` as T27-007 (`board.thresholds.display.invalid`). `vis.overlays.timeRegions`:
≤ 8 of `{ id ^[a-z0-9-]{1,40}$ unique, label ≤ 64, days ⊆ mon…sun non-empty unique, from, to HH:MM, from ≠ to }`
(`board.overlays.timeRegions.invalid`). Board root `cursorSync`: `crosshair` \| `tooltip` \| `off`.
Go `internal/spec` and TS `boards/spec.ts` share the fixtures; `keepOptions` keeps the line/bars keys
both allow on a kind change.

## 7. Performance budget

| Scenario | Renderer | Budget | Gate |
|---|---|---|---|
| 1 000 series × 100k, any 2D style (smooth, dash, points auto) | T1 | p50 frame ≤ 16.7 ms, style passes ≤ +10 % over plain | `bench:frame-line-1e8` |
| 200 series stacked percent × 10k, 2 groups | T1, T2 | stack build ≤ 8 ms (worker), pan p50 ≤ 16.7 ms | `bench:frame-style-stack` |
| 8 threshold areas + 8 regions + 64 ranged events | T1, T2 | ≤ 2 extra draws, ≤ 0.5 ms | `bench:frame-style-stack` |
| Cursor sync over 24 panels | all | every crosshair in the same frame, ≤ 2 ms main thread | `e2e:board-cursor-sync` |
| Morph in/out, 2 000 lanes | T1 | ≤ 300 ms, ≥ 55 fps p50, no upload during the morph | `bench:morph-3d` |
| 3D fleet stack / depth layers, 2 000 lanes / 200 layers | T1 | 60 fps median (PRF-046) | `bench:frame-gallery` |
| 50 series × 10k, any style | Canvas 2D | p95 draw ≤ 16 ms (report only) | `bench:frame-interim-line` |

## 8. Security, tenancy & RBAC

Options are validated data (ADR-0014 §3); labels are canvas text (T02-019). Comparison layers run the
panel's query under the same tenant and scopes as the panel. No new endpoint.

## 9. Failure modes & degradation

A failed comparison layer leaves the other lanes and a notice naming the offset. A device loss in 3D
follows T03 recovery and returns to 2D on Canvas 2D with the existing banner. A log axis with every value
≤ 0 draws an empty plot with the meter note. An older client refuses newer keys (`board.json.unknownKey`)
and the panel keeps its last good spec.

## 10. Testing

| Id | File (gate) | Assertion |
|---|---|---|
| S1 | `vis/style.test.ts` (`unit:style-geometry`) | Fixture 0,10,0,10 at 1 min: `stepAfter` vertices (0,10)(1,10)(1,0)…; `stepBefore` mirrored; smooth max = 10 exactly; `connectBelowMs` 60 000 bridges a 30 s NaN run, not 90 s; `zero` draws 0; `gapAboveMs` 120 000 breaks a 3 min join |
| S2 | same | Stacks: groups A and B independent; a missing sample adds 0; percent of 1,3 → 25 %, 75 %; sum 0 → 0; negatives pile down; tooltip shows raw v and the total |
| S3 | same | negativeY draws −5, tooltip 5; points `auto` on at 40 px spacing, off at 10 px; dash [8,4] continuous across a column boundary |
| S4 | `vis/axes.test.ts` (`unit:axis-scales`) | log10 omits 0 and −1 with "2 ≤ 0 not shown"; symlog(c=1) of 9 = 1, of −9 = −1; softMax 100 over max 40 → top ≥ 100; min/max clip with "3 values outside the fixed range"; a #93 pin wins |
| S5 | `vis/regions.test.ts` (`unit:overlays`) | Mon–Fri 09:00–17:00 Europe/London across 2026-10-25 starts at local 09:00 both weeks; 22:00–06:00 crosses midnight; threshold areas `above` steps 10, 20 → [10,20) watch, [20,top) failing; `below` → [bottom,10], (10,20] |
| S6 | `boards/spec.test.ts` + Go (`unit:board-spec-style`) | `vN-style.json` round-trips with one hash in TS and Go; each invalid row of §6 gives its key and pointer; `vis.options.bevel` → `unknownKey`; the previous version upcasts unchanged |
| S7 | `dash-scene` tests (`unit:engine-fixtures`) | Rust geometry equals `style-*.json` vertex for vertex (T27-010) |
| S8 | `golden:engine-style`, `golden:tier-parity`, `golden:interim-gallery` | Gallery pages `line-styles`, `line-stacked`, `line-percent`, `line-bars`, `line-log`, `line-two-axes`, `line-mixed` on T1, T2 and Canvas 2D, both themes; T1 = T2 within threshold; Canvas 2D within ±1 px on fixture vertices |
| S9 | `golden:engine-breach`, `golden:greyscale` | Steps 80 watch, 95 failing: spans recoloured, hatched ribbon with glyphs, problem series on top, distinct in greyscale |
| S10 | `e2e:board-cursor-sync` | Hover panel 1 of 4 (line, bars, heatmap, stateTimeline): crosshairs in the other three in the next frame; `tooltip` opens them; `off` none; pointer leave clears |
| S11 | `golden:3d-style-forms`, `golden:3d-occlusion` | Front orthographic pose equals 2D within threshold for every S8 page; default pose of each §4.3 row matches its golden; a front lane occludes a back one, not after orbiting 180° |
| S12 | `bench:morph-3d`, `e2e:morph-3d` | 2 000 lanes morph ≤ 300 ms ≥ 55 fps; reduced motion cuts in one frame; `T` mid-morph reverses; the URL reopens in 3D; Canvas 2D shows the disabled button |
| S13 | `e2e:panel-style-editor`, `golden:panel-style-editor` | Keyboard only: Stacked preset, 100 %, Log 10 (the threshold Areas step joins with I-5, #409); preview = saved spec; editor goldens in both themes |
| S14 | `unit:tooltip-options`, `unit:hover-parity`, `e2e:panel-tooltip` | a = 10, b = 30, c = 20: `desc` b, c, a; `asc` a, c, b; `none` the legend's order; `single` the hovered line's row, 12 px off it the nearest row unemphasised; `hidden` no card while the time pill shows and End, ↓ read b then c; a right-axis series first: the engine's pill, rows, single row and click equal Canvas 2D's; v32 round-trips with one hash |

## 11. Rollout

Filed with this design, in build order. Each issue ships its gallery pages, its fixtures and the docs page
`docs/client/charts.md` § "Style and overlays".

| # | Issue | Depends | IDs | Tests |
|---|---|---|---|---|
| I-1 (#405) | Line fill and stacking on every renderer: fillOpacity, gradient, stack normal/percent, groups | #69 for bars on the engine | VIZ-010, VIZ-146 | S2, S6, S7, S8 (stacked, percent) |
| I-2 (#406) | Line draw styles: width, dash, dot, points, bars draw style, negative-Y | I-1 | VIZ-010, VIZ-146 | S3, S6, S8 |
| I-3 (#407) | Interpolation and missing data: step, smooth, connect, zero, break above | I-1 | VIZ-010, VIZ-005 | S1, S7, S8 |
| I-4 (#408) | Axes: log/symlog, soft and hard limits, right axis, label, decimals | I-1 | VIZ-013, VIZ-014, VIZ-019 | S4, S6, S8 |
| I-5 (#409) | Threshold areas, breach emphasis, time regions, ranged events, cursor sync | I-1 | VIZ-011, VIZ-022, VIZ-145, VIZ-148 | S5, S9, S10 |
| I-6 (#410) | 3D forms and the morph for every style and overlay | #94, I-1–I-5 | VIZ-147, VIZ-085, VIZ-086 | S11, S12 |
| I-7 (#411) | Panel editor Style section for line panels; import of the style keys is I-7b (#582) | I-1 (grows with each) | VIZ-149, VIZ-010 | S13 |
| #583 | Tooltip mode and sort on line panels, board spec v32, the editor's Tooltip group | I-7 | VIZ-057, INT-033, VIZ-149 | S14 |

I-6 (#410) is delivered by #69 (Parts 1, 2, 4 and 5: the GPU engine's 3D forms, the morph and the
overlay and axis forms of §4.3) and is closed against it. I-4 (#408) and I-5 (#409) keep only the
application side: resolving the keys, the Canvas 2D drawing and the editor; the engine draws their
3D forms from #69 Part 1 ([ADR-0044](../adr/0044-chart-3d-view-and-engine-rebind.md)). #69 Part 1 gives the 3D forms of the axes that `main` has (linear scales and the right axis); log, symlog and soft and hard limits arrive with I-4 (#408), which ships their 2D and 3D forms together.

[T29](T29-3d-forms-of-the-metrics-kinds.md) (#404) designs the 3D forms of the other metrics kinds under amended VIZ-031.

## 12. Alternatives considered

Rejected: a separate `vis.style` object (the kind-keyed `vis.options` already has validation, kind change
and editor plumbing); overrides here (one matcher model in T28 serves every kind); 3D that restacks from
the floor (T27-011 keeps the front pose equal to 2D); Canvas 2D first (ADR-0031, D16).

## 13. Open questions

None. Conventional choices taken: cursor sync defaults to `crosshair`; `fillOpacity` absent keeps the
ADR-0036 picture; single-series 3D uses −1d and −7d layers.

## 14. Change log

| Version | Date | Change |
|---|---|---|
| 1.0-rc | 2026-11-29 | #159: first version |
| 1.1-rc | 2026-11-29 | #404: T27-011 names the top pose of the row kinds (T29-002); §2 and §11 link T29 |
| 1.2-rc | 2026-11-29 | #405 (I-1): fill and stacking on line, ADR-0043, board spec v20; bars take the keys with bars on the engine (#69) |
| 1.3-rc | 2026-11-30 | Owner decision: §4.3 the 3D view opens in the 3D workspace modal; the waterfall fills the plot in one cool hue with a white selected lane and a warm comparison lane, no darkening; the Perspective look on a level floor |
| 1.4-rc | 2026-11-30 | #406 (numbered after the 3D workspace's 1.3-rc) (I-2): draw styles on line (width, dash, dot, points, the bars draw style, negative-Y), board spec v22; the draw members are optional on the seam (absent = today's picture; a board panel resolves `showPoints` `auto`); a dense bars series draws one bar per CSS px column over its extremes; the bars kind takes the keys with bars on the engine (#69) |
| 1.5-rc | 2026-11-30 | Owner decision: §4.3 the 3D scene (backdrop, halo, depth palette, floor, label tint), the lane labels, and the Waterfall look's fixed camera |
| 1.6-rc | 2026-11-30 | #407 (I-3): interpolation and missing data on line, board spec v23, fixture `style-interp.json`; the members are optional on the seam (absent = linear, gaps); `connect` measures a NaN run by its bracketing finite samples; the break-above applies after `zero` and `connect` and is always a gap; a zeroed NaN hovers as NaN ("no value", JSON `null` from the worker); a step or smooth line draws no ADR-0036 `auto` area; the bars kind takes the keys with bars on the engine (#69) |
| 1.7-rc | 2026-11-30 | Owner requirement (alerts on charts, [ADR-0069](../adr/0069-alert-rules-own-their-queries-and-links.md)): T27-013 alert overlays (alert line, range band, alert lane, firing tint, edit-mode backtest) distinct from display thresholds; the line `VisSpec` gains `alerts`; Satisfies row for ALR-092 and ALR-093 |
| 1.8-rc | 2026-11-30 | #408 (I-4): value axes on line, board spec v24 (`vis.axes`; a heatmap stores its left scale only), fixture `axes.json`. The axis model is per-group axes (from #69 Part 1) with the scale, limits and decimals of #408: one `AxisSpec` (side and label, plus scale, soft and hard limits, decimals and `placement`) and one series style (`seriesStyle` entries are `LineStyle`s, `axis` among them); the left and right groups each draw in their own axis's scale units (log, symlog; soft limits widen, hard limits fix and clip, with the excluded-values note), the 3D lanes of a group at its scale's height, the domains in data units for the summary, the pin and the camera; log ticks every m-th whole exponent, symlog ticks 0 and ±c·10^k outward while they clear a label; an axis label is drawn level above its tick labels; the auto log axis (VIZ-014) on a board panel with no left axis stored; the right axis by incompatible units and the legend ownership glyph wait for per-series binding (T28, #158) |
| 1.9-rc | 2026-11-30 | Owner decision: §4.3 the lane labels use the 2D legend's display names, else the shortest distinguishing label values |
| 1.9-rc | 2026-11-30 | Owner decisions: §4.3 no default front emphasis, the hover emphasis, the lanes squeezed together, the "Labels" option (along lanes or facing you) and the 3D tooltip beside the pointer |
| 1.10-rc | 2026-12-01 | Owner request (#535): T27-014 the 2D hover emphasis linked with the legend, and the 3D keyboard crosshair's lane emphasis; Satisfies row for VIZ-003 and VIZ-146 |
| 1.11-rc | 2026-12-01 | Owner decisions: §4.3 a lane label along the lanes slides along its lane to stay on the canvas and is hidden where it cannot show, never turned to face the camera; the 3D workspace's Close closes at once without the morph back to 2D (T08 §4.4) |
| 1.12-rc | 2026-12-01 | Owner decisions: §4.3 the threshold planes become nets (an outline and a faint dashed grid, no fill) and threshold areas have no 3D form; every 3D lane in its legend series colour (no depth palette), Series + thresholds the 3D default with a threshold step (T30-001) |
| 1.13-rc | 2026-12-01 | #543: new T27-015 (a stable top-k's set that changes on a refresh follow crossfades; kept series keep their colour and lane; the panel's rank note); Satisfies row SRF-079 |
| 1.14-rc | 2026-12-01 | Owner decision: T27-002 a LogQL count of log lines is put on the full step grid and drawn with `nulls` `zero` unless the panel sets `nulls` |
| 1.15-rc | 2026-12-01 | #549 (owner scope follow-up 2026-12-01): T27-015 the reducing kinds show the set their reducer ranks, with the note; Satisfies row adds `unit:rank-reducing` and `e2e:board-stable-topk-categorical` |
| 1.16-rc | 2026-12-01 | Owner decision: §4.3 the 3D pan (Shift + drag, right or middle drag, two fingers, Shift + arrows) in the Perspective look, clamped to keep 20 % of the box in view and cleared by the reset; none in the Waterfall look, which says its view is fixed |
| 1.17-rc | 2026-12-02 | #421: T27-006 each axis's unit is its first visible field's (ADR-0071), field min/max bound the scale of every field on it (hidden fields on the left), the left band hides when no left field is visible, auto-right by unit dimension with the mixed-units note, `0.00 s` ticks with decimals |
| 1.18-rc | 2026-12-02 | #411 (I-7): §4.4 Graph lists Negative Y and, with Bars, Bar width and Bar alignment; the preset → keys table; the section is for `line` (bars with #69); Add and Remove right axis; Missing data and Scale show the automatic default while nothing is stored. §6: every axis and Missing data choice is stored as chosen, Reset returns to the automatic default. §10 S13 and §11 I-7: the threshold Areas step joins with I-5 (#409); import is I-7b (#582), the tooltip #583 |
| 1.19-rc | 2026-12-03 | #583: new T27-016 (the tooltip's mode and sort on `line`: the card by mode, one sort order for card, keyboard, value text, caret and 3D near lanes; `nearest` per drawn axis on both renderers; `hidden` keeps the value text); T27-014 lists every series in `all` mode; §4.4 the Tooltip group; §4.5 the tooltip's import; §5 the `tooltip` and `nearest` members; §6 v32 and the `tooltip` row; §10 S14; §11 #583 |
| 1.20-rc | 2026-12-03 | #410 (part 1): §4.3 notes on the 3D forms of the interpolation, dash, width and fill rows (the 2D marks' path per lane; the fill under the strokes at the morph's start and nearest-per-pixel over the lanes behind, softly occluding in the waterfall); points, bars and the stack's group total line follow |
| 1.21-rc | 2026-12-03 | #410 (part 1, code review r1): §4.3 the dash and dots cut on screen by the renderer; the fills nearest first by the lanes as presented, uploaded once, within the buffer size, with the selection's dimming and the comparison layers; the area ribbon only where 2D draws the area; the pick on the drawn path |
| 1.22-rc | 2026-12-03 | #410 (part 1, code review r2): §4.3 the dash's phases scanned on the GPU from resident geometry (no upload on a view frame), a segment crossing an empty window drawn with its hidden part's phase; the comparison layers drawn as the main lane's values are |
| 1.23-rc | 2026-12-03 | #410 (part 1, code review r3): §4.3 notes unchanged in substance: a dashed piece after a gap restarts its pattern, a dotted piece ends with its dot; a comparison layer's fill fades in over the established fills |
| 1.24-rc | 2026-12-03 | #410 (part 1, code review r4): implementation fixes only (a column's run order for the dash's pieces, the dashed geometry's own limits, a fading fill's visibility); §4.3 unchanged |
| 1.25-rc | 2026-12-03 | #410 (part 1, code review r5): implementation fixes only (a dashed lane's legs in order inside a column; the pick's nearest finite sample by time); §4.3 unchanged |
| 1.26-rc | 2026-12-03 | Owner bug: §4.3 the lane labels are placed again as the camera moves, greedily so each region thins only as much as it needs, tested on the labels' quads as drawn, the shown labels keeping their places until they touch; a label fades near its limits of legibility instead of popping; "+N more" counts the lanes left unlabelled |
| 1.27-rc | 2026-12-03 | #410 (part 2): §4.3 notes on the 3D forms of the bars (M11 boxes 0.6 lanes deep centred on their lanes), points (M4 sprites of their CSS diameter on screen) and the stack's group total (the sum of the drawn values, dashed on the front lane, shown as the view leaves the front pose); the bars kind stays off the engine (#69) |
| 1.28-rc | 2026-12-03 | #410 (part 2, code review r1): §4.3 a total per stacked group and axis on its members' time union; the marks' pick as presented (the 2D order until the scene comes in, the morph's spacing, the comparison layers), reading the own value; a bar past a hard limit clipped, not dropped |
| 1.29-rc | 2026-12-03 | #410 (part 2, code review r2): §4.3 a stack per group and axis (a `percent` stack's shares per axis); the pick follows each lane's fades at the presented progress and every pass with visible coverage; the hover keeps the hit's lane and row (a comparison layer's, a clipped bar's own value) |
| 1.30-rc | 2026-12-03 | #410 (part 2, code review r3): §4.3 the pick follows the draw list's order (strokes, then a Line item's marks' 2D shapes, the boxes' pass last) and each pass's alpha cut-off; a split chart's bars on their own stack bases; the stack keyed on its members |
| 1.31-rc | 2026-12-03 | #410 (part 2, code review r4): §4.3 the pick sees the presented emphasis and each fragment's coverage, a stroke covers by its presented width, a later mark over an earlier one at one depth; a split chart's fills on their own stack bases |
| 1.32-rc | 2026-12-03 | #410 (part 2, code review r5, orchestrator decision at the round limit): §4.3 the stack keyed on its whole axis partition; a stroke covers out to its presented radius, a lone sample as its dot; the CPU pick's known limitations (Perspective coverage near a faint wide bar's far corner, dash gaps picked as solid) |
| 1.33-rc | 2026-12-04 | #528 (Part A): T27-013 the standalone rule editor's preview draws the draft condition as `ThresholdLine`s on its own line `VisSpec` until #526; panel overlays still never use `vis.thresholds` |
| 1.34-rc | 2026-12-13 | #673: T27-013 (d) the edit-mode layer as built: a DOM `overlay` over a line's or bars' 2D plot, shared by the display thresholds' drag-to-create handles (hollow notch, dashed ghost) |
| 1.35-rc | 2026-12-14 | #526 part B: T27-013 (a)–(c) as built on a board line panel: DOM lines (notch and chip at the right edge, the axis never widened, off-axis lines hidden with an arrowed chip, "+n more"), the renderer's lane band with DOM lanes, marks, cues and listbox, the tint (rasterised per pixel column) and range areas behind the series through `alerts`; T27-009 (c) the problem series stroked again on their drawn geometry; §5 `alerts?: AlertOverlay[]` replaced by `AlertPaint` |
| 1.36-rc | 2026-12-23 | #793: T27-013 (b) a press on a lane span or a mark opens its alert in the history, claimed by the overlay without a DOM target; the bracket of an alert that a board was opened for |
| 1.37-rc | 2026-12-23 | #646 (2D part): T27-013 the alerts of time bars, and the alert line of bar charts both ways; none over a stack, merged buckets, a mean, a sum or a count |
| 1.38-rc | 2026-12-25 | #849: T27-013 the alert line stays when a time bar is the highest of several steps: it is a value of its series |
| 1.39-rc | 2026-12-26 | #856: T27-013 the alerts of heatmaps and state timelines: marks and lanes under the cells, no line, the tint behind a heatmap's cells only, no band on a low plot; §5 `alerts` on both specs and `alertBand` |
| 1.40-rc | 2026-12-26 | #866: T27-006 an axis shows more decimals than chosen when its ticks need them to differ |
| 1.41-rc | 2026-12-26 | #565: T27-006 a stored right axis keeps the automatic sides; T27-004 the tooltip's stacked total is each axis's own |
| 1.42-rc | 2026-12-27 | #883: §4.1 a rule's chip on a bar chart takes the room between two bars too |
| 1.43-rc | 2026-12-27 | #565 part B: T27-005, T27-006, T27-010, T27-014 series with styles of their own: the passes, a plain right-axis series on every renderer, a series apart from a percent stack moves and the others stay, swatch shapes, the hover's dim per axis; T27-004 a total for each stack of two or more series; §5 `SeriesStyle { axis, own }`; S8 `line-mixed`; ADR-0090 |
| 1.44-rc | 2026-12-28 | T27-014, T27-016: the tooltip's list stays while the pointer moves up and down, in up to four columns; the hovered line's row stands under it when it isn't in it; one label that names every row is said once |
| 1.45-rc | 2026-12-28 | #888 part D1: T27-003 an unstacked fill ends at zero, with the same paint above and below; T27-004 a zero of a negated series is on the pile below |
| 1.46-rc | 2026-12-29 | #883: T27-001 strokes at the axis's edge are whole; T27-004 the first pile on a log axis; T27-006 the automatic log axis counts the left scale's values, a further unit has a percent stack of its own |
| 1.47-rc | 2026-12-31 | T27-016: the labels that tell the rows apart are said once and each row has its values of them, what all share is left out; the card says how to copy its values, C, and Ctrl+C from a text field |
| 1.48-rc | 2027-01-02 | T27-016: `single` is one series in detail, its labels in two columns, beside the pointer, with one dot, and nothing beyond 40 px; the metrics page has it on lines, bars and heatmap; T27-014: the lines are kept as a picture under a moving pointer |
| 1.49-rc | 2027-01-02 | T27-016: what C gives: JSON first, a label a line in the card's order, text and CSV; the format chosen last is kept |
| 1.50-rc | 2027-01-02 | T27-016: in `single` the nearest line stands out too; the card is fitted to the room there is by its drawn height |
| 1.51-rc | 2027-01-02 | T27-016: a value in the card keeps its end |
| 1.52-rc | 2027-01-02 | T27-004: the mode `band` of a range and the colour of what a stack leaves out; T27-016: a range's card (VIZ-153) |
