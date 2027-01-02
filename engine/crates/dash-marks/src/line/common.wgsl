// Shared by `line.wgsl` and `area.wgsl` (#282 Part 2b §3.4): the view uniform and the CSS px →
// device px mapping. `pipeline.rs` prepends it to each module. Colour slots: 0–7 series, 8
// `chart-grid`, 9 `chart-axis`, 10 `text-muted` (#410: the 3D stack's group total), 11
// `category-other`; `area_alpha` is the area pass's top alpha (ADR-0036).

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
  colours: array<vec4<f32>, 12>,
  lane_only: u32,
  guides: u32,
  use_colour: u32,
  area_alpha: f32,
  colour: vec4<f32>,
  // The range morph's reveal: (x, trail) in device px; x = f32 max: none; trail 0: no head.
  reveal: vec2<f32>,
  // x: the row the area ends at, CSS px (T27-003).
  area_floor: vec2<f32>,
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
  // The waterfall's back lanes' middle and back hues (`wf_lane` the front one).
  wf_mid: vec4<f32>,
  wf_far: vec4<f32>,
  // The scene (owner decision 2026-11-30): x its strength (0: the 2D picture), y the back lanes'
  // halo alpha, z the selected lane's, w the halo's reach past the stroke, device px.
  scene: vec4<f32>,
  // The backdrop: the gradient's top and floor, and the vignette (its alpha: the corners' amount).
  bg_top: vec4<f32>,
  bg_floor: vec4<f32>,
  bg_vignette: vec4<f32>,
  // The value guides' colour in the scene, and the perspective lanes' lift (alpha: its amount).
  scene_grid: vec4<f32>,
  lift: vec4<f32>,
  // T27-003: a `scheme` fill's bands. Their bottom rows in device px, top to bottom (all but the
  // last); x of `band_n` the band count (0: none); each band's stroke colour, alpha 0 the series'.
  band_y: array<vec4<f32>, 2>,
  band_n: vec4<u32>,
  band_colours: array<vec4<f32>, 9>,
  // T30-006: each band's stroke pattern under forced colours (0 solid, 1 watch [8, 4], 2 degraded
  // [4, 4], 3 failing dots), 4 per vec4.
  band_pat: array<vec4<u32>, 3>,
  // T30-005: the value ramp: x 1 when on, y the LUT row's v, z and w the device rows of the
  // domain's low (t = 0) and high (t = 1) values (in 3D their CSS rows).
  ramp: vec4<f32>,
  // T30-004, in 3D and over the morph: x the 2D view's source, y the 3D view's (0 the series or
  // the look's colouring, 1 the ramp, 2 the bands), z 1 when on, w 1 when the comparison lane is
  // dashed; the bands' and the ramp's rows are then CSS px, read at the fragment's value row.
  cbm: vec4<u32>,
  // x: the morph's progress p.
  cbp: vec4<f32>,
  // The hovered lane (x < 0: none) and its emphasis y 0..1 (owner decision 2026-11-30).
  hover: vec4<f32>,
  // #410: the stroke's pattern on screen: x the mode (0 none, 1 a dash, 2 dots), y the dash's on
  // or the dots' period, z the dash's off, CSS px; w the drawn batch's first instance.
  dash: vec4<f32>,
};

/// The hover's emphasis of `lane`: (its own emphasis 0..1, the others' dimming 0..1).
fn hover_of(lane: u32) -> vec2<f32> {
  if (view.hover.x < 0.0) {
    return vec2<f32>(0.0);
  }
  let k = clamp(view.hover.y, 0.0, 1.0);
  return select(vec2<f32>(0.0, k), vec2<f32>(k, 0.0), f32(lane) == view.hover.x);
}

/// `c` of `lane` under the hover (owner decision 2026-11-30): the hovered lane brighter in its own
/// hue and opaque, the others at 60 % of their alpha.
fn emphasised(lane: u32, c: vec4<f32>) -> vec4<f32> {
  let h = hover_of(lane);
  let rgb = mix(c.rgb, vec3<f32>(1.0), 0.3 * h.x);
  return vec4<f32>(rgb, mix(c.a, 1.0, h.x) * (1.0 - 0.4 * h.y));
}

/// The band holding device row `y` (T27-003, T30-003): rows are exact cuts, top to bottom.
fn band_index(y: f32) -> u32 {
  var k = 0u;
  for (var j = 0u; j + 1u < view.band_n.x; j = j + 1u) {
    if (y > view.band_y[j / 4u][j % 4u]) {
      k = j + 1u;
    }
  }
  return k;
}

/// The stroke colour of the band holding device row `y` (T27-003); alpha 0: the series'.
fn band_colour(y: f32) -> vec4<f32> {
  return view.band_colours[band_index(y)];
}

/// Whether the pattern of the band holding device px `p` draws there (T30-006): dashes along x in
/// CSS px, the failing band's dots 1.5 px long every 4 px.
fn band_on(p: vec2<f32>) -> bool {
  let k = band_index(p.y);
  let code = view.band_pat[k / 4u][k % 4u];
  let x = p.x / max(view.dpr, 1e-3);
  if (code == 1u) {
    return fract(x / 12.0) < 8.0 / 12.0;
  }
  if (code == 2u) {
    return fract(x / 8.0) < 0.5;
  }
  if (code == 3u) {
    return fract(x / 4.0) < 0.375;
  }
  return true;
}

@group(0) @binding(1) var ramp_tex: texture_2d<f32>;
@group(0) @binding(2) var ramp_smp: sampler;

/// The value ramp's colour at device row `y` (T30-005): t clamped to [0, 1] between the domain's
/// rows, sampled at the texel centres of the theme's LUT row.
fn ramp_at(y: f32) -> vec3<f32> {
  let t = clamp((view.ramp.z - y) / (view.ramp.z - view.ramp.w), 0.0, 1.0);
  return textureSampleLevel(ramp_tex, ramp_smp, vec2<f32>((t * 255.0 + 0.5) / 256.0, view.ramp.y), 0.0).rgb;
}

/// sRGB to linear and back (T30-004: the morph mixes the two views' colours in linear RGB).
fn to_linear(c: vec3<f32>) -> vec3<f32> {
  return select(pow((c + vec3<f32>(0.055)) / 1.055, vec3<f32>(2.4)), c / 12.92, c <= vec3<f32>(0.04045));
}

fn to_srgb(c: vec3<f32>) -> vec3<f32> {
  let x = max(c, vec3<f32>(0.0));
  return select(1.055 * pow(x, vec3<f32>(1.0 / 2.4)) - vec3<f32>(0.055), x * 12.92, x <= vec3<f32>(0.0031308));
}

/// A view's colour of a fragment at value row `y` (CSS px): `series` (the series colour), the
/// ramp, its band's colour, or (3, owner decision 2026-12-01) the series colour in the base band
/// (`band_n.y` − 1) and its band's colour above it.
fn source_rgb(mode: u32, series: vec3<f32>, y: f32) -> vec3<f32> {
  if (mode == 1u) {
    return ramp_at(y);
  }
  if (mode == 2u || mode == 3u) {
    let k = band_index(y);
    if (mode == 3u && k + 1u == view.band_n.y) {
      return series;
    }
    let b = view.band_colours[k];
    return select(series, b.rgb, b.a > 0.0);
  }
  return series;
}

/// The morph endpoint rule (T30-004): at p = 0 the 2D view's colour, at p = 1 the 3D view's,
/// between them mixed in linear RGB; equal ends do not crossfade.
fn morph_rgb(raw: vec3<f32>, styled: vec3<f32>, y: f32) -> vec3<f32> {
  let c3 = source_rgb(view.cbm.y, styled, y);
  if (view.cbm.x == view.cbm.y && view.cbm.x != 0u) {
    return c3;
  }
  let c2 = source_rgb(view.cbm.x, raw, y);
  let p = clamp(view.cbp.x, 0.0, 1.0);
  if (p <= 0.0) {
    return c2;
  }
  if (p >= 1.0) {
    return c3;
  }
  return to_srgb(mix(to_linear(c2), to_linear(c3), p));
}

/// The waterfall's comparison lane is dashed [6, 3] when every lane takes a colour source (T30-004).
fn compare_gap(p: vec2<f32>, lane: u32) -> bool {
  if (view.cbm.z == 0u || view.cbm.w == 0u || view.style.x <= 0.0 || f32(lane) != view.style.z) {
    return false;
  }
  return fract(p.x / max(view.dpr, 1e-3) / 9.0) >= 6.0 / 9.0;
}

/// `rgb` (a series colour) under the item's colour source at device row `y` (2D): the value
/// ramp, else the band's colour where it has one (T27-003, T30-003), else `rgb`.
fn coloured(rgb: vec3<f32>, y: f32) -> vec3<f32> {
  if (view.ramp.x > 0.5) {
    return ramp_at(y);
  }
  if (view.band_n.x > 1u) {
    let b = band_colour(y);
    if (b.a > 0.0) {
      return b.rgb;
    }
  }
  return rgb;
}

/// The scene's backdrop at device px `p` (owner decision 2026-11-30): a vertical gradient from
/// `bg_top` to `bg_floor` darkened toward the edges by a soft radial vignette.
fn backdrop(p: vec2<f32>) -> vec3<f32> {
  let uv = p / max(view.device_px, vec2<f32>(1.0));
  let c = mix(view.bg_top.rgb, view.bg_floor.rgb, smoothstep(0.0, 1.0, uv.y));
  let q = (uv - vec2<f32>(0.5)) * 2.0;
  let v = smoothstep(0.6, 1.5, length(q)) * view.bg_vignette.a;
  return mix(c, view.bg_vignette.rgb, v);
}

/// What lies under the lanes at `p`: the clear, mixed toward the backdrop by the scene's strength.
fn scene_bg(p: vec2<f32>) -> vec3<f32> {
  return mix(view.wf_bg.rgb, backdrop(p), clamp(view.scene.x, 0.0, 1.0));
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
// #410: a dashed lane's screen phases (`dash.rs`): the path's screen length, CSS px, up to and
// including each capsule, row-major; a 1 × 1 stand-in otherwise.
@group(0) @binding(3) var dash_phase_tex: texture_2d<f32>;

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

/// `c` (a series colour and alpha) of `lane` styled: the series colour, the legend's (owner
/// decision 2026-12-01: no depth palette, no lift), in the waterfall the comparison lane (not a
/// legend series) crossfading to `wf_compare` and the back lanes at `wf_lane`'s opacity; in the
/// perspective view the back lanes slightly fainter with depth. Never mixed toward the background:
/// the alpha is real (the core and fringe passes draw each pixel of a lane once).
fn lane_colour(lane: u32, c: vec4<f32>) -> vec4<f32> {
  if (view.front.x < 0.0) {
    return c;
  }
  let q = view.style.x;
  let lf = f32(lane);
  if (lf == view.front.x) {
    return c;
  }
  if (lf == view.style.z) {
    return vec4<f32>(mix(c.rgb, view.wf_compare.rgb, q), c.a);
  }
  let fade = 1.0 - view.style.y * view.front.y * lane_depth(lane);
  return vec4<f32>(c.rgb, c.a * mix(1.0, view.wf_lane.a, q) * fade);
}

/// The width scale of `lane`: the selected lane full (thicker in the waterfall), the comparison
/// lane full, the others thin in the waterfall and slightly thinner with depth in perspective.
fn lane_width(lane: u32) -> f32 {
  return lane_width_styled(lane) * (1.0 + 0.5 * hover_of(lane).x);
}

fn lane_width_styled(lane: u32) -> f32 {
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

