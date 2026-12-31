// Boxes that stand up, their floors and the ribbons between them (ADR-0100).
//
// Every place comes twice, in the plan and standing, and is mixed by `u.a.x`; heights grow with it,
// so that at 0 all lies in one plane and the picture is the caller's own.

struct Uniforms {
  view_proj: mat4x4<f32>,
  ground: vec4<f32>,
  ink: vec4<f32>,
  floor: vec4<f32>,
  // x how far it stands (0 to 1), y the corners' radius in the plan (device px), z 1 on the light
  // theme, z else 0, w the time, s.
  a: vec4<f32>,
  // xy the light, zw the fog's near and far.
  b: vec4<f32>,
  // xy the target, device px, z device px per CSS px, w dashes per unit.
  c: vec4<f32>,
  // x the place of the outlined box or -1, y 1 when ribbons lie under the boxes in the plan, z how
  // much nearer level ground gets by a device px down the canvas, per unit of distance, w what turns
  // a distance into depth.
  d: vec4<f32>,
};

@group(0) @binding(0) var<uniform> u: Uniforms;

const BRIGHT: u32 = 1u;
const FLOOR: u32 = 2u;
// How far a box or ribbon that steps back keeps its own colour.
const BOX_BACK: f32 = 0.35;
const RIBBON_BACK: f32 = 0.14;
// A ribbon lies this far over what it ends on.
const LIFT: f32 = 0.02;
const SEGMENTS: u32 = 24u;
// What tells two neighbours of 10,000 apart in a depth of 24 bits.
const ORDER: f32 = 3e-7;

struct BoxOut {
  @builtin(position) pos: vec4<f32>,
  @location(0) @interpolate(flat) colour: vec4<f32>,
  @location(1) @interpolate(flat) normal: vec3<f32>,
  // The place on the box and the box's size, units.
  @location(2) at: vec3<f32>,
  @location(3) @interpolate(flat) size: vec3<f32>,
  // The flags, and whether this one is outlined.
  @location(4) @interpolate(flat) flags: vec2<u32>,
};

@vertex
fn vs_box(
  @builtin(vertex_index) vi: u32,
  @builtin(instance_index) inst: u32,
  @location(0) plan_a: vec3<f32>,
  @location(1) plan_b: vec3<f32>,
  @location(2) stand_a: vec3<f32>,
  @location(3) stand_b: vec3<f32>,
  @location(4) colour: vec4<f32>,
  @location(5) flags: u32,
  @location(6) back: u32,
) -> BoxOut {
  // Top, towards the viewer, away, right, left, underside. Corner bits: x, y, z.
  var faces = array<u32, 24>(
    2u, 6u, 7u, 3u,
    4u, 5u, 7u, 6u,
    1u, 0u, 2u, 3u,
    5u, 1u, 3u, 7u,
    0u, 4u, 6u, 2u,
    0u, 1u, 5u, 4u,
  );
  var normals = array<vec3<f32>, 6>(
    vec3<f32>(0.0, 1.0, 0.0),
    vec3<f32>(0.0, 0.0, 1.0),
    vec3<f32>(0.0, 0.0, -1.0),
    vec3<f32>(1.0, 0.0, 0.0),
    vec3<f32>(-1.0, 0.0, 0.0),
    vec3<f32>(0.0, -1.0, 0.0),
  );
  var tri = array<u32, 6>(0u, 1u, 2u, 0u, 2u, 3u);
  let t = u.a.x;
  let face = vi / 6u;
  let k = faces[face * 4u + tri[vi % 6u]];
  let c = vec3<f32>(f32(k & 1u), f32((k >> 1u) & 1u), f32((k >> 2u) & 1u));
  // (x, z, w) and (d, y, h).
  let a = mix(plan_a, stand_a, t);
  let b = mix(plan_b, stand_b, t);
  let size = vec3<f32>(a.z, b.z * t, b.x);
  let from_ = vec3<f32>(a.x, b.y * t, a.y);
  var o: BoxOut;
  o.pos = u.view_proj * vec4<f32>(from_ + c * size, 1.0);
  // In the plan all lie in one plane, and on the way up some still do: a later one is on top, as it
  // was drawn.
  o.pos.z -= f32(inst) * ORDER * (1.0 - smoothstep(0.7, 1.0, t)) * o.pos.w;
  o.colour = colour;
  if ((flags & FLOOR) != 0u) {
    o.colour = vec4<f32>(u.floor.rgb, u.floor.a * t);
  } else if (back != 0u) {
    o.colour = vec4<f32>(mix(u.ground.rgb, colour.rgb, BOX_BACK), colour.a);
  }
  o.normal = normals[face];
  o.at = c * size;
  o.size = size;
  o.flags = vec2<u32>(flags, select(0u, 1u, f32(inst) == u.d.x));
  return o;
}

@fragment
fn fs_box(i: BoxOut) -> @location(0) vec4<f32> {
  let t = u.a.x;
  let dots = u.c.z;
  let fw = max(fwidth(i.at), vec3<f32>(1e-7));
  // Device px to the nearest edge along each axis of the face, and the face's size.
  let near = max(min(i.at, i.size - i.at), vec3<f32>(0.0)) / fw;
  let px = i.size / fw;
  let up = i.normal.y > 0.5;
  var edge = min(near.x, near.z);
  var small = min(px.x, px.z);
  if (abs(i.normal.x) > 0.5) {
    edge = min(near.y, near.z);
    small = min(px.y, px.z);
  } else if (abs(i.normal.z) > 0.5) {
    edge = min(near.x, near.y);
    small = min(px.x, px.y);
  }
  var alpha = i.colour.a;
  if ((i.flags.x & FLOOR) != 0u) {
    // A floor is a pane with a thin rim.
    let rim = 1.0 - smoothstep(0.5 * dots, 1.5 * dots, edge);
    return vec4<f32>(i.colour.rgb, min(alpha * (1.0 + 0.8 * rim), 1.0));
  }
  // Round corners in the plan, square ones once it stands.
  let r = min(u.a.y, small * 0.3) * clamp(1.0 - t / 0.6, 0.0, 1.0);
  if (up && r > 0.5) {
    let q = max(vec2<f32>(r) - near.xz, vec2<f32>(0.0));
    alpha = alpha * clamp(r + 0.5 - length(q), 0.0, 1.0);
    if (alpha < 0.02) {
      discard;
    }
  }
  let day = u.a.z;
  var lit = 1.0;
  if (!up) {
    let faces_light = dot(i.normal.xz, u.b.xy) > 0.0;
    lit = select(mix(0.62, 0.74, day), mix(0.8, 0.9, day), faces_light);
  }
  var c = i.colour.rgb * mix(1.0, lit, t);
  // A bright rim on the top, a dark one on the sides, none where a box is a few px wide.
  let rim = (1.0 - smoothstep(0.4 * dots, 1.4 * dots, edge)) * t * smoothstep(5.0 * dots, 14.0 * dots, small);
  if (up) {
    c = mix(c, vec3<f32>(1.0), rim * mix(0.35, 0.56, day));
  } else {
    c = mix(c, c * 0.8, rim);
  }
  if (i.flags.y != 0u) {
    let line = 1.0 - smoothstep(1.2 * dots, 2.0 * dots, edge);
    c = mix(c, u.ink.rgb, max(line, 0.1 * (1.0 - day)));
  } else if ((i.flags.x & BRIGHT) == 0u) {
    let away = 1.0 / i.pos.w;
    let f = clamp((away - u.b.z) / max(u.b.w - u.b.z, 1e-6), 0.0, 1.0);
    c = mix(c, u.ground.rgb, f * 0.62 * t);
  }
  return vec4<f32>(c, alpha);
}

struct RibbonOut {
  @builtin(position) pos: vec4<f32>,
  @location(0) @interpolate(flat) colour: vec4<f32>,
  // Across, device px from the middle.
  @location(1) across: f32,
  // Half its width, device px, and its dashes a second.
  @location(2) @interpolate(flat) half_speed: vec2<f32>,
  @location(3) along: f32,
};

fn cubic(p: array<vec3<f32>, 4>, s: f32) -> vec3<f32> {
  let v = 1.0 - s;
  return v * v * v * p[0] + 3.0 * v * v * s * p[1] + 3.0 * v * s * s * p[2] + s * s * s * p[3];
}

@vertex
fn vs_ribbon(
  @builtin(vertex_index) vi: u32,
  @location(0) plan0: vec3<f32>,
  @location(1) plan1: vec3<f32>,
  @location(2) plan2: vec3<f32>,
  @location(3) plan3: vec3<f32>,
  @location(4) stand0: vec3<f32>,
  @location(5) stand1: vec3<f32>,
  @location(6) stand2: vec3<f32>,
  @location(7) stand3: vec3<f32>,
  @location(8) colour: vec4<f32>,
  @location(9) px_speed: vec2<f32>,
  @location(10) back: u32,
) -> RibbonOut {
  let t = u.a.x;
  let tall = vec3<f32>(1.0, t, 1.0);
  let lift = vec3<f32>(0.0, LIFT, 0.0);
  let p = array<vec3<f32>, 4>(
    (mix(plan0, stand0, t) + lift) * tall,
    (mix(plan1, stand1, t) + lift) * tall,
    (mix(plan2, stand2, t) + lift) * tall,
    (mix(plan3, stand3, t) + lift) * tall,
  );
  var ends = array<u32, 6>(0u, 1u, 1u, 0u, 1u, 0u);
  var sides = array<f32, 6>(-1.0, -1.0, 1.0, -1.0, 1.0, 1.0);
  let k = vi / 6u + ends[vi % 6u];
  let side = sides[vi % 6u];
  let step = 1.0 / f32(SEGMENTS);
  let s = f32(k) * step;
  // The length to here, for the dashes.
  var along = 0.0;
  if (px_speed.y != 0.0) {
    var last = p[0];
    for (var i = 1u; i <= k; i++) {
      let q = cubic(p, f32(i) * step);
      along += distance(q, last);
      last = q;
    }
  }
  // Two neighbouring segments share their points and directions, so they meet without a gap.
  let clip = u.view_proj * vec4<f32>(cubic(p, s), 1.0);
  let before = u.view_proj * vec4<f32>(cubic(p, max(s - 0.5 * step, 0.0)), 1.0);
  let after = u.view_proj * vec4<f32>(cubic(p, min(s + 0.5 * step, 1.0)), 1.0);
  // Their difference on screen times both w: no division, so nothing turns round near the eye.
  var dir = (after.xy * before.w - before.xy * after.w) * u.c.xy;
  let len = length(dir);
  dir = select(vec2<f32>(1.0, 0.0), dir / max(len, 1e-20), len > 1e-5 * abs(before.w * after.w));
  let half_px = max(px_speed.x * u.c.z, 1.0) * 0.5;
  let reach = half_px + 1.0;
  let off = vec2<f32>(-dir.y, dir.x) * side * reach;
  // In front of what it lies on once it stands; in the plan where the caller has it.
  let bias = mix(select(4e-3, -3e-4, u.d.y > 0.5), 0.0, t);
  // Its lower half must not sink into level ground, which comes nearer down the canvas.
  let nearer = min(reach * u.d.z * clip.w, 0.5 * clip.w);
  let ahead = u.d.w * nearer / max(clip.w - nearer, 1e-6);
  var o: RibbonOut;
  o.pos = vec4<f32>(clip.xy + off / (u.c.xy * 0.5) * clip.w, clip.z - bias * clip.w - ahead, clip.w);
  o.colour = colour;
  if (back != 0u) {
    o.colour.a = colour.a * RIBBON_BACK;
  }
  o.across = side * reach;
  o.half_speed = vec2<f32>(half_px, px_speed.y);
  o.along = along * u.c.w;
  return o;
}

@fragment
fn fs_ribbon(i: RibbonOut) -> @location(0) vec4<f32> {
  var a = i.colour.a * clamp(i.half_speed.x + 0.5 - abs(i.across), 0.0, 1.0);
  if (i.half_speed.y != 0.0) {
    let f = fract(i.along - u.a.w * i.half_speed.y);
    let dash = smoothstep(0.0, 0.06, f) * (1.0 - smoothstep(0.34, 0.4, f));
    // The plan is the caller's picture, whose lines are whole: the dashes come with the turn.
    a = a * mix(1.0, 0.32 + 0.68 * dash, u.a.x);
  }
  return vec4<f32>(i.colour.rgb, a);
}
