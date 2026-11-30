//! Colour by (T30): stub, implemented with #484.
use crate::spec::{AxisSide, ColourBy, ThresholdDirection, ThresholdLine, ThresholdState};

/// A value axis's scale.
#[derive(Clone, Copy, Debug, PartialEq)]
pub enum AxisScale {
    Linear,
    Log { base: f64 },
    Symlog { constant: f64 },
}

/// The stored option.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ColourOption {
    Auto,
    Series,
    Value,
    Thresholds,
}

pub fn ramp_coord(_v: f64, _scale: AxisScale, _lo: f64, _hi: f64) -> f64 {
    0.0
}

pub fn band_of(_v: f64, _lines: &[ThresholdLine], _dir: ThresholdDirection) -> Option<ThresholdState> {
    None
}

pub fn resolve(_o: ColourOption, _steps: bool, _axes: &[AxisSide], _forced: bool) -> (ColourBy, bool) {
    (ColourBy::default(), false)
}
