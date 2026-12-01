//! Colour by (T30, ADR-0056), as the client's `vis/colourBy.ts`: the colour source of each view
//! (T30-001), a value's place on the value ramp along its axis scale (T30-002) and its threshold
//! band (T30-003). The ramp's LUT is `dash_tokens::value_ramp_lut`. Both sides are held to
//! `engine/fixtures/colour-by.json` (`unit:colour-by`).

use crate::spec::{
    AxisSide, ColourBy, ColourSource, ThresholdDirection, ThresholdLine, ThresholdState,
};

/// A value axis's scale (T27-006): the ramp follows it (T30-002).
#[derive(Clone, Copy, Debug, PartialEq)]
pub enum AxisScale {
    Linear,
    Log { base: f64 },
    Symlog { constant: f64 },
}

/// The stored `colourBy` option (board spec v27); absent is `Auto`.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub enum ColourOption {
    #[default]
    Auto,
    Series,
    Value,
    Thresholds,
}

/// The sources before forced colours (T30-001's table).
fn unforced(o: ColourOption, steps: bool) -> (ColourSource, ColourSource) {
    let banded = if steps {
        ColourSource::Thresholds
    } else {
        ColourSource::Value
    };
    match o {
        // 3D: the legend's colours, each threshold's state colour above it (owner decision
        // 2026-12-01); the series colours without a step.
        ColourOption::Auto if steps => (ColourSource::Series, ColourSource::SeriesThresholds),
        ColourOption::Auto => (ColourSource::Series, ColourSource::Series),
        ColourOption::Series => (ColourSource::Series, ColourSource::Series),
        ColourOption::Value => (ColourSource::Value, ColourSource::Value),
        ColourOption::Thresholds => (banded, banded),
    }
}

/// T30-001 (TS `resolveColourBy` and `bandPatternsOf`): each view's source on the primary axis
/// (left, or right when every axis is on the right), and whether forced colours pattern the bands.
pub fn resolve(o: ColourOption, steps: bool, axes: &[AxisSide], forced: bool) -> (ColourBy, bool) {
    let axis = if !axes.is_empty() && axes.iter().all(|a| *a == AxisSide::Right) {
        AxisSide::Right
    } else {
        AxisSide::Left
    };
    let (d2, d3) = unforced(o, steps);
    if forced {
        let by = ColourBy {
            d2: ColourSource::Series,
            d3: ColourSource::Series,
            axis,
        };
        return (by, steps && d2 == ColourSource::Thresholds);
    }
    (ColourBy { d2, d3, axis }, false)
}

/// s(v) of `scale` (TS `scaled`): NaN where the scale has no value (log of v ≤ 0).
pub fn scaled(v: f64, scale: AxisScale) -> f64 {
    match scale {
        AxisScale::Linear => v,
        AxisScale::Log { base } => {
            if v > 0.0 {
                v.ln() / base.ln()
            } else {
                f64::NAN
            }
        }
        AxisScale::Symlog { constant } => {
            let c = if constant > 0.0 { constant } else { 1.0 };
            let s = if v > 0.0 {
                1.0
            } else if v < 0.0 {
                -1.0
            } else {
                0.0
            };
            s * (1.0 + v.abs() / c).log10()
        }
    }
}

/// T30-002 (TS `rampCoord`): clamp((s(v) − s(lo)) / (s(hi) − s(lo)), 0, 1); 0.5 when the domain
/// is a point; NaN for a value without one.
pub fn ramp_coord(v: f64, scale: AxisScale, lo: f64, hi: f64) -> f64 {
    let sv = scaled(v, scale);
    if sv.is_nan() {
        return f64::NAN;
    }
    let (lo, hi) = (scaled(lo, scale), scaled(hi, scale));
    if !(lo.is_finite() && hi.is_finite()) || hi == lo {
        return 0.5;
    }
    ((sv - lo) / (hi - lo)).clamp(0.0, 1.0)
}

/// T30-003 (TS `bandOf`): the most severe step `v` crosses (None: the base, `ok`).
pub fn band_of(v: f64, lines: &[ThresholdLine], dir: ThresholdDirection) -> Option<ThresholdState> {
    crate::style::step_state(lines, dir, v)
}

/// Whether a spec's threshold lines have a step beyond the base (a finite value).
pub fn has_steps(lines: &[ThresholdLine]) -> bool {
    lines.iter().any(|l| l.value.is_some_and(f64::is_finite))
}
