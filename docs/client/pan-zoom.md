# Canvas tools: zoom and pan, one draw a frame, names in boxes, strength of a colour

Tools for pictures of boxes that a page draws on a 2D canvas by itself: the flame graph and the
lanes of one trace. They know neither profiles nor traces. The page of one trace uses them
([traces](traces.md)).

| Module | What it holds |
|---|---|
| `client/src/vis/panZoom.ts` | The arithmetic of a view, pure: `zoomAt`, `pan`, `fitTo`, `wholeOf`, `rangeOf`, `viewOf`, `inside`, `xOf`, `yOf` |
| `client/src/charts/usePanZoom.ts` | Wheel, drag, fingers, flights and the run-out: `usePanZoom` |
| `client/src/charts/useBoxCanvas.ts` | The canvas itself: `useBoxCanvas`, and `onFrame` for a step of a motion |
| `client/src/vis/boxText.ts` | `boxText`: a name cut to the room of its box |
| `client/src/vis/strength.ts` | `strengthRamp`: 33 steps of a hue, each with its ink |

## The view

A picture is `size` units large, from (0, 0) at its top left; y goes down. A `View` is `s`, px a
unit, and `px`, `py`, how far the middle of the picture stands from the middle of the canvas. A
`Frame` says what the view moves in:

| Field | Meaning |
|---|---|
| `w`, `h` | the canvas, CSS px |
| `pad` | what stands over its edges (buttons, a list, lane names): a fit stays between |
| `size` | the whole, in units |
| `axes` | `both`: one scale for width and height. `x`: only sideways, `py` is always 0 |
| `least`, `most` | the limits of the scale. A fit may go below `least`: the whole can always be shown |
| `edge` | `free`: the picture goes anywhere. `whole`: the view stays inside the whole |
| `middle` | where the buttons zoom about; without it the middle of what the pads leave |

`fitTo` takes the tighter of width and height; with one axis, the width of the part that lies in the
whole.

## Using it

```tsx
const box = useBoxCanvas((g, size) => paint(g, size, zoom.view()));
const zoom = usePanZoom({
  canvas: box.ref,
  frame,
  wheel: 'zoom',
  wheelStep: 1.15,
  buttonStep: 1.5,
  ms: { fit: 360, step: 160 },
  runOut: false,
  onView: box.ask,
  onPress: select,
  onDouble: (x, y) => zoom.fly(fitTo(blockAt(x, y), frame())),
});
return <canvas ref={box.ref} className={styles.picture} />; // width: 100%; height: 100%
```

The control stays the same object for as long as the component lives: `view()`, `set(v)`,
`fly(v, ms?)`, `stop()`, `whole()`, `step(1 | -1)`.

- **It knows no keys.** The page gives its keys, buttons, position bar and address to the control.
- **A press and a double-click are only told**, with their place on the canvas. Nothing moves by them.
- **`onView(v, moving)`**: `moving` is false on the last view of a movement; after a wheel, once it
  has rested 300 ms. Write an address or start slow work then.
- **Another size** of canvas or picture isn't told, because the canvas is drawn then anyway: `view()`
  gives the view that shows the same. With one axis that is the same range, else the same scale and
  middle. The whole stays the whole. It begins with the whole.
- **Before there is a canvas size and a picture** nothing happens and nothing is told: `set` and `fly`
  are lost, and the wheel is the page's. Set a view of the address once the content is there.
- **When the canvas goes away** and the component stays, a movement ends with the last frame seen; `frame`
  isn't asked.
- From a whole that is under `least` one zooms in evenly, but outwards it stops at `least`: only `whole()`
  leads back.
- Each `set` tells `moving: false`. A position bar that sets at every move ends a movement each time:
  the page knows its own drag.
- With another number of rows the view keeps its place in proportion, so a root at the bottom moves.
  To hold a row still, `set` the view with the new content.
- During a drag the element has `data-dragging`, for the cursor.

## What each input does

| Input | Both axes | One axis |
|---|---|---|
| Wheel, pinch on a trackpad | `wheelStep` times for 100 units, about the pointer | the same; left of the plot, about its edge |
| Shift + wheel, a wheel that goes more sideways than down | zooms by what goes down | moves by its px |
| Wheel with `wheel: 'ctrl'` | without Ctrl or Cmd it is the page's | the same |
| Drag with the left button, from 4 px on | moves freely | moves; past an end it gives less and less, 18 % of what is in sight at most |
| One finger | scrolls the page; a tap presses | sideways moves the picture, up and down scrolls the page |
| Two fingers | move and zoom | the same |
| Two taps | a double-click | the same |

A line of the wheel counts as 16 px, a page as the height of the canvas.

**Flights** ease by `1 − (1 − t)⁴`. With both axes the scale and the place move evenly, with one the
two ends of the range. Any input stops them.

**The run-out** (`runOut`) goes on at the speed of the last moves, `0.7 · old + 0.3 · new`, and not
at all when the pointer stood still for 60 ms. The speed fades by `e^(−dt/180)`; past an end the
view goes back by `1 − e^(−dt/60)` of the way and the speed falls to 0.7 a frame. It ends under
0.02 px a ms, within 0.05 % of what is in sight.

Under reduced motion, by the app's Motion setting or the system's, flights land at once and nothing
runs on.

## The two approved feels

| Option | Flame graph | One trace |
|---|---|---|
| `axes`, `edge` | `both`, `free` | `x`, `whole` |
| scale | 0.05 to 400 | the whole to a 100,000th of it |
| `wheelStep` | 1.15 | e^0.2 |
| `buttonStep`, `ms.step` | 1.5, 160 | 2, 300 |
| `ms.fit` | 360 | 300 |
| `runOut` | no | yes |

`unit:mockup-zoom` holds both against `client/src/test/panZoom.recorded.json`: what the approved
mockups' own code did, input by input and frame by frame, under a made-up clock. Every position is
within 1 px. Five things differ on purpose, all of them faults of the mockups:

- a button at the end of the scale does nothing; there it moved the picture;
- a view that is caught past the end is dragged on without a jump, and goes back when it is let go;
- a wheel outwards from a whole that is under `least` doesn't zoom in;
- inwards from there it grows evenly; there the first notch jumped to `least`;
- only the left button drags; the right one keeps the browser's menu.

## Drawing

The canvas element needs a width and a height from CSS: without them its own pixels are its size,
and on a dense screen it grows at every draw. `useBoxCanvas(draw)` sizes the canvas to its element
and the screen's pixels and calls `draw` with a cleared context in CSS px. It draws when the
component renders, when size, zoom of the browser or fonts change, and in the next frame after
`ask()`; however often it is asked, once a frame. What a flight or the run-out asks for is drawn in
the same frame. Without a size nothing is drawn.

`boxText(g, text, font, room)` gives `{ text, width, whole }`: the name, or its longest beginning
with "…" that fits, or an empty text when not two characters do. It leaves `font` set. The widths of
the last 2,000 names in a font are kept until fonts arrive.

`strengthRamp(theme, hue, surface)` gives 33 steps `{ fill, ink }`, even in OKLab, from 30 % of the
hue on the surface to the hue. The ink is the theme's text or the other theme's, at least 4.5 : 1.
Colours of a middle lightness take neither ink. Where a hue comes through them, the steps are spread
anew on both sides of that gap; if the hue itself lies in it, the last step is the nearest colour
beyond.

## Tests

| Gate | File |
|---|---|
| `unit:mockup-zoom` | `client/src/charts/usePanZoom.recorded.test.tsx` |
| `prop:pan-zoom` | `client/src/charts/usePanZoom.property.test.tsx`: 1,000 rows of inputs and calls for each feel |
| `unit:pan-zoom`, `unit:pan-zoom-inputs` | `client/src/vis/panZoom.test.ts`, `client/src/charts/usePanZoom.test.tsx` |
| `unit:box-canvas`, `unit:box-text`, `unit:strength` | beside their modules |
