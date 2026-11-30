//! Visualisation specs (the TS `VisSpec` subset the engine draws now).

use dash_axes::VisKind;
use dash_scales::Range64;
use dash_units::Unit;

/// ADR-0020's `valueRange`.
#[derive(Clone, Copy, Debug, PartialEq, serde::Deserialize, serde::Serialize)]
pub struct ValueRange {
    pub min: f64,
    pub max: f64,
}

impl ValueRange {
    /// Some(self) when both ends are finite and min < max.
    pub fn validated(self) -> Option<Range64> {
        (self.min.is_finite() && self.max.is_finite() && self.min < self.max).then_some(Range64 {
            lo: self.min,
            hi: self.max,
        })
    }
}

fn max_series_default() -> u32 {
    500
}

fn glow_default() -> bool {
    true
}

/// A threshold's state (ADR-0022): its line's colour (T02-004).
#[derive(Clone, Copy, Debug, PartialEq, Eq, serde::Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum ThresholdState {
    Watch,
    Degraded,
    Failing,
}

/// One threshold line of a spec (TS `ThresholdLine`); its `label` is drawn with the engine's text
/// mark (#69 Part 1).
#[derive(Clone, Debug, PartialEq, serde::Deserialize)]
pub struct ThresholdLine {
    /// None: JSON `null`, which is what `JSON.stringify` writes for NaN and ±∞ (not drawn).
    pub value: Option<f64>,
    pub state: ThresholdState,
    #[serde(default)]
    pub label: String,
}

/// How thresholds are drawn (T27-007; T27 §5 `thresholdDisplay`).
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum ThresholdDisplay {
    #[default]
    Lines,
    Areas,
    LinesAndAreas,
    Off,
}

/// Which side of each step its area fills (T27-007; `thresholdDirection`).
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, serde::Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum ThresholdDirection {
    #[default]
    Above,
    Below,
}

/// A time region resolved to absolute ms by the app (T27 §5 `RegionBand`).
#[derive(Clone, Debug, PartialEq, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RegionBand {
    #[serde(default)]
    pub id: String,
    #[serde(default)]
    pub label: String,
    pub from_ms: f64,
    pub to_ms: f64,
}

/// A Y axis's side (T27 §5 `AxisSpec.side`).
#[derive(Clone, Copy, Debug, PartialEq, Eq, serde::Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum AxisSide {
    Left,
    Right,
}

/// A Y axis of the spec (T27 §5 `AxisSpec`): the engine reads its side and label (#69 Part 1).
#[derive(Clone, Debug, PartialEq, serde::Deserialize)]
pub struct AxisSpec {
    pub side: AxisSide,
    #[serde(default)]
    pub label: String,
}

/// A series' axis (T27 §5 `LineStyle.axis`).
#[derive(Clone, Copy, Debug, PartialEq, Eq, serde::Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum AxisPlacement {
    Left,
    Right,
    Hidden,
}

/// The part of a series' `LineStyle` the engine reads (#69 Part 1): its axis.
#[derive(Clone, Debug, Default, PartialEq, serde::Deserialize)]
pub struct SeriesStyle {
    #[serde(default)]
    pub axis: Option<AxisPlacement>,
}

/// The most threshold lines a frame draws, in spec order (TS `MAX_THRESHOLDS`, ADR-0022).
pub const MAX_THRESHOLDS: usize = 8;

/// The spec's threshold lines, the first [`MAX_THRESHOLDS`] kept (TS `thresholdsOf`).
fn first_eight<'de, D: serde::Deserializer<'de>>(d: D) -> Result<Vec<ThresholdLine>, D::Error> {
    let mut lines = <Vec<ThresholdLine> as serde::Deserialize>::deserialize(d)?;
    lines.truncate(MAX_THRESHOLDS);
    Ok(lines)
}

/// A line spec, parsed from the TS JSON.
#[derive(Clone, Debug, PartialEq, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LineSpec {
    pub unit: Unit,
    #[serde(default)]
    pub value_range: Option<ValueRange>,
    /// The first [`MAX_THRESHOLDS`] lines, in spec order (TS `thresholdsOf`).
    #[serde(default, deserialize_with = "first_eight")]
    pub thresholds: Vec<ThresholdLine>,
    /// The gradient area under 1–4 series (ADR-0036); absent = false (no area).
    #[serde(default)]
    pub area: bool,
    /// Every series' style (T27 §5, ADR-0043): the fill and the stack; absent = auto, no stack.
    #[serde(default)]
    pub style: crate::style::LineStyle,
    /// T27 §5 (#69 Part 1): how thresholds draw, and the side of their areas.
    #[serde(default)]
    pub threshold_display: ThresholdDisplay,
    /// Which side of each step its area fills, and which way the `scheme` fill's steps are worse.
    #[serde(default)]
    pub threshold_direction: ThresholdDirection,
    /// T27 §5: time regions, absolute (the app resolves them, `vis/regions.ts`).
    #[serde(default)]
    pub regions: Vec<RegionBand>,
    /// T27 §5: the Y axes; a `right` one takes the series whose style says so.
    #[serde(default)]
    pub axes: Vec<AxisSpec>,
    /// T27 §5: per series key, its style (the engine reads the axis).
    #[serde(default)]
    pub series_style: std::collections::BTreeMap<String, SeriesStyle>,
    /// The 3D lane labels' names by series key (16 lower-case hex digits): the 2D legend's display
    /// names (owner decision 2026-11-30); a series absent here is named by its label set.
    #[serde(default)]
    pub lane_names: std::collections::BTreeMap<String, String>,
    /// How the 3D lane labels lie (owner decision 2026-11-30, the workspace's "Labels" option):
    /// `along` the lanes (absent) or `facing` the camera.
    #[serde(default)]
    pub lane_labels: crate::lane_labels::Orientation,
    /// The 3D lines' halo (owner decision 2026-11-30); absent = on. The host sends false under
    /// forced colours.
    #[serde(default = "glow_default")]
    pub glow: bool,
    /// 500 while the interim cap holds (ADR-0014 §4).
    #[serde(skip, default = "max_series_default")]
    pub max_series: u32,
}

impl LineSpec {
    /// Whether the spec has a right axis (T27-006).
    pub fn right_axis(&self) -> bool {
        self.axes.iter().any(|a| a.side == AxisSide::Right)
    }

    pub fn new(unit: Unit) -> Self {
        Self {
            unit,
            value_range: None,
            thresholds: Vec::new(),
            area: false,
            style: crate::style::LineStyle::default(),
            threshold_display: ThresholdDisplay::Lines,
            threshold_direction: ThresholdDirection::Above,
            regions: Vec::new(),
            axes: Vec::new(),
            series_style: std::collections::BTreeMap::new(),
            lane_names: std::collections::BTreeMap::new(),
            lane_labels: crate::lane_labels::Orientation::Along,
            glow: true,
            max_series: max_series_default(),
        }
    }
}

/// A frame's spec. The line spec is much larger than the marker of an unsupported kind (its style
/// grew with T27, #405, #406); one spec per frame, set rarely and never copied per sample, so it is
/// not boxed.
#[allow(clippy::large_enum_variant)]
#[derive(Clone, Debug, PartialEq)]
pub enum VisSpec {
    Line(LineSpec),
    Unsupported(VisKind),
}

/// A spec the engine cannot read (plan #68 C1 §3.4).
#[derive(Debug, PartialEq, thiserror::Error)]
#[error("spec: {0}")]
pub struct SpecError(pub String);

impl VisSpec {
    /// The TS `VisSpec` JSON: `line` → [`LineSpec`] (unknown fields ignored), `bars`, `heatmap`
    /// and `stat` → `Unsupported`, anything else → [`SpecError`].
    pub fn from_json(json: &str) -> Result<Self, SpecError> {
        #[derive(serde::Deserialize)]
        struct Kind {
            kind: String,
        }
        let err = |e: serde_json::Error| SpecError(e.to_string());
        let Kind { kind } = serde_json::from_str(json).map_err(err)?;
        match kind.as_str() {
            "line" => serde_json::from_str::<LineSpec>(json)
                .map(VisSpec::Line)
                .map_err(err),
            "bars" => Ok(VisSpec::Unsupported(VisKind::Bars)),
            "heatmap" => Ok(VisSpec::Unsupported(VisKind::Heatmap)),
            "stat" => Ok(VisSpec::Unsupported(VisKind::Stat)),
            other => Err(SpecError(format!("unknown kind {other:?}"))),
        }
    }
}
