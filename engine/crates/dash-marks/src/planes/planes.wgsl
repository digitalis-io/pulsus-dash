// M2 world planes (#69 Part 1, plan §4.6; T27 §4.3): the threshold nets' rules (owner decision
// 2026-12-01: an outline and a faint dashed grid, no fill), time-region and ranged-event slabs,
// event planes. One quad per instance: a face `origin + a·u + b·v`, or a rule, the segment
// `origin`..`origin + u` widened on screen to `ev.w` CSS px, in (CSS x, CSS y, lanes) through the
// view's `view_proj`; translucent, depth-tested against the strokes, never written. Faces are lit
// per VL-023: luminance only, by the face's facing (tops lightest, sides darker); rules are not.

struct U {
  view_proj: mat4x4<f32>,
  lane_dz: f32,
  plane_fade: f32,
  lit: f32,
  // How much of the 3D scene applies; the axis ticks take `tint` by it (owner decision 2026-11-30).
  scene: f32,
  tint: vec4<f32>,
  // The target's size (device px), the device pixel ratio and the rules' dash period (CSS px).
  px: vec4<f32>,
};

@group(0) @binding(0) var<uniform> u: U;

struct Out {
  @builtin(position) pos: vec4<f32>,
  @location(0) colour: vec4<f32>,
  // A rule's: x its dash coordinate in periods (< 0: solid), y the fragment's offset from its
  // centre line and z its half width, device px.
  @location(1) rule: vec3<f32>,
};

fn clip_of(p: vec3<f32>) -> vec4<f32> {
  return u.view_proj * vec4<f32>(p.x, p.y, p.z * u.lane_dz, 1.0);
}

@vertex
fn vs(
  @builtin(vertex_index) vi: u32,
  @location(0) origin: vec4<f32>,
  @location(1) eu: vec4<f32>,
  @location(2) ev: vec4<f32>,
  @location(3) colour: vec4<f32>,
) -> Out {
  var corner = array<vec2<f32>, 6>(vec2<f32>(0.0, 0.0), vec2<f32>(1.0, 0.0), vec2<f32>(0.0, 1.0), vec2<f32>(0.0, 1.0), vec2<f32>(1.0, 0.0), vec2<f32>(1.0, 1.0));
  let k = corner[vi % 6u];
  var o: Out;
  o.rule = vec3<f32>(-1.0, 0.0, 0.0);
  // eu.w: < 0 a face, else a rule (1 dashed) ev.w CSS px wide.
  let is_rule = eu.w >= 0.0;
  if (is_rule) {
    let a = clip_of(origin.xyz);
    let b = clip_of(origin.xyz + eu.xyz);
    let half = 0.5 * u.px.xy;
    let sa = a.xy / max(a.w, 1e-6) * half;
    let sb = b.xy / max(b.w, 1e-6) * half;
    let d = sb - sa;
    let len = length(d);
    let dir = select(vec2<f32>(1.0, 0.0), d / max(len, 1e-6), len > 1e-6);
    let nrm = vec2<f32>(-dir.y, dir.x);
    // Half the width plus one device px for the anti-aliased edge.
    let hw = 0.5 * ev.w * u.px.z;
    let reach = hw + 1.0;
    let side = k.y * 2.0 - 1.0;
    var c = mix(a, b, k.x);
    let off = nrm * side * reach / half;
    c = vec4<f32>(c.xy + off * c.w, c.zw);
    o.pos = c;
    let dash = select(-1.0, k.x * len / max(u.px.w * u.px.z, 1e-3), eu.w > 0.5);
    o.rule = vec3<f32>(dash, side * reach, hw);
  } else {
    let p = origin.xyz + k.x * eu.xyz + k.y * ev.xyz;
    o.pos = clip_of(p);
  }
  // The face's normal in (x, y, z) with z in lanes: its dominant axis picks the shade.
  let n = abs(cross(vec3<f32>(eu.x, eu.y, eu.z * 40.0), vec3<f32>(ev.x, ev.y, ev.z * 40.0)));
  var shade = 0.88;
  if (n.y >= n.x && n.y >= n.z) {
    shade = 1.0;
  } else if (n.x >= n.z) {
    shade = 0.76;
  }
  // origin.w: 1 for the 3D faces and rules (fading in over p ∈ [0.5, 1]); 0 for the 2D shapes on
  // the front plane, drawn as in 2D (T27-011); 2 for the axis ticks, as 0 but tinted by the scene;
  // 3 for a front shape of the 2D picture only.
  let face = origin.w > 0.5 && origin.w < 1.5;
  if (u.lit < 0.5 || !face || is_rule) {
    shade = 1.0;
  }
  var fade = select(1.0, u.plane_fade, face);
  // The threshold nets' rules and the 2D-only shapes follow the look (owner decision 2026-12-01):
  // at a front pose, where the picture is the 2D one (T27-011), the rules are not drawn and the
  // 2D-only shapes are.
  let look = clamp(u.scene, 0.0, 1.0);
  if (face && is_rule) {
    fade = u.plane_fade * look;
  }
  if (origin.w > 2.5) {
    fade = 1.0 - u.plane_fade * look;
  }
  var rgb = colour.rgb;
  if (origin.w > 1.5 && origin.w < 2.5) {
    rgb = mix(rgb, u.tint.rgb, u.scene);
  }
  o.colour = vec4<f32>(rgb * shade, colour.a * fade);
  return o;
}

@fragment
fn fs(i: Out) -> @location(0) vec4<f32> {
  var a = i.colour.a;
  if (i.rule.z > 0.0) {
    // A rule's coverage across it, and its dashes (40 % of each period drawn).
    a = a * clamp(i.rule.z + 0.5 - abs(i.rule.y), 0.0, 1.0);
    if (i.rule.x >= 0.0 && fract(i.rule.x) >= 0.4) {
      discard;
    }
  }
  if (a <= 0.0) {
    discard;
  }
  return vec4<f32>(i.colour.rgb, a);
}
