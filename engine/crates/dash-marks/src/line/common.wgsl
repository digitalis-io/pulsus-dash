// Shared by `line.wgsl` and `area.wgsl` (#282 Part 2b §3.4): the view uniform and the CSS px →
// device px mapping. `pipeline.rs` prepends it to each module. Colour slots: 0–7 series, 8
// `chart-grid`, 9 `chart-axis`; `area_alpha` is the area pass's top alpha (ADR-0036).

struct View {
  view_proj: mat4x4<f32>,
  device_px: vec2<f32>,
  dpr: f32,
  width_css: f32,
  plot: vec4<f32>,
  ku: f32,
  ou: f32,
  lane_z0: f32,
  lane_dz: f32,
  colours: array<vec4<f32>, 10>,
  lane_only: u32,
  guides: u32,
  use_colour: u32,
  area_alpha: f32,
  colour: vec4<f32>,
  // The range morph's reveal: (x, trail) in device px; x = f32 max: none; trail 0: no head.
  reveal: vec2<f32>,
  pad: vec2<f32>,
  // #69 Part 1 (plan §3.3): the 3D draw. x: the alpha of the lanes at or above `fade_from` (the
  // second-half fade), y: the item's alpha, z: the guides' z (the back wall), w: 1 when lit.
  depth3d: vec4<f32>,
  // x: `fade_from`; y: the ribbon mode (0 none, 1 the value-extruded ribbon, 2 the fill ribbon);
  // z: 1 when depth-tested; w: 1 when the item shows only as the view leaves the front (`cue.w`).
  depth3u: vec4<u32>,
  // VL-023's depth cue (k_w, k_z, k_0, strength): 0 at the box's nearest corner, 1 at its farthest.
  cue: vec4<f32>,
  // The lane styling (owner decision 2026-11-30; VIZ-085): x the selected lane (< 0: none), y the
  // perspective view's depth fade at the deepest lane, z the waterfall's back-lane width scale,
  // w the waterfall's selected-lane width scale.
  front: vec4<f32>,
  // The waterfall's back-lane colour (its alpha: their opacity).
  wf_lane: vec4<f32>,
  // The waterfall's comparison lane colour (the warm accent) and selected lane colour (the text).
  wf_compare: vec4<f32>,
  wf_front: vec4<f32>,
  // x how much of the waterfall applies (dash-scene `Camera::waterfall`), y how much of the
  // perspective view (`Camera::floor`), z the comparison lane (< 0: none), w the deepest lane.
  style: vec4<f32>,
  // The front's move (dash-scene `lane_position`): x the series in front before, y the one in
  // front now, z the progress (1: none runs).
  front_move: vec4<f32>,
  // The lanes the 2D view draws on the right axis (dash-scene `lane_visible_2d`): x the first
  // natural lane, y how many.
  fade_right: vec4<u32>,
  // The background: the waterfall's hidden-line fill (ribbon mode 3).
  wf_bg: vec4<f32>,
};

/// Where `lane` is drawn while the front moves (dash-scene `depth::lane_position`).
fn lane_pos(lane: u32) -> f32 {
  let k = clamp(view.front_move.z, 0.0, 1.0);
  if (k >= 1.0) {
    return f32(lane);
  }
  let was = u32(view.front_move.x);
  let now = u32(view.front_move.y);
  var i = lane;
  if (lane == 0u) {
    i = now;
  } else if (lane <= now) {
    i = lane - 1u;
  }
  var o = i;
  if (i == was) {
    o = 0u;
  } else if (i < was) {
    o = i + 1u;
  }
  return mix(f32(o), f32(lane), k);
}

const ALL_LANES: u32 = 0xFFFFFFFFu;

@group(0) @binding(0) var<uniform> view: View;

const U_CLAMP: f32 = 16777216.0;

fn y_of(u: f32) -> f32 {
  return view.plot.y + view.plot.w - (u - view.ou) * view.ku;
}

/// CSS px (and lane z) → device px, through view_proj and the perspective divide.
fn device(x: f32, y: f32, z: f32) -> vec2<f32> {
  let clip = view.view_proj * vec4<f32>(x, y, z, 1.0);
  let ndc = clip.xy / clip.w;
  return vec2<f32>((ndc.x + 1.0) * 0.5 * view.device_px.x, (1.0 - ndc.y) * 0.5 * view.device_px.y);
}

/// The depth of a point after the divide (0 near, 1 far), whether it is in front of the eye, and
/// its depth cue (0 nearest, 1 farthest over the box).
fn depth_of(x: f32, y: f32, z: f32) -> vec3<f32> {
  let clip = view.view_proj * vec4<f32>(x, y, z, 1.0);
  let ndc = clip.z / clip.w;
  let cue = view.cue.x * clip.w + view.cue.y * ndc + view.cue.z;
  return vec3<f32>(clamp(ndc, 0.0, 1.0), select(0.0, 1.0, clip.w > 1e-6), clamp(cue, 0.0, 1.0));
}

/// The natural lane (the plan's order) of `lane` with the series of natural lane `front` in front
/// (dash-scene `depth::natural_lane`).
fn natural_lane(lane: u32, front: u32) -> u32 {
  if (lane == 0u) {
    return front;
  }
  if (lane <= front) {
    return lane - 1u;
  }
  return lane;
}

/// The item's alpha: its own, the second-half fade of the lanes the 2D view does not draw
/// (dash-scene `lane_visible_2d`), and for an angular item (the comparison layers) the view's
/// departure from the front pose.
fn item_alpha(lane: u32) -> f32 {
  var a = view.depth3d.y;
  let n = natural_lane(lane, u32(view.front_move.y));
  let in_2d = n < view.depth3u.x || (n >= view.fade_right.x && n - view.fade_right.x < view.fade_right.y);
  if (!in_2d) {
    a = a * view.depth3d.x;
  }
  if (view.depth3u.w == 1u) {
    a = a * view.cue.w;
  }
  return a;
}

/// VL-023's light on a line: luminance falls with the depth cue (farther lanes recede); hue kept.
/// Styled lanes (the waterfall and the perspective view) are never darkened (owner decision
/// 2026-11-30): their depth reads from opacity instead.
fn lit(rgb: vec3<f32>, cue: f32) -> vec3<f32> {
  if (view.depth3d.w < 0.5 || view.front.x >= 0.0) {
    return rgb;
  }
  return rgb * mix(1.0, 0.62, clamp(cue, 0.0, 1.0) * view.cue.w);
}

fn to_clip(p: vec2<f32>) -> vec4<f32> {
  return vec4<f32>(p.x / view.device_px.x * 2.0 - 1.0, 1.0 - p.y / view.device_px.y * 2.0, 0.0, 1.0);
}

/// How far back `lane` is drawn: 0 at the front, 1 at the deepest lane.
fn lane_depth(lane: u32) -> f32 {
  return clamp(lane_pos(lane) / max(view.style.w, 1.0), 0.0, 1.0);
}

/// `c` (a series colour and alpha) of `lane` styled (owner decision 2026-11-30), crossfading
/// from the series colour over the morph: in the waterfall the selected lane in `wf_front`, the
/// comparison lane in `wf_compare`, the others in `wf_lane` at its opacity; in the perspective
/// view the series colours, the back lanes slightly fainter with depth. Never mixed toward the
/// background: the alpha is real (the core and fringe passes draw each pixel of a lane once).
fn lane_colour(lane: u32, c: vec4<f32>) -> vec4<f32> {
  if (view.front.x < 0.0) {
    return c;
  }
  let q = view.style.x;
  let lf = f32(lane);
  if (lf == view.front.x) {
    return vec4<f32>(mix(c.rgb, view.wf_front.rgb, q), c.a);
  }
  if (lf == view.style.z) {
    return vec4<f32>(mix(c.rgb, view.wf_compare.rgb, q), c.a);
  }
  let fade = 1.0 - view.style.y * view.front.y * lane_depth(lane);
  return vec4<f32>(mix(c.rgb, view.wf_lane.rgb, q), c.a * mix(1.0, view.wf_lane.a, q) * fade);
}

/// The width scale of `lane`: the selected lane full (thicker in the waterfall), the comparison
/// lane full, the others thin in the waterfall and slightly thinner with depth in perspective.
fn lane_width(lane: u32) -> f32 {
  if (view.front.x < 0.0) {
    return 1.0;
  }
  let q = view.style.x;
  let lf = f32(lane);
  if (lf == view.front.x) {
    return 1.0 + q * (view.front.w - 1.0);
  }
  if (lf == view.style.z) {
    return 1.0;
  }
  let persp = 1.0 - view.style.y * (0.3 + 0.1 * lane_depth(lane));
  return (1.0 - q * (1.0 - view.front.z)) * persp;
}

/// `to_clip` at depth `z` (the depth-tested draw).
fn to_clip_z(p: vec2<f32>, z: f32) -> vec4<f32> {
  return vec4<f32>(p.x / view.device_px.x * 2.0 - 1.0, 1.0 - p.y / view.device_px.y * 2.0, z, 1.0);
}

/// The reveal at device x: < 0 right of the sweep (not drawn), else the head's glow 0..1.
fn reveal_glow(x: f32) -> f32 {
  let behind = view.reveal.x - x;
  if (behind < 0.0) {
    return -1.0;
  }
  if (view.reveal.y <= 0.0) {
    return 0.0;
  }
  return clamp(1.0 - behind / view.reveal.y, 0.0, 1.0);
}

fn clipped_u(code: u32) -> f32 {
  return select(U_CLAMP, -U_CLAMP, code == 1u);
}

