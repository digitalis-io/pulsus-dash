# ADR-0054: A refresh follow's motion frames hold the frame summary; each is a draw, not a render

| | |
|---|---|
| **Status** | Proposed |
| **Amends** | [ADR-0014](0014-typescript-react-web-client.md) §3 (the frame seam): while a refresh follow moves, a frame reports each drawn frame in `drawn.glide` and holds its `a11y` summary until the motion ends; [T02](../technical/T02-vis-engine.md) T02-007's v1 note (the refresh follow) gains the per-frame budget |
| **Source** | After [ADR-0048](0048-board-refresh-follow-glides-together.md) a board's glides started together, but its line charts still drew a refresh's 350 ms glide at about 6–12 frames a second on a board of real panels |
| **See** | [docs/client/range-morph.md](../../docs/client/range-morph.md) (the refresh follow); `bench:refresh-glide` |

## Context

The refresh follow (T02-007 v1 note) moves the camera, and on Canvas 2D draws the layer again from
the resident data, in each animation frame of its 350 ms glide; a stat counts its number. The draw
itself is cheap: well under 1 ms for a line chart of the board. But each drawn frame also has a new
summary (its window, its value axis, the values in view), and the frame emitted it as `a11y`. The
chart component keeps the summary in React state and passes it to its panel, so every glide frame
of every chart rendered its panel, its header and its legend table again. On a board of six line
charts and eight stats that took 20–35 ms of the main thread per animation frame (development
build), so frames were dropped. On the engine path the worker sent a summary for each frame it
drew, with the same effect on the main thread. Canvas 2D also blitted its layer cache onto the
visible canvas in every frame, after drawing the layer: in a browser without GPU rasterisation that
copy took about a third of each frame's script time.

## Decision

1. **A follow's motion holds the summary.** While a refresh follow's glide or its value ease runs
   (the controller's `followMoving`), or a stat counts, a frame emits no `a11y`. Each frame it draws
   is reported in `drawn` with `glide`: the window and the value axis it shows. When the motion ends
   the frame emits the landed summary once, in a task of its own after the landed frame (a 0 ms
   timer), so the page's render does not hold that frame's paint; a newer summary replaces one
   still pending. The engine path holds the worker's summaries the same way (`ControlledFrame`)
   and emits the last one held when its glide ends; the worker's summaries that come after it go
   out as before.
2. **What reads `glide`.** `ChartFrame` writes `glide` to its host's `data-view` and
   `data-value-axis` attributes, outside React; nothing else on the page changes per frame. The
   accessible name, the tooltip readouts, the threshold and event label boxes and the legend take
   the landed summary.
3. **No blit in a motion frame (Canvas 2D).** A follow's motion frame, and each frame after it that
   draws the layer (the landed one), draws the layer straight onto the visible canvas, then the
   overlay. The layer cache is drawn again, once, by the first frame that draws only the overlay (a
   hover).
4. **Off screen, only the landed frame.** A frame whose canvas is out of the viewport draws no frame
   of a follow's motion: Canvas 2D skips the draw, the engine path writes no Camera record until the
   glide lands. On the engine path every frame of a tick is drawn by the one render worker; on a
   board, glide frames of charts nobody sees took its frames from the charts in view.
5. **Other motion is unchanged.** The range morph, a gesture's preview and a crossfade report their
   summaries per frame as before.
6. **The budget.** A refresh glide on a line of 10 series of about 1 000 points paints at least 80 %
   of the display's frames over its span, and no main-thread task in the span spends more than 8 ms
   outside its compositor commit (`bench:refresh-glide`, Chromium). The commit is reported, not
   bounded: without GPU compositing (headless Chromium) it copies the canvas on the main thread,
   about 6–8 ms for that chart on an idle host, which is the host compositor's cost.

## Consequences

- A glide frame is the frame's draw and nothing else on the main thread: no React render, no
  layout read or write.
- For the 350 ms of a glide the summary label, the legend values and the label boxes show the state
  before the refresh, then the landed one. A screen reader hears one change per refresh, not twenty.
- `data-view` and `data-value-axis` still change in every drawn frame, so the e2e checks of the
  follow read the same attributes.
- On the engine path with WebGL2 on a software rasteriser and no GPU compositing (headless
  Chromium on a host without a GPU), each presented frame waits for the GPU process to render it
  and read it back (`transferToImageBitmap`, about 10–13 ms a chart): the render worker presents a
  board's glide at 10–15 frames a second there whatever the main thread does. This decision takes
  the main thread out of that path and stops off-screen charts from taking worker frames; it does
  not change the T2 presentation.

## Alternatives considered

| Alternative | Why not |
|---|---|
| Translate the drawn layer and draw only the entering slice | The value axis eases in the same frames, so the old layer does not stay valid; a line's draw is well under 1 ms, not the cost |
| Throttle the summary (one in four frames) | Still renders the panels in the glide, at a lower rate; the frames that render still drop |
| Make the panel render cheaper | Needed anyway, but a render of every panel per frame cannot fit a 16 ms frame on a large board |
