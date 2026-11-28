//! The range morph's reveal (TS `controller/morph.ts`): new data sweeps in from the left over
//! `motion.range-reveal` on `motion.easing-smooth`, with a glowing head on each series at the
//! sweep, over the line drawn before; then the line drawn before fades out over [`FADE_MS`].

use dash_axes::{PlotRect, ValueAxis};
use dash_marks::desc::OverlayShape;
use dash_tokens::Rgba8;
use dash_wire::Chunk;

use crate::FADE_MS;

/// The sweep's length, ms (`motion.range-reveal`).
pub const REVEAL_MS: f64 = dash_tokens::motion::RANGE_REVEAL as f64;

/// The four control values of a CSS `cubic-bezier(x1, y1, x2, y2)`; ease-in-out if unparsable.
fn control(text: &str) -> [f64; 4] {
    let inner = text
        .trim()
        .strip_prefix("cubic-bezier(")
        .and_then(|t| t.strip_suffix(')'));
    let parsed: Option<Vec<f64>> =
        inner.and_then(|t| t.split(',').map(|n| n.trim().parse().ok()).collect());
    match parsed.as_deref() {
        Some(&[a, b, c, d]) => [a, b, c, d],
        _ => [0.42, 0.0, 0.58, 1.0],
    }
}

/// A CSS cubic Bézier timing function at progress `x` (TS `bezier`): Newton, then bisection.
pub fn bezier(text: &str, x: f64) -> f64 {
    if x.is_nan() || x <= 0.0 {
        return 0.0;
    }
    if x >= 1.0 {
        return 1.0;
    }
    let [x1, y1, x2, y2] = control(text);
    let cx = 3.0 * x1;
    let bx = 3.0 * (x2 - x1) - cx;
    let ax = 1.0 - cx - bx;
    let cy = 3.0 * y1;
    let by = 3.0 * (y2 - y1) - cy;
    let ay = 1.0 - cy - by;
    let sx = |t: f64| ((ax * t + bx) * t + cx) * t;
    let sy = |t: f64| ((ay * t + by) * t + cy) * t;
    let dx = |t: f64| (3.0 * ax * t + 2.0 * bx) * t + cx;
    let mut t = x;
    for _ in 0..8 {
        let e = sx(t) - x;
        if e.abs() < 1e-7 {
            return sy(t);
        }
        let d = dx(t);
        if d.abs() < 1e-6 {
            break;
        }
        t -= e / d;
    }
    let (mut lo, mut hi) = (0.0, 1.0);
    t = x;
    for _ in 0..40 {
        let v = sx(t);
        if (v - x).abs() < 1e-7 {
            break;
        }
        if v < x {
            lo = t;
        } else {
            hi = t;
        }
        t = (lo + hi) / 2.0;
    }
    sy(t)
}

/// `motion.easing-smooth` at `x`.
pub fn smooth(x: f64) -> f64 {
    bezier(dash_tokens::motion::EASING_SMOOTH, x)
}

/// Where a transition is `elapsed` ms after it started.
#[derive(Clone, Copy, Debug, PartialEq)]
pub enum Phase {
    /// The new data is drawn left of this fraction of the plot (eased), the old one in full.
    Sweep(f64),
    /// The old data at `1 − t` over the crossfade; `after_sweep`: the new data at full opacity
    /// (a crossfade alone fades it in at `t`).
    Fade { t: f64, after_sweep: bool },
}

/// The phase of a transition with a `sweep_ms` sweep (0: a crossfade alone); None once over.
pub fn phase(elapsed: f64, sweep_ms: f64) -> Option<Phase> {
    let e = elapsed.max(0.0);
    if sweep_ms > 0.0 && e < sweep_ms {
        return Some(Phase::Sweep(smooth(e / sweep_ms)));
    }
    let t = ((e - sweep_ms.max(0.0)) / FADE_MS).clamp(0.0, 1.0);
    (t < 1.0).then_some(Phase::Fade {
        t,
        after_sweep: sweep_ms > 0.0,
    })
}

/// The first sample index of series `s` with `t ≥ x`.
fn lower_bound(chunk: &Chunk, s: usize, n: usize, x: f64) -> usize {
    let (mut lo, mut hi) = (0, n);
    while lo < hi {
        let mid = (lo + hi) / 2;
        if chunk.t_ms(s, mid) < x {
            lo = mid + 1;
        } else {
            hi = mid;
        }
    }
    lo
}

/// The value of series `s` at time `t`, linear between its neighbouring finite samples (TS
/// `valueAt`); NaN outside them.
pub fn value_at(chunk: &Chunk, s: usize, t: f64) -> f64 {
    let vs = chunk.series_values(s);
    let k = lower_bound(chunk, s, vs.len(), t);
    let Some(&v1) = vs.get(k) else {
        return f64::NAN;
    };
    let t1 = chunk.t_ms(s, k);
    if t1 == t {
        return v1;
    }
    let Some(&v0) = k.checked_sub(1).and_then(|j| vs.get(j)) else {
        return f64::NAN;
    };
    let t0 = chunk.t_ms(s, k - 1);
    if !(v0.is_finite() && v1.is_finite()) {
        return f64::NAN;
    }
    v0 + (v1 - v0) * (t - t0) / (t1 - t0)
}

/// Head glow discs, outer to inner: radius CSS px and opacity (Canvas 2D's `HEAD_GLOW`).
const HEAD_GLOW: [(f32, f32); 4] = [(10.0, 0.1), (6.0, 0.22), (3.5, 0.55), (2.0, 1.0)];

/// The glowing head of each shown series at CSS x `x` (time `t`): concentric discs in its colour,
/// for the series whose value there is finite and inside the plot.
pub fn head_shapes(
    chunk: &Chunk,
    colours: &[Rgba8],
    axis: &ValueAxis,
    plot: &PlotRect,
    x: f64,
    t: f64,
) -> Vec<OverlayShape> {
    let mut out = Vec::new();
    for (s, c) in colours.iter().enumerate() {
        let v = value_at(chunk, s, t);
        if !v.is_finite() {
            continue;
        }
        let y = axis.y(v);
        if !(y >= plot.y - 2.0 && y <= plot.y + plot.height + 2.0) {
            continue;
        }
        for (r, a) in HEAD_GLOW {
            let mut rgba = c.0;
            rgba[3] = (f32::from(rgba[3]) * a).round() as u8;
            out.push(OverlayShape::Disc {
                centre: [x as f32, y as f32],
                r_css: r,
                colour: Rgba8(rgba),
            });
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn smooth_parity() {
        assert_eq!(smooth(0.0), 0.0);
        assert_eq!(smooth(1.0), 1.0);
        // TS `smooth(0.5)` (`controller/morph.test.ts`).
        assert!((smooth(0.5) - 0.762_251).abs() < 1e-5, "{}", smooth(0.5));
        assert!((bezier("cubic-bezier(0, 0, 1, 1)", 0.3) - 0.3).abs() < 1e-6);
        assert_eq!(
            phase(0.0, 0.0),
            Some(Phase::Fade {
                t: 0.0,
                after_sweep: false
            })
        );
        assert_eq!(phase(REVEAL_MS + FADE_MS, REVEAL_MS), None);
    }
}
