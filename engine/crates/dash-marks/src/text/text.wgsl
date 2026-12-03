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
  // The plot's left edge, CSS px: where each lane starts (a lane label slides no further).
  plot_x: f32,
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

/// dash-scene `LANE_EDGE_ON_SIN` and `LANE_EDGE_ON_FULL`: at and below the first a lane label's
/// plane is edge-on (or mirrored) and it is hidden; it fades in up to the second.
const EDGE_ON_SIN: f32 = 0.15;
const EDGE_ON_FULL: f32 = 0.3;
/// dash-scene `LANE_RUN_MIN` and `LANE_RUN_FULL`: the on-screen length of one CSS px along a lane
/// label's text at and below which it is hidden, and from which it is whole.
const RUN_MIN: f32 = 0.25;
const RUN_FULL: f32 = 0.4;
/// dash-scene `LANE_EM_FADE_PX`: a lane label fades out over this much below `min_px`.
const EM_FADE: f32 = 1.0;

/// dash-scene `lane_labels::fade_in`: 0 at and below `lo`, 1 from `hi`, a smoothstep between.
fn fade_in(lo: f32, hi: f32, x: f32) -> f32 {
  return select(smoothstep(lo, hi, x), 0.0, x <= lo);
}
/// dash-scene `LANE_SLIDE_STEPS` and `LANE_SLIDE_BISECT`: the places a lane label tries along its
/// lane, end to start, and the bisection to the one nearest the end where it shows whole.
const SLIDE_STEPS: u32 = 32u;
const SLIDE_BISECT: u32 = 10u;

/// A lane label at one place on its lane (dash-scene `lane_labels::slot_at`): its anchor, its
/// steps of one CSS px along the text and down it (turned and scaled), its box on screen and its
/// opacity (fading near the limits of legibility).
struct Slot {
  ok: bool,
  base: vec3<f32>,
  ex: vec3<f32>,
  ey: vec3<f32>,
  box: vec4<f32>,
  alpha: f32,
};

/// The label of `width` anchored at x on the lane (y, z): not ok where it cannot be read, a corner
/// is behind the eye, or (`first` aside) it would leave its lane past the lane's start.
fn slot_at(x: f32, y: f32, z: f32, width: f32, size: f32, first: bool) -> Slot {
  var r: Slot;
  r.ok = false;
  let f = clamp(u.floor, 0.0, 1.0);
  let base = vec3<f32>(x, y, z);
  let ex = vec3<f32>(1.0, 0.0, 0.0);
  let ey = vec3<f32>(0.0, 1.0 - f, -f * FLOOR_STRETCH / max(u.plot_h, 1e-6));
  let b = css_of(base);
  let bx = css_of(base + ex);
  let by = css_of(base + ey);
  if (b.z <= 1e-6 || bx.z <= 1e-6 || by.z <= 1e-6) {
    return r;
  }
  let sx0 = (bx - b).xy;
  let sy0 = (by - b).xy;
  // Each axis turned so it reads left to right and upright from any camera.
  let gx = select(1.0, -1.0, sx0.x < 0.0);
  let gy = select(1.0, -1.0, sy0.y < 0.0);
  let sx = sx0 * gx;
  let sy = sy0 * gy;
  let em = length(sy) * size;
  let k = clamp(size / max(em, 1e-6), 1.0, LANE_MAX_SCALE);
  // Readable in its plane: not mirrored and not edge-on, its em and its run large enough; it
  // fades near each limit.
  let sin = (sx.x * sy.y - sx.y * sy.x) / max(length(sx) * length(sy), 1e-12);
  let alpha = min(min(fade_in(EDGE_ON_SIN, EDGE_ON_FULL, sin), fade_in(u.min_px - EM_FADE, u.min_px, em * k)), fade_in(RUN_MIN, RUN_FULL, length(sx) * k));
  if (!(alpha > 0.0)) {
    return r;
  }
  r.alpha = alpha;
  let pad = LANE_PAD;
  let left = min(x - gx * k * (width + pad), x + gx * k * pad);
  if (!first && left < u.plot_x) {
    return r;
  }
  r.base = base;
  r.ex = ex * gx * k;
  r.ey = ey * gy * k;
  let h = lane_height(size);
  var bx4 = vec4<f32>(1e9, 1e9, -1e9, -1e9);
  for (var i = 0u; i < 4u; i++) {
    let ox = select(-width - pad, pad, (i & 1u) == 1u);
    let oy = select(-h, 2.0, (i & 2u) == 2u);
    let q = css_of(base + r.ex * ox + r.ey * oy);
    if (q.z <= 1e-6) {
      return r;
    }
    bx4 = vec4<f32>(min(bx4.xy, q.xy), max(bx4.zw, q.xy));
  }
  r.box = bx4;
  r.ok = true;
  return r;
}

/// The box whole on the canvas, `LANE_EDGE` from its edges.
fn whole_on(b: vec4<f32>, css: vec2<f32>) -> bool {
  let m = LANE_EDGE;
  return b.x >= m && b.y >= m && b.z <= css.x - m && b.w <= css.y - m;
}

/// Where a lane label lies along its lane (dash-scene `lane_slot`, owner decision 2026-12-01): at
/// the lane's end when whole there at full opacity, else slid along its lane to the place nearest
/// the end where it is, else the whole place where it is most legible, else where most of it shows
/// (clipped); never turned to face the camera. Not ok: hidden.
fn lane_slot(ax: f32, y: f32, z: f32, width: f32, size: f32, css: vec2<f32>) -> Slot {
  var best: Slot;
  best.ok = false;
  var best_area = 0.0;
  var faded: Slot;
  faded.ok = false;
  let span = ax - u.plot_x;
  for (var i = 0u; i <= SLIDE_STEPS; i++) {
    let t = f32(i) / f32(SLIDE_STEPS);
    let s = slot_at(ax - span * t, y, z, width, size, i == 0u);
    if (!s.ok) {
      continue;
    }
    if (whole_on(s.box, css) && s.alpha >= 1.0) {
      if (i == 0u) {
        return s;
      }
      var lo = t;
      var hi = f32(i - 1u) / f32(SLIDE_STEPS);
      var found = s;
      for (var j = 0u; j < SLIDE_BISECT; j++) {
        let mid = 0.5 * (lo + hi);
        let m = slot_at(ax - span * mid, y, z, width, size, false);
        if (m.ok && whole_on(m.box, css) && m.alpha >= 1.0) {
          lo = mid;
          found = m;
        } else {
          hi = mid;
        }
      }
      return found;
    }
    if (whole_on(s.box, css)) {
      if (!faded.ok || s.alpha > faded.alpha) {
        faded = s;
      }
      continue;
    }
    let w = max(min(s.box.z, css.x) - max(s.box.x, 0.0), 0.0);
    let hh = max(min(s.box.w, css.y) - max(s.box.y, 0.0), 0.0);
    if (w * hh > best_area) {
      best_area = w * hh;
      best = s;
    }
  }
  if (faded.ok) {
    return faded;
  }
  return best;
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
  // A lane-plane label's opacity near the limits of legibility (1 elsewhere).
  var legible = 1.0;
  // extra.z: flags (bits 0-1) and, for a lane label, its run's width in CSS px (from bit 2).
  let packed = u32(extra.z + 0.5);
  let lane_label = (packed & 3u) == 3u;
  let width = f32(packed >> 2u);
  let size = extra_size(extra);
  let css = u.device_px / max(u.dpr, 1e-6);
  // A lane label's box around its anchor on screen (x0, y0, x1, y1): right-aligned, its baseline
  // on the anchor, its chip's padding included; moved inside the canvas below.
  var box = vec4<f32>(0.0);
  if (mode > 2.5) {
    // In the lane's plane, along the lane (owner decisions 2026-11-30, 2026-12-01): x along the
    // lane; the text's down is the plane's down in the waterfall and toward the viewer on the
    // perspective floor. Slid along its lane to stay on the canvas; hidden where no place on its
    // lane shows it; never turned to face the camera.
    let slot = lane_slot(anchor.x, anchor.y, z, width, size, css);
    if (!slot.ok) {
      hide = true;
      o.pos = vec4<f32>(-2.0, -2.0, 0.0, 1.0);
    } else {
      o.pos = u.view_proj * vec4<f32>(slot.base + slot.ex * off.x + slot.ey * off.y, 1.0);
      // Never cut by the near and far planes (the text pass has no depth test): a label at the
      // back lanes reaches past the box's back, where the far plane is (owner bug 2026-12-03).
      o.pos.z = clamp(o.pos.z, 0.0, 0.9999 * o.pos.w);
      legible = slot.alpha;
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
      let bb = vec2<f32>((a.x + 1.0) * 0.5 * css.x, (1.0 - a.y) * 0.5 * css.y);
      box = facing_box(bb, width, size);
    }
  } else {
    o.pos = u.view_proj * vec4<f32>(anchor.x + off.x, anchor.y + off.y, z, 1.0);
  }
  // A lane label facing the camera stays whole on the canvas (owner decision 2026-11-30): moved
  // inwards, never hidden. Along its lane it slides instead (above).
  if (lane_label && !hide && mode > 0.5 && mode < 2.5) {
    let m = LANE_EDGE;
    var d = vec2<f32>(0.0);
    d.x = select(select(0.0, css.x - m - box.z, box.z > css.x - m), m - box.x, box.x < m);
    d.y = select(select(0.0, css.y - m - box.w, box.w > css.y - m), m - box.y, box.y < m);
    o.pos = vec4<f32>(o.pos.xy + vec2<f32>(2.0 * d.x / css.x, -2.0 * d.y / css.y) * o.pos.w, o.pos.zw);
  }
  o.uv = mix(uvr.xy, uvr.zw, k);
  // Flags: 1 when the run fades in with the planes, 2 for an axis label (the scene's tint).
  let flags = packed & 3u;
  var a = select(1.0, u.fade, (flags & 1u) == 1u) * legible;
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
