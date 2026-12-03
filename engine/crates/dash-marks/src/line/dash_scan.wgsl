// #410: a dashed lane's screen phases, the scan (`dash.rs`): one Hillis–Steele step of a
// segmented inclusive sum over the capsules (row-major, `width` per row) at distance `d`: each
// keeps its own value where a piece starts at it or between, else adds the value `d` before it.
// After ⌈log₂ n⌉ steps each holds the path's screen length, CSS px, from its piece's start up to
// and including itself.

struct ScanU {
  d: u32,
  width: u32,
  pad: vec2<u32>,
};

@group(0) @binding(0) var<uniform> su: ScanU;
@group(0) @binding(1) var src: texture_2d<f32>;

@vertex
fn vs_full(@builtin(vertex_index) vi: u32) -> @builtin(position) vec4<f32> {
  let x = f32((vi << 1u) & 2u) * 2.0 - 1.0;
  let y = f32(vi & 2u) * 2.0 - 1.0;
  return vec4<f32>(x, y, 0.0, 1.0);
}

@fragment
fn fs_scan(@builtin(position) pos: vec4<f32>) -> @location(0) vec4<f32> {
  let p = vec2<u32>(pos.xy);
  let i = p.y * su.width + p.x;
  let cur = textureLoad(src, p, 0);
  if (i < su.d || cur.y > 0.5) {
    return cur;
  }
  let j = i - su.d;
  let prev = textureLoad(src, vec2<u32>(j % su.width, j / su.width), 0);
  return vec4<f32>(prev.x + cur.x, prev.y, 0.0, 0.0);
}
