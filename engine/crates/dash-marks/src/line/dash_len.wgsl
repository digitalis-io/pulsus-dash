// #410: a dashed lane's screen phases, pass 1 (`dash.rs`; `common.wgsl` is prepended, its view
// the Line item's): one fragment per capsule of the item's resident instances (row-major in an
// `Rg32Float` target), each capsule's screen length, CSS px, placed exactly as `line.wgsl`
// `stroke` places it (the row clip aside), and whether a piece starts there; a piece's first
// capsule adds the phase its hidden part gives it. `dash_scan.wgsl` then sums them along each
// piece.

// Per capsule: its instance (col, va, vb, flags) and its path flags (way, piece start, start
// phase, valid).
@group(1) @binding(0) var inst_tex: texture_2d<u32>;
@group(1) @binding(1) var path_tex: texture_2d<f32>;

@vertex
fn vs_full(@builtin(vertex_index) vi: u32) -> @builtin(position) vec4<f32> {
  let x = f32((vi << 1u) & 2u) * 2.0 - 1.0;
  let y = f32(vi & 2u) * 2.0 - 1.0;
  return vec4<f32>(x, y, 0.0, 1.0);
}

/// The capsule's screen length, CSS px (`line.wgsl` `stroke`'s ends before the row clip).
fn capsule_len(col: u32, va: f32, vb: f32, flags: u32) -> f32 {
  let kind = (flags >> 4u) & 3u;
  if (kind >= 2u) {
    return 0.0;
  }
  let lane = flags >> 16u;
  let z = view.lane_z0 + lane_pos(lane) * view.lane_dz;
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
  let da0 = device(xa, ya, z);
  let db0 = device(xbb, yb, z);
  return length(db0 - da0) / max(view.dpr, 1e-3);
}

@fragment
fn fs_len(@builtin(position) pos: vec4<f32>) -> @location(0) vec4<f32> {
  let p = vec2<u32>(pos.xy);
  let path = textureLoad(path_tex, p, 0);
  if (path.w < 0.5) {
    // Past the last capsule: a piece of its own.
    return vec4<f32>(0.0, 1.0, 0.0, 0.0);
  }
  let i = textureLoad(inst_tex, p, 0);
  let len = capsule_len(i.x, bitcast<f32>(i.y), bitcast<f32>(i.z), i.w);
  return vec4<f32>(len + select(0.0, path.z, path.y > 0.5), path.y, 0.0, 0.0);
}
