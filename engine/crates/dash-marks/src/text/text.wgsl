// M8 text (#69 Part 1, plan §4.1, §3.6): one quad per glyph (or box, or chip). In 2D a quad is in
// CSS px; in 3D a label lies on the plane through its anchor while the morph runs and turns into a
// billboard at p = 1 (T27-012); the right axis's ticks stay on the right wall. Glyphs are MSDF:
// the median of the three channels against ½, scaled by the field's range in screen px.

struct U {
  view_proj: mat4x4<f32>,
  device_px: vec2<f32>,
  dpr: f32,
  lane_dz: f32,
  plot_h: f32,
  fade: f32,
  billboards: f32,
  range_tex: f32,
  // How far the view has left the front pose (0 at the front): the right wall's labels turn into it.
  wall: f32,
  // How much of the 3D scene applies: the axis labels take `tint` by it (owner decision 2026-11-30).
  scene: f32,
  // How much of the perspective floor view applies: a lane-plane run lies flat on the floor by it.
  floor: f32,
  // The smallest on-screen em of a lane-plane run, CSS px; below it the run is hidden.
  min_px: f32,
  tint: vec4<f32>,
};

/// `FLOOR_TEXT_STRETCH` (dash-marks desc.rs): a floor run's depth extent against its height.
const FLOOR_STRETCH: f32 = 2.5;
/// `LANE_TEXT_MAX_SCALE`: the most a lane-plane run is scaled so its em reads at its size.
const LANE_MAX_SCALE: f32 = 3.0;

/// The run's size, px (extra.w).
fn extra_size(extra: vec4<f32>) -> f32 {
  return extra.w;
}

/// `LANE_LABEL_PAD` (dash-marks desc.rs): a lane label's chip padding, CSS px.
const LANE_PAD: f32 = 4.0;
/// `LANE_LABEL_EDGE`: the space a lane label keeps from the canvas's edges, CSS px.
const LANE_EDGE: f32 = 2.0;

/// A line's height for `size` (dash-axes `label_height`: the tight line height, ceiled).
fn lane_height(size: f32) -> f32 {
  return ceil(size * 1.25);
}

/// A facing lane label's box: right-aligned at `b`, its baseline on it, its chip's padding.
fn facing_box(b: vec2<f32>, width: f32, size: f32) -> vec4<f32> {
  return vec4<f32>(b.x - width - LANE_PAD, b.y - lane_height(size), b.x + LANE_PAD, b.y + 2.0);
}

/// CSS px of a world point (CSS x, CSS y, world z); w ≤ 0: behind the eye (x = NaN-free, w kept).
fn css_of(p: vec3<f32>) -> vec3<f32> {
  let c = u.view_proj * vec4<f32>(p, 1.0);
  let css = u.device_px / max(u.dpr, 1e-6);
  let w = max(c.w, 1e-6);
  return vec3<f32>((c.x / w + 1.0) * 0.5 * css.x, (1.0 - c.y / w) * 0.5 * css.y, c.w);
}

@group(0) @binding(0) var<uniform> u: U;
@group(0) @binding(1) var pages: texture_2d_array<f32>;
@group(0) @binding(2) var samp: sampler;

struct Out {
  @builtin(position) pos: vec4<f32>,
  @location(0) uv: vec2<f32>,
  @location(1) @interpolate(flat) colour: vec4<f32>,
  // x: layer, y: kind (0 glyph, 1 box outline, 2 rounded rect), z: radius, w: 0.
  @location(2) @interpolate(flat) extra: vec4<f32>,
  // The fragment in the quad, CSS px, and the quad's size.
  @location(3) local: vec2<f32>,
  @location(4) @interpolate(flat) size: vec2<f32>,
};

@vertex
fn vs(
  @builtin(vertex_index) vi: u32,
  @location(0) anchor: vec4<f32>,
  @location(1) quad: vec4<f32>,
  @location(2) uvr: vec4<f32>,
  @location(3) colour: vec4<f32>,
  @location(4) extra: vec4<f32>,
) -> Out {
  var corner = array<vec2<f32>, 6>(vec2<f32>(0.0, 0.0), vec2<f32>(1.0, 0.0), vec2<f32>(0.0, 1.0), vec2<f32>(0.0, 1.0), vec2<f32>(1.0, 0.0), vec2<f32>(1.0, 1.0));
  let k = corner[vi % 6u];
  let off = mix(quad.xy, quad.zw, k);
  let z = anchor.z * u.lane_dz;
  // anchor.w: 0 plane, 1 billboard, 2 wall, 3 the lane's plane (along the lane).
  var mode = anchor.w;
  if (mode < 0.5 && u.billboards > 0.5) {
    mode = 1.0;
  }
  // The right wall's labels are anchored on the wall (their lane's z) and read as the plot plane's
  // do: on the plane while the morph runs, billboards at p = 1.
  if (mode > 1.5 && mode < 2.5) {
    mode = select(0.0, 1.0, u.billboards > 0.5);
  }
  var o: Out;
  var hide = false;
  // extra.z: flags (bits 0-1) and, for a lane label, its run's width in CSS px (from bit 2).
  let packed = u32(extra.z + 0.5);
  let lane_label = (packed & 3u) == 3u;
  let width = f32(packed >> 2u);
  let size = extra_size(extra);
  let css = u.device_px / max(u.dpr, 1e-6);
  // A lane label's box around its anchor on screen (x0, y0, x1, y1): right-aligned, its baseline
  // on the anchor, its chip's padding included; moved inside the canvas below.
  var box = vec4<f32>(0.0);
  var bb = vec2<f32>(0.0);
  if (mode > 2.5) {
    // In the lane's plane, along the lane (owner decision 2026-11-30): x along the lane; the text's
    // down is the plane's down in the waterfall and toward the viewer on the perspective floor.
    let base = vec3<f32>(anchor.x, anchor.y, z);
    let f = clamp(u.floor, 0.0, 1.0);
    let ex = vec3<f32>(1.0, 0.0, 0.0);
    let ey = vec3<f32>(0.0, 1.0 - f, -f * FLOOR_STRETCH / max(u.plot_h, 1e-6));
    let b = css_of(base);
    bb = b.xy;
    let sx0 = (css_of(base + ex) - b).xy;
    let sy0 = (css_of(base + ey) - b).xy;
    // Each axis turned so it reads left to right and upright from any camera: seen from behind
    // or below its plane, one axis flips (never mirrored, never hidden for it).
    let gx = select(1.0, -1.0, sx0.x < 0.0);
    let gy = select(1.0, -1.0, sy0.y < 0.0);
    let sx = sx0 * gx;
    let sy = sy0 * gy;
    // Scaled in its plane so its em reads at its size (at most LANE_TEXT_MAX_SCALE).
    let em = length(sy) * size;
    let s = clamp(size / max(em, 1e-6), 1.0, LANE_MAX_SCALE);
    // Readable in its plane: not mirrored, its baseline within 60° of level and its down within
    // 60° of the screen's down.
    let upright = sx.x * sy.y - sx.y * sy.x > 0.0 && sx.x >= 0.5 * length(sx) && sy.y >= 0.5 * length(sy);
    if (b.z <= 1e-6) {
      hide = true;
      o.pos = vec4<f32>(-2.0, -2.0, 0.0, 1.0);
    } else if (em * s < u.min_px || !upright) {
      // Too small or too skewed in its plane (edge-on): facing the camera instead, never hidden.
      let c = u.view_proj * vec4<f32>(base, 1.0);
      let ndc = c.xy / c.w + vec2<f32>(2.0 * off.x / css.x, -2.0 * off.y / css.y);
      o.pos = vec4<f32>(ndc, 0.0, 1.0);
      box = facing_box(b.xy, width, size);
    } else {
      let h = lane_height(size);
      let pad = LANE_PAD;
      box = vec4<f32>(1e9, 1e9, -1e9, -1e9);
      for (var i = 0u; i < 4u; i++) {
        let ox = select(-width - pad, pad, (i & 1u) == 1u);
        let oy = select(-h, 2.0, (i & 2u) == 2u);
        let q = b.xy + (sx * ox + sy * oy) * s;
        box = vec4<f32>(min(box.xy, q), max(box.zw, q));
      }
      if (box.z - box.x > css.x - 2.0 * LANE_EDGE || box.w - box.y > css.y - 2.0 * LANE_EDGE) {
        // Larger than the canvas in its plane: facing the camera instead.
        let c = u.view_proj * vec4<f32>(base, 1.0);
        let ndc = c.xy / c.w + vec2<f32>(2.0 * off.x / css.x, -2.0 * off.y / css.y);
        o.pos = vec4<f32>(ndc, 0.0, 1.0);
        box = facing_box(b.xy, width, size);
      } else {
        o.pos = u.view_proj * vec4<f32>(base + (ex * gx * off.x + ey * gy * off.y) * s, 1.0);
      }
    }
  } else if (mode > 0.5) {
    let c = u.view_proj * vec4<f32>(anchor.x, anchor.y, z, 1.0);
    if (c.w <= 1e-6) {
      o.pos = vec4<f32>(-2.0, -2.0, 0.0, 1.0);
      hide = lane_label;
    } else {
      let ndc = c.xy / c.w + vec2<f32>(2.0 * off.x / css.x, -2.0 * off.y / css.y);
      o.pos = vec4<f32>(ndc, 0.0, 1.0);
      let a = c.xy / c.w;
      bb = vec2<f32>((a.x + 1.0) * 0.5 * css.x, (1.0 - a.y) * 0.5 * css.y);
      box = facing_box(bb, width, size);
    }
  } else {
    o.pos = u.view_proj * vec4<f32>(anchor.x + off.x, anchor.y + off.y, z, 1.0);
  }
  // A lane label stays whole on the canvas (owner decision 2026-11-30): moved inwards, never hidden.
  if (lane_label && !hide && mode > 0.5) {
    let m = LANE_EDGE;
    var d = vec2<f32>(0.0);
    d.x = select(select(0.0, css.x - m - box.z, box.z > css.x - m), m - box.x, box.x < m);
    d.y = select(select(0.0, css.y - m - box.w, box.w > css.y - m), m - box.y, box.y < m);
    o.pos = vec4<f32>(o.pos.xy + vec2<f32>(2.0 * d.x / css.x, -2.0 * d.y / css.y) * o.pos.w, o.pos.zw);
  }
  o.uv = mix(uvr.xy, uvr.zw, k);
  // Flags: 1 when the run fades in with the planes, 2 for an axis label (the scene's tint).
  let flags = packed & 3u;
  var a = select(1.0, u.fade, (flags & 1u) == 1u);
  // Both: a 3D lane label, shown only with the scene (none at a front pose, T27-011).
  if (flags == 3u) {
    a = a * u.scene;
  }
  // The tint is the text's (a glyph or its box), never a chip's (extra.y 2).
  let tinted = (flags & 2u) == 2u && extra.y < 1.5;
  let rgb = select(colour.rgb, mix(colour.rgb, u.tint.rgb, u.scene), tinted);
  o.colour = vec4<f32>(rgb, select(colour.a * a, 0.0, hide));
  // z: a chip's radius (in its uv).
  o.extra = vec4<f32>(extra.x, extra.y, uvr.x, 0.0);
  o.local = (quad.zw - quad.xy) * k;
  o.size = quad.zw - quad.xy;
  return o;
}

fn median(r: f32, g: f32, b: f32) -> f32 {
  return max(min(r, g), min(max(r, g), b));
}

@fragment
fn fs(i: Out) -> @location(0) vec4<f32> {
  // Derivatives and the sample in uniform control flow.
  let fw = fwidth(i.uv);
  let s = textureSampleLevel(pages, samp, i.uv, i32(i.extra.x + 0.5), 0.0);
  var cov: f32;
  if (i.extra.y < 0.5) {
    let range = max(0.5 * (u.range_tex / max(fw.x, 1e-9) + u.range_tex / max(fw.y, 1e-9)), 1.0);
    cov = clamp(range * (median(s.r, s.g, s.b) - 0.5) + 0.5, 0.0, 1.0);
  } else if (i.extra.y < 1.5) {
    // The last-resort box: a one device px outline inside the quad.
    let px = 1.0 / max(u.dpr, 1e-6);
    let m = min(min(i.local.x, i.size.x - i.local.x), min(i.local.y, i.size.y - i.local.y));
    cov = clamp(1.0 - abs(m - 0.5 * px) / px, 0.0, 1.0);
  } else {
    // A chip: a rounded rect of radius extra.z, anti-aliased over one device px.
    let r = min(i.extra.z, 0.5 * min(i.size.x, i.size.y));
    let q = abs(i.local - 0.5 * i.size) - (0.5 * i.size - vec2<f32>(r));
    let d = length(max(q, vec2<f32>(0.0))) + min(max(q.x, q.y), 0.0) - r;
    cov = clamp(0.5 - d * u.dpr, 0.0, 1.0);
  }
  if (cov <= 0.0) {
    discard;
  }
  return vec4<f32>(i.colour.rgb, i.colour.a * cov);
}
