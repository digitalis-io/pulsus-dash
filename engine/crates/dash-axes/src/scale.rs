//! Value axes (T27-006; #408): stubs, so the tests compile (tests first).

use dash_scales::Range64;

/// TS `AxisScale`.
#[derive(Clone, Copy, Debug, Default, PartialEq, serde::Deserialize)]
#[serde(tag = "kind", rename_all = "lowercase")]
pub enum AxisScale {
    #[default]
    Linear,
    Log {
        base: f64,
    },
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

/// TS `AxisSpec['placement']`.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, serde::Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Placement {
    #[default]
    Auto,
    Hidden,
}

/// TS `AxisSpec`.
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
    #[serde(default)]
    pub decimals: Option<f64>,
    #[serde(default)]
    pub placement: Placement,
}

/// TS `AxisInput`.
#[derive(Clone, Debug, PartialEq)]
pub struct AxisInput<'a> {
    pub spec: Option<&'a AxisSpec>,
    pub pin: Option<Range64>,
    pub extent: Option<Range64>,
    pub positive: Option<Range64>,
    pub height: f64,
    pub label_height: f64,
    pub base: u32,
}

/// TS `AxisModel`.
#[derive(Clone, Debug, PartialEq)]
pub struct AxisModel {
    pub scale: AxisScale,
    pub min: f64,
    pub max: f64,
    pub lo: f64,
    pub hi: f64,
    pub ticks: Vec<f64>,
    pub at: Vec<f64>,
    pub fixed: bool,
}

pub fn to_scale(v: f64, _s: AxisScale) -> f64 {
    v
}

pub fn pow_scale(_base: f64, k: f64) -> f64 {
    k
}

pub fn resolve_axis(input: &AxisInput<'_>) -> AxisModel {
    let lo = input.extent.map_or(0.0, |e| e.lo.min(0.0));
    let hi = input.extent.map_or(0.0, |e| e.hi);
    AxisModel {
        scale: AxisScale::Linear,
        min: lo,
        max: hi,
        lo,
        hi,
        ticks: Vec::new(),
        at: Vec::new(),
        fixed: false,
    }
}

pub fn plot_units(v: f64, _axis: &AxisModel, _left: &AxisModel) -> f64 {
    v
}
