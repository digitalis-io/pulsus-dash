//! Draw styles (T27-001, T27-005, T27-010; #406; stubs, implemented next): the line's width, dash, dot, points and bars draw
//! style, the Rust mirror of the client's `vis/drawStyle.ts` (`seriesPath`, `dashRuns`,
//! `dotCentres`, `loneCentres`, `showsPoints`, `barRects`), operation for operation in f64,
//! checked against the same `engine/fixtures/style-draw.json`; and the shapes the renderer draws
//! from them ([`style_shapes`]: anti-aliased segments, discs and rectangles of the shape pipeline,
//! one `MarkItem::Marks` per frame, the same on T1 and T2).
//!
//! A series' path is its drawn columns (one per CSS px) at the column centre: each column's first,
//! min, max and last sample in time order (a decimated column keeps its extremes), joined to the
//! next column unless a NaN lies between them, plus the joins to the samples past each plot edge.
//! Pieces break at a NaN. The geometry is built per frame in plot CSS px from the data-space chunk
//! as drawn (negated, stacked: [`crate::style::Stacked`]), so the 3D forms of T27 §4.3 (#410) take
//! the same chunk and draw it per lane, with width and dash still in screen space.

use dash_axes::PlotRect;
use dash_scales::Range64;

use crate::style::Pt;

/// How a series is drawn (T27-001).
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, serde::Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum DrawStyle {
    #[default]
    Line,
    Bars,
    Points,
}

/// TS `DashStyle`: `[on, off]` CSS px, `"dot"`, or null (solid).
#[derive(Clone, Copy, Debug, Default, PartialEq)]
pub enum Dash {
    #[default]
    Solid,
    Dash {
        on: f64,
        off: f64,
    },
    Dot,
}

impl<'de> serde::Deserialize<'de> for Dash {
    fn deserialize<D: serde::Deserializer<'de>>(d: D) -> Result<Self, D::Error> {
        #[derive(serde::Deserialize)]
        #[serde(untagged)]
        enum Wire {
            Dot(DotTag),
            Pair([f64; 2]),
        }
        #[derive(serde::Deserialize)]
        enum DotTag {
            #[serde(rename = "dot")]
            Dot,
        }
        Ok(match Option::<Wire>::deserialize(d)? {
            None => Dash::Solid,
            Some(Wire::Dot(DotTag::Dot)) => Dash::Dot,
            Some(Wire::Pair([on, off])) => Dash::Dash { on, off },
        })
    }
}

/// When a line draws its points (T27-001).
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, serde::Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum PointsMode {
    Auto,
    Always,
    #[default]
    Never,
}

/// A bar's alignment to its sample time.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, serde::Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum BarAlign {
    Before,
    #[default]
    Centre,
    After,
}

/// TS `BarStyle`: `width` of the step (0.1–1) and its alignment.
#[derive(Clone, Copy, Debug, PartialEq, serde::Deserialize)]
pub struct BarStyle {
    pub width: f64,
    pub align: BarAlign,
}

impl Default for BarStyle {
    fn default() -> Self {
        Self {
            width: DEFAULT_BAR_WIDTH,
            align: BarAlign::Centre,
        }
    }
}

/// The default bar width, of the step (T27 §6).
pub const DEFAULT_BAR_WIDTH: f64 = 0.8;
/// The default point diameter, CSS px (T27 §6).
pub const DEFAULT_POINT_SIZE: f64 = 5.0;
/// A bars series with one sample takes this share of the window as its step (TS `LONE_BAR_SHARE`).
pub const LONE_BAR_SHARE: f64 = 1.0 / 20.0;

/// TS `SeriesPath`.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct SeriesPath {
    pub pieces: Vec<Vec<Pt>>,
    pub points: Vec<Pt>,
    pub count: usize,
    pub span_px: f64,
}

/// Stub.
pub fn series_path(
    _ts: &[f64],
    _vs: &[f64],
    _w: Range64,
    _plot: &PlotRect,
    _d: Range64,
) -> SeriesPath {
    SeriesPath::default()
}

/// Stub.
pub fn dash_runs(_pieces: &[Vec<Pt>], _on: f64, _off: f64) -> Vec<Vec<Pt>> {
    Vec::new()
}

/// Stub.
pub fn dot_centres(_pieces: &[Vec<Pt>], _width: f64) -> Vec<Pt> {
    Vec::new()
}

/// Stub.
pub fn lone_centres(_pieces: &[Vec<Pt>]) -> Vec<Pt> {
    Vec::new()
}

/// Stub.
pub fn shows_points(_mode: PointsMode, _path: &SeriesPath, _size: f64) -> bool {
    false
}

/// TS `BarRect`, CSS px.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct BarRect {
    pub x: f64,
    pub y: f64,
    pub w: f64,
    pub h: f64,
}

/// Stub.
pub fn bar_rects(
    _ts: &[f64],
    _vs: &[f64],
    _base: Option<&[f64]>,
    _w: Range64,
    _plot: &PlotRect,
    _d: Range64,
    _bar: BarStyle,
) -> Vec<BarRect> {
    Vec::new()
}
