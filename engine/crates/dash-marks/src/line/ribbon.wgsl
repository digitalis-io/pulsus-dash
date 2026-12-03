// #69 Part 1 (plan §3.3, §4.5; T27 §4.3): the ribbons of a Line item in 3D, drawn from the same
// decimated instances as its strokes (no other buffer). Each segment instance is one world quad:
//
// - mode 1, the value-extruded ribbon of a single series while its comparison layers load or after
//   they failed: the segment swept from its lane back one lane's depth;
// - mode 2, the fill ribbon (`area`): from the segment down to the plot's floor, in the lane's
//   plane, alpha `area_alpha` at the plot's top falling to 0 at the floor (ADR-0036's gradient);
// - mode 3, the waterfall's veil (owner decision 2026-11-30): a band under the line in the
//   background colour, 0.55 at the line fading to 0 over 40 % of the lane's height, from the
//   morph's second half; drawn after the strokes and tested against their depth (never written),
//   so it dims the lanes behind it and never a nearer one.
//
// Lit per VL-023: luminance only, from the quad's facing (the sweep's top faces lighter).
// Depth-tested against the strokes' prepass, never written (translucent).

struct ROut {
  @builtin(position) pos: vec4<f32>,
  @location(0) colour: vec4<f32>,
  // 1: the waterfall's veil, in what lies under the lanes there (`scene_bg`).
  @location(1) @interpolate(flat) veil: u32,
  // T30-004: the fragment's value row (CSS px, before `view_proj`), and the series colour and its
  // light (w).
  @location(2) cy: f32,
  @location(3) @interpolate(flat) tint: vec4<f32>,
};

fn hidden() -> ROut {
  var o: ROut;
  o.pos = vec4<f32>(-2.0, -2.0, 0.0, 1.0);
  o.colour = vec4<f32>(0.0);
  return o;
}

@vertex
fn vs(@builtin(vertex_index) vi: u32, @location(0) col: u32, @location(1) va: f32, @location(2) vb: f32, @location(3) flags: u32) -> ROut {
  let kind = (flags >> 4u) & 3u;
  let slot = flags & 15u;
  let lane = flags >> 16u;
  if (kind != 0u) {
    return hidden();
  }
  let c = col & 0xFFFFu;
  let dx = col >> 16u;
  if (dx == 0u || dx > c) {
    return hidden();
  }
  let x0 = view.plot.x + f32(c - dx) + 0.5;
  let x1 = view.plot.x + f32(c) + 0.5;
  var ya = y_of(va);
  var yb = y_of(vb);
  let ca = (flags >> 8u) & 3u;
  let cb = (flags >> 10u) & 3u;
  var xa = x0;
  var xb = x1;
  if (ca != 0u) {
    ya = y_of(clipped_u(ca));
    xa = x0 + va * (x1 - x0);
  }
  if (cb != 0u) {
    yb = y_of(clipped_u(cb));
    xb = x0 + vb * (x1 - x0);
  }
  let top = view.plot.y;
  let floor = view.plot.y + view.plot.w;
  ya = clamp(ya, top, floor);
  yb = clamp(yb, top, floor);
  let z = view.lane_z0 + lane_pos(lane) * view.lane_dz;
  var corner = array<vec2<f32>, 6>(vec2<f32>(0.0, 0.0), vec2<f32>(1.0, 0.0), vec2<f32>(0.0, 1.0), vec2<f32>(0.0, 1.0), vec2<f32>(1.0, 0.0), vec2<f32>(1.0, 1.0));
  let k = corner[vi % 6u];
  var p: vec3<f32>;
  var a: f32;
  var shade: f32;
  var base = view.colours[min(slot, 10u)];
  var veil = 0u;
  if (view.depth3u.y == 1u) {
    // The sweep: (xa, ya, z) – (xb, yb, z) – back one lane.
    let x = mix(xa, xb, k.x);
    let y = mix(ya, yb, k.x);
    p = vec3<f32>(x, y, z + k.y * view.lane_dz);
    a = 0.55;
    // A rising segment faces up and is lighter; a falling one is a lit side.
    shade = select(0.82, 1.0, yb <= ya);
  } else if (view.depth3u.y == 3u) {
    // The hidden-line fill: only in the waterfall, from the morph's second half.
    let q = clamp(view.style.x * 2.0 - 1.0, 0.0, 1.0);
    if (q <= 0.0) {
      return hidden();
    }
    // A soft veil under the line: the background at 0.55 at the line, fading to none 40 % of the
    // lane's height below it (never past the floor), drawn over what lies behind it only.
    let x = mix(xa, xb, k.x);
    let top = mix(ya, yb, k.x);
    let y = mix(top, min(floor, top + 0.4 * view.plot.w), k.y);
    p = vec3<f32>(x, y, z);
    base = vec4<f32>(view.wf_bg.rgb, 1.0);
    a = 0.55 * q * (1.0 - k.y);
    shade = 1.0;
    veil = 1u;
  } else {
    // The fill: the segment down to the floor, in the lane's plane.
    let x = mix(xa, xb, k.x);
    let y = mix(mix(ya, yb, k.x), floor, k.y);
    p = vec3<f32>(x, y, z);
    a = view.area_alpha * clamp((floor - y) / max(view.plot.w, 1e-30), 0.0, 1.0);
    shade = 0.9;
  }
  let clip = view.view_proj * vec4<f32>(p, 1.0);
  if (clip.w <= 1e-6) {
    return hidden();
  }
  let fade = item_alpha(lane);
  var o: ROut;
  o.pos = clip;
  // Lit as the view leaves the front pose (none there: the 2D picture, T27-011).
  let rgb = base.rgb * mix(1.0, shade, select(0.0, view.cue.w, view.depth3d.w > 0.5));
  o.colour = vec4<f32>(rgb, base.a * a * fade);
  o.veil = veil;
  o.cy = p.y;
  o.tint = vec4<f32>(base.rgb, mix(1.0, shade, select(0.0, view.cue.w, view.depth3d.w > 0.5)));
  return o;
}

@fragment
fn fs(i: ROut) -> @location(0) vec4<f32> {
  if (reveal_glow(i.pos.x) < 0.0) {
    discard;
  }
  if (i.veil == 1u) {
    // The veil is the scene under the lanes at this pixel (owner decision 2026-11-30).
    return vec4<f32>(scene_bg(i.pos.xy), i.colour.a);
  }
  if (view.cbm.z == 1u) {
    // T30-004: the ribbon in its colour source at each fragment's value row.
    return vec4<f32>(morph_rgb(i.tint.rgb, i.tint.rgb, i.cy) * i.tint.w, i.colour.a);
  }
  return i.colour;
}
