// The styled fill in 3D (#410; T27 §4.3 "fill / gradient", a stack's layers): the 2D fill's
// triangles of each series (CSS px, each vertex's straight-alpha colour, the gradient vertical)
// in its lane's plane, drawn with the Line item of those lanes and under its view (`common.wgsl`
// is prepended): the lane's place while the front moves, its fades (the lanes past the 2D cap,
// the item's alpha), its style (the perspective floor's depth fade, the waterfall's back lanes'
// opacity) and the hover's dimming of the other lanes.
//
// Two passes share the vertices (grouped by lane in the 2D fill's order):
// - `vs_under`, before the lanes' strokes, at (1 − s) of its alpha (s: the scene's strength, 0 at
//   the morph's start and at a front pose): the 2D order, fills under every stroke, so the morph's
//   2D end is the 2D picture (T27-011); tested ≤, never written.
// - `vs_over`, after every Line item, lane by lane front to back, at s of its alpha, `FILL_PUSH`
//   lanes behind its own lane away from the eye (its stroke stays in front from either side: no
//   z-fighting), tested < and written, all fills' runs nearest first by their presented lanes:
//   each pixel takes only its nearest fill (no overdraw however many lanes), over the strokes of
//   the lanes behind it, and in the waterfall (its amount q) laid over the scene at `FILL_OCCLUDE`
//   × q, so each lane hides the lanes behind it (T27 §4.3), softly.

const FILL_PUSH: f32 = 0.04;
const FILL_OCCLUDE: f32 = 0.65;

struct FOut {
  @builtin(position) pos: vec4<f32>,
  @location(0) colour: vec4<f32>,
  // The fragment's value row (CSS px, before `view_proj`): the colour source's (T30-004).
  @location(1) cy: f32,
  // How much of what lies behind the fill it hides (the waterfall's occlusion).
  @location(2) @interpolate(flat) occ: f32,
  // CSS px from the series' line into the band: the occlusion comes in past the line's stroke
  // and halo.
  @location(3) below: f32,
  // The series' own colour (no gradient): a colour source's input at either morph end (T30-004).
  @location(4) @interpolate(flat) series: vec3<f32>,
  // A fading fill's progress (`vs_fading`; 0 otherwise).
  @location(5) @interpolate(flat) k: f32,
};

fn fill_hidden() -> FOut {
  var o: FOut;
  o.pos = vec4<f32>(-2.0, -2.0, 0.0, 1.0);
  o.colour = vec4<f32>(0.0);
  o.cy = 0.0;
  o.occ = 0.0;
  o.below = 0.0;
  o.series = vec3<f32>(0.0);
  o.k = 0.0;
  return o;
}

/// The clip position of `p` in `lane`'s plane, `push` lanes away from the eye (whichever way that
/// is from this view: the lanes may be seen from behind).
fn fill_clip(p: vec2<f32>, lane: u32, push: f32) -> vec4<f32> {
  let z = view.lane_z0 + lane_pos(lane) * view.lane_dz;
  let dz = push * view.lane_dz;
  let c0 = view.view_proj * vec4<f32>(p.x, p.y, z + dz, 1.0);
  let c1 = view.view_proj * vec4<f32>(p.x, p.y, z - dz, 1.0);
  if (c1.w > 1e-6 && (c0.w <= 1e-6 || c1.z / c1.w > c0.z / c0.w)) {
    return c1;
  }
  return c0;
}

fn fill_vertex(p: vec2<f32>, lane: u32, c: vec4<f32>, below: f32, series: vec4<f32>, push: f32, weight: f32, occ: f32) -> FOut {
  let clip = fill_clip(p, lane, push);
  if (clip.w <= 1e-6 || weight <= 0.0) {
    return fill_hidden();
  }
  // The lane's style (its alpha, and the comparison lane's hue in the waterfall) and the hover,
  // which dims the other lanes' fills with their lines; the 2D view's multiplier (a selection's
  // dimming) at the morph's 2D end, lifted to 1 as the scene comes in.
  let styled = lane_colour(lane, vec4<f32>(c.rgb, 1.0));
  let h = hover_of(lane);
  let fade = item_alpha(lane);
  let two_d = mix(series.a, 1.0, clamp(view.scene.x, 0.0, 1.0));
  var o: FOut;
  o.pos = clip;
  o.colour = vec4<f32>(styled.rgb, c.a * styled.a * fade * (1.0 - 0.4 * h.y) * two_d * weight);
  o.cy = p.y;
  o.occ = occ * fade * weight;
  o.below = min(below, 1e6);
  o.series = lane_colour(lane, vec4<f32>(series.rgb, 1.0)).rgb;
  o.k = 0.0;
  return o;
}

@vertex
fn vs_under(@location(0) p: vec2<f32>, @location(1) lane: u32, @location(2) c: vec4<f32>, @location(3) below: f32, @location(4) series: vec4<f32>) -> FOut {
  let s = clamp(view.scene.x, 0.0, 1.0);
  return fill_vertex(p, lane, c, below, series, 0.0, 1.0 - s, 0.0);
}

@vertex
fn vs_over(@location(0) p: vec2<f32>, @location(1) lane: u32, @location(2) c: vec4<f32>, @location(3) below: f32, @location(4) series: vec4<f32>) -> FOut {
  let s = clamp(view.scene.x, 0.0, 1.0);
  let q = clamp(view.style.x, 0.0, 1.0);
  return fill_vertex(p, lane, c, below, series, FILL_PUSH, s, FILL_OCCLUDE * q);
}

/// How far from its line, CSS px, the fill hides what lies behind it fully: past the line's
/// stroke (at its widest, hovered) and its halo, so the line keeps its edge and its glow.
fn occlusion_margin() -> f32 {
  let halo = max(view.scene.w, 0.0) / max(view.dpr, 1e-3);
  return 0.75 * view.width_css + halo + 1.0;
}

/// The fill's colour at value row `y` under the views' colour sources (T30-004): a view on the
/// series colours takes the painted fill (its gradient); a view on a colour source takes the
/// source at the row, its base band the series' own colour (no gradient), as the 2D fill does.
fn fill_rgb(painted: vec3<f32>, series: vec3<f32>, y: f32) -> vec3<f32> {
  if (view.cbm.z != 1u) {
    return painted;
  }
  let c3 = source_rgb(view.cbm.y, select(series, painted, view.cbm.y == 0u), y);
  if (view.cbm.x == view.cbm.y && view.cbm.x != 0u) {
    return c3;
  }
  let c2 = source_rgb(view.cbm.x, select(series, painted, view.cbm.x == 0u), y);
  let p = clamp(view.cbp.x, 0.0, 1.0);
  if (p <= 0.0) {
    return c2;
  }
  if (p >= 1.0) {
    return c3;
  }
  return to_srgb(mix(to_linear(c2), to_linear(c3), p));
}

@fragment
fn fs(i: FOut) -> @location(0) vec4<f32> {
  let rgb = fill_rgb(i.colour.rgb, i.series, i.cy);
  let a = i.colour.a;
  let occ = i.occ * smoothstep(0.0, occlusion_margin(), i.below);
  // A fragment that shows nothing and hides nothing (a lane not faded in yet) writes no depth,
  // so it never keeps a visible fill behind it from drawing.
  if (a <= 1.0 / 512.0 && occ <= 1.0 / 512.0) {
    discard;
  }
  if (occ <= 0.0) {
    return vec4<f32>(rgb, a);
  }
  // The fill over the scene under the lanes: what lies behind it shows through only (1 − occ).
  let bg = scene_bg(i.pos.xy);
  let out_a = a + occ * (1.0 - a);
  let out_rgb = (rgb * a + bg * occ * (1.0 - a)) / max(out_a, 1e-6);
  return vec4<f32>(out_rgb, out_a);
}

/// #410 r3: a fill fading in with its Line item (a comparison layer's crossfade, `item_alpha` its
/// progress k). Settled, it is drawn nearest first and written: the fills behind it are not drawn
/// there. While it fades in it is not written; its settled look at a pixel, the fill over the
/// scene (what the fills behind it leave), is laid over the established picture at k, so the
/// pixel moves linearly from the one to the other and no frame drops a fill behind it.
@vertex
fn vs_fading(@location(0) p: vec2<f32>, @location(1) lane: u32, @location(2) c: vec4<f32>, @location(3) below: f32, @location(4) series: vec4<f32>) -> FOut {
  let s = clamp(view.scene.x, 0.0, 1.0);
  let q = clamp(view.style.x, 0.0, 1.0);
  var o = fill_vertex(p, lane, c, below, series, FILL_PUSH, s, FILL_OCCLUDE * q);
  let fade = item_alpha(lane);
  // The settled fragment's alpha and occlusion (without the fade), and the fade by the scene's
  // strength.
  let un = select(1.0 / max(fade, 1e-6), 0.0, fade <= 0.0);
  o.colour = vec4<f32>(o.colour.rgb, o.colour.a * un);
  o.occ = o.occ * un;
  o.k = fade * s;
  return o;
}

@fragment
fn fs_fading(i: FOut) -> @location(0) vec4<f32> {
  let rgb = fill_rgb(i.colour.rgb, i.series, i.cy);
  let a = i.colour.a;
  let occ = i.occ * smoothstep(0.0, occlusion_margin(), i.below);
  // The settled fragment's own visibility first (#410 r4): one that would show and hide nothing
  // (no fill, no occlusion) lays nothing over the picture while it fades in either.
  if (i.k <= 1.0 / 512.0 || (a <= 1.0 / 512.0 && occ <= 1.0 / 512.0)) {
    discard;
  }
  let settled = rgb * a + scene_bg(i.pos.xy) * (1.0 - a);
  return vec4<f32>(settled, i.k);
}
