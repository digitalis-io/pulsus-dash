// The M1 line pipeline (plan #68 §4.3, A.11, A.15.2): one instance = a round-capped capsule
// (segment, span, dot) or a guide hairline. Positions are mapped through the viewport's
// `view_proj` (composed in f64 on the CPU, D-CAM), divided by w, and only then extruded in device
// pixels. Coverage is clamp(r + 0.5 − d, 0, 1) in device px; near a capsule end d is the distance
// to that end itself, so it depends only on that end's coordinates.
//
// Plan #68 C2c2 §3.3: one pass draws one lane of the decimated instances. `lane_only` picks the
// lane of kinds 0–2 (0xFFFFFFFF every lane; 0xFFFFFFFE none), `guides` whether kind 3 is drawn,
// and `use_colour` replaces the series' colours with `colour` (the `focus` underlay). An instance
// a pass skips is a degenerate quad: all six corners at one clip point outside the view. A guide
// takes its colour slot from its flags: 8 the value guides, 9 the baseline (#282 Part 2b).

struct Out {
  @builtin(position) pos: vec4<f32>,
  @location(0) @interpolate(flat) a: vec2<f32>,
  @location(1) @interpolate(flat) b: vec2<f32>,
  @location(2) @interpolate(flat) r: f32,
  @location(3) @interpolate(flat) kind: u32,
  @location(4) @interpolate(flat) colour: vec4<f32>,
  // #69 Part 1: the instance's depth after the divide, and its depth cue (the lit draw).
  @location(5) @interpolate(flat) depth: f32,
  @location(6) @interpolate(flat) cue: f32,
  // The halo's reach past the stroke, device px (0: a stroke, not a halo).
  @location(7) @interpolate(flat) halo: f32,
  // T30-004: the series colour before the look, the value rows (CSS px) at the capsule's two
  // ends, and its lane.
  @location(8) @interpolate(flat) raw: vec3<f32>,
  @location(9) @interpolate(flat) yv: vec2<f32>,
  @location(10) @interpolate(flat) lane: u32,
  // #410: the stroke's pattern: the path's screen length, CSS px, at `a`, the way the capsule
  // runs along the path (±1; 0: no pattern), and 1 when it ends its piece.
  @location(11) @interpolate(flat) dash: vec3<f32>,
};

/// The capsule parameters [t0, t1] along a→b that `clip_rows` keeps (its cut ends).
fn clip_t(a: vec2<f32>, b: vec2<f32>, m: f32) -> vec2<f32> {
  let d = b - a;
  if (d.y == 0.0) {
    return vec2<f32>(0.0, 1.0);
  }
  let lo = -m;
  let hi = view.device_px.y + m;
  let t_lo = (lo - a.y) / d.y;
  let t_hi = (hi - a.y) / d.y;
  return vec2<f32>(clamp(min(t_lo, t_hi), 0.0, 1.0), clamp(max(t_lo, t_hi), 0.0, 1.0));
}

/// Clips the device-px segment a→b to the rows [−m, H + m] (x needs no clip: columns lie in the
/// plot). A cut end takes the bound as its y exactly and its x from the cut parameter, so far
/// ends (|y| up to ~1e10 px for u = ±2^24) never reach the rasterizer and nothing cancels. A
/// segment wholly beyond one bound collapses onto it (invisible: m exceeds the coverage reach).
fn clip_rows(a: vec2<f32>, b: vec2<f32>, m: f32) -> array<vec2<f32>, 2> {
  let lo = -m;
  let hi = view.device_px.y + m;
  let d = b - a;
  if (d.y == 0.0) {
    if (a.y < lo || a.y > hi) {
      let y = clamp(a.y, lo, hi);
      return array<vec2<f32>, 2>(vec2<f32>(a.x, y), vec2<f32>(a.x, y));
    }
    return array<vec2<f32>, 2>(a, b);
  }
  let t_lo = (lo - a.y) / d.y;
  let t_hi = (hi - a.y) / d.y;
  let t0 = max(0.0, min(t_lo, t_hi));
  let t1 = min(1.0, max(t_lo, t_hi));
  if (t0 > t1) {
    let y = select(hi, lo, max(a.y, b.y) < lo);
    return array<vec2<f32>, 2>(vec2<f32>(a.x, y), vec2<f32>(a.x, y));
  }
  var a2 = a;
  var b2 = b;
  if (t0 > 0.0) { a2 = vec2<f32>(a.x + t0 * d.x, select(hi, lo, t_lo < t_hi)); }
  if (t1 < 1.0) { b2 = vec2<f32>(a.x + t1 * d.x, select(lo, hi, t_lo < t_hi)); }
  return array<vec2<f32>, 2>(a2, b2);
}

@vertex
fn vs(@builtin(vertex_index) vi: u32, @builtin(instance_index) ii: u32, @location(0) col: u32, @location(1) va: f32, @location(2) vb: f32, @location(3) flags: u32, @location(4) ph: vec2<f32>) -> Out {
  return stroke(vi, col, va, vb, flags, 0.0, vec3<f32>(ph.x, f32(ii), ph.y));
}

/// An instance's quad, its extrusion reaching `halo` device px past the stroke (the halo pass);
/// `ph` its way along its path (`dash.rs`: ±1, 0 no pattern), its index in the drawn batch and
/// whether it ends its piece.
fn stroke(vi: u32, col: u32, va: f32, vb: f32, flags: u32, halo: f32, ph: vec3<f32>) -> Out {
  var o: Out;
  o.halo = halo;
  o.dash = vec3<f32>(0.0);
  let kind = (flags >> 4u) & 3u;
  let slot = flags & 15u;
  let lane = flags >> 16u;
  var z = view.lane_z0 + lane_pos(lane) * view.lane_dz;
  if (kind == 3u) {
    // The guides lie on the back wall in 3D (z 0 in 2D).
    z = view.depth3d.z;
  }
  o.kind = kind;
  o.colour = view.colours[min(slot, 10u)];
  o.raw = o.colour.rgb;
  o.lane = lane;
  o.yv = vec2<f32>(0.0);
  // The value guides take the scene's cool grid colour as the scene comes in.
  if (kind == 3u && slot == 8u) {
    o.colour = mix(o.colour, view.scene_grid, clamp(view.scene.x, 0.0, 1.0));
  }
  // #69 Part 1: the lanes past the 2D cap fade in; the item's alpha (the ribbon crossfade).
  if (kind != 3u) {
    let styled = emphasised(lane, lane_colour(lane, o.colour));
    o.colour = vec4<f32>(styled.rgb, styled.a * item_alpha(lane));
  }
  o.depth = 0.0;
  o.cue = 0.0;
  let skipped = select(view.lane_only != ALL_LANES && lane != view.lane_only, view.guides == 0u, kind == 3u);
  if (skipped) {
    o.pos = vec4<f32>(-2.0, -2.0, 0.0, 1.0);
    return o;
  }
  if (kind != 3u && view.use_colour == 1u) {
    o.colour = view.colour;
  }
  // Two triangles: corners (0,0) (1,0) (0,1) (0,1) (1,0) (1,1).
  var corner = array<vec2<f32>, 6>(vec2<f32>(0.0, 0.0), vec2<f32>(1.0, 0.0), vec2<f32>(0.0, 1.0), vec2<f32>(0.0, 1.0), vec2<f32>(1.0, 0.0), vec2<f32>(1.0, 1.0));
  let k = corner[vi % 6u];
  if (kind == 3u) {
    // Guide: x ∈ plot, y ∈ [va, va + 1) CSS px, coverage 1. In 3D a hairline quad along the
    // wall's row: its device ends, one device px tall.
    let p0 = device(view.plot.x, va, z);
    let p1 = device(view.plot.x + view.plot.z, va + 1.0, z);
    o.a = p0;
    o.b = p1;
    o.r = 0.0;
    if (view.depth3u.z == 1u) {
      let q1 = device(view.plot.x + view.plot.z, va, z);
      let d0 = depth_of(view.plot.x, va, z);
      let d1 = depth_of(view.plot.x + view.plot.z, va, z);
      if (d0.y * d1.y == 0.0) {
        o.pos = vec4<f32>(-2.0, -2.0, 0.0, 1.0);
        return o;
      }
      let along = mix(p0, q1, k.x) + vec2<f32>(0.0, k.y * max(view.dpr, 1.0));
      o.depth = mix(d0.x, d1.x, k.x);
      o.pos = to_clip_z(along, o.depth);
      o.kind = 4u;
      return o;
    }
    o.pos = to_clip(mix(p0, p1, k));
    return o;
  }
  let c = f32(col & 0xFFFFu);
  let xb = view.plot.x + c + 0.5;
  var xa = xb;
  var ya = y_of(va);
  var yb = y_of(vb);
  var xbb = xb;
  if (kind == 0u) {
    xa = xb - f32(col >> 16u);
    let ca = (flags >> 8u) & 3u;
    let cb = (flags >> 10u) & 3u;
    if (ca != 0u) {
      ya = y_of(clipped_u(ca));
      xa = xa + va * (xb - xa);
    }
    if (cb != 0u) {
      yb = y_of(clipped_u(cb));
      xbb = (xb - f32(col >> 16u)) + vb * (xb - (xb - f32(col >> 16u)));
    }
  }
  if (kind == 2u) {
    yb = ya;
  }
  var r = view.width_css * 0.5 * view.dpr * lane_width(lane);
  if (kind == 2u) { r = view.width_css * view.dpr * lane_width(lane); }
  let da0 = device(xa, ya, z);
  let db0 = device(xbb, yb, z);
  let ends = clip_rows(da0, db0, r + 2.0);
  // T30-004: the value rows at the kept ends (the cut ends' from their capsule parameter).
  let kept = clip_t(da0, db0, r + 2.0);
  o.yv = vec2<f32>(mix(ya, yb, kept.x), mix(ya, yb, kept.y));
  if (view.depth3u.z == 1u) {
    let da = depth_of(xa, ya, z);
    let db = depth_of(xbb, yb, z);
    if (da.y * db.y == 0.0) {
      o.pos = vec4<f32>(-2.0, -2.0, 0.0, 1.0);
      return o;
    }
    o.depth = 0.5 * (da.x + db.x);
    o.cue = 0.5 * (da.z + db.z);
  }
  let a = ends[0];
  let b = ends[1];
  if (view.dash.x > 0.5 && kind <= 1u && ph.x != 0.0) {
    // The path's screen length at the capsule's `a` end, from the scan (`dash.rs`): through it
    // at its b end when it runs back along the path; then at the kept `a` end (a row clip may
    // have cut the capsule's start).
    let len0 = length(db0 - da0) / max(view.dpr, 1e-3);
    let idx = u32(view.dash.w) + u32(ph.y);
    let w = max(textureDimensions(dash_phase_tex).x, 1u);
    let through = textureLoad(dash_phase_tex, vec2<u32>(idx % w, idx / w), 0).x;
    let at_a = select(through - len0, through, ph.x < 0.0);
    o.dash = vec3<f32>(at_a + ph.x * kept.x * len0, ph.x, ph.z);
  }
  let ab = b - a;
  let len = length(ab);
  var d = vec2<f32>(1.0, 0.0);
  if (len > 0.0) { d = ab / len; }
  let n = vec2<f32>(-d.y, d.x);
  let e = r + halo + 1.0;
  let along = select(a - d * e, b + d * e, k.x > 0.5);
  let p = along + n * select(-e, e, k.y > 0.5);
  o.a = a;
  o.b = b;
  o.r = r;
  o.pos = to_clip_z(p, o.depth);
  return o;
}

/// #410: the path's screen length, CSS px, at device px `p` on the capsule.
fn dash_s(i: Out, p: vec2<f32>) -> f32 {
  let ab = i.b - i.a;
  let len = length(ab);
  var along = 0.0;
  if (len > 1e-6) {
    along = dot(p - i.a, ab / len);
  }
  return i.dash.x + i.dash.y * along / max(view.dpr, 1e-3);
}

/// #410: dots: the distance, device px, from `p` to the nearest dot centre this capsule holds
/// (1e9: none); < 0 when the item has no dots.
fn dot_dist(i: Out, p: vec2<f32>) -> f32 {
  if (view.dash.x < 1.5 || i.dash.y == 0.0 || i.kind > 1u) {
    return -1.0;
  }
  let ab = i.b - i.a;
  let len = length(ab);
  let dpr = max(view.dpr, 1e-3);
  let period = max(view.dash.y, 1e-3);
  let s0 = i.dash.x;
  let s1 = i.dash.x + i.dash.y * len / dpr;
  let lo = max(min(s0, s1), 0.0);
  let hi = max(s0, s1);
  let s = dash_s(i, p);
  var best = 1e9;
  // Half-open, so a dot where two capsules meet is drawn once; a piece's last capsule holds the
  // dot at its far end (2D `dot_centres`: every period up to the piece's length).
  let closed = i.dash.z > 0.5 || len < 1e-6;
  for (var k = -1; k <= 1; k = k + 1) {
    let c = (floor(s / period) + f32(k)) * period;
    if (c >= lo && (c < hi || (closed && c <= hi + 1e-3))) {
      var centre = i.a;
      if (len > 1e-6) {
        centre = i.a + (ab / len) * ((c - s0) * i.dash.y * dpr);
      }
      best = min(best, distance(p, centre));
    }
  }
  return best;
}

/// #410: the stroke's pattern at device px `p`: a dash's coverage along the path (its butt
/// ends anti-aliased; none before a piece's start), a dot's disc coverage; 1 without a pattern.
fn pattern(i: Out, p: vec2<f32>) -> f32 {
  let dd = dot_dist(i, p);
  if (dd >= 0.0) {
    return clamp(i.r + 0.5 - dd, 0.0, 1.0);
  }
  if (view.dash.x < 0.5 || i.dash.y == 0.0 || i.kind > 1u) {
    return 1.0;
  }
  let dpr = max(view.dpr, 1e-3);
  let s = dash_s(i, p);
  if (s < 0.0) {
    return clamp(0.5 + s * dpr, 0.0, 1.0);
  }
  let on = view.dash.y;
  let period = max(on + view.dash.z, 1e-3);
  let q = s - floor(s / period) * period;
  var d_in = -min(q - on, period - q);
  if (q <= on) {
    d_in = min(q, on - q);
  }
  return clamp(d_in * dpr + 0.5, 0.0, 1.0);
}

/// The capsule's coverage at the fragment, with the reveal's head; < 0: not drawn.
fn coverage(i: Out) -> vec2<f32> {
  let p = i.pos.xy;
  let ab = i.b - i.a;
  let ap = p - i.a;
  let len2 = dot(ab, ab);
  let h = dot(ap, ab);
  var d: f32;
  if (len2 <= 0.0 || h <= 0.0) {
    d = length(ap);
  } else if (h >= len2) {
    d = length(p - i.b);
  } else {
    d = abs(ap.x * ab.y - ap.y * ab.x) / sqrt(len2);
  }
  let glow = reveal_glow(p.x);
  if (glow < 0.0) {
    return vec2<f32>(-1.0, 0.0);
  }
  return vec2<f32>(min(clamp(i.r + 0.5 + glow * 1.5 - d, 0.0, 1.0), pattern(i, p)), glow);
}

/// #69 Part 1 (plan §3.3): the depth prepass of the depth-tested draw writes the depth of every
/// fragment at least half covered, so a nearer lane hides a farther one whatever the draw order,
/// and anti-aliased edges never hide what is behind them.
@fragment
fn fs_depth(i: Out) -> @location(0) vec4<f32> {
  if (i.kind == 3u || i.kind == 4u) {
    discard;
  }
  let c = coverage(i);
  if (c.x < 0.5 || i.colour.a <= 0.0 || compare_gap(i.pos.xy, i.lane)) {
    discard;
  }
  return i.colour;
}

/// A stroke fragment at least this covered is a core (the prepass's threshold).
const CORE: f32 = 0.5;

/// The depth-tested draw's cores (owner decision 2026-11-30): the guides, and each stroke
/// fragment at least half covered, drawn as fully covered once per pixel (`line_core`): a
/// translucent lane's overlapping segments never add up, and no partly covered core hides a
/// fully covered one.
@fragment
fn fs_core(i: Out) -> @location(0) vec4<f32> {
  if (!styled() || (i.kind != 3u && i.kind != 4u && coverage(i).x < CORE)) {
    discard;
  }
  return shade(i, true);
}

/// The lanes are styled (the waterfall or the perspective look, on the way there or there): the
/// core and fringe split applies; otherwise the fringe pass draws every fragment as before, so a
/// front pose is the 2D picture.
fn styled() -> bool {
  return view.front.x >= 0.0 && (view.style.x > 0.0 || view.style.y > 0.0);
}

/// The depth-tested draw's anti-aliased fringes: the stroke fragments partly covered, where no
/// core was drawn.
@fragment
fn fs_fringe(i: Out) -> @location(0) vec4<f32> {
  if (styled() && (i.kind == 3u || i.kind == 4u || coverage(i).x >= CORE)) {
    discard;
  }
  return shade(i, false);
}

@fragment
fn fs(i: Out) -> @location(0) vec4<f32> {
  return shade(i, false);
}

/// The fragment's colour; `core`: drawn at full coverage.
fn shade(i: Out, core: bool) -> vec4<f32> {
  if (i.kind == 3u) {
    return i.colour;
  }
  if (i.kind == 4u) {
    // A 3D guide: one device px tall, its colour as in 2D.
    return i.colour;
  }
  let p = i.pos.xy;
  let ab = i.b - i.a;
  let ap = p - i.a;
  let len2 = dot(ab, ab);
  let h = dot(ap, ab);
  var d: f32;
  if (len2 <= 0.0 || h <= 0.0) {
    d = length(ap);
  } else if (h >= len2) {
    d = length(p - i.b);
  } else {
    d = abs(ap.x * ab.y - ap.y * ab.x) / sqrt(len2);
  }
  let glow = reveal_glow(p.x);
  if (glow < 0.0) {
    discard;
  }
  // The head's trail: the stroke widens by up to 1.5 device px and brightens toward white.
  let cov = min(clamp(i.r + 0.5 + glow * 1.5 - d, 0.0, 1.0), pattern(i, p));
  if (cov <= 0.0) {
    discard;
  }
  // T27-003, T30: a band's state colour cut at its row, or the value ramp at the row (never the
  // underlay); under forced colours the band's pattern (T30-006). In 3D and over the morph the
  // two views' sources at the fragment's value row, mixed by the morph's progress (T30-004).
  var base = i.colour.rgb;
  if (view.use_colour == 0u) {
    if (view.cbm.z == 1u) {
      base = morph_rgb(i.raw, base, mix(i.yv.x, i.yv.y, clamp(h / max(len2, 1e-12), 0.0, 1.0)));
      if (compare_gap(p, i.lane)) {
        discard;
      }
    } else {
      base = coloured(base, p.y);
      if (view.band_n.x > 1u && !band_on(p)) {
        discard;
      }
    }
  }
  let rgb = mix(base, vec3<f32>(1.0), 0.55 * glow * glow);
  return vec4<f32>(lit(rgb, i.cue), i.colour.a * select(cov, 1.0, core));
}

/// The halo pass (owner decision 2026-11-30): each lane's stroke again, reaching `scene.w` device
/// px past it, in its styled hue at the back lanes' halo alpha (fewer as the lanes crowd: none
/// past 320 lanes) or the selected lane's stronger one, by the scene's strength.
@vertex
fn vs_glow(@builtin(vertex_index) vi: u32, @builtin(instance_index) ii: u32, @location(0) col: u32, @location(1) va: f32, @location(2) vb: f32, @location(3) flags: u32, @location(4) ph: vec2<f32>) -> Out {
  var none: Out;
  none.pos = vec4<f32>(-2.0, -2.0, 0.0, 1.0);
  none.kind = 3u;
  let kind = (flags >> 4u) & 3u;
  let lane = flags >> 16u;
  if (kind == 3u || view.scene.x <= 0.0) {
    return none;
  }
  var a = view.scene.y * min(1.0, 16.0 / max(view.style.w + 1.0, 1.0));
  if (f32(lane) == view.front.x) {
    a = view.scene.z;
  }
  // The hovered lane glows more than a selected one; the others less (owner decision 2026-11-30).
  let h = hover_of(lane);
  a = mix(a, view.scene.z * 1.3, h.x) * (1.0 - 0.4 * h.y);
  if (a < 0.01) {
    return none;
  }
  var o = stroke(vi, col, va, vb, flags, view.scene.w, vec3<f32>(ph.x, f32(ii), ph.y));
  o.colour = vec4<f32>(o.colour.rgb, o.colour.a * a * view.scene.x);
  return o;
}

/// The halo's weight at the fragment: the lane's halo alpha, falling to 0 over its reach past
/// the stroke; < 0: not drawn.
fn halo_weight(i: Out) -> f32 {
  if (i.kind == 3u || i.kind == 4u || reveal_glow(i.pos.x) < 0.0) {
    return -1.0;
  }
  let p = i.pos.xy;
  let ab = i.b - i.a;
  let ap = p - i.a;
  let len2 = dot(ab, ab);
  let h = dot(ap, ab);
  var d: f32;
  if (len2 <= 0.0 || h <= 0.0) {
    d = length(ap);
  } else if (h >= len2) {
    d = length(p - i.b);
  } else {
    d = abs(ap.x * ab.y - ap.y * ab.x) / sqrt(len2);
  }
  // #410: a dotted lane's halo is round each dot; a dashed lane's follows its dashes.
  let dd = dot_dist(i, p);
  if (dd >= 0.0) {
    d = dd;
  }
  let t = clamp((d - i.r) / max(i.halo, 1e-3), 0.0, 1.0);
  var g = (1.0 - t) * (1.0 - t) * i.colour.a;
  if (dd < 0.0) {
    g = g * pattern(i, p);
  }
  return select(-1.0, g, g > 0.0);
}

/// The halo on the dark scene, blended `max`: the backdrop with the lane's light added, so a
/// lane's overlapping capsules and crowded lanes never add up, and nothing brighter is dimmed.
@fragment
fn fs_glow_add(i: Out) -> @location(0) vec4<f32> {
  let g = halo_weight(i);
  if (g < 0.0) {
    discard;
  }
  return vec4<f32>(scene_bg(i.pos.xy) + halo_rgb(i) * g, 1.0);
}

/// The halo's hue: the lane's, or its colour source's at the capsule's middle (T30-004).
fn halo_rgb(i: Out) -> vec3<f32> {
  if (view.cbm.z == 1u) {
    return morph_rgb(i.raw, i.colour.rgb, 0.5 * (i.yv.x + i.yv.y));
  }
  return i.colour.rgb;
}

/// The halo on the light scene, blended `min`: the backdrop mixed toward the lane's hue.
@fragment
fn fs_glow_over(i: Out) -> @location(0) vec4<f32> {
  let g = halo_weight(i);
  if (g < 0.0) {
    discard;
  }
  return vec4<f32>(mix(scene_bg(i.pos.xy), halo_rgb(i), g), 1.0);
}

/// The scene's backdrop (owner decision 2026-11-30): one triangle over the frame, at the scene's
/// strength over the clear.
@vertex
fn vs_backdrop(@builtin(vertex_index) vi: u32) -> @builtin(position) vec4<f32> {
  let x = f32((vi << 1u) & 2u) * 2.0 - 1.0;
  let y = f32(vi & 2u) * 2.0 - 1.0;
  return vec4<f32>(x, y, 1.0, 1.0);
}

@fragment
fn fs_backdrop(@builtin(position) pos: vec4<f32>) -> @location(0) vec4<f32> {
  return vec4<f32>(backdrop(pos.xy), clamp(view.scene.x, 0.0, 1.0));
}
