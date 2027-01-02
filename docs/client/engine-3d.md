# The 3D view and the 2D ↔ 3D morph

Every chart the GPU engine draws can be seen in 3D (#69 Part 1, owner decision D16). Part 1 brings
the line chart with its overlays; the other metrics kinds follow, each with its 3D form, as they
move to the engine. The seam is [ADR-0044](../../designs/adr/0044-chart-3d-view-and-engine-rebind.md);
the forms are [T27](../../designs/technical/T27-time-series-style-axes-and-overlays.md) §4.3.

## Using it

**The 3D workspace** (owner decision 2026-11-30). On a board panel the **View in 3D** button (a
cube icon in the header's tools, first, before Open in Query; tooltip "View in 3D (T)") or `T`
on the focused chart opens the 3D workspace: a wide modal (`charts/Chart3DWorkspace.tsx`, the kit
`ModalDialog`, its own chunk loaded as it first opens) that zooms from the panel. In Explore the same button ends the chart toolbar's
action row and the modal zooms from the chart. Its chart is a second frame on the panel's own
data, so opening it queries nothing; it morphs 2D → 3D once drawn. **Close**, `Esc` or the
overlay closes it at once (owner decision 2026-12-01): the modal shrinks back into the panel on the
next frame (a CSS transform and opacity over `motion.zoom-close`, 200 ms, run by the compositor; a
cut under reduced motion) and focus returns to the 3D button. Nothing in the close waits on the
engine: the chart's frame stops drawing at once (`ChartFrame.freeze`: no more view records,
frames or input) and is disposed in idle time once the modal is gone (`charts/close3d.ts`
`whenIdle`). A closed workspace is unmounted by the end of its shrink plus a frame even if the
animation's end never arrives. The panel itself always stays 2D. `ChartFrame`'s `view3dMode` picks this
(`modal`, the default), the dev gallery's in-place 3D (`inline`, the 3D set of the e2e specs), or
the workspace's own chart (`workspace`).

**Where the button sits** (`charts/view3dSlot.ts`, `panels/View3DButton.tsx`). A host with an
action row (the board panel, Explore's result card) creates a slot (`useView3dSlot`) and provides
it around its chart (`View3dSlotContext`); a `modal` chart with a 3D form reports its 3D state and
opener to the slot and draws no key of its own, and the host renders `View3dTool` (a kit
`IconButton`, `data-view3d-button`). The tool is hidden for kinds without a 3D form (a stat, a
state timeline, the categorical charts) and disabled where the engine has no 3D, with "3D needs
the GPU engine" as its tooltip and description. A chart without a slot (the dev gallery, full
screen, the editor's preview) keeps the small **3D** key in its top-right corner
(`View3DButton`).

The workspace's **Waterfall / Perspective** toggle (beside Close, never over the plot) switches the look: the oblique
waterfall (the default) or the perspective view on a level floor. The toggle moves the view to the
look's pose at once. **The waterfall's camera is fixed** (owner decision 2026-11-30, a design rule
in T27 §4.3): drag, wheel, pinch and double-click do nothing there and the cursor is a plain arrow
(`data-view3d-style="waterfall"` on the frame); hover, click-select, label clicks and the keyboard
crosshair work as in Perspective. Perspective keeps orbit, pan, dolly and reset to its pose.

**Pan** (owner decision 2026-12-01, T27 §4.3). In Perspective, Shift + drag, a right or middle drag,
a two-finger drag (two touches, or a trackpad's two-finger scroll) and Shift + an arrow key on the
focused chart slide the view without turning it: the camera and its target move together,
parallel to the view plane, so the angle and distance stay as they are and the point grabbed at
the target's depth stays under the pointer. Shift + an arrow moves the view 5 % of the plot (→ looks
right: the scene slides left). The pan is clamped so at least 20 % of the data box's width and of
its height stay in view (`PAN_KEEP`); a pan into the clamp slides along it, and a view already
past it (after a dolly) may only move back. The cursor is `move` while panning; the browser's
context menu is suppressed on the chart's canvas only, so a right drag pans. A pan is a View
record only (the pose's target, `panPose` in `controller/view3dMath.ts`, `OrbitCamera::pan` in
`dash-scene`): no data is uploaded again. The hover is cleared while a drag moves the camera and
re-picked under the pointer once it ends (a key or trackpad pan re-picks at once); the lane labels
slide and the tooltip follows as with an orbit. The double-click reset clears the pan with the
pose; a pan is not kept across openings of the workspace (the camera is not stored). In Waterfall
a pan does nothing and "View is fixed in Waterfall" shows over the chart for 1 s
(`data-view-fixed-hint`).

A trackpad's two-finger scroll arrives as a wheel: a wheel with a horizontal component or a
fractional delta pans (and the next wheel events of that gesture, within 150 ms, pan too); a
whole-notch vertical wheel dollies; a pinch (a wheel with Ctrl, as browsers send it) dollies.

**Close timing in the console.** Each close writes `pulsus 3d: close <reason>` (`button`, or
`dismiss` for `Esc` and the overlay) as it is asked, then `pulsus 3d: close hidden in <ms> ms` once
the modal is gone and `pulsus 3d: close teardown in <ms> ms` once the frame is disposed, both from
the press. A slow close on a user's machine can be reported by pasting these lines. The
`e2e:workspace-3d close` spec holds the 2,000-lane fleet, with its glow at device scale 1.5, to the
whole time alone: gone within 300 ms of the press, under 50 ms under reduced motion. The other closes
are held to their steps: the modal is going by the second frame after the press, within 300 ms of it,
and gone within 250 ms of that frame. They are mid-morph, after and during an orbit drag and a pan,
over a hovered lane, ten in a row, and with mouse, touch and pen at device scales 1.25 and 1.5. The view controller never restarts a running morph's clock
when it is asked for the same view again (the earlier close waited on the morph back, which a
host's re-renders kept restarting).

The workspace's header shows the chart's title with a small **3D** tag (decorative: the dialog's
name is the title), on the glass material (`ModalDialog` `material="glass"`: `material-menu` with
`material-filter` where the browser blurs, so the board shows faintly behind; opaque `surface-1`
under reduced transparency and forced colours).

| Input | In 2D | While morphing | In 3D |
|---|---|---|---|
| `Esc`, **Close** or the overlay in the workspace | — | close at once | close at once (no morph back) |
| the **3D** button or `T` with `view3dMode="inline"` | morph to 3D | reverse from where it is | morph back to 2D |
| drag | the 2D camera (pan, brush) | — | Perspective: orbit, yaw and pitch between −10° and 89°; Waterfall: nothing |
| Shift + drag, right or middle drag, two-finger drag | — | — | Perspective: pan (the camera and target slide, 1:1 under the pointer, clamped); Waterfall: nothing, "View is fixed in Waterfall" for 1 s |
| Shift + ←/→/↑/↓ on the focused chart | — | — | Perspective: pan 5 % of the plot a step; Waterfall: nothing, the hint |
| wheel (a notch), pinch | the 2D zoom | — | Perspective: dolly along the pointer's ray, the point under it kept (T02-021); Waterfall: nothing (the page scrolls) |
| double-click | — | — | Perspective: back to the look's pose, the pan cleared; Waterfall: nothing |
| click on a lane or its label | — | — | selects its series: it moves to the front lane |

The morph takes `motion.morph-3d` (300 ms) on `motion.easing-smooth`. Under
[reduced motion](visual-design.md#reduced-motion-and-the-motion-preference) there is no motion: the view changes in the next frame both ways
(VL-016). New data that arrives during a morph is held and applied when it ends (T27-012).

On Canvas 2D (no GPU, `?engine=canvas2d`, or after a failure) the button is shown disabled with
"3D needs the GPU engine"; `T` does nothing.

The 3D view is not yet kept in the URL (#94).

## How it works

- **The view controller** (`client/src/engine/controller/view.ts`) runs on the main thread beside
  the camera controller ([ADR-0030](../../designs/adr/0030-engine-camera-controller-on-main.md)). It
  owns the state (2D, morphing, 3D), the pose and the clock, and while the view moves it writes one
  View record per animation frame into the input ring. While in 3D the 2D camera controller is
  suspended.
- **The engine** (`dash-scene` `camera.rs`) maps a View record to a camera: `Plot2D`, `Morph` or
  `Orbit3D`. The plot lives in a world box x ∈ [0, aspect], y ∈ [0, 1], z ∈ [0, depth]; the morph
  interpolates the pose (rotation slerp, target lerp, distance on a geometric path) and grows the
  field of view from 0, so t = 0 is the 2D picture bit for bit and t = 1 the 3D pose. The line's default
  pose is an **oblique waterfall** (VIZ-085; owner decision 2026-11-30): no rotation, x and the
  value axis parallel to the screen, depth sheared up and to the right so the stack fills the
  plot: the front lane's bottom left at the plot's bottom left, the deepest lane's top right at its
  top right. The offset is `oblique_rise(depth)` of the front lane's size (0.2 to 0.6, growing with
  the box depth, so a few lanes keep a wide front lane and a fleet spreads); every lane is offset by
  the same step and keeps the same x scale, so peaks line up across lanes, and the morph from 2D
  starts exactly on the 2D view (the shear grows from 0 with the morph). The **Perspective** look
  is `OrbitCamera::floor_pose`: a level floor seen from 20° above and 10° round through a 24° lens,
  the box centred and fitted to fill the plot (`FLOOR_*`). Its projection is
  `Projection::Upright` (record projection 3, the client's `upright`): the pitch is a vertical
  lens shift, not a tilted image plane, so the value axis and every vertical stay exactly vertical. The box depth is
  `depth::box_depth(lanes)`: 0.18 per lane between 0.5 and 1.6, then growing with the logarithm of
  the lane count past nine lanes, so 4 lanes are not sparse and 200 do not collapse.
- **The front lane.** The selected series, on either axis, or the first, is the front lane: it
  moves to lane 0, the lanes before its own one lane back each, the rest where they were
  (`depth::front_order`); each series keeps its axis, and the right wall's labels follow the
  right series. The
  move takes `motion.morph-3d`, smoothstep-eased; under reduced motion it cuts. The lanes' look
  (owner decisions 2026-11-30 and 2026-12-01): every lane is drawn in its **series colour**, the
  legend's and the 2D chart's (`lane_colour` in `common.wgsl` keeps the colour slot's hue; no depth
  palette, no lift). In the **waterfall** a click-selected front lane is drawn at 1.5 × the line
  width, a comparison lane (the −1d layer of one series, not a legend series) crossfades to the
  warm `waterfall-compare`, and every other lane is a thin line (0.6 ×) at
  `opacity.waterfall-lane`, so a front pose and the morph's start are the 2D picture. In the
  **perspective** look the back lanes are thinner (0.7 to 0.6 ×) and fade by up to `opacity.depth-fade` toward
  the deepest lane (`Camera::floor`). In the waterfall each lane is also drawn over a **hidden-line fill**: the area under its line down
  to the floor in the background colour, opaque from the morph's second half and written to the
  depth (ribbon mode 3, `ribbon_fill`), so a lane in front hides the lanes behind it and the stack
  reads as stacked planes. Every lane has a **baseline**, a 1 px line along x at the floor in its
  hue at 0.35 opacity, and the floor carries the **grid**'s depth lines at the time ticks
  (`scene-grid`); both fade in with the planes (`forms::lane_floor`). No lane is ever mixed toward the background or darkened: the
  VL-023 light is off for styled lanes, and the depth-tested draw paints each stroke's core once
  per pixel (`line_core`: tested `<` against a 2-unit nearer depth, then written) before its
  anti-aliased fringes (`line_test`), so a translucent lane's overlapping segments never add up.
- **The 3D click.** A click (no drag) is a Select record, as in 2D. The engine picks on the
  presentation on screen: the series it draws (the 3D cap), their lanes (the front order and its
  move, the right axis's gap), each against its own axis domain, through the camera it was
  presented with (`hover::pick_item_3d`), within 8 px; where lines overlap, the one drawn in
  front (the smallest presented depth among the lines covering the click) wins, as the renderer's
  depth test shows it. The series becomes the selection and so the
  front lane.
- **No upload.** The worker draws the same instance buffers under the new view; only the per-frame
  uniforms change (`bench:morph-3d`: 0 buffer uploads during the morph).
- **Depth.** In 3D the line pass gains a depth prepass and depth test (Depth32Float on WebGPU,
  Depth24Plus on WebGL2); a linear depth cue dims far lanes, scaled so the front pose draws the 2D
  picture. Planes and text are drawn after the lines and tested against them.
- **Events.** The frame reports `view3d` (`available`, `view`, `p`) on every bind and every morph
  frame. `ChartFrame` mirrors it as `data-view3d`, `data-view-p` and `data-has-3d`.

### The View record

`0x27`, 104 bytes ([the input ring](engine.md#the-input-ring-part-c2a1)): the frame, the mode
(`flat`, `morph`, `orbit`), the projection (perspective or orthographic), the eased progress t, the
linear progress p, yaw, pitch, distance, target x, y, z, the field of view or half-height and the
box depth.

## The 3D forms of the line

| 2D | 3D |
|---|---|
| several series | each series on its own lane, front to back in legend order, in the oblique waterfall; the box gets deeper with the lanes (`box_depth`) |
| one series | a ribbon with its fill, plus the comparison layers (below) |
| area fill (`auto`) | a ribbon from the line down to the floor |
| line style: interpolation, width, dash or dot, nulls, negative-Y | each lane draws the 2D curve (see [The line style in 3D](#the-line-style-in-3d)) |
| styled fill and gradient, stacked layers | a fill ribbon per lane from the floor or its stack base to the line, the gradient vertical |
| threshold lines | a threshold net at each value (see [Threshold nets](#threshold-nets)); threshold areas have no 3D form: their 2D fill fades out as the look comes in |
| time regions, ranged events | vertical slabs across the lanes |
| events | vertical lines with their labels |
| right axis | its series behind a one-lane gap, its labels on the right wall; with every series on the right axis, the chart's one axis on the right (2D and 3D) |
| axis and label text | wall text on the box; labels as billboards that face the camera, decluttered while orbiting |

Planes and the series past the 2D cap fade in over the second half of the morph (p ∈ [0.5, 1]), so
the first half looks like the 2D chart tilting away. The fade follows membership of the 2D view's
series (the first 500 in data order), not lane numbers: a series beyond the cap moved to the front
still fades in, and on a two-axis chart each axis keeps the 2D view's series of that axis. The axes
are scaled to the 2D view's series, so the morph's start is the 2D picture. An axis group whose
series are all beyond the 2D cap (a late group, 3D only) is still drawn: its axis spans all its
series, takes no label band, and its labels and series fade in with the morph. A late left group
swaps places with the right group, which is then the chart's primary axis on the right, as in
the 2D view.

**A style per series** (#565, [ADR-0090](../../designs/adr/0090-a-line-style-per-series.md)). With an
`own` the lanes keep the 2D view's passes: fills, bars, strokes. A `LaneFill` or `LaneMarks` then names
its Line item (`owner`, its ordinal in the list) and takes the view, depth and alpha from it, and the
passes that sweep over every Line are `MarkItem::Sweep` items. Lanes do not move: a group takes its
series' lanes from the plan. The pick takes the bars' groups first (`Pick3dItem`). Without an `own` the
list is the one of before. `golden:3d-style-forms` has the page `style-mixed`.

**Series caps.** 2D draws 500 series (ADR-0014 §4); 3D and the morph draw up to 2 000, one lane
each. The coverage notice in 2D reads "500 of 2,000 series".

## The line style in 3D

#410 (T27 §4.3; the audit's rows "interpolation, nulls, dash, width, negative-Y", "fill /
gradient" and the stack's layers). Every lane draws what its series draws in 2D, so the morph
starts and ends on the 2D picture (T27-011):

- **Strokes.** For a smooth or step interpolation, `dash_scene::lane_forms` turns the 2D marks'
  path of each series (its drawn columns, the joins bent by the interpolation) into the samples of
  the lanes' Line item (`stroke_chunk`). The lane is then an ordinary 3D line: its colour, width in
  screen px, halo, waterfall veil, hover and fades all apply. A solid piece is shortened by half
  the width at each end so its round caps end where the 2D butt ends do; a lone sample is a dot of
  the full width. Width 0 draws no stroke. A line with linear joins keeps the data as it is (no
  new chunk). The lane chunk's id is derived from the data's, the style and the frame, so a
  rebuild reuses the renderer's buffers. The click and hover hit the drawn curve (a step's
  plateau, never the straight join it replaces) and then read the data's sample nearest the hit's
  time. Nulls (gap, connect, zero, break above) and negative-Y are the data as drawn
  (`style::stack_chunk`) and so already per lane. The second axis's series keep their plain
  strokes, as in 2D.
- **Dashes and dots** are cut on screen. A dashed or dotted lane draws its path's pieces
  (`stroke_lanes`, as smooth and step lanes do), cut at the window's edges, so a segment crossing
  a window with no sample in it is drawn; a piece cut at the window's start keeps the phase its
  hidden part gives it (its plot length, modulo the period, arithmetically: `dash_start`). The
  Line item carries the pattern (`MarkItem::Line { dash: Some(LineDash) }`: a dash's on and off,
  or the dots' period, `3 × width + 1`, CSS px). The renderer keeps the item's geometry resident
  (`dash_marks::line::dash`): once per geometry change it builds the capsules on the CPU
  straight from the lane chunk's samples (the 2D path's vertices: a segment between each two
  consecutive finite samples, so a run that reverses inside a column keeps every leg and its
  length; a lone sample a dot), puts them in path order with their way along the path and where each piece starts, and uploads them
  with the value guides as an instance buffer and two textures. A piece starts where the path
  does not continue the open piece (a run with no segment into its column, a run after a gap in a
  column, or a segment whose origin column is not the open piece's last: a sample after a gap that
  drew no capsule of its own); a piece's last capsule holds the dot at its far end, as 2D's
  `dot_centres` does. A column's runs keep the decimator's order (a lone sample's dot before a
  gap never closes the run after it), and a run starting a piece runs toward the segment out of
  its column. The geometry fits when it fits one vertex buffer (`max_buffer_size`) and one scan
  texture (`max_texture_dimension_2d`², rows as wide as the device allows: `dashed_layout`); the
  instance buffer's storage binding limit only splits the draws into batches. Every draw then derives the
  phases on the GPU: `dash_len.wgsl` projects each capsule through the view exactly as the line
  shader places it, and `dash_scan.wgsl` sums the screen lengths along each piece (a segmented
  scan in `Rg32Float` targets, ⌈log₂ n⌉ passes). The line's vertex stage reads its capsule's sum
  and `line.wgsl` `pattern` cuts the dash with butt ends (anti-aliased) or draws each dot as a
  disc of the stroke's width, in the cores, fringes, depth prepass and halo alike. So the period is
  CSS px on screen in the front pose, the waterfall and the perspective floor at any distance,
  horizontal or steep, continuous across the drawn columns and the draw's batches and restarting
  after each gap, as in 2D; a camera, morph or hover frame uploads nothing (`dash_bytes`,
  `instance_bytes`). Where `Rg32Float` cannot be rendered to (WebGL2 without float colour
  buffers) or the geometry exceeds one buffer, the lane is drawn solid.
- **Fills.** A fill with a value (`fillOpacity`, any gradient: none, opacity, hue, scheme) is the
  2D fill's triangles of each series in its lane's plane: from the floor, or for a stacked series
  from its base, to its line, the gradient vertical. The Fill item carries its lanes
  (`MarkItem::Fill { lanes: Some(LaneFill) }`): its id (a hash of the geometry and baked paint),
  each run's lane, its series' own colour with the 2D view's multiplier (a selection dims an
  unmatched series at the morph's 2D end, as 2D does), each vertex's distance from its line into
  the band (either way: a negative stack's band lies above its line), and whether it fades with
  its Line item. A flat list draws it as the 2D fill. In a depth-tested list the renderer keeps
  its geometry on the GPU by id (uploaded once; a morph, orbit, pan or hover uploads nothing),
  split over vertex buffers within the device's `max_buffer_size`, and draws it with the next Line
  item (`dash_marks::line::fill3d`) in two passes:
  - *under*, before the strokes, in the 2D order, at (1 − s) of its alpha, where s is the scene's
    strength (0 at the morph's start and at a front pose); and
  - *over*, after every Line item: every fill's runs nearest to the eye first, by their lanes as
    presented (the front's move and the camera's side included), each 0.04 lanes behind its own
    lane away from the eye (its stroke always stays in front, from either side: no z-fighting),
    depth-tested `<` and written, so each pixel takes only its nearest fill (no overdraw however
    many lanes). It tints the strokes of the lanes behind it. In the waterfall it is laid over the
    scene at 0.65 of the waterfall's amount (`FILL_OCCLUSION`), so each lane softly hides the
    lanes behind it, as the waterfall's veil does; within the line's own stroke and halo the
    occlusion fades in, so the line keeps its edge and glow.
  The lanes' style applies to the fills too: the lanes past the 2D cap fade in with them, the
  perspective floor's back lanes are fainter, the waterfall's back lanes take the lane opacity,
  and a hover dims the other lanes' fills. With a colour source each view takes the fill's
  painted colour (its gradient) when it shows the series colours, else the source at the value
  row with the series' own colour in its base band (T30-004). A single series' −1d and −7d layers
  are drawn as its own values are (negated, their missing data, in the primary axis's scale) and
  get fills on their lanes, fading with them; a fill fragment that shows and hides nothing (a
  layer not faded in yet) writes no depth, so it never hides the main fill, which keeps its alpha
  through the ribbon's crossfade. While a layer fades in its fill is not written either: its
  settled look (the fill over the scene) is laid over the established fills at the fade's
  progress (a fragment the settled fill would neither paint nor occlude lays nothing), so the picture moves linearly to the settled one, where it is written again. The
  guides drawn before the under pass come from a resident buffer (no upload on a view frame). The value guides are drawn before the under pass, so an opaque
  fill covers them as in 2D. The fill mesh is shared (`Arc`) between the cached layer and every
  presented list. Bars take the fill opacity as their own, so a bars style has no fill ribbon; `auto`
  keeps the ADR-0036 area ribbon exactly when 2D draws the area (`build::auto_area`: the plain
  line, 1–4 series, no selection), so a panel with `area` and a styled fill gets one ribbon, the
  fill.

- **Bars and points** (#410 part 2; T27 §4.3 rows "bars" and "points",
  `dash_scene::lane_marks`, `dash_marks::line::marks3d`). A bars or points style, or points over
  a line (`showPoints` `always`, or `auto` where 2D shows them), draws the 2D build's own shapes in
  each series' lane: its rects (a dense series' one-column bars included) or discs, with their
  colours, the bars' opacity, a colour source's colour at the shape's row and a selection's
  dimming. The Marks item carries their lanes (`MarkItem::Marks { lanes: Some(LaneMarks) }`): an
  id (a hash of the shapes and baked paint), one run per series in the 2D order with its lane,
  its series' own colour and the 2D view's multiplier, and whether the marks fade with their Line
  item. It follows the Line item it is drawn with (the lanes', a single series' main line, or a
  comparison layer's), whose lanes then draw no stroke for bars and points only (an all-gap lane
  chunk). The marks are built from the data as 2D draws it: under a hard limit its values are
  kept (not dropped as the lanes' are), so a bar past the limit is clipped to the plot, as in 2D.
  Such a strokeless Line item is not decimated: it uploads no values or instances, its guides
  come from the resident buffer, and it only lends its view to its marks. A flat list draws the shapes as 2D. In a depth-tested list the renderer keeps their
  geometry on the GPU by id (uploaded once; `marks_bytes`), one 48-byte instance per shape, split
  over vertex buffers within `max_buffer_size`, and draws it in two passes:
  - *under*, right after the Line item's strokes: each rect and disc in its lane's plane, in the
    2D order, not depth-tested, at (1 − s) of its alpha with the 2D shapes' coverage, so the
    morph's 2D end and the front pose are the 2D picture;
  - *over*, after every Line item and before the fills' over pass: a rect is an M11 box 0.6 lanes
    deep (`MARK_BOX_DEPTH`) centred on its lane, its 2D base and height; a disc an M4 sprite of
    its radius in CSS px on screen, 0.02 lanes toward the eye from its lane's plane (over its own
    stroke) and clipped to the plot in that plane. The lanes go farthest from the eye first (by
    the lanes as presented, the front's move and an orbit behind them included), tested ≤ and
    written, the boxes' back faces culled, so a nearer box or sprite is laid over the one behind
    it. A box's faces are lit by their facing: the front and back faces the bar's colour, the top
    mixed 18 % toward white, the sides at 0.78 and the bottom at 0.62. Both take the lane's style
    and fades (the waterfall's back-lane opacity, the perspective's depth fade, the lanes past the
    2D cap), the hover's emphasis and dimming, and the 2D multiplier lifted to 1 as the look comes
    in. A fill in front then tints a mark behind it, as it does a stroke. A comparison layer's
    marks fading in with their Line item keep the same farthest-first order, tested but not
    written, so a faint one never keeps a later draw behind it from drawing and the picture moves
    linearly to its settled look.
  The view's depth range reaches 0.3 of the box's depth before the front lane and past the back
  one (`camera::MARKS_REACH`), so no box is cut by the near or far plane. The 3D click and hover
  hit the marks as presented (`hover::PickMarks`, `hover::pick_3d`), the lanes at the morph's
  spacing, each lane only while its item's fades show it at the morph's linear progress p (the
  presentation's own `p`: the lanes past the 2D cap and a comparison layer's from the middle on,
  a comparison layer as it crossfades and as the view leaves the front pose), a mark of alpha 0
  never. The pick sees the presentation (`hover::PickView`: the morph's linear p, the lane
  emphasis presented, the DPR). A mark counts in a pass only where that pass draws its fragment:
  its alpha there (the bar's or point's, lifted from the selection's dimming by the scene, its
  lane's style in the look, its fades, the pass's weight 1 − s or s, in the look the emphasis's
  dimming of the other lanes) times its pixel's coverage (the 2D rect's per-axis overlap, the
  disc's edge; a box's faces are not anti-aliased) above the shaders' 1/512. The pick follows the
  draw list's order: each Line item's strokes, depth-tested, where their capsule covers the pixel
  (half the lane's presented width, its look's styling and the emphasis included, and the
  anti-aliased half pixel, however wide; a lone sample between gaps as the renderer's dot of the
  stroke's full width; only a pixel half covered writes depth, as the prepass does; a stroke
  near but not over the pixel is a candidate only where nothing is drawn); then its marks' 2D
  shapes (over what is drawn before them, a later one over an earlier one, a stroke drawn after
  them over them where it covers); after every Line item the boxes' and sprites' pass, drawn
  over them (a later instance over an earlier one at the same depth, as `LessEqual` draws it), where a box covers inside its projected faces
  (the nearest face's depth competing with the strokes') and a sprite within its radius or 4 px
  of it (`PICK_SPRITE_PX`), at its 0.02-lane offset and inside the plot in its lane's plane. A hit
  reads the sample its mark stands for (a bar's own sample, a point's nearest finite one by time):
  its time and its own value (a stack's raw value, the value before negative-Y). The hover keeps
  the hit's lane and row: its tooltip row is the mark's own value (a bar past a hard limit reads
  its 120, a comparison layer's row is named for its offset, `−1d`), and the emphasis and the
  crosshair stand on the hit's lane (`HoverOut::hit_lane`), a comparison layer's included.
  Known limitations of this CPU pick (a GPU id-buffer pick is to replace it): during a morph into
  the Perspective look the 2D rect's coverage is taken on the screen parallelogram of three of its
  corners, not the shader's perspective-correct plane coordinates, so near the far corner of a
  faint, wide bar a pixel the shader discards can be picked (or one it draws missed); and a dashed
  or dotted stroke is picked as solid, its gaps included (the shader's pattern is not replayed). The bars kind is not drawn by the engine (#69), so only the draw style has
  this form.
- **The stack's group totals** (T27 §4.3 "stack"; T27-004 per group and axis). A stack is built per
  axis group (`style::stack_chunk_in`, `LineSpec::axis_groups`): a right-axis series stacks with the
  right axis's series only, so a `percent` stack's shares and every base are its axis's own;
  a split chart's bars and fills stand on their own series' bases (remapped with the group's
  series). The stack's cache and chunk id are keyed on the axis groups and the whole member count
  (the spec's cap), and the whole axis partition (an unmasked hash of each series' group). Each axis group of
  two or more stacked series gets a Line item of its own after the lanes: on the union of its
  members' drawn times (each member's own after its missing-data handling; a member without a
  value at a time adds 0, and the total breaks where every member does) the sum of their drawn
  values (each band's top less its base, summed in data units and drawn in the group's axis's
  scale; a `percent` stack's shares), along the stack's joins, `chart-line` wide and dashed [6, 4] on screen, in
  `text-muted` (palette slot 10, `MUTED_SLOT`): the primary group's on the front lane whichever
  series moves there, a second axis's on its own first lane behind the gap.
  It is angular (shown only as the view leaves the front pose), so the morph's 2D end stays the 2D
  picture; it is no pick target and not counted among the drawn series.

## The scene

Owner decision 2026-11-30 (T27 §4.3): the 3D view stands in a scene that comes in with the look
and leaves on close. Its strength is `Camera::scene` (the waterfall's or the perspective view's
amount: 0 in 2D, at the morph's start and at a front pose, so those stay the 2D picture bit for
bit; 1 in the look), carried in `View3d::scene` (`Scene3d`); under reduced motion it cuts with the
morph.

- **Backdrop** (`line/scene.rs`, `fs_backdrop`): the frame's first pass, one triangle at the
  scene's strength over the clear: a vertical gradient from `scene-top` to the lighter
  `scene-floor` with a radial vignette toward `scene-vignette` (its alpha is the corners' amount).
  Dark: a deep accent-tinted navy; light: a pale cool-blue wash. The waterfall's hidden-line veil
  paints this backdrop (`scene_bg`), not the flat clear.
- **Halo** (`vs_glow`, `fs_glow_add` / `fs_glow_over`): one extra instanced pass of each Line
  item's instances, drawn after the depth prepass and before the strokes, reaching
  `size.chart-glow` CSS px past each stroke and falling off quadratically. Its alpha is
  `opacity.glow` for a lane (scaled by 16 / lanes past 16 lanes; none past 320) and
  `opacity.glow-selected` for the selected lane. It is blended `max` over the backdrop plus the
  lane's light on the dark scene and `min` toward the hue on the light one, so a lane's
  overlapping capsules and crowded lanes never add up. No post-processing blur. The host sends
  `glow: false` in the line spec under forced colours (`useGlowAllowed`): no halo.
- **Palette** (owner decision 2026-12-01, superseding the depth palette): the lanes keep their
  series colours in both looks; depth changes only their alpha and glow. The comparison lane is
  `waterfall-compare`. The `waterfall-near`/`-mid`/`-far` tokens still tint the lane baselines.
- **Floor and labels**: a `scene-floor-plane` plane under the lanes, its depth lines and the back
  wall's value guides in `scene-grid`; the axis labels and time ticks mix toward `scene-label`.

## Threshold nets

Owner decision 2026-12-01 (T27 §4.3): a threshold line is drawn in 3D as a **net**, not a filled
plane, so the lanes stay visible through it. `forms::threshold_net` builds, per threshold inside
the plot, in its state colour (`watch`, `degraded` or `failing`):

- **The outline**: the front edge at full alpha, `NET_FRONT_W` (1.25) CSS px, with a soft glow
  (two wider rules at `NET_GLOW_ALPHA`) when the spec glows (none under forced colours); the side
  and back edges at `NET_EDGE_ALPHA` (0.7), 1 px.
- **The grid**: dashed rules at `NET_GRID_ALPHA` (0.22), 1 px, dash period `RULE_DASH_CSS` (6 px,
  40 % drawn): one along time at every lane, or every k-th lane when the lanes crowd so the lines
  stay about `NET_PITCH_PX` (28 px) apart on screen, and one across the lanes at each major time
  tick.

There is **no fill**, and the bands between thresholds (threshold areas) have no 3D slab: their 2D
fill on the front plane is a `fade_out` quad that fades out as the look comes in. The threshold
labels and the colour bar are unchanged; colour by thresholds on the lines is unchanged.

**How it is drawn.** A net is `PlaneQuad`s with a `PlaneRule` (`Solid` or `Dashed`, a width in
CSS px) in the planes pass: the vertex stage projects the segment's two ends and widens it on
screen by its width plus 1 px for the anti-aliased edge (`planes.wgsl`), so a rule keeps its width
at any depth and pose, unlit. The rules fade in with the planes over p ∈ [0.5, 1] and with the
scene's strength (`Camera::scene`), so at a front pose and at the morph's 2D end only the 2D dashed
threshold line shows (T27-011): the net collapses onto it.

## No default emphasis, and the hover

Owner decisions 2026-11-30 (T27 §4.3):

- **Nothing is emphasised at rest.** With nothing selected every lane, the front one included,
  takes the look's palette: no white front lane, no extra glow, no always-on front label
  (`LineDepth::selected` false; the view's `front.x` matches no lane). A click-selection is drawn
  as before (`waterfall-selected`, thicker, its own glow) and moves to the front.
- **The hover emphasises a lane.** The lane under the pointer (the same depth-aware pick as the
  tooltip) is brighter in its own hue, opaque, about 1.5× thicker and glows more; the other lanes
  drop to about 60 % of their alpha. It comes in over 120 ms (`HOVER_EMPHASIS_MS`; cut under reduced
  motion, the last motion preference sent with a selection) and clears when the pointer leaves the
  lanes. Only a uniform changes (`View3d::hover`, the view's `hover`): no upload. Its label is drawn
  again at full contrast (`text`, untinted).
- **The keyboard steps the lanes too** (#535, T27-014). While the keyboard crosshair reads, ↑ and
  ↓ step its selected row; `ChartFrame` sends that row's series to the frame (`setEmphasis`), and
  the worker emphasises its lane exactly as the pointer hover does (`Frames::set_emphasis`: the
  pointer's own lane wins, else the host's key), with the lane's crosshair marker and its label. It
  clears when the crosshair ends.
- **The lanes are squeezed together.** The waterfall's lane step is 28 % of the earlier one
  (`WATERFALL_SQUEEZE` in `oblique_rise` and `oblique_rise_y`), so a lane's peaks overlap the lanes
  behind it and the lanes stand taller; the perspective floor is a third as deep (`FLOOR_SQUEEZE`:
  the world box scaled in depth in the pose matrix, mirrored in `view3dMath.ts`). Both ease back to
  the earlier spacing between 9 and 200 lanes (`squeeze`), so a fleet never collapses into a wall.
  The 2D end of the morph is unchanged.

## The 3D tooltip

Owner decision 2026-11-30: in 3D the hover tooltip sits beside the pointer, not outside the plot
(`readout.ts` `placeNear`): 14 px down and right, flipped left or above near the modal's edges,
clamped inside the modal, never over the pointer's point, following it with the readout's short
translate ease (none under reduced motion), in the same glass style. It lists the hovered lane
first, emphasised (its colour, name and value), the time, then the five lanes nearest it in value at
that time, highest first, and "+N more" (`chartText.ts` `nearestLanes`). The keyboard crosshair
shows it at its marker, its selected row first. 2D keeps its placement outside the plot (#382).

## Lane labels

Owner decision 2026-11-30 (`dash-scene` `lane_labels.rs`): each lane's name sits at its
right-hand end on the floor, a gap of 6 px past the plot: along the
waterfall's diagonal depth edge, at the back end of each lane on the perspective floor. They are
mono `font.size.xs` text in `text-muted` tinted to `scene-label` that fades in with the scene
(none at the morph's 2D end or a front pose). The workspace's **Labels** option (beside the look
toggle; remembered for the session, a view preference only) lays them:

- **Along lanes** (the default; `TextAnchor::Lane`): in each lane's plane along the lane, upright at
  its right-hand end in the waterfall, flat on the floor at its back end in the perspective view
  (laid out `FLOOR_TEXT_STRETCH` 2.5× deep so the slant does not crush it). Each label is scaled in
  its plane so its em reads at its size (at most `LANE_TEXT_MAX_SCALE` 3×). Each of its axes turns
  so it reads left to right and upright from any camera (seen from behind or below its plane). A
  label never turns to face the camera and never leaves its lane (owner decision 2026-12-01). Where
  it would leave the canvas it **slides along its own lane** toward the lane's start, to the place
  nearest the lane's end where it shows whole (`lane_labels::lane_slot`; the text pass runs the same
  search per vertex: `LANE_SLIDE_STEPS` 32 places from the end to the start of the lane, then
  `LANE_SLIDE_BISECT` 10 bisection steps, keeping `LANE_LABEL_EDGE` 2 px from the canvas's edges).
  Where no place shows it whole it sits where most of it shows and the canvas clips it. It is
  hidden where no place on its lane shows any of it, or where its plane cannot be read there:
  its em at or below `LANE_TEXT_MIN_PX` − `LANE_EM_FADE_PX` (6 px) at 3×, its run at or below
  `LANE_RUN_MIN` (0.25 px per CSS px), or edge-on or mirrored (`LANE_EDGE_ON_SIN`: the sine of the
  angle between its axes on screen at or below 0.15). Near those limits it fades instead of popping
  (`LaneSlot::alpha`, the text pass's `legible`): a smoothstep up to full opacity at 7 px, a run of
  `LANE_RUN_FULL` 0.4 and a sine of `LANE_EDGE_ON_FULL` 0.3, multiplied into the label's scene fade.
  The slide looks for a place where the label shows whole at full opacity first; only when its lane
  has none does it take the whole place where it is most legible, faded.
  A hidden lane is still named by the hover tooltip. Labels keep 4 px apart, so close lanes thin
  more. The front lane, the selected lane and the hovered lane are always labelled (the front lane
  without any emphasis); the front lane's label shows wherever a place on its lane shows it, by
  sliding. The hovered lane's full-contrast label carries its width too, so it slides with the
  label under it. `golden:3d-lane-labels` `floor-along-near` sees the floor close, its labels slid
  back along their lanes; `lane_label_sweep.rs` checks every drawn label stays in its lane's plane,
  on its lane, unmirrored and never facing the camera over 48 perspective cameras and the
  waterfall.
- **Facing you** (`TextAnchor::Billboard`): billboards facing the camera, as before.

The line spec carries the option (`laneLabels: 'facing'`; absent is along).

- **Fitting** (`lane_labels::place`; owner bug 2026-12-03): placed for the camera's end pose at a
  build, then placed again by the frame whenever the pose, the CSS size or the hovered lane changes
  (`Frames::build` → `relabel_3d` → `lane_labels::relabel`; only the cached layer's lane-label runs,
  `swap_runs`, and the pick's labels change, no layer build). Placement is greedy: the selected
  lane and every lane whose series crosses a threshold (`thresholdDirection` respected) first,
  always labelled; then the hovered lane; then the lanes labelled last time; then the rest; each
  group front to back. A lane is kept when its label shows whole on the canvas somewhere along its
  lane (`label_quad`) and its quad as drawn clashes with no label kept before it
  (`quads_clash`: a separating-axis test on the projected chip quads with a `LANE_GAP_CSS` 4 px
  gap, after a cheap padded-box test). So each region thins only as much as it needs: near lanes
  keep their labels however crowded the far ones are, and slanted labels whose boxes overlap but
  whose text does not are both kept. Two labels both shown last time clash only when they touch
  (gap 0) and come before new ones, so a slow orbit changes a label only where it must
  (`lane_label_place.rs` counts the changes per degree). "+N more" counts the lanes left without a
  label on screen and sits in the first free slot past the deepest label, at the end of the depth
  edge (up to `MORE_REACH` 8 lanes past the deepest lane at least), else in a gap at most
  `MORE_BELOW` 64 lanes below it, else in the deepest thinned label's place. The names are cut and
  measured once per build (`lane_texts`, `Pick3d::texts`); a placement for 2 000 lanes takes a few
  milliseconds natively, and well under one for a board's usual lane counts. The text pass clamps a lane-plane label's clip depth into the
  view volume (it has no depth test), so the labels of the back lanes and the hint, which reach past
  the box's back and so past the far plane, are drawn rather than clipped (owner bug 2026-12-03).
  `golden:3d-lane-labels` `waterfall-along-fleet` and `floor-along-fleet` hold 300 lanes. The hovered lane's label is also drawn over the others at full
  contrast while it is hovered. Labels are right-aligned just inside each lane's end, so they never leave the
  canvas.
- **Names** (`vis/laneNames.ts`): the 2D legend's display name — the panel's legend format, or a
  query's own legend name (#204). Without one, the shortest set of label values that tells the
  lanes apart: labels equal on every lane are dropped, the fewest labels that keep the names unique
  are kept (the most varied first), and their values lose the port, a host name's domain and the
  prefix and suffix every lane shares (each step only while the lanes stay apart) (a shared token stays when only a number would follow it), joined with " · ":
  `{instance="dev-pulsusdb-01", series="select"}` reads `pulsusdb-01 · select`. A lone lane, or
  lanes no labels tell apart, keep their label sets. The workspace's frame sends them in the line
  spec's `laneNames` (series key → name); a series without one is named by its label set. The
  hover tooltip still shows the full name.
- **Long names** are cut in the middle with an ellipsis to twice `size.crumb-max` (320 px).
- **Pick**: a label is its lane's pick target (`pick_label`, before the lines): hovering it shows
  the lane's tooltip row (its full name), clicking selects the lane.
- **Screen readers**: in 3D the chart's accessible name ends with "Lanes: …" by the same names
  (the first 50, then how many more; `lanesText`).

## Comparison layers

A line with exactly one series, in 3D, also shows the same query at −1 day and −7 days on lanes
behind it, its samples shifted forward so they line up in time (VIZ-147). The host runs them
(`vis/useComparisonLayers.ts`) under the panel's or Explore's own tenant and scopes, only while the
frame is in 3D; leaving 3D or adding a series cancels them. They
come in `FrameData.comparison`, each layer `loading`, `ready` or `failed`.

**The same level of detail (#819).** PulsusDB picks the level from a request's length, so a layer is
asked for as the data on screen was. Data from the [range store](range-store.md#one-length-per-step-811)
has its layers from there too (`layerSeries`, `src/boards/comparisonRun.ts`), in requests of the same
length. What the panel holds, such as the window before it, isn't asked for again, nor is a layer on a
refresh. Each layer sends one request at a time. When the data on screen is a single request of the
window (a top-k, `@ start()`, a query that the store refused), so is each layer, until a refresh brings
the data from the store again.

A layer that PulsusDB refuses, or that is too large for the store ("too much data"), fails with its
notice; the chart isn't asked for again, stays in the store and keeps its prefetch (`RangeView.layer`).
For `REFUSED_MS` (5 min) after a refusal for its cost, a layer that would need a request fails with that
reason and sends none. A layer refused with
429 is tried again only while the panel is on screen.

| State | Shown |
|---|---|
| loading | the ribbon, and "Loading comparison layers (−1d, −7d)…" |
| one failed | the other lanes, and "Comparison −7d failed: <reason>" |
| both failed | the ribbon, and "Comparison layers failed: <reason>" |

The comparison lanes are hidden at the front pose, where they would hide the series.

## Colour by in 3D

A line's colour source ([T30](../../designs/technical/T30-colour-by.md), the client's
[colour by](charts.md#colour-by)) has a 3D side, `colourBy.d3`. Owner decision 2026-12-01: `auto`
is **Series + thresholds** (`seriesThresholds`) when the panel has a threshold step, else `series`:
below the first threshold each line keeps its series colour, the legend's, and above a threshold it
takes that threshold's state colour, cut exactly at the threshold value. Its 2D picture keeps the
series colours.

| Look | `seriesThresholds` | `value` | `thresholds` | `series` |
|---|---|---|---|---|
| waterfall | the series colour in the base band, the bands above it, on every lane | the ramp on every lane, with the look's widths and alphas; the −1d comparison lane dashed [6, 3] | the bands on every lane (the base in `ok`), the same | the series colours |
| perspective | the same, with the depth fade | the ramp with the look's depth fade | the bands with the depth fade | the series colours |
| ribbons | per fragment | the ramp per fragment | the bands per fragment | the series colour |

`seriesThresholds` is the engine's `ColourMode::SeriesBands`: the bands of `thresholds` plus the
base band's index (`ColourMorph::base_band`, the uniform's `band_n.y`), where `source_rgb` keeps the
series colour. Its colour bar shows the base band neutral, without a glyph, and a tooltip row in the
base band keeps its series swatch (`colourScale.ts` `seriesBase`).

**How it is drawn.** In 3D and over the morph the build puts a `ColourMorph` on the primary
axis's Line item (`dash-scene` `colour_morph_of`). It holds both views' sources and the
value-space rows: the bands' cuts and the ramp's rows in CSS px, before `view_proj`. The vertex
stage passes the value rows at the capsule's kept ends (`yv`) and the series colour before the
look (`raw`). The fragment reads its value row at its capsule parameter and takes each view's
colour there (`source_rgb`). A ribbon's fragments read their own row. Planes, slabs and events keep
their colours.

**The morph endpoint rule** (T30-004). At p = 0 the colour is exactly the 2D view's; at p = 1 the
3D view's; in between `morph_rgb` mixes the two in linear RGB by p. Equal ends do not crossfade,
and reduced motion cuts the morph and so the colour. The colour bar follows the same rule: a bar
shown at one end only fades with the same weight (its opacity), and equal bars stay. With `series`
at both ends the item carries no `ColourMorph`, and the look's own colouring is unchanged.

**The workspace's Colour control.** The workspace toolbar has a Colour control beside the Look
toggle: Series + thresholds (offered with a threshold step, and then the default), Series, Value or
Thresholds, with no Auto. It starts at the panel's resolved 3D source, or
at the panel's last choice this session. It is session view state, never saved. A choice sets the
workspace frame's `colourBy.d3` by a new spec. That is a uniform change only: no data, no new frame
and no instance upload (`e2e:colour-by`, the probe's `counters`). The workspace shows the 3D
source's colour bar.

## Scenes of boxes

Boxes and ribbons that stand up
([ADR-0100](../../designs/adr/0100-boxes-that-stand-up.md)): the kind of the seam that has a 3D
form only, for a map of calls and a landscape of requests. The caller draws its own 2D picture; the
engine starts in exactly that picture and turns it into a scene. It isn't a `VisSpec`: a chart's kinds
have a Canvas 2D form, this one has none.

| Where | What |
|---|---|
| `engine/boxes.ts` | the seam: `BoxesSpec`, `BoxFrame`, the limits, `boxesRefused` |
| `charts/BoxScene.tsx` | the component: the 2D picture (`flat`), the *2D / 3D* switch, `T`, the names |
| `charts/boxRun.ts`, `boxCamera.ts`, `boxLabels.ts` | the turn and the hand; the camera's arithmetic; which names are shown |
| `dash-scene` `boxes.rs` | limits, the fit, the camera between plan and standing, picking, the names' places |
| `dash-marks` `boxes/` | `BoxRenderer` and `boxes.wgsl` |
| `dash-core` `boxes.rs` | the scenes of the worker's frames and what they tell |

**The content.** A box is x, z, w, d, y, h in plan units: x to the right, z down the page, y up, `h` its
height. A ribbon is a cubic of four points between two boxes, `ribbonPx` wide on screen at any distance;
with a speed its dashes run, without one it is a plain line (an axis, a frame). `spec.span` says what the
canvas's edges are in the plan. Every place may be another one standing (`stand`, `ribbonStand`,
`label.stand`): a map's columns become floors, a landscape turns its long requests to the front. The
engine mixes the two, so a turn sends nothing but one number. A box with the id `NO_BOX` is furniture: it
is never picked. `bright` boxes don't fade with distance. `heightOf` says what height means and stands
beside the switch.

| At most | |
|---|---|
| 10,000 boxes, 2,000 ribbons, 500 names, 16 floors | more is refused by `boxesRefused`: 3D is off and says why |

Refused in the same way: arrays of different lengths, a place that is no number, a size below 0 and a span
of no width or height (an empty map: "There is nothing to show in 3D"). A scene that stands goes back to its
2D picture at once, and stands up again with the next content that is right. The engine checks the same once
more, but only logs it, so what it refuses must be refused at the seam too.

What the caller sees to:
- A scene is some tens of units wide. A floor is 0.05 units thick and lies just under its height, and a
  ribbon lies 0.02 units over what it ends on, whatever the scene's size.
- Standing, no two boxes overlap with their tops at one height. They would flicker into each other, and a
  press might take the one that isn't seen. In the plan they may: the later one is on top.

**The two poses.** In the `plan` the camera looks straight down, all heights are 0 and each axis fills the
canvas by itself, so every edge is where the 2D picture has it, within a pixel; corners are as round as
`spec.corner`, a later box lies on an earlier one, and `ribbonsUnder` says whether ribbons lie under the
boxes. `stand` is a perspective scene (34°), fitted to the canvas for the scene's `home`. The turn takes
480 ms on `motion.easing-smooth`; under reduced motion it is a cut. The 2D picture goes only when the
engine's first picture is on the canvas, and comes back before that one goes. From then on the canvas is
hidden whatever the engine still draws. It stays 15 s for the next turn, then its memory is given back; the
engine stays. Dashes come in with the turn: the plan has whole lines, as the 2D picture has.

| Input, standing | Does |
|---|---|
| drag; arrows, when the scene itself has the focus | turns |
| Shift, right or middle drag; Shift + arrows | moves |
| wheel, two fingers, `+` and `-` | nearer or further, the point under the pointer stays |
| double-click, `Home` | back to where it stood up |
| pointer, press | `onHover`, `onSelect` with the box's id (null: none); a hand that goes 4 px from where it came down drags and is no press |
| `T`, the switch | `onPose`: the page keeps the pose |

Other keys are left to the page, as is the table that says the same in words (`describedBy`). A turn lets go
of the hand. If something in the 2D picture had the focus when it is covered, the scene gets it, so `T` turns
back.

**Light and depth.** The top has the box's colour with a bright rim, the sides are darker by where the
light comes from, and boxes fade into `surface-1` with distance. The one under the pointer, else
`spec.selected`, has an outline. `spec.focus` names the ids that keep their colour; the others step back,
and so does a ribbon with an end among them. A scene is drawn with four
samples a pixel, boxes first, then the ribbons (tested against the boxes, never written to the depth), then
the see-through floors. A ribbon that lies on level ground is
moved towards the eye by as much as the ground rises under its width, so it neither sinks in nor
flickers.

**Names** are DOM over the canvas (`aria-hidden`, as the table has them), placed from the points that the
engine projects with each picture (`places`, sent only when one moved by a tenth of a pixel). `keep` ones
are always shown, on a chip over their box, one above the other where two would cover each other; the others hide when they would touch one before them, or when
another box is in front.

**Picking** is a ray through all boxes on the CPU (`BoxCamera::hit`): what it finds is what is drawn at
that point, a box from below too; one that the eye is in isn't drawn and isn't found. A press is on the
picture on screen.

**Messages.** `boxes` carries the places as JSON (`boxWire`: no words) and the arrays, or null when only
the spec changed. Pose, pointer, press and size are the ring's View, Overlay, Select and Resize records.
In a View record of a scene, distance counts in the distance at which all fits, and the target from the
scene's middle in the same measure. Back come `box` (under the pointer, or pressed) and `places`, and
`drawn` as for a chart.

**When it draws.** With each record, message or size, and on every frame only while dashes run:
`spec.moving`, a ribbon with a speed, in sight, and motion not reduced. At rest nothing is drawn. Geometry
is uploaded once per content; a focus uploads four bytes a box and ribbon.

**Without the engine** `ChartEngine.boxes()` gives the reason instead of an engine: the switch is off with
"3D needs the GPU engine", `data-engine-reason` has the category, and the 2D picture stays. If the engine
begins again, or WebGL2 takes over from WebGPU, the 2D picture is there until the scene stands on a new canvas
as it stood; if it fails for good, the 2D picture comes back. The engine is asked for anew with each canvas.
Whenever a canvas goes, `onHover` is told null.

`/dev/gallery?set=boxes` shows the made-up scenes of `dev/boxScenes.ts`: a map of calls and a landscape;
`&scene=map` or `landscape` shows one (`most`, 10,000 boxes and 2,000 ribbons, is there for the bench only), `&pose=stand` starts it
standing, `&still=1` holds the dashes.

Tests: `golden:boxes` (`golden_boxes.rs`: both scenes in the plan, half way, standing and orbited, dark and
light, T1 = T2; the plan to the pixel; picked is what is seen; what hides what; no upload on a view), the
same against the browser and `e2e:boxes` (`boxes.spec.ts`), `boxes.rs` of `dash-scene` and `dash-core`,
`BoxScene.test.tsx` and its neighbours, and `bench:boxes-1e4` (`make engine-bench`, report only).

Measured on software rasterisers (no graphics card at hand): the map of 26 boxes and 37 ribbons runs at 60
pictures a second, at rest with its dashes and while it is turned by hand; 10,000 boxes and 2,000 ribbons
at about five, of which the engine's own work is under 1 ms a picture at rest and 2 to 4 ms while it turns.
The rest is the rasteriser's.

## The dev gallery

`/dev/gallery?set=3d` shows the 3D set: `line-multi`, `line-single` (with `&compare=ok`,
`7d-slow-fail` or `fail` to simulate the comparison runs), `line-2000`, `line-regions`,
`line-threshold-areas`, `line-colour-auto` (series colours in 2D, Series + thresholds in 3D), `line-ranged-events`,
`line-two-axes`, `axes-3l1r`, `line-labels`, `text-fallback` and a kind swap (line ↔ geomap).
`&styles=1` shows the line style's pages instead (#410): `line-smooth`, `line-step`, `line-dash`,
`line-fill-gradient`, `line-stacked`, `line-points`, `line-line-points`, `line-bars` and
`line-bars-stacked`; add `&workspace=1` to open them in the 3D workspace.

## Tests

`unit:scene-3d`, `unit:lane-labels-3d`, `unit:lane-label-orientation`, `unit:lane-names-3d`, `unit:tooltip-near-3d`, `unit:waterfall-fixed-camera`, `golden:3d-lane-labels`, `unit:oblique-pose`, `unit:floor-pose`, `unit:workspace-3d`, `unit:camera-morph-ends`, `unit:camera-morph-path`, `unit:view-controller`, `unit:instance-depth`,
`unit:lanes-2000`, `unit:comparison-layers`, `golden:3d-forms`, `golden:3d-occlusion` (with the
fill check: a lane's fill hides the lane behind it, never its own stroke), `unit:lane-forms`
(`lane_forms.rs`: each lane's curve is the 2D marks' shapes; each lane's fill is its 2D band),
`unit:lane-marks` (`lane_marks.rs`: the 3D bars and points are the 2D shapes in their lanes after a
strokeless lane, a selection's dimming, a stable id, the comparison layers' marks, the group total
of a normal and a percent stack, the pick on a box or a sprite reading its sample),
`golden:3d-style-forms` (smooth, step, dash, gradient fill, stack, points, line and points, bars
and stacked bars pages with the panels' `area` flag: the front pose equals the 2D picture, the
waterfall and perspective looks against their goldens, T1 = T2), `golden_style3d.rs` (a dash's
open gaps at width 10 and its period on screen in every look, the fills' nearest-first order from
behind and while the front moves, 2 000 filled lanes under a tiny buffer limit, no fill upload on
a view change, a negative stack's occlusion, a `hue` fill under Series + thresholds),
`golden_marks3d.rs` (no marks upload on a view or morph frame, 2 000 lanes of bars and points
under a tiny buffer limit, a front box over the one behind it and the reverse from behind, the 2D
order at the front pose, a sprite's size on screen on the near and far lanes),
`e2e:morph-3d` (with `-single`, `-overlays`, `-2000`), `unit:colour-by-3d`, `golden:engine-colour-by`
(the 3D pages `3d-colour-value-waterfall`, `3d-colour-thresholds-perspective` and
`3d-colour-series-thresholds-perspective`, each front pose equal to its 2D page where both views take
the same source), `golden:series-thresholds-3d` (`series_thresholds.rs`: a base-band line in its
series colour, a line above the threshold in the state colour, T1 and T2), `e2e:colour-by` (the workspace switch) and `bench:morph-3d`
([T05 §7.1](../../designs/technical/T05-testing-and-performance.md#71-gate-catalogue)).

## Designs

[ADR-0044](../../designs/adr/0044-chart-3d-view-and-engine-rebind.md);
[ADR-0100](../../designs/adr/0100-boxes-that-stand-up.md);
[T27](../../designs/technical/T27-time-series-style-axes-and-overlays.md) T27-011, T27-012, §4.3;
[T02](../../designs/technical/T02-vis-engine.md) §4.2 (depth), §4.6 (cameras);
[05](../../designs/product/05-visualisation-catalogue.md) VIZ-031, VIZ-085, VIZ-086, VIZ-147, VIZ-150;
[T30](../../designs/technical/T30-colour-by.md) T30-001, T30-004, §4.3 and
[ADR-0056](../../designs/adr/0056-line-colour-source-and-ramp-texture.md);
[08](../../designs/product/08-visual-language.md) VL-016.
