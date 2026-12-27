# T29 — 3D forms of the metrics kinds

| | |
|---|---|
| **Status** | Review |
| **Version** | 1.0-rc · 2026-11-29 |
| **Milestone** | M-UI3 (stat, bar chart, histogram, state timeline, scatter) · M-UI5 (pie, table grid) |
| **Related ADRs** | [ADR-0031](../adr/0031-gpu-engine-default-renderer.md), [ADR-0049](../adr/0049-3d-forms-equal-pose-and-comparison-layers.md) |
| **Source draft** | plans (not tracked) |

## 1. Context & problem

Owner decision D16 (2026-11-29): every metrics chart is drawn by the GPU engine and morphs between
2D and 3D on `T`, and where the data has no third dimension the kind's design defines one that
carries data ([05](../product/05-visualisation-catalogue.md) VIZ-031, VIZ-086 as amended). The time
kinds have theirs in [T27](T27-time-series-style-axes-and-overlays.md) §4.3; the table, bar gauge,
gauge, bullet and grouped bars in [T22](T22-value-categorical-and-table-panels.md) §4.7.7, §4.8.1 and
§4.9.1; the status history in [T21](T21-time-and-distribution-panels.md) T21-046. This design gives
the rest: **stat, bar chart, pie and donut, the instant histogram, the state timeline and the
scatter**, the **table grid's** mirror in 3D, and one rule set every form follows. VIZ-038's ban on a
3D pie is replaced by a pie whose depth is time (comparison layers), never a tilted disc.

## 2. Goals / non-goals

**Goals.** Per kind: what X, Y and Z encode, the default camera, the morph, how problems stand out,
labels and tooltips, the fallback, the 3D budget and the gates; the shared rules (§4.1); the
comparison layers of the categorical kinds on the seam (§5).

**Non-goals.** #94's orbit polish (axis cube plane hiding, the preset gizmo, the orthographic toggle,
`Shift`/`Alt`+wheel, lane fly-to with a docked 2D chart). The range histogram's waterfall (VIZ-081,
#203); the XY and 3D scatter of numeric fields (VIZ-083, #201, #203); the category matrix (#157).
Changing any form already designed in T21, T22 or T27 (§4.2 only references them).

## 3. Satisfies

| Requirement | Satisfied by (§) | Verification (T05 gate) |
|---|---|---|
| [VIZ-031](../product/05-visualisation-catalogue.md#viz-031--3d-only-when-it-encodes-a-dimension), [VIZ-086](../product/05-visualisation-catalogue.md#viz-086--true-3d-only) | T29-001 to T29-004, §4.2 | `unit:depth-targets`, `golden:3d-forms`, `golden:3d-occlusion`, `e2e:morph-3d`, `bench:morph-3d` |
| [VIZ-038](../product/05-visualisation-catalogue.md#viz-038--pie-guard) | T29-007 | `unit:depth-targets`, `golden:3d-forms` (`pie-3d`, `pie-guard-3d`) |
| [VIZ-102](../product/05-visualisation-catalogue.md#viz-102--problems-stand-out), [VIZ-145](../product/05-visualisation-catalogue.md#viz-145--problems-stand-out-on-time-charts) | T29-005 | `golden:3d-forms`, `golden:greyscale` |
| [VIZ-076](../product/05-visualisation-catalogue.md#viz-076--3d-labels-are-billboards-with-leader-lines), [VIZ-066](../product/05-visualisation-catalogue.md#viz-066--table-view-and-csv-for-every-vis) | T29-006 | `e2e:morph-3d`, `e2e:table-csv` |
| [VIZ-008](../product/05-visualisation-catalogue.md#viz-008--scatter-density-and-point-modes) (in 3D) | §4.2 scatter row | `bench:frame-gallery`, `e2e:morph-3d` |
| [VIZ-043](../product/05-visualisation-catalogue.md#viz-043--gpu-text-grid-above-10k-rows) (in 3D) | T29-008 | `e2e:morph-3d` (`table-grid-3d`) |
| [VIZ-095](../product/05-visualisation-catalogue.md#viz-095--stat-baseline-delta) (in 3D) | §4.2 stat row | `golden:3d-forms` (`stat-baseline-3d`) |

## 4. Design

### 4.1 Design rules

#### T29-001 — Depth carries data
**MUST** — Every form puts a data field on Z and on Y (up), as §4.2 gives it: series, group, entity
or row lanes, the comparison layers `now`, `−1d`, `−7d` (T29-003), or the value (height). No Z or Y
is a constant thickness alone; a prism's thickness (pie rings, gauge arcs) is form, and its Z
position is the field.

#### T29-002 — Equal pose and the morph
**MUST** — Each kind is one of two classes (column *Pose* of §4.2):
- **front**: X and Y are the 2D axes and only Z is added. T27-011 holds as written: at the front
  orthographic pose (yaw 0, pitch 0) the `now` layer or lane 0 is pixel-equal to the 2D picture
  within the `golden:tier-parity` threshold, with the later layers hidden.
- **top**: the 2D vertical is a category (rows, tiles). Instances carry `Depth.h3` (#69 §3.3); in 3D
  the 2D row becomes Z and Y becomes the height field. The top orthographic pose (pitch 90°) at
  p = 1 shows the 2D layout's marks within the same threshold (labels excluded), as T21-046.

Both classes morph per T27-012: 300 ms (`motion.morph-3d`, `motion.easing-smooth`), the camera from
`Plot2D` (t = 0, bit-equal to the 2D frame) to the kind's default pose, with each instance at
`y(p) = mix(y2d, h3, p)` (top) and `z(p) = lane × spacing × p`; `T` or Esc mid-morph reverses from
the current p; data arriving is held and crossfaded after; reduced motion cuts in one frame both
ways. Layers and lanes beyond 0 fade in over p ∈ [0.5, 1] with the overlay planes. Lane spacing is
`min(0.25, 1 / lanes)` world units (y ∈ [0, 1]); grid pitch is the 2D tile pitch.

#### T29-003 — Comparison layers
**MUST** — A form whose 2D has one series and no group (bar chart, pie, ungrouped histogram) takes
its depth from the panel's query at offsets −1 d and −7 d (T07 offset), as the single-series line
(T27 §4.3), run by `useComparisonLayers` (§5) only while the view is 3D and cancelled on leaving it.
Layers match marks by key; a key missing from a layer draws no mark there (never 0) and its tooltip
reads `no value −1d`. Layers keep the `now` layer's order, colour and pattern, its edges (histogram,
re-binned on the `now` edges) and its scale (the union of all layers' extents). While layers load,
or if all fail, the `now` layer is drawn alone with the notice of T27 §9.

#### T29-004 — Engine, picking and the fallback
**MUST** — Each form is the kind's `Composition::depth_targets` (#69 §3.1) over the instances the 2D
build wrote; a morph uploads no buffer (`bench:morph-3d`). Every instance keeps its pick ID, so hover
and click in 3D go through the same ID buffer (T02 §4) and open the same Inspector target as in 2D.
On Canvas 2D the 3D button is disabled with "3D needs the GPU engine" (T27-012). After a device loss in
3D the panel returns to 2D on Canvas 2D with T03's banner.

#### T29-005 — Problems stand out
**MUST** — (VIZ-102, T22-023 (c), T27-009.) With thresholds or states, non-OK marks stay fully lit
with a glyph billboard and OK marks fog to 60 % (VL-024); the issue chip and its focus work in 3D,
flying the camera target to the first worst mark (≤ 250 ms, a cut under reduced motion). Comparison
layers recede: `−1d` at 75 % and `−7d` at 50 % fog, so `now` always reads first; a non-OK mark in a
back layer keeps its colour and glyph at that fog. The skyline kinds draw failures tallest (§4.2).
Greyscale keeps every distinction through glyphs and patterns (VIZ-067).

#### T29-006 — Labels, tooltips, keyboard and table
**MUST** — At p = 1 plot-plane labels become billboards (VIZ-076): category, lane and row names on
the left wall, layer names `now`, `−1d`, `−7d` beside their layer, values above non-OK and focused
marks. Billboards keep one label per 14 px screen band, in priority non-OK, focused, selected, then
draw order; a hidden label stays in the tooltip and the table view. The 3D tooltip is the 2D tooltip
of the picked mark plus one depth line: `−1d: 120/s (now 150/s, +25 %)`, `lane: <name>` or
`row: <name>`. The keyboard model is the 2D kind's (T22-010) on the front lane; `Alt+↑`/`Alt+↓` (unbound in
2D, T22-010) move focus to the same key in the previous or next lane or layer, and the focused mark gets the 2 px
`focus` outline in world space. `Shift+T` (VIZ-066) shows the 2D table plus a column per loaded
layer. The `a11y` summary is the 2D one plus `3D view` and the layer or lane count.

#### T29-007 — The pie in 3D
**MUST** — (VIZ-038, VIZ-031.) The pie or donut never leaves the X–Y plane and is never tilted, whatever its 2D style (T22-001 has a tilted one): its
3D form is **comparison rings**, one M5 wedge prism per (wedge, layer), `now` at Z = 0 and `−1d`,
`−7d` behind, each ring 0.6 × spacing thick. The guard (T22-009) runs on the `now` layer before any
cap: past 6 parts, a negative part or a zero total, the panel is the bar chart, and its 3D form is
the bar chart's. In a comparison layer, parts whose key is not one of `now`'s wedges join that
layer's `other (n)` wedge (`OTHER_PATTERN`), so every ring has the same wedge order and at most 7
wedges. A wedge whose share moved by 5 points or more between `now` and `−1d` gets the billboard
`+12 pt` (or `−12 pt`) at its outer edge.

#### T29-008 — The table grid's mirror follows the view
**MUST** — (T22-027, T22 §4.7.7.) In 3D the `role="grid"` mirror keeps its rows, order and active
row, and its label gains `3D view`. `↑`/`↓` move the active row and `←`/`→` the active numeric
column; the 3D focus outline is on that (row, column) box, and the camera target follows it
(≤ 250 ms, a cut under reduced motion). The 3D form draws the 500 rows of the view order centred on
the active row (clamped at the ends), so the active row always has boxes; the meter reads `showing
500 of N rows in 3D`. A header sort or filter reorders Z at once; a row selection dims the other rows
as in 2D (T22-008); Enter opens the row's series ribbon (T22 §4.7.7).

### 4.2 Forms per kind

Default camera: perspective 45°, yaw −30°, pitch 20° (T27-012), unless the row says otherwise.

| Kind | 3D form | X | Y (up) | Z (depth) | Pose | Camera | 3D budget, LOD |
|---|---|---|---|---|---|---|---|
| stat (one tile or grid) | **Stat columns**: an M11 box per tile, height = its value; behind it, the tile's sparkline as an M2 history ribbon across the cell (time along X in the cell), so the box is the ribbon's last sample. With a baseline (VIZ-095), a translucent ghost box at the baseline value and the delta billboard `▲ 20 %` | grid column (⌈√n⌉, T22 §5.1) | the value on the tiles' shared scale (`niceMax`, min 0 or the panel min) | grid row | top | pitch 35° | 64 tiles × 200 ribbon samples; `graphMode: 'none'` draws the box alone |
| barchart (no groups) | **Comparison layers**: an M11 box per (category, layer) with its 2D base and length | 2D category band or value, by orientation | 2D value or category | layer `now`, `−1d`, `−7d` | front | default | 3 × 200 boxes. With groups: T22 §4.9.1 |
| pie, donut | **Comparison rings** (T29-007) | the disc plane | the disc plane | layer | front | yaw −35°, pitch 15° | 3 × 7 wedges |
| gauge, bullet | T22 §4.8.1 (entity grid) | | | | top | pitch 35° | 64 tiles |
| histogram (instant) | **Distribution lanes**: an M11 box per (bin, lane); stacked groups keep their 2D base and top; the CDF or ECDF an M1 line per lane on the right scale (0–100 %); the p50 of each lane a vertical M2 plane across its lane only, so a shift reads as offset planes | bin edges (linear or log) | count | group lane (legend order) or, ungrouped, layer | front | default | 8 lanes × 200 bins. Range histogram: VIZ-081 (#203) |
| stateTimeline | **State skyline**: an M11 box per drawn run, height = healthRank (failing 4 units, degraded 3, watch 2; ok and categories a 0.25-unit floor tile; no data a flat hatched tile; 1 unit = 0.2) | time | severity | row (series) | top | pitch 35° | 500 rows × the runs at projected width (T21-005); past 500 rows, worst-wins groups of ⌈rows/500⌉ with the meter `rows merged in 3D: <k> per box` |
| statusHistory | T21-046, with the state skyline's height unit | | | | top | pitch 35° | T21 §4.7.1 |
| scatter (time × value) | **Point lanes**: M4 sphere impostors at (t, v, lane); in density view each lane's M10 density is a plane at its Z with the 2D ramp, cells under the first ramp step left clear so the lanes behind show | time | value | series lane (legend order) | front | default | 64 lanes, 10⁷ points; past 64 series the rest join lane 63 as `other (n)` (`OTHER_PATTERN`); points below 10⁵ visible in the frustum, else density (VIZ-008) |
| table (DOM and grid), bargauge | T22 §4.7.7; the grid's mirror per T29-008 | | | | top | pitch 35° | T22 §4.7.7 |

**Morph per kind** (T29-002): stat tiles rise into columns as their ribbons lift from the
sparkline; bars and wedges slide back to their layer as later layers fade in; histogram lanes
separate from the 2D overlay or stack; state runs rise from their 2D rows onto the floor rows; scatter
points move back to their lanes while the density planes separate.

**Thresholds in 3D.** On the bar chart, and on the scatter when its spec has thresholds, threshold lines are translucent planes
across X and Z and areas are slabs (T27 §4.3); on the stat they are bands on the columns' scale wall.
The histogram and the pie have no thresholds (T21 §5, T22 §6.1).

## 5. Interfaces

```ts
// client/src/data/frames.ts (ADR-0049; generalises the line's FrameData.comparison of #69)
export type LayerOffset = '-1d' | '-7d';
export interface ComparisonLayer<F> {
  readonly offset: LayerOffset;
  readonly offsetMs: -86_400_000 | -604_800_000;
  readonly state: 'loading' | 'ready' | 'failed';
  readonly error: string | null;          // the BFF message when failed
  readonly frame: F | null;               // ready only; keys matched to now's by the engine
}
// categories (barchart, pie) and histogram FrameData members gain:
//   comparison?: readonly ComparisonLayer<CategoriesFrame | HistogramFrame>[];   // same member type as now
// client/src/vis/useComparisonLayers.ts: accepts kind 'barchart' | 'pie' | 'histogram' as well as 'line';
//   runs only while view3d.view === '3d', the series count is 1 (line) or groupBy is null (others).
```

```rust
// dash-scene: every Composition's DepthPlan (#69 §3.1) gains the class of T29-002
pub enum EqualPose { Front, Top }
pub struct DepthPlan { /* #69 fields */ pub equal: EqualPose, pub lanes: u32, pub spacing: f32,
    pub yaw_deg: f32, pub pitch_deg: f32 }   // the kind's default pose (§4.2 Camera); #69's −30°, 20° otherwise
```

No route, Postgres or board-spec change: the 3D view is view state (T22-002), and the comparison
queries are the panel's own query at an offset.

## 6. Data & storage

None. View state (2D or 3D, the pose) is the panel's URL view state (#94).

## 7. Performance budget

| Scenario | Renderer | Budget | Gate |
|---|---|---|---|
| Morph in and out at each §4.2 budget | T1 | ≤ 300 ms, ≥ 55 fps p50, 0 buffer uploads | `bench:morph-3d` |
| Orbit at each §4.2 budget | T1, T2 | median 60 fps, p99 ≥ 45 fps on (b) | `bench:frame-gallery` |
| Scatter 10⁷ points in 3D, density view | T1 | median ≥ 60 fps (PRF-017) | `bench:frame-gallery` |
| Comparison layers | — | 2 queries per panel, only in 3D; a layer's first paint in the frame it lands | `unit:comparison-categories` |

## 8. Security, tenancy & RBAC

Comparison queries run the panel's query under the panel's tenant and scopes (T27 §8). Billboards are
engine text (T02-019). No new endpoint.

## 9. Failure modes & degradation

| Failure | Behaviour |
|---|---|
| One layer fails | the other layers draw; notice `Comparison −7d failed: <message>` |
| Both fail | the `now` layer alone; notice `Comparison layers failed: <message>` |
| Over the 3D budget | the row's LOD with its meter text; non-OK marks are never dropped (T22-006) |
| Device loss in 3D | 2D on Canvas 2D with T03's banner |
| Pie guard trips while in 3D | the bar chart's 3D form, with the 2D notice text |

## 10. Testing

Gallery pages are seeded (seed 404) and drawn on T1 and T2, both themes.

| Id | Gate | Setup | Assertion |
|---|---|---|---|
| F1 | `unit:depth-targets` (`dash-scene/tests/depth_t29.rs`) | one fixture per §4.2 row | exact lane, `h3` and class per instance: stat 4 tiles (2 × 2) → lanes 0, 0, 1, 1; bars 3 layers → lanes 0–2, spacing 0.25; skyline failing run h3 = 0.8, ok 0.05; scatter 70 series → 64 lanes, lane 63 `other (7)` |
| F2 | `unit:comparison-categories` (`vis/useComparisonLayers.test.ts`) | bar chart, pie and histogram, fake fetch | queries at −86 400 000 and −604 800 000 ms only in 3D, none at `groupBy` set, cancelled on 2D; a key missing at −1d gives no mark and `no value −1d`; histogram layers re-binned on the `now` edges; pie key absent from `now` joins `other (n)` |
| F3 | `golden:3d-forms`, `golden:3d-occlusion` | pages `stat-3d`, `stat-baseline-3d`, `barchart-3d`, `pie-3d`, `donut-3d`, `pie-guard-3d` (9 parts), `histogram-3d`, `histogram-groups-3d`, `state-timeline-3d`, `scatter-3d`, `scatter-density-3d` | default pose = reviewed golden; the equal pose (T29-002) = the 2D page within threshold; T1 = T2; a front mark occludes a back one, not after a 180° orbit; non-OK lit with glyphs, OK fogged; greyscale variant distinct |
| F4 | `e2e:morph-3d` (`client/e2e/morph-3d.spec.ts`) | each page as a panel | `T` → 3D within 300 ms and back; `T` at p = 0.4 reverses; reduced motion cuts in one frame both ways; a click in 3D opens the same Inspector target as in 2D; `Alt+↓` moves focus to `−1d`; tooltip depth line text; `?engine=canvas2d`: disabled button with its text |
| F5 | `e2e:morph-3d` (`table-grid-3d`) | 20 000-row table | in 3D the mirror's `aria-activedescendant` follows `↓`; the focused box is that row's; after 600 `↓` the 3D rows still hold the active row; meter `showing 500 of 20000 rows in 3D` |
| F6 | `e2e:morph-3d` (comparison failure) | −7d delayed, then failed; both failed | `now` alone with the loading state; then 2 layers and `Comparison −7d failed: …`; both: `Comparison layers failed: …` |
| F7 | `bench:morph-3d`, `bench:frame-gallery` | each §4.2 budget | §7 |

## 11. Rollout

Each issue is the 3D half of its kind's move to the engine: under #69 §2.1 the kind joins
`ENGINE_KINDS` only with its 3D form, so one PR may close both. Each ships its gallery pages, F-rows
and the `docs/client/engine-3d.md` section of its kind.

| # | Issue | Depends | IDs | Tests |
|---|---|---|---|---|
| J1 (#454) | Stat columns and history ribbons in 3D, and the shared rules (T29-002 to T29-006) | #69 Part 2 | VIZ-031, VIZ-086, VIZ-095, VIZ-102 | F1, F3, F4, F7 (stat) |
| J2 (#455) | Bar chart comparison layers in 3D, and `useComparisonLayers` for the categorical kinds | #69 Part 6, #454 | VIZ-031, VIZ-086 | F1, F2, F3, F4, F6 (bars) |
| J3 (#456) | Pie and donut comparison rings in 3D, and the guard in 3D | #69 Part 6, #175, #455 | VIZ-038, VIZ-031 | F1, F2, F3 (pie) |
| J4 (#457) | Instant histogram distribution lanes and layers in 3D | #69 Part 7, #208, #455 | VIZ-031, VIZ-090 | F1, F2, F3, F4 (histogram) |
| J5 (#458) | State timeline skyline in 3D (shares the builder with #440) | #69 Part 7, #170, #454 | VIZ-031, VIZ-102 | F1, F3, F4 (state) |
| J6 (#459) | Scatter point lanes and density planes in 3D | #69 Part 4, #454 | VIZ-008, VIZ-031 | F1, F3, F4, F7 (scatter) |
| J7 (#460) | Table grid in 3D: the mirror follows the view | #69 Part 6, #419, #420 | VIZ-043, VIZ-031 | F5 |

Already filed and unchanged: #420 (table, bar gauge), #432 (gauge, bullet), #436 (grouped and stacked
bars), #440 (status history; its height unit is §4.2's).

## 12. Alternatives considered

Rejected: a tilted or exploded pie (depth means nothing; VIZ-031); category on depth for a one-series
bar chart (moves data without adding any); a constant extrusion for the stat (decorative); a front
equal pose for the row kinds (rows on Z collapse at yaw 0; the top pose is T21-046's); fetching the
comparison layers in 2D (cost with nothing drawn).

## 13. Open questions

None. Conventional choices taken: offsets −1 d and −7 d as T27; the 5-point share-shift label on the
pie; 64 scatter lanes.

## 14. Change log

| Version | Date | Change |
|---|---|---|
| 1.0-rc | 2026-11-29 | #404: first version |
