# T30 — Colour by series, value or thresholds

| | |
|---|---|
| **Status** | Review |
| **Version** | 1.3-rc · 2026-12-29 |
| **Milestone** | M-UI1 (2D, colour bar, editor) · M-UI3 (3D looks, with VIZ-147) |
| **Related ADRs** | [ADR-0056](../adr/0056-line-colour-source-and-ramp-texture.md), [ADR-0044](../adr/0044-chart-3d-view-and-engine-rebind.md) |
| **Source draft** | plans (not tracked) |

## 1. Context & problem

Owner request (2026-11-30): "with our 3d line
charts, can we do this kind of colouring based on the levels and thresholds?" A line takes its series
colour (T02-005) or its waterfall lane role (T27 §4.3, #482); thresholds colour only breached spans
(T27-009) and `scheme` fills (T27-003, #405). Nothing colours by value or explains a colour.

## 2. Goals / non-goals

**Goals.** `colourBy`, the value ramp, 2D and both 3D looks on the engine and Canvas 2D, the morph,
the colour bar, tooltip, forced colours, editor and workspace control. **Non-goals.** Per-field colour
modes (T28-004, #422; §4.2); other kinds; custom ramps; diverging ramps (deltas only, VL-006).

## 3. Satisfies

| Requirement | Satisfied by (§) | Verification (T05 gate) |
|---|---|---|
| [VIZ-150](../product/05-visualisation-catalogue.md#viz-150--colour-by-series-value-or-thresholds) | T30-001 to T30-007 | `unit:colour-by`, `unit:board-spec-style`, `golden:engine-colour-by`, `e2e:colour-by` |
| [VIZ-145](../product/05-visualisation-catalogue.md#viz-145--problems-stand-out-on-time-charts) | T30-003 | `golden:engine-breach`, `golden:greyscale` |
| [VIZ-146](../product/05-visualisation-catalogue.md#viz-146--every-time-series-style-on-every-renderer) | T30-005 | `golden:engine-colour-by`, `golden:tier-parity` |
| [VIZ-147](../product/05-visualisation-catalogue.md#viz-147--every-time-series-style-morphs-into-3d) | T30-004 | `golden:engine-colour-by`, `bench:morph-3d` |
| [VIZ-067](../product/05-visualisation-catalogue.md#viz-067--colour-is-never-the-only-channel) | T30-006 | `golden:greyscale`, `e2e:colour-by` |

## 4. Design

#### T30-001 — The colour source
**MUST** — `colourBy` is `auto` (absent), `series`, `value` or `thresholds`, resolved per view on the
main thread:

| Stored | 2D | 3D (both looks) |
|---|---|---|
| `auto` | series | `seriesThresholds` if a step beyond the base exists, else series |
| `series` | series | series (the legend's colours, T27 §4.3) |
| `value` | value | value |
| `thresholds` | thresholds (`value` with no steps) | the same |

It applies to the primary value axis's series (left, or right when all are on the right; the
thresholds' axis, T27-008); the other axis keeps series colours. `auto` keeps today's 2D
picture and series identity; the owner's default applies in 3D. Owner decision 2026-12-01: that
default is **Series + thresholds** (`seriesThresholds`, a resolved 3D source only, never stored):
below the first threshold (the base band) each line in its own series colour, the legend's; above a
threshold the band's state colour, cut exactly at the threshold value. Panels without a step default
to series in 3D, no longer the value ramp.

#### T30-002 — The value ramp
**MUST** — Tokens `value-ramp-1`…`5` (dark blue, cyan, teal, orange, hot pink): dark `#2B40A8`
`#1E7DC2` `#169E8E` `#D98436` `#FF86C8`; light `#B8CCF7` `#5AB2DC` `#2A9C8C` `#B0561A` `#9A1255`.
OKLab L is strictly monotone (rising on dark, falling on light), ΔL ≥ 0.05. The 256-texel LUT
interpolates in OKLab, texels equally spaced in cumulative OKLab distance (uniform, VL-006).
t = clamp((s(v) − s(lo)) / (s(hi) − s(lo)), 0, 1), s the axis scale (linear, log, symlog; T27-006), so
the ramp follows log and symlog. [lo, hi] is the field min/max (T28-003), else the axis's hard limits,
else its auto domain; never the camera pin or zoom. hi = lo gives t = 0.5.

#### T30-003 — Thresholds
**MUST** — A value's band follows T27-007 (`above`: the highest step with v ≥ vᵢ; `below` mirrored), in
the step's state token through `StateEncoding` (T02-003). Edges are exact (compared per fragment, never
quantised). T27-009 holds: breached spans +0.5 px, the ribbon, problem series on top.

#### T30-004 — 2D, 3D and the morph
**MUST** —

| Mark | `value` | `thresholds` | `seriesThresholds` (3D) |
|---|---|---|---|
| stroke (2D and every 3D lane) | ramp at the fragment's value | band colour | series colour in the base band, band colour above |
| fill or ribbon, `gradientMode` `none`/`opacity` | ramp per fragment, the mode's alpha profile | band colour, same profile | as the stroke, same profile |
| fill, `gradientMode` `hue`/`scheme` | as `none` (replaces the #405 hue turn) | as `none` (#405 band paint) | as `none` |
| waterfall look | ramp on every lane; the look's widths and alphas; −1d lane dashed [6, 3] | bands, the same | the same |
| perspective look | ramp with the look's depth fade | bands | the same |
| planes, regions, events | unchanged | unchanged | unchanged |

**Morph endpoint rule:** p = 0 is exactly the 2D resolution (front pose = 2D, T27-011); p = 1 the 3D
resolution; between, mix(c2D, c3D, p) in linear RGB, as #482's crossfade; equal ends do not crossfade.
Reduced motion cuts. A colour bar shown at one end fades with the same weight.

#### T30-005 — One ramp texture, no re-upload, Canvas 2D parity
**MUST** — The engine builds the LUT from `dash-tokens` at boot and on theme change: a 256 × N RGBA8
sRGB 2D texture (no 1D textures on WebGL2; row 0 the value ramp), linear,
clamped. The CPU maps lo, hi and steps in f64 into the instance value space (`va`, `vb`). The vertex
stage computes both capsule ends' coordinates (`ta`, `tb`, flat); the fragment uses t = mix(ta, tb, h)
at its capsule parameter h to sample row 0, or compares mix(va, vb, h) with ≤ 16 uniform steps. Fill
vertices carry t. A spec differing only in `colourBy`, domain or steps updates the uniform block: no
instance upload, no rebuild, next frame. Canvas 2D: `value` as a vertical `createLinearGradient` of 64
LUT stops (exact: 2D y is linear in s(v)); `thresholds` clipped to each band's strip.

#### T30-006 — Forced colours and greyscale
**MUST** — Under `forced-colors: active` both sources resolve to series colours and no bar is drawn;
with thresholds each band takes a pattern (base solid, watch dash [8, 4], degraded [4, 4], failing dot;
T27-001 dash, per fragment or per band strip) and the legend lists bands with pattern and glyph. In
greyscale the ramp is ordered by lightness; bands keep their glyphs on the bar and the breach ribbon.

#### T30-007 — Colour bar, tooltip, legend
**MUST** — When the shown view resolves to `value` or `thresholds`, a DOM colour bar
(`charts/ColourBar.tsx`, every renderer) sits right of the plot after the right-axis band: 8 px wide,
plot height, 2 px corners, ≤ 6 ticks from the axis tick generator (decades on log) in the panel unit
(T22-015), the unit on top. `value`: `linear-gradient(to top in oklab, …)` at the LUT's stops;
`thresholds`: hard-edged bands with state glyphs, steps as ticks. Under a 240 px plot it becomes a
legend chip ("Value · lo–hi unit", "Thresholds · n bands"). Tooltip swatches take the colour at the
row's value; with thresholds the row names the band ("◐ Watch ≥ 80 ms"); the hovered value is a caret
on the bar. With `seriesThresholds` the bar's base band is neutral without a glyph and a row in the
base band keeps its series swatch (the legend's). Legend swatches use the series' Last value. In 3D the bar is in the workspace modal.

### 4.2 With T28 field colours

`colourBy` is panel-wide. A series' `fixed` colour shows where the source is its series. A bar gauge's bars take the same ramp by their value on their scale, through a field's `colour.mode` `value`
(T28-004, #422): there is one ramp for both.

### 4.3 Editor, workspace, import

The Style section (T27 §4.4) gains a first group **Colour**: a "Colour by" segmented control (Auto,
Series, Value, Thresholds; ARIA radio group); Auto shows its 3D result muted ("3D: Thresholds");
Thresholds without steps notes "No thresholds: coloured by value"; only non-defaults are stored. The 3D
workspace toolbar (#482) has the control beside the Look toggle, without Auto, starting at the resolved
3D source: session view state, never saved, applied without upload. Owner decision 2026-12-01: with a
threshold step it offers **Series + thresholds** first (the default), then Series, Value and
Thresholds (full band colours, the base in `ok`). Import: a panel-default colour mode
`thresholds` → `thresholds`; continuous schemes → `value` ("colour scheme shown as the value ramp");
palette and fixed → absent. Per-field colours stay #428.

## 5. Interfaces

```ts
// client/src/engine/api.ts (ADR-0056). LineSpec gains (absent = series in both views):
export type ColourSource = 'series' | 'value' | 'thresholds';
//   colourBy?: { readonly d2: ColourSource; readonly d3: ColourSource; readonly axis: 'left' | 'right' };
//   colourDomain?: { readonly lo: number; readonly hi: number };  // raw values; the axis scales them
//   bandPatterns?: boolean;                                        // forced colours (T30-006)
// client/src/vis/colourBy.ts (= dash-scene::colour, dash-tokens)
export function resolveColourBy(o: VisOptions, th: Thresholds | null, axes: readonly AxisSpec[], forced: boolean): NonNullable<LineSpec['colourBy']>;
export function rampCoord(v: number, scale: AxisScale, d: { lo: number; hi: number }): number;
export function valueRampLut(theme: 'dark' | 'light'): Uint8Array;  // 256 × RGBA, = Rust bytes
```

## 6. Data & storage

Board spec, the **colour-by version**: v27 (T24 §5.0), after the gauge version v26 (#430). `vis.options.colourBy`: `auto` | `series` | `value` | `thresholds`, default
`auto`, kind `line`; `board.options.colourBy.invalid`; identity upcast (T11-016), `vN-colour-by.json`;
an older server answers `board.json.unknownKey`; `keepOptions` drops it off line. Tokens in
`design/tokens.toml`, both themes, emitted as `valueRamp`.

## 7. Performance budget

| Scenario | Renderer | Budget | Gate |
|---|---|---|---|
| 1 000 series × 100k, `value`/`thresholds` | T1, T2 | ≤ +5 % frame over `series` | `bench:frame-line-1e8` |
| Switch source, domain or steps | T1, T2 | 0 instance uploads, next frame | `e2e:colour-by` |
| Morph, different ends, 2 000 lanes | T1 | T27 §7 | `bench:morph-3d` |

## 8–9. Security, failure modes

An enum; tokens only (T02-004); no endpoint. No finite value: no bar. Log with all ≤ 0: T27 §9. Older
server: refused, last good spec kept. Device loss: Canvas 2D.

## 10. Testing

| Id | Gate | Assertion |
|---|---|---|
| C1 | `unit:colour-by` | Every T30-001 row, two axes, forced. `rampCoord` (fixture `colour-by.json`, TS = Rust): linear 0–100 at 25 → 0.25; log10 1–1000 at 10 → 1/3; symlog c 1, −9…9 at 0 → 0.5; lo = hi → 0.5. LUT bytes TS = Rust. Steps 80 watch, 95 failing: 79.9 ok, 80 watch, 95 failing; `below` mirrored. Tokens: L monotone, ΔL ≥ 0.05 |
| C2 | `unit:board-spec-style` | `vN-colour-by.json` round-trips TS and Go; `'heat'` → `board.options.colourBy.invalid`; previous version upcasts |
| C3 | `golden:engine-colour-by` | `line-colour-value`, `-value-log`, `-thresholds`, `-thresholds-fill`, `-forced` × dark, light × T1, T2, Canvas 2D (±1 px); `3d-colour-value-waterfall`, `3d-colour-thresholds-perspective`, front pose = 2D |
| C4 | `golden:greyscale`, `golden:engine-breach` | Bands distinct in greyscale; breach unchanged |
| C5 | `e2e:colour-by` | Keyboard editor → Value, preview = saved spec; log bar ticks 1, 10, 100, 1000 + unit; tooltip "Watch" and caret; workspace switch, 0 uploads; auto morph crossfades; forced: no bar, band list, patterns |
| C6 | `bench:frame-line-1e8` | ≤ +5 % (§7) |

## 11. Rollout

Each issue ships gallery pages and docs (`docs/client/charts.md` § "Colour by", others where touched).

| # | Issue | Depends | IDs | Tests |
|---|---|---|---|---|
| C-1 (#484) | 2D: tokens, resolver, spec version, LUT and uniforms, Canvas 2D, bar, tooltip, legend, forced colours | #405, #408 | VIZ-150, VIZ-146, VIZ-067 | C1–C4 (2D), C6 |
| C-2 (#485) | 3D: both looks, the morph rule, the workspace control | #484, #482 | VIZ-150, VIZ-147 | C3 (3D), C5 |
| C-3 (#486) | Editor Colour group, import | #484, #411 | VIZ-150, VIZ-149 | C5 (editor) |

## 12. Alternatives considered

Rejected: per-sample colour in instance data (re-upload); ramp stops as uniforms (not uniform); an
engine-drawn bar (no Canvas 2D, no accessibility); `auto` = value in 2D (loses series identity).

## 13. Open questions

None. Conventional choice: `auto` keeps series in 2D (a one-row resolver change to extend).

## 14. Change log

| Version | Date | Change |
|---|---|---|
| 1.0-rc | 2026-11-30 | Owner request: first version |
| 1.1-rc | 2026-12-01 | #484: §6 the colour-by version is coded as v27, after v26 (T24 §5.0) |
| 1.2-rc | 2026-12-01 | Owner decision: T30-001 `auto` resolves in 3D to Series + thresholds with a step, else series; `series` in 3D is the legend's colours (T27 §4.3); T30-004 and T30-007 the new source; §4.3 the workspace control |
| 1.3-rc | 2026-12-29 | #422 part E: §4.2 `colourBy` stays panel-wide, a bar gauge by value has the one ramp; no rows for schemes |
