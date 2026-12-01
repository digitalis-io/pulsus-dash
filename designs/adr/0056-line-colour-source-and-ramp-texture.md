# ADR-0056: The line seam carries a colour source per view; the engine colours from one ramp texture

| | |
|---|---|
| **Status** | Proposed |
| **Amends** | [ADR-0014](0014-typescript-react-web-client.md) §3 (the seam) |
| **Source** | Owner request 2026-11-30 (Colour by) |
| **See** | [T30](../technical/T30-colour-by.md); [ADR-0044](0044-chart-3d-view-and-engine-rebind.md); [T27](../technical/T27-time-series-style-axes-and-overlays.md) §4.3 |

## Context

A line can now be coloured by its series, its value or its threshold band, and 2D and 3D may resolve
differently (T30-001). Sending colours per sample would re-upload the data on every change.

## Decision

1. The line spec gains `colourBy: {d2, d3, axis}` (each `series`, `value` or `thresholds`, resolved
   by the main thread), `colourDomain: {lo, hi}` in raw values, and `bandPatterns` (forced colours).
   The spec carries no colour (T02-004).
2. The engine owns the ramp: a 256 × N RGBA8 texture built from the tokens, rebuilt only on a theme
   change. Lines and fills look up their colour from their value per fragment (T30-005).
3. A spec that differs only in these fields updates uniforms: no instance upload, no rebuild.
4. Canvas 2D draws the same picture with gradients and band clips. The colour bar is DOM, so it is
   shared by every renderer.

## Consequences

T28 schemes (#422) add rows to the same texture. Other kinds can adopt the same fields. Every
renderer must draw all three sources (VIZ-146).

## Alternatives considered

Per-sample colours in the instance data (re-upload, memory). Ramp stops as shader uniforms (not
perceptually uniform, and a second path for Canvas 2D).
