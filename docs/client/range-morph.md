# The range morph

When a line chart's time range changes (a quick range or the picker, a zoom or a pan), the chart
morphs from the view on screen to the new one instead of jumping. An auto-refresh does not morph:
the chart follows it ([below](#the-refresh-follow)). The camera glides to the new
range, then the data that arrives for it sweeps in from the left behind a glowing head, and any
coarse data drawn before fades out. Both engines do it: Canvas 2D and the GPU/WASM engine. It
builds on the range store and its held data ([range-store.md](range-store.md)) and on the data
crossfade of [ADR-0039](../../designs/adr/0039-data-crossfade-on-the-seam.md).

## What the user sees

| Step | What happens | Length and curve |
|---|---|---|
| Camera tween | The x-domain moves from the old range to the new: its centre linearly, its width geometrically, so a 7 d to 1 h change zooms at a steady visual rate. The axes, gridlines, thresholds and event markers move with it. The data already held (the store's fill or the previous answer) is drawn under the moving scale. When the auto y-range differs, the value domain moves from the one on screen to the new auto domain on the same curve. | `motion.range-morph` (450 ms), `motion.easing-smooth` |
| Reveal sweep | The first new data for the range is drawn only left of a sweep that crosses the plot left to right. Each series has a glowing head at the sweep (concentric discs in its colour) and a brighter, slightly wider trail just behind it. The shaded area (ADR-0036) follows the sweep. The line drawn before stays under it in full. | `motion.range-reveal` (350 ms), `motion.easing-smooth` |
| Crossfade | The line drawn before fades out under the new one. | 150 ms (ADR-0039) |

A refinement that arrives later (rank 1 over a rank 0 fill) only crossfades, as before.

## The refresh follow

An auto-refresh tick, or Refresh now, under a relative range (`now-5m` to `now`) moves the window
forward by the time since the last tick, at the same width. That is not a range change, so it does
not morph. The chart *follows*:

| Step | What happens | Length and curve |
|---|---|---|
| Hold | The chart stays as it is. The old data stays drawn and the axes do not move. There is no shimmer, no Loading text, no stale hatch and no blank frame. On a board, a chart whose answer is in also waits for the board's other answers ([below](#a-board-glides-together)). | Until the answer is in: while it loads at most `REFRESH_LOAD_HOLD_MS` (15 s), with nothing loading `FOLLOW_HOLD_MS` (3 s) ([below](#a-late-answer)) |
| Glide | When the answer is in, the new data is drawn whole and the camera moves from the window on screen to the new one. The plot, the gridlines, the x ticks, thresholds and event markers slide together. The newest points enter from the right. There is no reveal sweep, no glowing head and no fade. The auto y-range eases to the new extent on the same curve. | `motion.range-follow` (350 ms), `motion.easing-out` |

The rule (`state/followWindow.ts` `windowMotion`): the `from` and `to` expressions are unchanged,
the width is unchanged, and the window moved forward by more than 0 and at most one width. Any
other change morphs: a new range, a step with `[` or `]`, a zoom, a commit. A refresh after the tab
was hidden for longer than the window morphs as well.

**The user comes first.** While the pointer rests on the plot, the keyboard crosshair is shown or
a gesture runs, the chart does not glide. A pointer that has not moved since the chart was
drawn under it doesn't count: nobody put it there to read, and its tooltip follows what comes under it. The crosshair stays on the time under the cursor and its
rows are read again from the new data. A state timeline's mark focused by the keyboard holds it the same way, as long as its time is in the new window (#869). The glide starts when the pointer leaves the plot, the
keyboard crosshair is dismissed or the gesture ends, from the view on screen to the latest window.
A gesture that moves time (a pan or zoom) drops the follow: its commit sets the window.

**Reduced motion.** The refresh holds as above, then `ChartFrame` sends the window as `cut` with its
answer: the window and the data change in one frame, with no stale hatch while it waits
([ADR-0055](../../designs/adr/0055-refresh-window-goes-with-its-answer.md)).

### A late answer

`ChartFrame` does not send a refresh's window when the window changes. It keeps it as a pending
refresh (`charts/refreshFollow.ts`) and sends it right before the answer, so the frame gets the new
window and its data in one task and glides at once with the data, however late the answer is
([ADR-0055](../../designs/adr/0055-refresh-window-goes-with-its-answer.md)):

- While the answer loads (`fetching`), the refresh waits, up to `REFRESH_LOAD_HOLD_MS` (15 s) from
  the first refresh of the wait. A later tick in that time replaces the pending window; the wait
  keeps its start.
- With nothing loading, it waits `FOLLOW_HOLD_MS` (3 s).
- When the wait expires, the window goes alone: the chart glides over the data on screen, the
  store's stale spans show, and the answer cuts in when it comes.
- A load that ends without a new answer (a failure) sends the window with the data shown, once the
  load has not started again within `NO_ANSWER_SETTLE_MS` (100 ms): Refresh now cancels a refetch
  and runs it again in one task, and the run reports that gap as a finished load.
- A fixed range's refresh (the refresh epoch moved, the window did not) waits for its refetch to
  start: the data of the commit that moved the epoch is not its answer.

**Why a refresh cut (development builds).** When a refresh does not glide with its answer, the
chart's host (`[data-chart-frame]`) carries `data-follow-cut` with the reason, and the console logs
`pulsus follow: <frame> refresh cut (<reason>, <engine>)`:

| `data-follow-cut` | Cause |
|---|---|
| `reduced-motion` | The browser reports `prefers-reduced-motion: reduce` (on Linux desktops, GNOME's "Animations" off; on Windows, "Animation effects" off; often off in remote sessions). The refresh cuts with its answer, by design |
| `hold-expired` | The wait above expired before the answer came |
| `no-answer` | The load ended without a new answer (a failed refresh) |

The attribute is removed when a refresh glides with its answer. The host also carries
`data-glide-frames`: how many motion frames the glide on screen has drawn, counted from its first
(a glide at 60 Hz draws about 20). Release builds have neither attribute and log nothing.

### A board glides together

On a board a refresh's answers come in one by one: against a real data source a stat answers in
100–400 ms and a line chart's head bucket in about 1–1.5 s. Each answer commits a render of its
panel, which takes the main thread for tens to hundreds of milliseconds. A chart that glided on its
own answer ran its 350 ms while the next answers were being rendered, and showed one or two frames
of it. So a board's charts glide together
([ADR-0048](../../designs/adr/0048-board-refresh-follow-glides-together.md)):

- The board has one `FollowGate` (`state/followGate.ts`, provided by `BoardPage` through
  `FollowGateContext`). A chart holding a follow's answer back while it loads (`hold`) takes part.
- When its answer is in (`ready`), it waits while another chart of the board still loads. When the
  last answer is in, every waiting chart gets its data in the same task: all glides start in one
  animation frame, after the renders.
- A round waits at most `FOLLOW_GATE_MS` (2.5 s) from its first load; after that each answer goes as
  it comes. A chart with no load in flight is never waited for. A chart that unmounts, or whose
  window changes another way (a new range, a zoom), stops taking part; its data goes with the new
  window.
- Explore and other surfaces have no gate: a chart glides on its own answer.

**No hatch on a refresh.** The range store marks the held span a refresh refetches as stale (#304),
and on a short window its head bucket spans the whole plot. While a follow holds the drawn answer,
`ChartFrame` draws the stale spans of the data on screen, not the ones of the loading window
(`followPending`: a follow whose window or refresh epoch the frame's data has not reached yet). When
the answer is given to the frame, the hatch is the store's again: none after a fresh answer, the
stale spans after a failed refresh or a wait that expired. A refresh under reduced motion holds the
same way (ADR-0055). Outside a refresh (a new range, a zoom) stale data is hatched at once, as #304
describes.

A board panel's run makes a new spec object on every load. `ChartFrame` sends the spec to the frame
only when it changed by value: a new spec is a layout input, which redraws the layer and drops the
hover, so a chart under the pointer would glide when its answer came in. A spec that differs only in what it
says of single series (`engine/specSeries.ts`: their colours, axes, styles, formats and names, the
bars' order) goes with the data that it is of, just before it, as long as a refresh's answer with
other series is held back; so the lines on screen keep their colours until the new set is there. With the
same series, as when a person picks a colour, it goes at once. A spec that only moves
colours keeps the hover, which is read again.

**Kinds.** Line charts in both engines; bars, heatmaps and stats on Canvas 2D (the engine draws
lines only). A bar chart changes in place.

**Stats.** A stat tile follows as a line does: it holds until the answer is in, then its sparkline
glides with the window (a grid's tiles too, in the same frame as the board's other charts; their
numbers cut in, only a single tile counts) (it runs on to the nearest point past each end of the window, clipped to the
tile, so a point enters along its segment). With the glide, the number counts from the one on screen
to the new value and the sparkline's value range eases to the new one, on the same token and curve
(`canvas2d/statMotion.ts`); the eased range always holds the new points, so none leaves the tile. Both ends whole: the number counts in whole steps; otherwise it tweens.
It is drawn with tabular figures (`canvas2d/tabular.ts`: each digit in a cell as wide as the widest
digit), so its width does not jitter. A scalar stat (an instant query) counts the same way. The
threshold text under the number and the header's state tag crossfade their colour when the state
changes (`Board.module.css`: `transition` on `color` and `background-color` over
`--motion-range-follow`, which is 0 ms under reduced motion). While the pointer rests on the tile
(its host, which holds the inspect button over the canvas), the number and the sparkline stay as
they are; they move when it leaves.

**Fixed ranges.** A refresh of an absolute range (Refresh now, an auto-refresh tick) moves no
window; the clock's refresh epoch moves instead (`useTimeContext().refreshEpoch`). `ChartFrame`
then sends the same window as `follow`, so the answer is a follow's: the chart holds while it
loads (no shimmer, `fetching` holds the data back), then the auto value range eases to the new
extent over `motion.range-follow`, and the points that changed crossfade from where they were to
where they are (the previous data fades out under the new over 150 ms, the crossfade of ADR-0039)
under the easing axis. The same answer again (`sameSeries`) changes nothing on screen. The window
stays; the hover stays at the pointer. Under reduced motion nothing is sent and the answer cuts in.

**Areas.** The shaded area under a line runs on to the first sample past each edge of the plot
with the line (`edgeSegments.ts` `edgeJoins`, used by `area.ts`), clipped to the plot, so it never
ends short of the line while the window glides.

**Shimmer.** `useFollowing()` (`state/followWindow.ts`) is true while the last change of the
Context's window was a follow. A board panel, the Explore result card and the Explore logs volume
and metric cards do not show the shimmer for a follow's request while an answer is shown. A new
range still shows it after 300 ms (VL-015).

### A glide frame is a draw

Each frame of a follow's motion (the glide, the value ease of a fixed range, a stat's count) is the
chart's draw and nothing else on the main thread
([ADR-0054](../../designs/adr/0054-refresh-glide-frames-hold-the-summary.md)):

- **The summary is held.** While the motion runs (`FrameController.followMoving`, or a stat's
  count), a frame emits no `a11y` summary. Each frame it draws is reported in `drawn` with `glide`:
  the window (`fromMs`, `toMs`) and the value axis it shows. When the motion ends the landed
  summary goes out once, in a 0 ms timer after the landed frame, so the page's render runs in a task
  of its own. On the engine path `ControlledFrame` holds the worker's summaries the same way and
  emits the last one held when the glide ends.
- **Nothing renders.** `ChartFrame` writes `glide` to its host's `data-view` and
  `data-value-axis` attributes directly; its React state, the panel, the legend and the label boxes
  take the landed summary. For the 350 ms of the glide they show the state before the refresh.
- **No blit (Canvas 2D).** A motion frame, and each layer frame after it (the landed one), draws its
  layer straight onto the visible canvas, then the overlay. The layer cache is drawn again, once, by
  the first frame that draws only the overlay (a hover).
- **Off screen, only the landed frame.** A frame whose canvas is out of the viewport
  (`canvas2d/viewport.ts`, one IntersectionObserver per page) draws no motion frame: Canvas 2D skips
  the draw, `ControlledFrame` writes no Camera record until the glide lands, so the render worker
  draws only the charts in view. Scrolled into view mid-glide, the next frame draws the current
  view.
- **The budget.** `bench:refresh-glide` (`e2e/perf-refresh-glide.spec.ts`, Chromium) refreshes a
  line of 10 series of about 1 000 points on the http BFF and the PulsusDB fake (transcript
  `refresh-follow-wide`) with a real clock: the frames that moved must be at least 80 % of the
  display's frames over the glide's span, and no main-thread task in the span may spend more than
  8 ms outside its compositor `Commit` (reported: in headless Chromium, with no GPU compositing, the
  commit copies the canvas on the main thread, 6–8 ms for this chart on an idle host). It writes
  `test-results/bench-refresh-glide.json` and the glide's span of the trace
  (`bench-refresh-glide-trace.json`). It is load-sensitive: run it alone on an idle host.

The range morph, a gesture's preview and a crossfade outside a follow report their summaries per
frame as before.

### How the follow works

| Part | Where | Role |
|---|---|---|
| The choice | `ChartFrame`, `charts/refreshFollow.ts` (`sendWindow`) | Decides a window only when it differs from the one decided last, so an equal window does not clear the hover. A refresh is held as a pending refresh and sent with its answer (`follow`, or `cut` under reduced motion, ADR-0055); another change goes at once as `morph` (`cut` under reduced motion). While the caller's `fetching` is true (the board panel's and the Explore cards' run), the data drawn meanwhile (the previous answer, a partial fill from the range store) is held back with the window: the chart glides once, with the answer. A load that ends without a new answer (a failure) lets it glide over the data shown; so does a wait that expired ([above](#a-late-answer)). |
| The board | `state/followGate.ts`, `ChartFrame`, `BoardPage` | `FollowGate`: a chart holding a follow's answer back calls `hold`; when the answer is in, `ready` lets it go at once or with the board's last answer (or at the round's deadline). A window change of another kind or an unmount calls `leave`. `ChartFrame` keeps an equal spec's identity (compared by value). |
| Timing | `engine/controller/morph.ts` | `FOLLOW` (`range-follow`, `easing-out`); `SpanTween.of(from, to, timing)` and `RangeTween(from, timing)` take a timing, `MORPH` by default. |
| The hold and the glide | `FrameController` | `setTimeWindow(w, 'follow')` stores the base window, arms the hold timer and keeps the view, with no layout change. `followData()` (called by the frame on new data) eases the value domain and lets the follow glide when no interaction holds it. Every data until the next window change of another kind is a follow's. |
| Canvas 2D | `Canvas2DFrame` | Follow data cuts in with no reveal; the hover is read again at the pointer. While a tween runs with the pointer on the plot, the hover is read each frame. |
| Line edges | `engine/canvas2d/edgeSegments.ts` | A Canvas 2D line runs on to the first sample past each edge of the plot, clipped there, as the engine draws it. A point gliding in from the right enters along its segment instead of popping in when it crosses the edge. `edgeJoins` gives the same joins to the shaded area (`area.ts` `areaPolygons`), so it runs to the edges with the line. |
| Fixed ranges | `ChartFrame` (`refreshEpoch`), `FrameController` (`followInPlace`) | A refresh that moved no window sends the window again as `follow`. The controller marks a follow to the window already set as in place: nothing glides, the data eases in. Canvas 2D crossfades a line's changed data (`fade` with no sweep); `ControlledFrame` sends it with `transition: 'crossfade'`, which the worker draws by a uniform (ADR-0039). `sameSeries` (`controller/morph.ts`) tells a changed answer from the same one. |
| Stats | `FrameController`, `Canvas2DFrame`, `canvas2d/statMotion.ts`, `sparkline.ts`, `tabular.ts` | A stat is followable. It has no camera input, so the controller hears only `pointerenter` and `pointerleave` on the canvas's parent (the frame's host); while the pointer is over the tile, the follow waits. `StatTween` runs from what the last layer drew (`LayerModel.stat`: the number and the sparkline's range) to the new value and the range over the follow's target window (`baseWindow`). It starts at once, or when the controller lets a held follow go (`Stage.followed`). Each animation frame redraws the layer with the tween's number (`LayerInput.stat`); the a11y summary keeps the data's value. |
| Engine | `ControlledFrame` | Follow data goes to the worker without `reveal` and with no layout change; the Overlay record keeps the pointer. The glide writes one Camera record per animation frame: nothing is uploaded again. |

**Rapid changes.** A new range while the tween runs starts a new tween from the view on screen at
that instant, so the chart never snaps back. A cancelled load changes nothing: the tween runs on,
over the data held.

**Gestures.** A wheel, pinch, drag or axis gesture stops the tween where it is and takes the
camera. Its commit (the window the gesture ends on) becomes the new range, so it arms a reveal of
the data that loads for it but has no tween of its own (the view is already there).

**Reduced motion.** Under [reduced motion](visual-design.md#reduced-motion-and-the-motion-preference) (the Motion preference over `prefers-reduced-motion`), `ChartFrame` passes `cut`: the camera
jumps to the new range and the data is replaced at once, as before the morph.

**Now.** A zoom or pan commit never ends past now: the context reducer clamps the end to now and
adds the lost width to the past (`state/clampToNow.ts`), so the tween's target is the clamped range. The
zoom-out ladder of the range store ends at the clock anchor in the same way (nothing past now is
prefetched); the right flank already stopped there.

## How it works

The application calls `ChartFrame.setTimeWindow(w, motion)` (`engine/api.ts`), where `motion` is
`'morph'` or `'cut'` (the default). `ChartFrame` passes `'morph'` for every window change unless
the user prefers reduced motion, and `'cut'` for a frame's first window.

| Part | Where | Role |
|---|---|---|
| Easing, span and value interpolation, tweens, reveal phases | `engine/controller/morph.ts` | Pure, the caller's clock. `smooth` evaluates the `easing-smooth` cubic Bézier. |
| The tweens | `FrameController` (`engine/controller/controller.ts`) | `setTimeWindow(w, 'morph')` with no gesture starts a time tween and a value tween. `tick(now)` moves them and sets the drawn view and value view. `startValueMorph()` tweens the value domain alone, when new data arrives. `valueMorphing` marks the value view as a tween, which is drawn as an auto axis and never committed as a pin. |
| The auto domain | `lineAutoDomain` (`engine/canvas2d/draw.ts`) | The value domain a line layer draws with auto axes for given inputs. It is the value tween's target in both engines, read each frame, so it follows data as it arrives. |
| Canvas 2D | `Canvas2DFrame` | Each frame ticks the controller and redraws the layer from the resident data. A `morph` window change arms the reveal of the next line data that arrives within 4 s (`REVEAL_ARM_MS`). `drawLine` takes a `reveal` (`LineReveal`): the previous series under the new ones, the new ones and their area clipped left of the sweep, and the heads. |
| Engine, main thread | `ControlledFrame` (`engine/controlled.ts`) | While a tween runs, each animation frame ticks it and writes one Camera record. No data is posted again. The armed next data goes to the worker with `reveal` (`WasmFrame.setData(d, true)`, the `reveal` flag of the `data` and `data-chunk` messages). A summary of a value-tween frame is reported with `manual: false`. |
| Engine, worker | `Frames::set_crossfade(id, Transition)` (`dash-core`), `frame_crossfade(id, mode)` | Mode 0 cuts, 1 crossfades, 2 reveals. A transition is drawn under the live camera, so a camera change no longer ends it. |
| Engine, scene | `dash_scene::reveal`, `build_frame` | `phase` splits the transition into the sweep and the fade. In the sweep, the previous chunk is a Line item in full and the new one a Line item with a `Reveal` (`x_css`, `head`). The heads are overlay discs at each series' value at the sweep's time (`head_shapes`). |
| Engine, GPU | `line.wgsl`, `area.wgsl`, `common.wgsl` | The view uniform carries `reveal` (x and the trail, device px). A fragment right of x is discarded (strokes and area; guides are not clipped). Within the trail the stroke widens by up to 1.5 device px and brightens toward white. |

The tween and the reveal animate only a transform and a uniform: the camera's view and value range,
and the reveal's x. Nothing is uploaded again per frame. Canvas 2D redraws its layer from the
resident data, as a gesture's preview does.

A crossfade alone (ADR-0039) is now drawn with the previous line's opacity going from 1 to 0 in
both engines. On the GPU, an emphasis with no series matched but an opacity below 1 now takes the
dim layer passes, so the faded line is composited at that opacity.

## Tokens

`design/tokens.toml` `[motion]`: `range-morph = 450`, `range-reveal = 350`, `range-follow = 350`
and `easing-smooth = "cubic-bezier(0.45, 0, 0.2, 1)"` (the follow uses `easing-out`). `npm run tokens` writes them to
`client/src/styles/tokens.ts`, `tokens.css` and `engine/crates/dash-tokens/src/tokens.rs`, which
the worker reads (`RANGE_REVEAL`, `EASING_SMOOTH`).

## Testing

| Test | Covers |
|---|---|
| `engine/controller/morph.test.ts` | The easing (with a parity value shared with `dash_scene::reveal`), span and value interpolation, the span tween, the reveal phases |
| `engine/canvas2d/Canvas2DEngine.morph.test.ts` | The tween's intermediate windows, a retarget mid-tween, a cut, the value tween drawn as auto, the reveal's clip and heads |
| `engine/controlled.morph.test.ts` | Camera records at the tweened view with no data posted again, the reveal flag once, a cut |
| `dash-scene` `tests/build.rs` `reveal_phases`, `reveal::tests` | The sweep, fade and end of a reveal in the draw list |
| `dash-marks` `tests/reveal.rs` | The reveal clip of strokes and area on T1 and T2, and the head's trail |
| `e2e/chart-morph.spec.ts` (`e2e:chart-morph`, chromium) | On Query › PromQL, a quick range draws frames at windows between the old and the new range; under reduced motion every frame is at the new range |
| `state/followWindow.test.ts` | The follow rule |
| `state/followGate.test.ts` | The gate: every chart goes with the last answer, a chart with nothing else loading goes at once, the round's deadline, a chart leaving, a chart loading again; the hold (3 s) is longer than the gate's deadline |
| `charts/ChartFrame.gate.test.tsx` | Two charts under a gate: the first answer waits for the second, both get their data in one task; a new range ends the wait; an equal spec is not sent again; no hatch while a follow loads or waits, the hatch after a failed refresh and outside a follow; the colours of another set of series go with its data; a colour picked while a refresh loads or its answer waits goes at once |
| `e2e/board-overscan.spec.ts` O5, O6 | A relative refresh hatches no frame and refetches only the tail, as a follow and under reduced motion; under reduced motion Refresh now of a fixed range hatches no frame while the refetch lands (ADR-0055) |
| `engine/canvas2d/Canvas2DEngine.follow.test.ts` | The hold until the data is in, the hold timeout, no sweep, the hover kept and the glide held while the pointer is on the plot, the value axis eased, bars |
| `engine/controlled.follow.test.ts` | No camera until the data is in, the data posted once without `reveal`, Camera records at the gliding view, the hold under the pointer |
| `charts/ChartFrame.follow.test.tsx` | `follow`, `morph` and `cut` chosen; an equal window not sent; the window before the data in one commit; a refresh's window held while its answer loads and sent with it, also after the 3 s hold (`follow slow answer`); the window alone at the 15 s limit (`follow load limit`) and after 3 s with nothing loading (`follow no load`); under reduced motion held, then cut with the answer; a load cancelled and run again does not let the refresh go (`follow restarted load`); `data-follow-cut` and `data-glide-frames` (dev) |
| `pages/board/BoardPanels.test.tsx` (`refresh keeps quiet`) | No shimmer and no Loading on a refresh |
| `engine/canvas2d/Canvas2DEngine.refresh.test.ts` | A stat counts to its new number (whole steps), cuts without a follow, counts on a fixed range's follow, glides its sparkline, runs it past the window's ends and waits under the pointer; a fixed range's follow eases the value axis and crossfades a changed answer (not the same one); the area runs to the plot's edges |
| `engine/canvas2d/tabular.test.ts` | Each digit in the widest digit's cell, the rest at their own width; a counting number keeps its width |
| `engine/controlled.follow.test.ts` (`follow in place`) | On the engine path, a fixed range's changed answer goes as a crossfade, the same one as a cut, and the value range eases through Camera records with nothing posted again |
| `charts/ChartFrame.follow.test.tsx` (`follow in place`) | A refresh that moved no window sends the same window as `follow` with its answer; nothing under reduced motion |
| `e2e/chart-refresh.spec.ts` (`e2e:chart-refresh`) | On board b-1 with a 10 s refresh over the last 5 minutes, the line chart glides through windows between the old and the new one, never backwards and at the same width, and every animation frame shows the lines with no pending text, shimmer or state change. The stat tile glides its sparkline the same way and draws numbers between the old and the new (its head's pixels change over several frames); its threshold text and tag carry a 350 ms colour transition. Over a fixed range, the line's value axis passes through maxima between the old and the new answer (the stub's `pulsus-dash.stub.valueScale` hook doubles it) while the window stays, and the stat counts. Under reduced motion it cuts: two windows, two numbers, 0 s transitions |
| `e2e/board-refresh-follow.spec.ts` (`e2e:board-refresh-follow`, http-mode BFF on the PulsusDB fake) | A board of four stats and two line charts over the last 15 minutes with a 10 s refresh, through the range store; the fake answers on each request's step grid (`--clip-grid`) from a function of time, after 150, 600 or 1 100 ms (`refresh-follow-*` transcripts). F1: every chart glides through windows between the old and the new one, in order, at the same width, and all start in the same animation frame. F2: a line chart under the pointer stays on the old window while the others glide, and glides when the pointer leaves. No frame of either shows a stale hatch. On a board of one line answered after 4.5 s (`refresh-follow-late`, ADR-0055): F4 the chart stays on the old window until the answer lands, then glides with it; F5 under reduced motion it cuts to the new window in one frame when the answer lands. Neither hatches a frame |
| `engine/canvas2d/Canvas2DEngine.glide.test.ts` | ADR-0054 on Canvas 2D: a glide, a fixed range's value ease and a stat's count emit no summary per frame, report each frame in `drawn.glide` and the landed summary once; a glide frame draws onto the visible canvas with no blit, and the layer cache is drawn and blitted once it lands; off screen only the landed frame is drawn; a range morph reports per frame |
| `engine/controlled.glide.test.ts` | ADR-0054 on the engine path: the worker's glide summaries are held and `drawn.glide` carries them; the landed summary goes out; off screen only the landed camera is written; a range morph forwards every summary |
| `e2e/perf-refresh-glide.spec.ts` (`bench:refresh-glide`, Chromium) | A refresh of a 10-series line of about 1 000 points per series: at least 80 % of the display's frames over the glide moved, and no main-thread task in it over 8 ms |

The frame host carries `data-view` (`fromMs:toMs` of the last drawn frame: its summary's, or a
follow's motion frame's `drawn.glide`) and `data-value-axis`, which the e2e specs watch.

## Limits

- On the engine path with WebGL2 on a software rasteriser and no GPU compositing (headless Chromium
  without a GPU), each presented frame waits about 10–13 ms for the GPU process to render and read
  it back (`transferToImageBitmap`), so the render worker presents a board's glide at 10–15 frames a
  second there ([ADR-0054](../../designs/adr/0054-refresh-glide-frames-hold-the-summary.md)
  consequences). With a GPU this wait is not there.
- The reveal runs for the first line data that arrives within 4 s of a morphed window change.
  Later data, and a refresh's data, does not sweep.
- A fixed range's changed points crossfade (150 ms); they do not move along a path from the old
  value to the new. A point morph would mean uploading data every frame on the engine path, which
  the camera and uniform rule rules out; the crossfade is a uniform, the eased value range a camera
  change, the same in both engines.
- A stat counts only on a follow (a refresh). A new query, a new range or the first answer cuts.
- A stat waits for the pointer to leave its tile, but not for keyboard focus on its inspect
  button (a stat has no keyboard crosshair).
- A follow whose answer takes longer than 15 s (while it loads) glides without it; the new points
  then appear at the right edge when the answer arrives, and the span is hatched meanwhile.
- On a board, a chart's glide waits for the slowest answer of the refresh, at most 2.5 s from the
  first load. A panel whose answer is slower glides on its own when it comes.
- A follow shows no stale hatch while its answers load: the hatch is the one of the data on screen.
  If the load ends without fresh data (a failed refresh), the stale spans are hatched then.
- With a selection, Canvas 2D draws no reveal (the data cuts in). The engine sweeps the new line
  with its emphasis.
- The previous line has no shaded area during a reveal, so the area right of the sweep disappears
  when the sweep starts.
- The tween's clock starts at its first drawn frame, so a slow render of the range change does not
  use up the motion. A frame that takes longer than the tween still ends it: Canvas 2D redraws
  every morphing line layer each frame, so a page of many dense charts on a slow (software) canvas
  shows few intermediate frames. The engine path writes only a Camera record per frame.
