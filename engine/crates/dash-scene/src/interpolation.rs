//! Interpolation and missing data (T27-002; #407): stubs, so the tests compile (tests first).

use crate::style::{LineStyle, Pt};

/// TS `Interpolation`.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum Interpolation {
    #[default]
    Linear,
    Smooth,
    StepBefore,
    StepAfter,
}

/// TS `NullsStyle`.
#[derive(Clone, Copy, Debug, Default, PartialEq, serde::Deserialize)]
#[serde(tag = "mode", rename_all = "camelCase")]
pub enum Nulls {
    #[default]
    Gap,
    Zero,
    Connect {
        #[serde(rename = "belowMs", default)]
        below_ms: Option<f64>,
    },
}

/// TS `Seg`.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Seg {
    pub x0: f64,
    pub y0: f64,
    pub x1: f64,
    pub y1: f64,
}

/// TS `MissingOut`.
#[derive(Clone, Debug, PartialEq)]
pub struct MissingOut {
    pub ts: Vec<f64>,
    pub top: Vec<f64>,
    pub base: Option<Vec<f64>>,
    pub raw: Vec<f64>,
}

pub fn gap_above_of(_style: &LineStyle) -> Option<f64> {
    None
}

pub fn transforms_missing(_style: &LineStyle) -> bool {
    false
}

pub fn zero_nulls(vs: &[f64]) -> Vec<f64> {
    vs.to_vec()
}

pub fn missing_data(
    ts: &[f64],
    top: &[f64],
    base: Option<&[f64]>,
    raw: &[f64],
    _nulls: Nulls,
    _gap_above_ms: Option<f64>,
) -> MissingOut {
    MissingOut {
        ts: ts.to_vec(),
        top: top.to_vec(),
        base: base.map(<[f64]>::to_vec),
        raw: raw.to_vec(),
    }
}

pub fn smooth_tangents(segs: &[Seg], _linked: &[bool]) -> (Vec<f64>, Vec<f64>) {
    (vec![0.0; segs.len()], vec![0.0; segs.len()])
}

pub fn interpolate_pieces(pieces: &[Vec<Pt>], _mode: Interpolation) -> Vec<Vec<Pt>> {
    pieces.to_vec()
}
