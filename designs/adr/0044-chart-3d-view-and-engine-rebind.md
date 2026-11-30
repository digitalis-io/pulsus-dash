# ADR-0044: The chart seam gains the 3D view (`setView`, `view3d`), the comparison layers and the rebind to the engine

| | |
|---|---|
| **Status** | Accepted (on merge of #69 Part 1, owner decision D16, 2026-11-29) |
| **Amends** | [ADR-0014](0014-typescript-react-web-client.md) §3 (the seam); [ADR-0031](0031-gpu-engine-default-renderer.md) (the routing: a Canvas 2D frame rebinds to the engine) |
| **Source** | Issue #69 (plan 6, Part 1); owner decision D16 |
| **See** | [T27](../technical/T27-time-series-style-axes-and-overlays.md) T27-011, T27-012, §4.3; [T02](../technical/T02-vis-engine.md) §4.6; [ADR-0030](0030-engine-camera-controller-on-main.md); [05](../product/05-visualisation-catalogue.md) VIZ-031, VIZ-086, VIZ-147 |

## Context

D16 (owner, 2026-11-29): every metrics chart is drawn by the GPU engine and morphs between 2D and
3D on `T`; WebGL2 and Canvas 2D stay as fallbacks, and reduced motion cuts. The seam had no way to
ask a frame for its 3D view, no way to learn whether a frame can show one, and no data for a single
series' comparison layers. The routing engine sent a frame to Canvas 2D for good once its kind left
the engine's, so a panel that came back to a line stayed on the interim renderer.

## Decision

1. **`ChartFrame.setView(view: '2d' | '3d', motion: 'morph' | 'cut')`.** `morph` runs over
   `motion.morph-3d` (300 ms, `motion.easing-smooth`); `cut` and reduced motion change the view in
   the next frame. A no-op where the frame cannot show 3D.
2. **`FrameEvents.view3d: { available, view, p }`.** Reported on every bind (available on the engine,
   not on Canvas 2D) and on every frame of a morph (`p`, its linear progress). Canvas 2D shows the
   3D button disabled with "3D needs the GPU engine" (T27-012).
3. **The view controller is the main thread's** (as the camera controller, [ADR-0030](0030-engine-camera-controller-on-main.md)):
   `controller/view.ts` runs the state machine (`T`, the button, Esc, the reverse from the current p,
   the orbit, pan, dolly about the pointer and the reset) and sends one View record (`0x27`) per
   animation frame; the worker draws the same instances under the new view (no upload).
4. **`FrameData.comparison`** (series data): the single series' −1d and −7d layers, each
   `{offset, state: 'loading' | 'ready' | 'failed', series, reason?}`, its samples shifted forward by
   the offset; the host runs them (`vis/useComparisonLayers.ts`) only while the frame is in 3D with
   one series, under the panel's tenant and scopes; ignored in 2D.
5. **The rebind** ([ADR-0031](0031-gpu-engine-default-renderer.md) amended): a frame on Canvas 2D whose
   spec becomes a kind of `ENGINE_KINDS` goes to the engine when the GPU is usable (no `canvas2d`
   flag, the session not failed, the engine booted, the frame never failed) on a fresh canvas, its
   state replayed, with no notice; at most one canvas is retired. A frame binding while the engine
   boots reads the latest spec when the boot settles; if the boot takes longer than 1 s it draws on
   Canvas 2D meanwhile and rebinds to the engine when the boot completes, by the same path.
6. **The table on the engine with a DOM mirror.** When the table panel moves to the engine (#69
   Part 6), the engine draws it and a DOM table mirrors it for assistive technology (T08-016), as the
   bar chart's list mirrors its bars.

## Consequences

- A metrics kind moves to the engine only with its 3D form, in one PR, so no engine kind lacks `T`
  (#69 §2.1); `ENGINE_KINDS` grows part by part.
- Canvas 2D keeps drawing every kind; its `setView` is a no-op and its frames report
  `available: false`.
- The worker owns the text atlas and the zones it is sent; the main thread owns the view and the
  camera.

## Alternatives considered

A separate 3D component beside `ChartFrame` (two seams, and no geometric morph); the 3D view in the
URL (deferred to #94 with the other view state); the comparison layers queried by the engine (the
engine fetches nothing, ADR-0014).
