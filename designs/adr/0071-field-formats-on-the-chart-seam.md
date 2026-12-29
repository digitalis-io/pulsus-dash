# ADR-0071: Field formats ride on the chart seam

| | |
|---|---|
| **Status** | Proposed; decision 1 amended by [ADR-0096](0096-mapped-texts-in-the-format-looks-on-the-marks.md) |
| **Amends** | [ADR-0014](0014-typescript-react-web-client.md) §3, the chart seam (`ChartFrame` and its `VisSpec`): a line's and a stat's spec gain per-field value formats, and an axis its own unit |
| **Source** | #421 (T28 F-1): field defaults and overrides on line and stat panels |
| **See** | [T28](../technical/T28-field-configuration-and-import.md) T28-001, T28-003, T28-006; [T27](../technical/T27-time-series-style-axes-and-overlays.md) T27-006; [T22](../technical/T22-value-categorical-and-table-panels.md) T22-016; [ADR-0043](0043-line-spec-style.md), [ADR-0051](0051-chart-seam-stat-tiles.md) |

## Context

A panel had one unit, applied to every series and tile (T22-015). Field overrides (T28) give each
field its own unit, decimals and no-value text, and on a line its own axis. The main thread resolves
fields (`resolveFields`, T28-001); the surfaces that print values (tooltip, legend, table view,
stat tiles, Inspector, accessible text) and both renderers' axes must read the same result. The
seam carried only `spec.unit`.

## Decision

1. **Formats per key on the spec.** A line's spec and a stat's spec gain `fieldFormat`: a record by
   series or tile key of `{ unit, decimals, noValue }` (`FieldFormat`). Absent, or a key absent,
   means today's: the spec's `unit` at three significant digits, the surface's own missing text.
   The main thread writes only the keys whose format differs from that.
2. **An axis has a unit.** `AxisSpec` gains `unit`; absent means the spec's `unit`. The main
   thread sets each side's unit to its first visible field's when it differs. Both renderers draw
   each axis's ticks in it (Canvas 2D `axesLayout.ts` and `draw.ts`, the engine's `dash-scene`
   `axes.rs` and `build.rs`); a percent stack keeps its 0 to 100 % axis.
3. **A stat tile's range.** A stat's spec gains `tileRange`: a record by tile key of the sparkline's
   value axis where a field override set min or max; absent keys use `valueRange`.
4. **No per-sample data.** Formats, units and ranges are per field. Nothing per sample crosses the
   seam; colours, thresholds and mappings per field are later parts of T28 (F-2, F-3) and take
   their own seam members.
5. **Per-series style is not here.** The renderers keep drawing `spec.style` panel-wide; an
   override's `style` drawn per series is the follow-up F-1b, with its own decision.

## Consequences

- A panel without field configuration sends exactly the spec it sent before: specs, caches and
  goldens are unchanged.
- The worker and the engine ignore `fieldFormat` (`dash-scene` reads no unknown member); only the
  axis unit and the tile range change what a renderer draws.
- Number formatting stays in `i18n/format.ts` and `dash-units`; `formatField` and the engine's
  `dash-fieldcfg` `format_field` are equal on a shared corpus (VIZ-057).
