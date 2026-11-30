//! Value axes (T27-006, T27-010; #408): the Rust mirror of the client's `vis/axes.ts`
//! (`resolveAxis`, `toScale`, `powScale`, `plotUnits`, `axisExclusions`), operation for operation
//! in f64, checked against the same `engine/fixtures/axes.json` (every domain end, tick and label
//! exactly; scale positions within 1e-12, the logarithms being each runtime's own).
//!
//! An axis model holds its domain in data units (`min`, `max`: the summary, the pin, the tick
//! labels) and in scale units (`lo`, `hi`: where the marks are drawn). The series are drawn in the
//! left axis's scale units, the plot units ([`plot_units`]): a left-bound series at `to_scale(v)`,
//! a right-bound one mapped from the right axis's scale units onto the left's, so the line, fill,
//! shapes and hover all keep one linear y mapping; the 3D forms (#69, #410) read the same.
//!
//! - **Linear**: the value ticks over [min(0, data min), data max]; soft limits widen that extent
//!   only; a hard limit fixes its end (the other stays nice), the ticks those inside (the pin's
//!   rule).
//! - **Log** (base 2 or 10): values ≤ 0 have no position; the auto domain is the whole powers
//!   around the positive data, [b^k0, b^k1] with k1 > k0; ticks at whole exponents, every m-th one
//!   (k mod m) for the smallest m whose labels clear a label line and 2 px.
//! - **Symlog** (base 10, threshold c > 0): sign(v)·log₁₀(1 + |v|/c); candidates 0 and ±c·10^k,
//!   the auto domain widened out to the nearest; ticks 0 and, outward on each side, each candidate
//!   that clears the last one kept.
//!
//! The #93 pin (data units) wins over every limit; a pin a log axis cannot show (min ≤ 0) is
//! ignored.

use dash_scales::{Range64, extreme_ticks, js_pow::pow10, tick_y, value_ticks};

/// The most candidate exponents an axis considers on each side.
const MAX_EXP: i32 = 400;

/// A value axis's scale (TS `AxisScale`).
#[derive(Clone, Copy, Debug, Default, PartialEq, serde::Deserialize)]
#[serde(tag = "kind", rename_all = "lowercase")]
pub enum AxisScale {
    #[default]
    Linear,
    /// Base 2 or 10 (any other base reads as 10).
    Log { base: f64 },
    Symlog {
        #[serde(rename = "linearThreshold")]
        linear_threshold: f64,
    },
}

/// TS `AxisSpec['side']`.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, serde::Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Side {
    #[default]
    Left,
    Right,
}

/// TS `AxisSpec['placement']`: `hidden` scales its series with no tick band.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, serde::Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Placement {
    #[default]
    Auto,
    Hidden,
}

/// A value axis (TS `AxisSpec`, T27 §5), data units.
#[derive(Clone, Debug, Default, PartialEq, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AxisSpec {
    pub side: Side,
    #[serde(default)]
    pub scale: AxisScale,
    #[serde(default)]
    pub soft_min: Option<f64>,
    #[serde(default)]
    pub soft_max: Option<f64>,
    #[serde(default)]
    pub min: Option<f64>,
    #[serde(default)]
    pub max: Option<f64>,
    #[serde(default)]
    pub label: String,
    /// The tick labels' fraction digits; None = the unit's three significant digits.
    #[serde(default)]
    pub decimals: Option<f64>,
    #[serde(default)]
    pub placement: Placement,
}

/// What [`resolve_axis`] reads (TS `AxisInput`).
#[derive(Clone, Debug, PartialEq)]
pub struct AxisInput<'a> {
    /// The stored axis; None = a linear auto axis.
    pub spec: Option<&'a AxisSpec>,
    /// The #93 pin, data units (the left axis only).
    pub pin: Option<Range64>,
    /// The finite extent of the axis's drawn values (and the left axis's thresholds).
    pub extent: Option<Range64>,
    /// The smallest and largest drawn value > 0 (log).
    pub positive: Option<Range64>,
    pub height: f64,
    pub label_height: f64,
    /// The unit's tick base (1000 or 1024).
    pub base: u32,
}

/// An axis laid out on a plot (TS `AxisModel`).
#[derive(Clone, Debug, PartialEq)]
pub struct AxisModel {
    pub scale: AxisScale,
    /// The domain in data units.
    pub min: f64,
    pub max: f64,
    /// The domain in scale units, lo < hi.
    pub lo: f64,
    pub hi: f64,
    /// The ticks in data units and their scale positions.
    pub ticks: Vec<f64>,
    pub at: Vec<f64>,
    /// A hard limit or the pin fixes an end: the marks are clipped to the plot.
    pub fixed: bool,
}

fn is_ten(base: f64) -> bool {
    base != 2.0
}

/// TS `toScale`: the scale position of `v`; NaN where the scale has none (≤ 0 on log).
pub fn to_scale(v: f64, s: AxisScale) -> f64 {
    match s {
        AxisScale::Linear => v,
        AxisScale::Log { base } => {
            if v.partial_cmp(&0.0) != Some(std::cmp::Ordering::Greater) {
                return f64::NAN;
            }
            if is_ten(base) { v.log10() } else { v.log2() }
        }
        AxisScale::Symlog { linear_threshold } => {
            if v == 0.0 || v.is_nan() {
                return v;
            }
            let u = (1.0 + v.abs() / linear_threshold).log10();
            if v < 0.0 { -u } else { u }
        }
    }
}

/// TS `powScale`: b^k for a whole k, `pow10` for 10, exact doubling for 2.
pub fn pow_scale(base: f64, k: f64) -> f64 {
    if is_ten(base) {
        return pow10(k);
    }
    let mut x = 1.0f64;
    let mut i = 0.0;
    if k >= 0.0 {
        while i < k && x < f64::INFINITY {
            x *= 2.0;
            i += 1.0;
        }
    } else {
        while i < -k && x > 0.0 {
            x /= 2.0;
            i += 1.0;
        }
    }
    x
}

fn log_b(v: f64, base: f64) -> f64 {
    if is_ten(base) { v.log10() } else { v.log2() }
}

/// The largest whole k with b^k ≤ v (v > 0, finite).
fn floor_exp(v: f64, base: f64) -> f64 {
    let mut k = log_b(v, base).floor();
    while pow_scale(base, k) > v {
        k -= 1.0;
    }
    while pow_scale(base, k + 1.0) <= v {
        k += 1.0;
    }
    k
}

/// The smallest whole k with b^k ≥ v (v > 0, finite).
fn ceil_exp(v: f64, base: f64) -> f64 {
    let mut k = log_b(v, base).ceil();
    while pow_scale(base, k) < v {
        k += 1.0;
    }
    while pow_scale(base, k - 1.0) >= v {
        k -= 1.0;
    }
    k
}

/// Whether two scale positions are a label line and 2 px apart on the plot.
fn clear(a: f64, b: f64, lo: f64, hi: f64, input: &AxisInput<'_>) -> bool {
    let y0 = tick_y(a, lo, hi, 0.0, input.height);
    let y1 = tick_y(b, lo, hi, 0.0, input.height);
    (y0 - y1).abs() >= input.label_height + 2.0
}

/// TS `valueTicks`: the nice ticks, else the extreme ticks.
fn ticks_over(lo: f64, hi: f64, input: &AxisInput<'_>) -> (f64, f64, Vec<f64>) {
    match value_ticks(lo, hi, input.height, input.label_height, input.base) {
        Some(vt) => (vt.min, vt.max, vt.ticks),
        None => {
            let vt = extreme_ticks(lo, hi, input.height, input.label_height);
            (vt.min, vt.max, vt.ticks)
        }
    }
}

/// A linear axis over exactly [min, max]: that range's ticks inside it (the pin's rule).
fn fixed_linear(min: f64, max: f64, input: &AxisInput<'_>) -> AxisModel {
    let tol = 1e-9 * (max - min);
    let ticks: Vec<f64> = ticks_over(min, max, input)
        .2
        .into_iter()
        .filter(|t| *t >= min - tol && *t <= max + tol)
        .collect();
    AxisModel {
        scale: AxisScale::Linear,
        min,
        max,
        lo: min,
        hi: max,
        at: ticks.clone(),
        ticks,
        fixed: true,
    }
}

fn linear_axis(input: &AxisInput<'_>) -> AxisModel {
    let s = input.spec;
    if let Some(p) = input.pin {
        return fixed_linear(p.lo, p.hi, input);
    }
    let mut lo = input.extent.map_or(0.0, |e| e.lo).min(0.0);
    let mut hi = input.extent.map_or(0.0, |e| e.hi);
    if let Some(v) = s.and_then(|s| s.soft_min) {
        lo = lo.min(v);
    }
    if let Some(v) = s.and_then(|s| s.soft_max) {
        hi = hi.max(v);
    }
    let hard_min = s.and_then(|s| s.min);
    let hard_max = s.and_then(|s| s.max);
    if let Some(v) = hard_min {
        lo = v;
    }
    if let Some(v) = hard_max {
        hi = v;
    }
    let (vmin, vmax, ticks) = ticks_over(lo, hi, input);
    if hard_min.is_none() && hard_max.is_none() {
        return AxisModel {
            scale: AxisScale::Linear,
            min: vmin,
            max: vmax,
            lo: vmin,
            hi: vmax,
            at: ticks.clone(),
            ticks,
            fixed: false,
        };
    }
    fixed_linear(hard_min.unwrap_or(vmin), hard_max.unwrap_or(vmax), input)
}

/// `v` when it is a usable log limit (> 0).
fn log_limit(v: Option<f64>) -> Option<f64> {
    v.filter(|v| *v > 0.0)
}

fn log_axis(input: &AxisInput<'_>, base: f64) -> AxisModel {
    let scale = AxisScale::Log { base };
    let s = input.spec;
    let mut pmin = input.positive.map(|p| p.lo);
    let mut pmax = input.positive.map(|p| p.hi);
    if let Some(v) = log_limit(s.and_then(|s| s.soft_min)) {
        pmin = Some(pmin.map_or(v, |p| p.min(v)));
    }
    if let Some(v) = log_limit(s.and_then(|s| s.soft_max)) {
        pmax = Some(pmax.map_or(v, |p| p.max(v)));
    }
    let first = pmin.or(pmax).unwrap_or(1.0);
    let k0 = floor_exp(first, base);
    let mut k1 = ceil_exp(pmax.unwrap_or(first), base);
    if k1 <= k0 {
        k1 = k0 + 1.0;
    }
    let pin = input.pin.filter(|p| p.lo > 0.0);
    let (mut min, mut max) = (pow_scale(base, k0), pow_scale(base, k1));
    let (mut lo, mut hi) = (k0, k1);
    let mut fixed = false;
    let hard_min = match pin {
        Some(p) => Some(p.lo),
        None => log_limit(s.and_then(|s| s.min)),
    };
    let hard_max = match pin {
        Some(p) => Some(p.hi),
        None => log_limit(s.and_then(|s| s.max)),
    };
    if let Some(v) = hard_min {
        min = v;
        lo = to_scale(min, scale);
        fixed = true;
    }
    if let Some(v) = hard_max {
        max = v;
        hi = to_scale(max, scale);
        fixed = true;
    }
    let f_min = floor_exp(min, base);
    let k_first = if pow_scale(base, f_min) < min {
        f_min + 1.0
    } else {
        f_min
    };
    let k_last = floor_exp(max, base);
    let mut ks = Vec::new();
    let mut k = k_first;
    while k <= k_last && ks.len() <= 2 * MAX_EXP as usize {
        ks.push(k);
        k += 1.0;
    }
    let mut kept = ks.clone();
    for m in 1..=ks.len().max(1) {
        let m = m as f64;
        kept = ks
            .iter()
            .copied()
            .filter(|k| ((k % m) + m) % m == 0.0)
            .collect();
        if kept.windows(2).all(|w| clear(w[0], w[1], lo, hi, input)) {
            break;
        }
    }
    AxisModel {
        scale,
        min,
        max,
        lo,
        hi,
        ticks: kept.iter().map(|k| pow_scale(base, *k)).collect(),
        at: kept,
        fixed,
    }
}

/// The symlog candidate outward of `x`: 0, or ±(the smallest c·10^k ≥ |x|, k ≥ 0).
fn symlog_out(x: f64, c: f64) -> f64 {
    if x == 0.0 {
        return 0.0;
    }
    let a = x.abs();
    let mut k = 0;
    while c * pow10(f64::from(k)) < a && k < MAX_EXP {
        k += 1;
    }
    let v = c * pow10(f64::from(k));
    if x < 0.0 { -v } else { v }
}

fn symlog_axis(input: &AxisInput<'_>, c: f64) -> AxisModel {
    let scale = AxisScale::Symlog {
        linear_threshold: c,
    };
    let s = input.spec;
    let (min, max, fixed) = match input.pin {
        Some(p) => (p.lo, p.hi, true),
        None => {
            let mut lo = input.extent.map_or(0.0, |e| e.lo).min(0.0);
            let mut hi = input.extent.map_or(0.0, |e| e.hi);
            if let Some(v) = s.and_then(|s| s.soft_min) {
                lo = lo.min(v);
            }
            if let Some(v) = s.and_then(|s| s.soft_max) {
                hi = hi.max(v);
            }
            let mut min = symlog_out(lo, c);
            let mut max = symlog_out(hi, c);
            if max.partial_cmp(&min) != Some(std::cmp::Ordering::Greater) {
                max = min + c;
            }
            let hard_min = s.and_then(|s| s.min);
            let hard_max = s.and_then(|s| s.max);
            if let Some(v) = hard_min {
                min = v;
            }
            if let Some(v) = hard_max {
                max = v;
            }
            (min, max, hard_min.is_some() || hard_max.is_some())
        }
    };
    let lo = to_scale(min, scale);
    let hi = to_scale(max, scale);
    let at = |v: f64| to_scale(v, scale);
    let zero = min <= 0.0 && max >= 0.0;
    let side = |sign: f64| {
        let mut out = Vec::new();
        let mut last = zero.then_some(0.0);
        for k in 0..=MAX_EXP {
            let v = sign * c * pow10(f64::from(k));
            if if sign > 0.0 { v > max } else { v < min } {
                break;
            }
            if if sign > 0.0 { v < min } else { v > max } {
                continue;
            }
            if last.is_none_or(|l| clear(at(l), at(v), lo, hi, input)) {
                out.push(v);
                last = Some(v);
            }
        }
        out
    };
    let mut ticks: Vec<f64> = side(-1.0).into_iter().rev().collect();
    if zero {
        ticks.push(0.0);
    }
    ticks.extend(side(1.0));
    AxisModel {
        scale,
        min,
        max,
        lo,
        hi,
        at: ticks.iter().map(|v| at(*v)).collect(),
        ticks,
        fixed,
    }
}

/// TS `resolveAxis`: the axis of `input` (see the module comment).
pub fn resolve_axis(input: &AxisInput<'_>) -> AxisModel {
    match input.spec.map(|s| s.scale).unwrap_or_default() {
        AxisScale::Linear => linear_axis(input),
        AxisScale::Log { base } => log_axis(input, base),
        AxisScale::Symlog { linear_threshold } => symlog_axis(input, linear_threshold),
    }
}

/// TS `plotUnits`: `v` on a series of `axis`, in the plot units of `left` (`axis` is `left` when
/// they are the same model).
pub fn plot_units(v: f64, axis: &AxisModel, left: &AxisModel) -> f64 {
    let u = to_scale(v, axis.scale);
    if std::ptr::eq(axis, left) {
        return u;
    }
    left.lo + (u - axis.lo) * (left.hi - left.lo) / (axis.hi - axis.lo)
}

/// TS `Exclusions`: what an axis does not show.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct Exclusions {
    pub non_positive: u32,
    pub outside: u32,
}

/// TS `axisExclusions`: the finite values `(t, v)` inside `[from, to]` that `axis` does not
/// show: ≤ 0 on log; outside [min, max] when a hard limit (not the pin) fixes it.
pub fn axis_exclusions(
    samples: impl Iterator<Item = (f64, f64)>,
    window: Range64,
    axis: &AxisModel,
    pinned: bool,
    out: &mut Exclusions,
) {
    let log = matches!(axis.scale, AxisScale::Log { .. });
    let fixed = axis.fixed && !pinned;
    for (t, v) in samples {
        if !(t >= window.lo && t <= window.hi) || !v.is_finite() {
            continue;
        }
        if log && v.partial_cmp(&0.0) != Some(std::cmp::Ordering::Greater) {
            out.non_positive += 1;
        } else if fixed && (v < axis.min || v > axis.max) {
            out.outside += 1;
        }
    }
}
