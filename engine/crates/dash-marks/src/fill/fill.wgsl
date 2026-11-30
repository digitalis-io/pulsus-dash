// The styled fill (T27-003, T27-004; #405): a triangle list in CSS px, clipped to the plot on the
// CPU (`dash_scene::style`), each vertex with its straight-alpha sRGB colour, linear in y as the
// Canvas 2D gradient is. Positions go through view_proj (the line's camera, z 0) to device px.
// Right of the reveal's x (device px; f32 max: none) nothing is drawn: the range morph's sweep.

struct U {
  view_proj: mat4x4<f32>,
  device_px: vec2<f32>,
  reveal_x: f32,
  pad: f32,
};

@group(0) @binding(0) var<uniform> u: U;

struct VsOut {
  @builtin(position) pos: vec4<f32>,
  @location(0) colour: vec4<f32>,
};

@vertex
fn vs(@location(0) p: vec2<f32>, @location(1) c: vec4<f32>) -> VsOut {
  let clip = u.view_proj * vec4<f32>(p.x, p.y, 0.0, 1.0);
  let ndc = clip.xy / clip.w;
  var out: VsOut;
  out.pos = vec4<f32>(ndc.x, ndc.y, 0.0, 1.0);
  out.colour = c;
  return out;
}

@fragment
fn fs(in: VsOut) -> @location(0) vec4<f32> {
  if (in.pos.x > u.reveal_x) {
    discard;
  }
  return in.colour;
}
