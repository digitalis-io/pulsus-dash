// The overlay (plan #68 C2b §3.2): one instanced quad per shape, in device px (CSS px × dpr), no
// view_proj. A rect's coverage is the pixel's box overlap per axis, multiplied; a disc's is
// clamp(r·dpr + 0.5 − d, 0, 1); a segment's (#406, the draw styles) is clamp(r + 0.5 − d⊥, 0, 1)
// along it, a disc's past a round end and the box overlap past a butt end. Straight alpha, blended
// as the line pipeline blends. Right of `reveal_x` (device px; f32 max: none) nothing is drawn.

struct U {
    device_px: vec2<f32>,
    dpr: f32,
    reveal_x: f32,
};

@group(0) @binding(0) var<uniform> u: U;

struct VsOut {
    @builtin(position) pos: vec4<f32>,
    // Rect: x0, y0, x1, y1; disc: cx, cy, r, 0; segment: ax, ay, bx, by (device px).
    @location(0) @interpolate(flat) geom: vec4<f32>,
    @location(1) @interpolate(flat) colour: vec4<f32>,
    @location(2) @interpolate(flat) kind: f32,
    // Segment: half width (device px), round start, round end (1 or 0).
    @location(3) @interpolate(flat) extra: vec3<f32>,
};

@vertex
fn vs(
    @builtin(vertex_index) vi: u32,
    @location(0) g: vec4<f32>,
    @location(1) c: vec4<f32>,
    @location(2) k: f32,
    @location(3) e: vec3<f32>,
) -> VsOut {
    var geom: vec4<f32>;
    var lo: vec2<f32>;
    var hi: vec2<f32>;
    if (k < 0.5) {
        let a = g.xy * u.dpr;
        let b = (g.xy + g.zw) * u.dpr;
        geom = vec4<f32>(a, b);
        lo = floor(a);
        hi = ceil(b);
    } else if (k < 1.5) {
        let centre = g.xy * u.dpr;
        let r = g.z * u.dpr;
        geom = vec4<f32>(centre, r, 0.0);
        lo = floor(centre - vec2<f32>(r + 1.0, r + 1.0));
        hi = ceil(centre + vec2<f32>(r + 1.0, r + 1.0));
    } else {
        let a = g.xy * u.dpr;
        let b = g.zw * u.dpr;
        let r = e.x * u.dpr + 1.0;
        geom = vec4<f32>(a, b);
        lo = floor(min(a, b) - vec2<f32>(r, r));
        hi = ceil(max(a, b) + vec2<f32>(r, r));
    }
    var corners = array<vec2<f32>, 6>(
        vec2<f32>(0.0, 0.0),
        vec2<f32>(1.0, 0.0),
        vec2<f32>(0.0, 1.0),
        vec2<f32>(0.0, 1.0),
        vec2<f32>(1.0, 0.0),
        vec2<f32>(1.0, 1.0),
    );
    let p = mix(lo, hi, corners[vi]);
    var out: VsOut;
    out.pos = vec4<f32>(p.x / u.device_px.x * 2.0 - 1.0, 1.0 - p.y / u.device_px.y * 2.0, 0.0, 1.0);
    out.geom = geom;
    out.colour = c;
    out.kind = k;
    out.extra = vec3<f32>(e.x * u.dpr, e.y, e.z);
    return out;
}

// A segment's coverage at p: a disc's past a round end, the box overlap past a butt end, and
// clamp(r + 0.5 − |d⊥|, 0, 1) across it.
fn segment_cov(p: vec2<f32>, a: vec2<f32>, b: vec2<f32>, r: f32, round_a: bool, round_b: bool) -> f32 {
    let d = b - a;
    let len = length(d);
    if (len < 1e-6) {
        if (round_a || round_b) {
            return clamp(r + 0.5 - distance(p, a), 0.0, 1.0);
        }
        return 0.0;
    }
    let dir = d / len;
    let along = dot(p - a, dir);
    let across = abs(dot(p - a, vec2<f32>(-dir.y, dir.x)));
    if (along < 0.0 && round_a) {
        return clamp(r + 0.5 - distance(p, a), 0.0, 1.0);
    }
    if (along > len && round_b) {
        return clamp(r + 0.5 - distance(p, b), 0.0, 1.0);
    }
    var cov = clamp(r + 0.5 - across, 0.0, 1.0);
    if (!round_a) {
        cov = cov * clamp(along + 0.5, 0.0, 1.0);
    }
    if (!round_b) {
        cov = cov * clamp(len - along + 0.5, 0.0, 1.0);
    }
    return cov;
}

@fragment
fn fs(in: VsOut) -> @location(0) vec4<f32> {
    let p = in.pos.xy;
    if (p.x > u.reveal_x) {
        discard;
    }
    var cov: f32;
    if (in.kind < 0.5) {
        let ox = clamp(min(p.x + 0.5, in.geom.z) - max(p.x - 0.5, in.geom.x), 0.0, 1.0);
        let oy = clamp(min(p.y + 0.5, in.geom.w) - max(p.y - 0.5, in.geom.y), 0.0, 1.0);
        cov = ox * oy;
    } else if (in.kind < 1.5) {
        cov = clamp(in.geom.z + 0.5 - distance(p, in.geom.xy), 0.0, 1.0);
    } else {
        cov = segment_cov(p, in.geom.xy, in.geom.zw, in.extra.x, in.extra.y > 0.5, in.extra.z > 0.5);
    }
    return vec4<f32>(in.colour.rgb, in.colour.a * cov);
}
