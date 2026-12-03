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
//   lanes behind its own lane (its stroke stays in front: no z-fighting), tested < and written:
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
  // CSS px below the series' line: the occlusion comes in past the line's stroke and halo.
  @location(3) below: f32,
};

fn fill_hidden() -> FOut {
  var o: FOut;
  o.pos = vec4<f32>(-2.0, -2.0, 0.0, 1.0);
  o.colour = vec4<f32>(0.0);
  o.cy = 0.0;
  o.occ = 0.0;
  o.below = 0.0;
  return o;
}

fn fill_vertex(p: vec2<f32>, lane: u32, c: vec4<f32>, below: f32, push: f32, weight: f32, occ: f32) -> FOut {
  let z = view.lane_z0 + (lane_pos(lane) + push) * view.lane_dz;
  let clip = view.view_proj * vec4<f32>(p.x, p.y, z, 1.0);
  if (clip.w <= 1e-6 || weight <= 0.0) {
    return fill_hidden();
  }
  // The lane's style (its alpha only: the fill keeps its own colours) and the hover, which dims
  // the other lanes' fills with their lines.
  let styled = lane_colour(lane, vec4<f32>(c.rgb, 1.0));
  let h = hover_of(lane);
  let fade = item_alpha(lane);
  var o: FOut;
  o.pos = clip;
  o.colour = vec4<f32>(c.rgb, c.a * styled.a * fade * (1.0 - 0.4 * h.y) * weight);
  o.cy = p.y;
  o.occ = occ * fade * weight;
  o.below = min(below, 1e6);
  return o;
}

@vertex
fn vs_under(@location(0) p: vec2<f32>, @location(1) lane: u32, @location(2) c: vec4<f32>, @location(3) below: f32) -> FOut {
  let s = clamp(view.scene.x, 0.0, 1.0);
  return fill_vertex(p, lane, c, below, 0.0, 1.0 - s, 0.0);
}

@vertex
fn vs_over(@location(0) p: vec2<f32>, @location(1) lane: u32, @location(2) c: vec4<f32>, @location(3) below: f32) -> FOut {
  let s = clamp(view.scene.x, 0.0, 1.0);
  let q = clamp(view.style.x, 0.0, 1.0);
  return fill_vertex(p, lane, c, below, FILL_PUSH, s, FILL_OCCLUDE * q);
}

/// How far below its line, CSS px, the fill hides what lies behind it fully: past the line's
/// stroke (at its widest, hovered) and its halo, so the line keeps its edge and its glow.
fn occlusion_margin() -> f32 {
  let halo = max(view.scene.w, 0.0) / max(view.dpr, 1e-3);
  return 0.75 * view.width_css + halo + 1.0;
}

@fragment
fn fs(i: FOut) -> @location(0) vec4<f32> {
  var rgb = i.colour.rgb;
  if (view.cbm.z == 1u) {
    // T30-004: the fill in the lanes' colour source at its value row.
    rgb = morph_rgb(rgb, rgb, i.cy);
  }
  let a = i.colour.a;
  let occ = i.occ * smoothstep(0.0, occlusion_margin(), i.below);
  if (occ <= 0.0) {
    return vec4<f32>(rgb, a);
  }
  // The fill over the scene under the lanes: what lies behind it shows through only (1 − occ).
  let bg = scene_bg(i.pos.xy);
  let out_a = a + occ * (1.0 - a);
  let out_rgb = (rgb * a + bg * occ * (1.0 - a)) / max(out_a, 1e-6);
  return vec4<f32>(out_rgb, out_a);
}
