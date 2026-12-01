// M2 world planes (#69 Part 1, plan §4.6; T27 §4.3): threshold planes and slabs, time-region and
// ranged-event slabs, event planes. One quad per instance, `origin + a·u + b·v`, in (CSS x, CSS y,
// lanes) through the view's `view_proj`; translucent, depth-tested against the strokes, never
// written. Lit per VL-023: luminance only, by the face's facing (tops lightest, sides darker).

struct U {
  view_proj: mat4x4<f32>,
  lane_dz: f32,
  plane_fade: f32,
  lit: f32,
  // How much of the 3D scene applies; the axis ticks take `tint` by it (owner decision 2026-11-30).
  scene: f32,
  tint: vec4<f32>,
};

@group(0) @binding(0) var<uniform> u: U;

struct Out {
  @builtin(position) pos: vec4<f32>,
  @location(0) colour: vec4<f32>,
};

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
  let p = origin.xyz + k.x * eu.xyz + k.y * ev.xyz;
  var o: Out;
  o.pos = u.view_proj * vec4<f32>(p.x, p.y, p.z * u.lane_dz, 1.0);
  // The face's normal in (x, y, z) with z in lanes: its dominant axis picks the shade.
  let n = abs(cross(vec3<f32>(eu.x, eu.y, eu.z * 40.0), vec3<f32>(ev.x, ev.y, ev.z * 40.0)));
  var shade = 0.88;
  if (n.y >= n.x && n.y >= n.z) {
    shade = 1.0;
  } else if (n.x >= n.z) {
    shade = 0.76;
  }
  // origin.w: 1 for the 3D faces (lit, fading in over p ∈ [0.5, 1]); 0 for the 2D shapes on the
  // front plane, drawn as in 2D (T27-011); 2 for the axis ticks, as 0 but tinted by the scene.
  let face = origin.w > 0.5 && origin.w < 1.5;
  if (u.lit < 0.5 || !face) {
    shade = 1.0;
  }
  let fade = select(1.0, u.plane_fade, face);
  var rgb = colour.rgb;
  if (origin.w > 1.5) {
    rgb = mix(rgb, u.tint.rgb, u.scene);
  }
  o.colour = vec4<f32>(rgb * shade, colour.a * fade);
  return o;
}

@fragment
fn fs(i: Out) -> @location(0) vec4<f32> {
  if (i.colour.a <= 0.0) {
    discard;
  }
  return i.colour;
}
