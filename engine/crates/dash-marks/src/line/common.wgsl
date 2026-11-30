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
  // The waterfall's front lane (owner direction, #69 Part 1; VIZ-085): x the lane (< 0: none),
  // y the other lanes' contrast (their colour mixed toward the background), z their width scale;
  // both reach their value over the morph.
  front: vec4<f32>,
  // The background the other lanes' colours are mixed toward (the clear colour).
  front_bg: vec4<f32>,
  // The front's move (dash-scene `lane_position`): x the series in front before, y the one in
  // front now, z the progress (1: none runs).
  front_move: vec4<f32>,
  // The lanes the 2D view draws on the right axis (dash-scene `lane_visible_2d`): x the first
  // natural lane, y how many.
  fade_right: vec4<u32>,
  // T27-003: a `scheme` fill's bands. Their bottom rows in device px, top to bottom (all but the
  // last); x of `band_n` the band count (0: none); each band's stroke colour, alpha 0 the series'.
  band_y: array<vec4<f32>, 2>,
  band_n: vec4<u32>,
  band_colours: array<vec4<f32>, 9>,
};

/// The stroke colour of the `scheme` band holding device row `y` (T27-003); alpha 0: the series'.
fn band_colour(y: f32) -> vec4<f32> {
  var k = 0u;
  for (var j = 0u; j + 1u < view.band_n.x; j = j + 1u) {
    if (y > view.band_y[j / 4u][j % 4u]) {
      k = j + 1u;
    }
  }
  return view.band_colours[k];
}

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
fn lit(rgb: vec3<f32>, cue: f32) -> vec3<f32> {
  if (view.depth3d.w < 0.5) {
    return rgb;
  }
  return rgb * mix(1.0, 0.62, clamp(cue, 0.0, 1.0) * view.cue.w);
}

fn to_clip(p: vec2<f32>) -> vec4<f32> {
  return vec4<f32>(p.x / view.device_px.x * 2.0 - 1.0, 1.0 - p.y / view.device_px.y * 2.0, 0.0, 1.0);
}

/// `rgb` of `lane`: a back lane of the waterfall mixed toward the background (opaque, so its
/// overlapping segments do not add up).
fn lane_rgb(lane: u32, rgb: vec3<f32>) -> vec3<f32> {
  if (view.front.x >= 0.0 && f32(lane) != view.front.x) {
    return mix(view.front_bg.rgb, rgb, view.front.y);
  }
  return rgb;
}

/// The width scale of `lane`: the waterfall's back lanes are thinner than its front lane.
fn lane_width(lane: u32) -> f32 {
  if (view.front.x >= 0.0 && f32(lane) != view.front.x) {
    return view.front.z;
  }
  return 1.0;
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

