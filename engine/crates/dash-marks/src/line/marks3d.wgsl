// The draw style's marks in 3D (#410 part 2; T27 §4.3 "bars": an M11 box per sample at its lane,
// its 2D base and height; "points": M4 sprites at (t, v, lane)), drawn with the Line item before
// them and under its view (`common.wgsl` is prepended): the lane's place while the front moves, its
// fades (the lanes past the 2D cap, the item's alpha), its style (the perspective floor's depth
// fade, the waterfall's back lanes' opacity and the comparison lane's hue) and the hover.
//
// One instance per 2D shape (`Mark3dInstance`): a rect (x0, y0, x1, y1, CSS px) or a disc (cx, cy,
// r, 0), its 2D colour (straight alpha: the series colour or its colour source's, the bars' fill
// opacity, a selection's dimming), its lane, its kind (0 a box, 1 a sprite, 2 nothing), its series'
// own colour with the 2D view's multiplier in alpha, and its value row (the colour source's).
//
// Two passes, as the 3D fill's:
// - `vs_under`, right after the lanes' strokes, at (1 − s) of its alpha (s: the scene's strength, 0
//   at the morph's start and at a front pose): each rect and disc in its lane's plane, in the 2D
//   order, never depth-tested or written, with the 2D shapes' coverage, so the morph's 2D end is the
//   2D picture (T27-011);
// - `vs_box` and `vs_sprite`, after every Line item, at s of its alpha, the lanes farthest from the
//   eye first, tested ≤ and written: a box `MARK_BOX_DEPTH` lanes deep centred on its lane, its
//   faces lit by their facing (the front face the mark's colour, the top lighter, the sides and
//   bottom darker; only the faces toward the eye are drawn), and a sprite of the disc's radius in
//   CSS px on screen at its centre, `SPRITE_PUSH` lanes toward the eye, clipped to the plot in its
//   lane's plane.

const BOX_DEPTH: f32 = 0.6;
const SPRITE_PUSH: f32 = 0.02;

struct MOut {
  @builtin(position) pos: vec4<f32>,
  @location(0) colour: vec4<f32>,
  // The under pass's rect (x0, y0, x1, y1, CSS px in its lane's plane); a sprite's centre (device
  // px), radius (device px) and 0.
  @location(1) @interpolate(flat) geom: vec4<f32>,
  // The fragment's place in its lane's plane, CSS px (the under pass's rects).
  @location(2) q: vec2<f32>,
  // 0 a rect, 1 a sprite, 2 a lit face (no coverage).
  @location(3) @interpolate(flat) kind: u32,
  // A sprite's screen Jacobian of its plane at its centre (device px per CSS px along x, then
  // along y): the plot's clip in its lane's plane.
  @location(4) @interpolate(flat) jac: vec4<f32>,
  // A sprite's centre, CSS px in its plane.
  @location(5) @interpolate(flat) at: vec2<f32>,
  // The series' own colour and the lane's style of it: a colour source's inputs (T30-004).
  @location(6) @interpolate(flat) raw: vec3<f32>,
  @location(7) @interpolate(flat) styled: vec3<f32>,
  // x the face's light (an rgb multiplier), y how far it is mixed toward white (a lit top, the
  // hover), z the mark's value row (CSS px: the colour source's).
  @location(8) @interpolate(flat) light: vec3<f32>,
};

fn marks_hidden() -> MOut {
  var o: MOut;
  o.pos = vec4<f32>(-2.0, -2.0, 0.0, 1.0);
  o.colour = vec4<f32>(0.0);
  o.geom = vec4<f32>(0.0);
  o.q = vec2<f32>(0.0);
  o.kind = 2u;
  o.jac = vec4<f32>(0.0);
  o.at = vec2<f32>(0.0);
  o.raw = vec3<f32>(0.0);
  o.styled = vec3<f32>(0.0);
  o.light = vec3<f32>(1.0, 0.0, 0.0);
  return o;
}

/// The mark's colour: its 2D colour in its lane's style (a colour source's, T30-004, is the
/// fragment's: `paint`), its alpha from the 2D view's (`weight` 1 − s) to the 3D look's (the 2D
/// multiplier lifted to 1, `weight` s), the lane's fades and, in the look, the hover's dimming of
/// the other lanes.
fn mark_colour(c: vec4<f32>, series: vec4<f32>, lane: u32, weight: f32, look: bool) -> vec4<f32> {
  let styled = lane_colour(lane, vec4<f32>(c.rgb, 1.0));
  let s = clamp(view.scene.x, 0.0, 1.0);
  let undimmed = c.a / max(series.a, 1e-3);
  var a = mix(c.a, min(undimmed, 1.0), s) * styled.a * item_alpha(lane) * weight;
  if (look) {
    a = a * (1.0 - 0.4 * hover_of(lane).y);
  }
  return vec4<f32>(styled.rgb, a);
}

/// `o` painted: its colour, its series' colours (a colour source's inputs), its row, its light
/// (`white`: how far toward white) and, in the look, the hover's brightening.
fn paint(o: MOut, c: vec4<f32>, series: vec4<f32>, lane: u32, row: f32, weight: f32, look: bool, mul: f32, white: f32) -> MOut {
  var p = o;
  p.colour = mark_colour(c, series, lane, weight, look);
  p.raw = series.rgb;
  p.styled = lane_colour(lane, vec4<f32>(series.rgb, 1.0)).rgb;
  var w = white;
  if (look) {
    w = 1.0 - (1.0 - w) * (1.0 - 0.3 * hover_of(lane).x);
  }
  p.light = vec3<f32>(mul, w, row);
  return p;
}

/// The world z of `lane`'s plane (the front's move included).
fn lane_z(lane: u32) -> f32 {
  return view.lane_z0 + lane_pos(lane) * view.lane_dz;
}

/// The device px of a clip position.
fn clip_px(c: vec4<f32>) -> vec2<f32> {
  let ndc = c.xy / c.w;
  return vec2<f32>((ndc.x + 1.0) * 0.5 * view.device_px.x, (1.0 - ndc.y) * 0.5 * view.device_px.y);
}

/// A sprite of radius `r` CSS px on screen around `p` in `lane`'s plane, `push` lanes toward the
/// eye: corner `k` of its quad (two triangles), reaching a device px past the disc.
fn sprite_vertex(k: u32, p: vec2<f32>, r: f32, lane: u32, push: f32) -> MOut {
  let z = lane_z(lane);
  let dz = push * view.lane_dz;
  let c0 = view.view_proj * vec4<f32>(p, z - dz, 1.0);
  let c1 = view.view_proj * vec4<f32>(p, z + dz, 1.0);
  // The one nearer the eye (the lanes may be seen from behind).
  var c = c0;
  if (c1.w > 1e-6 && (c0.w <= 1e-6 || c1.z / c1.w < c0.z / c0.w)) {
    c = c1;
  }
  if (c.w <= 1e-6) {
    return marks_hidden();
  }
  let centre = clip_px(c);
  let rp = r * view.dpr;
  let reach = rp + 1.0;
  var corners = array<vec2<f32>, 6>(
    vec2<f32>(-1.0, -1.0),
    vec2<f32>(1.0, -1.0),
    vec2<f32>(-1.0, 1.0),
    vec2<f32>(-1.0, 1.0),
    vec2<f32>(1.0, -1.0),
    vec2<f32>(1.0, 1.0),
  );
  let off = corners[k] * reach;
  var o = marks_hidden();
  // Device px → NDC (y up), scaled by w so the divide keeps it.
  o.pos = vec4<f32>(c.x + off.x * 2.0 / view.device_px.x * c.w, c.y - off.y * 2.0 / view.device_px.y * c.w, c.z, c.w);
  o.geom = vec4<f32>(centre, rp, 0.0);
  o.q = vec2<f32>(0.0);
  o.kind = 1u;
  // The plane's Jacobian at the centre, for the plot's clip.
  let cx = view.view_proj * vec4<f32>(p + vec2<f32>(1.0, 0.0), z, 1.0);
  let cy = view.view_proj * vec4<f32>(p + vec2<f32>(0.0, 1.0), z, 1.0);
  let c_plane = view.view_proj * vec4<f32>(p, z, 1.0);
  if (cx.w > 1e-6 && cy.w > 1e-6 && c_plane.w > 1e-6) {
    let at = clip_px(c_plane);
    o.jac = vec4<f32>(clip_px(cx) - at, clip_px(cy) - at);
  } else {
    o.jac = vec4<f32>(0.0);
  }
  o.at = p;
  return o;
}

@vertex
fn vs_under(
  @builtin(vertex_index) vi: u32,
  @location(0) g: vec4<f32>,
  @location(1) c: vec4<f32>,
  @location(2) lane: u32,
  @location(3) kind: u32,
  @location(4) series: vec4<f32>,
  @location(5) row: f32,
) -> MOut {
  let s = clamp(view.scene.x, 0.0, 1.0);
  if (s >= 1.0 || kind > 1u) {
    return marks_hidden();
  }
  if (kind == 1u) {
    let o = sprite_vertex(vi, g.xy, g.z, lane, 0.0);
    return paint(o, c, series, lane, row, 1.0 - s, false, 1.0, 0.0);
  }
  // The rect in its lane's plane, two device px past each edge for its coverage.
  let e = 2.0 / max(view.dpr, 1e-3);
  var corners = array<vec2<f32>, 6>(
    vec2<f32>(0.0, 0.0),
    vec2<f32>(1.0, 0.0),
    vec2<f32>(0.0, 1.0),
    vec2<f32>(0.0, 1.0),
    vec2<f32>(1.0, 0.0),
    vec2<f32>(1.0, 1.0),
  );
  let k = corners[vi];
  let p = mix(g.xy - vec2<f32>(e), g.zw + vec2<f32>(e), k);
  let clip = view.view_proj * vec4<f32>(p, lane_z(lane), 1.0);
  if (clip.w <= 1e-6) {
    return marks_hidden();
  }
  var o = marks_hidden();
  o.pos = clip;
  o.geom = g;
  o.q = p;
  o.kind = 0u;
  return paint(o, c, series, lane, row, 1.0 - s, false, 1.0, 0.0);
}

/// The coverage of a pixel by [lo, hi] along one axis, `x` its centre and `px` the axis's CSS px
/// per device px: the 2D overlay's box overlap at the front pose.
fn overlap(x: f32, lo: f32, hi: f32, px: f32) -> f32 {
  let a = (x - lo) / px;
  let w = (hi - lo) / px;
  return clamp(min(a + 0.5, w) - max(a - 0.5, 0.0), 0.0, 1.0);
}

/// Whether a sprite's fragment at device px `f` lies in the plot in its lane's plane.
fn in_plot(i: MOut, f: vec2<f32>) -> bool {
  let det = i.jac.x * i.jac.w - i.jac.z * i.jac.y;
  if (abs(det) < 1e-6) {
    return true;
  }
  let d = f - i.geom.xy;
  let q = i.at + vec2<f32>(i.jac.w * d.x - i.jac.z * d.y, -i.jac.y * d.x + i.jac.x * d.y) / det;
  let p = view.plot;
  return q.x >= p.x && q.x <= p.x + p.z && q.y >= p.y && q.y <= p.y + p.w;
}

@fragment
fn fs(i: MOut) -> @location(0) vec4<f32> {
  // The plane's scale (CSS px per device px), before any branch.
  let gx = length(vec2<f32>(dpdx(i.q.x), dpdy(i.q.x)));
  let gy = length(vec2<f32>(dpdx(i.q.y), dpdy(i.q.y)));
  var cov = 1.0;
  if (i.kind == 0u) {
    cov = overlap(i.q.x, i.geom.x, i.geom.z, max(gx, 1e-6)) * overlap(i.q.y, i.geom.y, i.geom.w, max(gy, 1e-6));
  } else if (i.kind == 1u) {
    if (!in_plot(i, i.pos.xy)) {
      discard;
    }
    cov = clamp(i.geom.z + 0.5 - distance(i.pos.xy, i.geom.xy), 0.0, 1.0);
  }
  let a = i.colour.a * cov;
  if (a <= 1.0 / 512.0) {
    discard;
  }
  var rgb = i.colour.rgb;
  if (view.cbm.z == 1u) {
    rgb = morph_rgb(i.raw, i.styled, i.light.z);
  }
  rgb = mix(rgb * i.light.x, vec3<f32>(1.0), i.light.y);
  return vec4<f32>(rgb, a);
}

@vertex
fn vs_sprite(
  @builtin(vertex_index) vi: u32,
  @location(0) g: vec4<f32>,
  @location(1) c: vec4<f32>,
  @location(2) lane: u32,
  @location(3) kind: u32,
  @location(4) series: vec4<f32>,
  @location(5) row: f32,
) -> MOut {
  let s = clamp(view.scene.x, 0.0, 1.0);
  if (s <= 0.0 || kind != 1u) {
    return marks_hidden();
  }
  let o = sprite_vertex(vi, g.xy, g.z, lane, SPRITE_PUSH);
  return paint(o, c, series, lane, row, s, true, 1.0, 0.0);
}

/// The box's corner `i` (bit 0: x1, bit 1: y1, bit 2: the back).
fn box_corner(g: vec4<f32>, z0: f32, z1: f32, i: u32) -> vec3<f32> {
  return vec3<f32>(select(g.x, g.z, (i & 1u) != 0u), select(g.y, g.w, (i & 2u) != 0u), select(z0, z1, (i & 4u) != 0u));
}

@vertex
fn vs_box(
  @builtin(vertex_index) vi: u32,
  @location(0) g: vec4<f32>,
  @location(1) c: vec4<f32>,
  @location(2) lane: u32,
  @location(3) kind: u32,
  @location(4) series: vec4<f32>,
  @location(5) row: f32,
) -> MOut {
  let s = clamp(view.scene.x, 0.0, 1.0);
  if (s <= 0.0 || kind != 0u) {
    return marks_hidden();
  }
  // Six faces of two triangles, each wound about its outward normal in (x, y down, z back): the
  // front (−z), back, left (−x), right, top (−y) and bottom; the pipeline culls those facing away.
  var faces = array<u32, 24>(
    0u, 2u, 3u, 1u,
    4u, 5u, 7u, 6u,
    0u, 4u, 6u, 2u,
    1u, 3u, 7u, 5u,
    0u, 1u, 5u, 4u,
    2u, 6u, 7u, 3u,
  );
  var tri = array<u32, 6>(0u, 1u, 2u, 0u, 2u, 3u);
  let face = vi / 6u;
  let corner = faces[face * 4u + tri[vi % 6u]];
  let zc = lane_z(lane);
  let h = 0.5 * BOX_DEPTH * view.lane_dz;
  let p = box_corner(g, zc - h, zc + h, corner);
  let clip = view.view_proj * vec4<f32>(p, 1.0);
  if (clip.w <= 1e-6) {
    return marks_hidden();
  }
  // VL-023's light by facing: the front and back faces the mark's colour, the top lighter, the
  // sides and the bottom darker.
  var mul = 1.0;
  var white = 0.0;
  if (face == 4u) {
    white = 0.18;
  } else if (face == 2u || face == 3u) {
    mul = 0.78;
  } else if (face == 5u) {
    mul = 0.62;
  }
  var o = marks_hidden();
  o.pos = clip;
  o.kind = 2u;
  return paint(o, c, series, lane, row, s, true, mul, white);
}
