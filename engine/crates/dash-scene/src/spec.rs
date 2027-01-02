//! Visualisation specs (the TS `VisSpec` subset the engine draws now).

use dash_axes::VisKind;
pub use dash_axes::scale::{AxisScale, Placement, ScaleSpec};
use dash_scales::Range64;
use dash_tokens::OTHER_COLOUR;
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
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, serde::Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum AxisSide {
    #[default]
    Left,
    Right,
}

/// A Y axis of the spec (T27 §5 `AxisSpec`, T27-006): its side and label (#69 Part 1), its
/// scale, soft and hard limits, tick decimals and placement (#408), and its unit (ADR-0071, #421). An absent member is its default:
/// linear, no limits, the unit's three significant digits, `auto`. Data units.
#[derive(Clone, Debug, PartialEq, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AxisSpec {
    pub side: AxisSide,
    #[serde(default)]
    pub label: String,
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
    /// The tick labels' fraction digits; None = the unit's three significant digits.
    #[serde(default)]
    pub decimals: Option<f64>,
    #[serde(default)]
    pub placement: Placement,
    /// The tick labels' unit (ADR-0071, #421: its first visible field's); None = the line's.
    #[serde(default)]
    pub unit: Option<dash_units::Unit>,
}

impl AxisSpec {
    /// A linear axis on `side` with no limits and no label.
    pub fn new(side: AxisSide) -> Self {
        Self {
            side,
            label: String::new(),
            scale: AxisScale::Linear,
            soft_min: None,
            soft_max: None,
            min: None,
            max: None,
            decimals: None,
            placement: Placement::Auto,
            unit: None,
        }
    }

    /// The scale and limits `dash_axes::scale::resolve_axis` reads.
    pub fn scale_spec(&self) -> ScaleSpec {
        ScaleSpec {
            scale: self.scale,
            soft_min: self.soft_min,
            soft_max: self.soft_max,
            min: self.min,
            max: self.max,
        }
    }

    /// Whether the axis is today's linear auto axis with the unit's digits (#69 Part 1's picture):
    /// no scale, limit, decimals or hidden placement of #408.
    pub fn is_plain(&self) -> bool {
        self.scale == AxisScale::Linear
            && self.soft_min.is_none()
            && self.soft_max.is_none()
            && self.min.is_none()
            && self.max.is_none()
            && self.decimals.is_none()
            && self.placement == Placement::Auto
    }
}

/// What colours a line in one view (T30-001, ADR-0056): its series colours, the value ramp, the
/// threshold bands, or (3D, owner decision 2026-12-01) the series colours in the base band and
/// each threshold's state colour above it.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum ColourSource {
    #[default]
    Series,
    Value,
    Thresholds,
    SeriesThresholds,
}

/// The seam's `colourBy` (ADR-0056): the source the main thread resolved for each view and the
/// value axis it applies to (the other axis keeps series colours).
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, serde::Deserialize)]
pub struct ColourBy {
    pub d2: ColourSource,
    pub d3: ColourSource,
    #[serde(default)]
    pub axis: AxisSide,
}

/// The seam's `colourDomain` (T30-002): the ramp's [lo, hi] in raw values.
#[derive(Clone, Copy, Debug, PartialEq, serde::Deserialize)]
pub struct ColourDomain {
    pub lo: f64,
    pub hi: f64,
}

/// A series' axis (T27 §5 `SeriesStyle.axis`).
#[derive(Clone, Copy, Debug, PartialEq, Eq, serde::Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum AxisPlacement {
    Left,
    Right,
    Hidden,
}

/// A series' entry in `seriesStyle` (T27 §5): the axis it is drawn on (T27-006: `hidden` draws it on
/// the left scale; None = left) and its own style (#565, ADR-0090), complete, in place of the
/// spec's `style`; None = the panel's (`style_groups::style_for`).
#[derive(Clone, Debug, Default, PartialEq, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SeriesStyle {
    #[serde(default)]
    pub axis: Option<AxisPlacement>,
    #[serde(default)]
    pub own: Option<crate::style::LineStyle>,
    /// 0..8: a colour of its own (T28-004; 8: [`OTHER_COLOUR`]), before its level's and its key's; no style of its own.
    #[serde(default)]
    pub colour: Option<u8>,
}

/// The colours given to series (T28-004), by key: what every mark, axis text and hover row of a
/// spec reads its series' colour from. Shared: a group's spec and a pick's snapshot keep them.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct SeriesColours(Option<std::sync::Arc<std::collections::BTreeMap<u64, u8>>>);

impl SeriesColours {
    /// The colours of `styles`' entries; none allocates nothing.
    pub fn of_styles(styles: &std::collections::BTreeMap<String, SeriesStyle>) -> Self {
        let given: std::collections::BTreeMap<u64, u8> = styles
            .iter()
            .filter_map(|(k, s)| {
                Some((
                    u64::from_str_radix(k, 16).ok()?,
                    s.colour?.min(OTHER_COLOUR),
                ))
            })
            .collect();
        Self((!given.is_empty()).then(|| std::sync::Arc::new(given)))
    }

    /// 0..8: the colour index of the series `meta`: the given one, else its level's or its key's.
    pub fn of(&self, meta: &dash_wire::SeriesMeta) -> u8 {
        self.0
            .as_ref()
            .and_then(|g| g.get(&meta.key_hash).copied())
            .unwrap_or_else(|| dash_colour::series_colour_index(meta.key_hash, &meta.labels))
    }
}

/// The most threshold lines a frame draws, in spec order (TS `MAX_THRESHOLDS`, ADR-0022).
pub const MAX_THRESHOLDS: usize = 8;

/// The spec's threshold lines, the first [`MAX_THRESHOLDS`] kept (TS `thresholdsOf`).
fn first_eight<'de, D: serde::Deserializer<'de>>(d: D) -> Result<Vec<ThresholdLine>, D::Error> {
    let mut lines = <Vec<ThresholdLine> as serde::Deserialize>::deserialize(d)?;
    lines.truncate(MAX_THRESHOLDS);
    Ok(lines)
}

/// The most lanes a line reserves under its plot (#526 part B §3.2).
pub const MAX_ALERT_LANES: u8 = 4;

/// A firing interval of a board panel's alerts (TS `AlertPaint.tint`): ms, `to_ms` None = the
/// plot's right edge.
#[derive(Clone, Copy, Debug, PartialEq, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AlertTint {
    pub from_ms: f64,
    #[serde(default)]
    pub to_ms: Option<f64>,
    pub state: ThresholdState,
}

/// A range rule's area on the left axis (TS `AlertPaint.areas`): None = the plot's edge.
#[derive(Clone, Copy, Debug, PartialEq, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AlertArea {
    #[serde(default)]
    pub lo: Option<f64>,
    #[serde(default)]
    pub hi: Option<f64>,
    pub state: ThresholdState,
}

/// What a line's renderer draws of a board panel's linked alert rules (#526 part B §3.1,
/// T27-013): the tint and areas behind the series, the lane band under the plot (the lanes are a
/// DOM layer) and the problem series stroked again after every other series.
#[derive(Clone, Debug, Default, PartialEq, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AlertPaint {
    #[serde(default)]
    pub tint: Vec<AlertTint>,
    #[serde(default)]
    pub areas: Vec<AlertArea>,
    /// Clamped to [`MAX_ALERT_LANES`].
    #[serde(default, deserialize_with = "lane_rows")]
    pub lane_rows: u8,
    /// The problem series' keys (16 lower-case hex digits).
    #[serde(default)]
    pub problem: Vec<String>,
}

/// The lane count, clamped to [`MAX_ALERT_LANES`] (a number past `u8` too).
fn lane_rows<'de, D: serde::Deserializer<'de>>(d: D) -> Result<u8, D::Error> {
    let n = <f64 as serde::Deserialize>::deserialize(d)?;
    Ok(if n >= f64::from(MAX_ALERT_LANES) {
        MAX_ALERT_LANES
    } else if n > 0.0 {
        n as u8
    } else {
        0
    })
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
    /// T27 §5: per series key, its axis and its own style.
    #[serde(default)]
    pub series_style: std::collections::BTreeMap<String, SeriesStyle>,
    /// `series_style`'s colours, read once ([`LineSpec::with_colours`]).
    #[serde(skip)]
    pub colours: SeriesColours,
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
    /// T30-001 (ADR-0056): what colours the line in 2D and 3D; absent = series in both.
    #[serde(default)]
    pub colour_by: Option<ColourBy>,
    /// T30-002: the value ramp's [lo, hi], raw; absent = the axis's domain.
    #[serde(default)]
    pub colour_domain: Option<ColourDomain>,
    /// T30-006: forced colours: each threshold band of the strokes takes its pattern.
    #[serde(default)]
    pub band_patterns: bool,
    /// A board panel's linked alert rules as the renderer draws them (#526 part B, T27-013 (b),
    /// (c), T27-009 (c)); absent = today's picture. 2D only.
    #[serde(default)]
    pub alerts: Option<AlertPaint>,
    /// 500 while the interim cap holds (ADR-0014 §4).
    #[serde(skip, default = "max_series_default")]
    pub max_series: u32,
}

impl LineSpec {
    /// The spec with the colours of its `series_style`: after it is parsed, or changed by hand.
    pub fn with_colours(mut self) -> Self {
        self.colours = SeriesColours::of_styles(&self.series_style);
        self
    }

    /// Whether the spec has a right axis (T27-006).
    pub fn right_axis(&self) -> bool {
        self.axes.iter().any(|a| a.side == AxisSide::Right)
    }

    /// How many of `c`'s series the stack takes (the first ones, the spec's cap, at most a lane
    /// per series): its members, a cache key of the stack and of its chunk's id.
    pub fn stack_members(&self, c: &dash_wire::Chunk) -> usize {
        c.series
            .len()
            .min(self.max_series.min(u32::from(u16::MAX)) as usize)
    }

    /// Each series of `c`'s axis group (T27-004, T27-006: 1 for a series drawn on the right axis,
    /// else 0); empty when every series is on one axis (the stack's cache key and partition).
    pub fn axis_groups(&self, c: &dash_wire::Chunk) -> Vec<u8> {
        if !self.right_axis() {
            return Vec::new();
        }
        let groups: Vec<u8> = c
            .series
            .iter()
            .map(|m| {
                let right = self
                    .series_style
                    .get(&format!("{:016x}", m.key_hash))
                    .and_then(|st| st.axis)
                    == Some(AxisPlacement::Right);
                u8::from(right)
            })
            .collect();
        if groups.iter().all(|g| *g == 0) {
            Vec::new()
        } else {
            groups
        }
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
            colours: SeriesColours::default(),
            lane_names: std::collections::BTreeMap::new(),
            lane_labels: crate::lane_labels::Orientation::Along,
            glow: true,
            colour_by: None,
            colour_domain: None,
            band_patterns: false,
            alerts: None,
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
                .map(|s| VisSpec::Line(s.with_colours()))
                .map_err(err),
            "bars" => Ok(VisSpec::Unsupported(VisKind::Bars)),
            "heatmap" => Ok(VisSpec::Unsupported(VisKind::Heatmap)),
            "stat" => Ok(VisSpec::Unsupported(VisKind::Stat)),
            other => Err(SpecError(format!("unknown kind {other:?}"))),
        }
    }
}
