// The styled fill (T27-003, T27-004; #405): a triangle list in CSS px, clipped to the plot on the
// CPU (`dash_scene::style`), each vertex with its straight-alpha sRGB colour, linear in y as the
// Canvas 2D gradient is. Positions go through view_proj (the line's camera, z 0) to device px.
// Right of the reveal's x (device px; f32 max: none) nothing is drawn: the range morph's sweep.

struct U {
  view_proj: mat4x4<f32>,
  device_px: vec2<f32>,
  reveal_x: f32,
  pad: f32,
  // T30-004: the value ramp: x 1 when on, y the LUT row's v, z and w the CSS rows of the domain's
  // low and high values. Each fragment takes the ramp at its row and keeps its vertex alpha.
  ramp: vec4<f32>,
};

@group(0) @binding(0) var<uniform> u: U;
@group(0) @binding(1) var ramp_tex: texture_2d<f32>;
@group(0) @binding(2) var ramp_smp: sampler;

struct VsOut {
  @builtin(position) pos: vec4<f32>,
  @location(0) colour: vec4<f32>,
  // The CSS row (linear in the value in 2D).
  @location(1) css_y: f32,
};

@vertex
fn vs(@location(0) p: vec2<f32>, @location(1) c: vec4<f32>) -> VsOut {
  let clip = u.view_proj * vec4<f32>(p.x, p.y, 0.0, 1.0);
  let ndc = clip.xy / clip.w;
  var out: VsOut;
  out.pos = vec4<f32>(ndc.x, ndc.y, 0.0, 1.0);
  out.colour = c;
  out.css_y = p.y;
  return out;
}

@fragment
fn fs(in: VsOut) -> @location(0) vec4<f32> {
  if (in.pos.x > u.reveal_x) {
    discard;
  }
  let t = clamp((u.ramp.z - in.css_y) / (u.ramp.z - u.ramp.w), 0.0, 1.0);
  let r = textureSampleLevel(ramp_tex, ramp_smp, vec2<f32>((t * 255.0 + 0.5) / 256.0, u.ramp.y), 0.0);
  return vec4<f32>(select(in.colour.rgb, r.rgb, u.ramp.x > 0.5), in.colour.a);
}
