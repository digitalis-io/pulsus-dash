//! The line style's 3D forms per lane (T27 §4.3, T27-011; #410). Stub.

use dash_axes::PlotRect;
use dash_marks::MarkItem;
use dash_scales::Range64;
use dash_tokens::Theme;
use dash_wire::Chunk;

use crate::spec::LineSpec;
use crate::style::{LineStyle, Pt, Stacked};

/// The frame the 2D marks of a lane are drawn in.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct LaneFrame {
    pub window: Range64,
    pub plot: PlotRect,
    pub domain: Range64,
}

/// Stub.
pub fn plain_stroke(_style: &LineStyle) -> bool {
    true
}

/// Stub.
pub fn stroke_pieces(_ts: &[f64], _vs: &[f64], _style: &LineStyle, _f: &LaneFrame) -> Vec<Vec<Pt>> {
    Vec::new()
}

/// Stub.
pub fn path_samples(_pieces: &[Vec<Pt>], _f: &LaneFrame) -> (Vec<f64>, Vec<f64>) {
    (Vec::new(), Vec::new())
}

/// Stub.
pub fn stroke_chunk(
    _chunk: &Chunk,
    _shown: usize,
    _style: &LineStyle,
    _f: &LaneFrame,
    _tag: u64,
) -> Option<Chunk> {
    None
}

/// What a lane's fill reads of the frame.
#[derive(Clone, Copy, Debug)]
pub struct FillLanes<'a> {
    pub spec: &'a LineSpec,
    pub frame: LaneFrame,
    pub theme: Theme,
}

/// Stub.
pub fn fill_lanes(
    _c: &FillLanes<'_>,
    _chunk: &Chunk,
    _shown: usize,
    _stacked: Option<&Stacked>,
    _lanes: &[u16],
) -> Option<MarkItem> {
    None
}
