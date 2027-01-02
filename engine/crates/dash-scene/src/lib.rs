//! The scene model (T02-020): viewports, cameras, specs, frame summaries and the frame build
//! (plan #68 §3.8). No GPU dependency: `dash-marks` is used for its descriptions only.

pub mod area;
pub mod axes;
pub mod boxes;
mod build;
pub mod camera;
pub mod colour;
pub mod depth;
pub mod draw_style;
pub mod forms;
pub mod hover;
pub mod interpolation;
pub mod lane_forms;
pub mod lane_labels;
pub mod lane_marks;
pub mod layer;
mod mixed;
pub mod reveal;
pub mod selection;
mod spec;
pub mod style;
pub mod style_groups;
mod summary;
pub mod text_layer;

pub use area::{AreaPiece, PieceClass, area_pieces, join_ends};
pub use build::{Built, StageInfo, build, build_frame};
pub use camera::{Camera, MorphCamera, OrbitCamera, PlotCamera, Projection, YRange};
pub use depth::{DepthPlan, MAX_SERIES_3D, lane_alpha, plane_alpha};
pub use selection::{
    Kept, SelectionIn, emphasis, emphasise_2d, hover_emphasis, keep_2d, matched, selection_band,
};
pub use spec::{
    AlertArea, AlertPaint, AlertTint, AxisPlacement, AxisScale, AxisSide, AxisSpec, ColourBy,
    ColourDomain, ColourSource, LineSpec, MAX_ALERT_LANES, MAX_THRESHOLDS, Placement, RegionBand,
    ScaleSpec, SeriesColours, SeriesStyle, SpecError, ThresholdDirection, ThresholdDisplay,
    ThresholdLine, ThresholdState, ValueRange, VisSpec,
};
pub use summary::{
    CommitEvent, EventLabelBox, Excluded, FrameSummary, Gesture, LabelBox, TimeWindow,
    ValueAxisSummary, ValueCommit,
};

pub use dash_axes::{Band, PlotRect, ValueAxis, VisKind};
pub use dash_scales::Range64;
pub use dash_tokens::Theme;

use std::sync::Arc;

use dash_wire::Chunk;

/// CSS px.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Size64 {
    pub w: f64,
    pub h: f64,
}

/// One ChartFrame.
#[derive(Clone, Debug)]
pub struct Viewport {
    pub id: u32,
    /// FrameInit.id (ADR-0019): diagnostic only.
    pub frame_id: Option<String>,
    pub css: Size64,
    pub dpr: f32,
    pub theme: Theme,
    /// Set by the caller (D-GESTURE); `build` only reads it.
    pub camera: Camera,
    pub spec: VisSpec,
    pub data: Option<Arc<Chunk>>,
    /// Set by the caller (D-GESTURE); `build` only reads it.
    pub band: Band,
    /// The event markers' times, ms (`EventMarker.atMs`, plan #68 C2c1): every event the frame
    /// holds, in call order; NaN kept (not drawn).
    pub events: Arc<[f64]>,
    /// The page selection (plan #68 C2c2 §3.2): a layer input; the default is none.
    pub selection: Arc<SelectionIn>,
    /// The line's auto-fit window (#304 §A.3): the auto value domain and the summary's min, max
    /// and last use only samples with `lo ≤ t ≤ hi`; None = every sample.
    pub fit: Option<Range64>,
    /// A data crossfade in progress (ADR-0039); None = none.
    pub fade: Option<Fade>,
    /// `data` stacked under the spec's style (T27-004), cached by the caller; None, or one of
    /// other data or another stack, is rebuilt by `build` (`style::stack_chunk`).
    pub stacked: Option<Arc<style::Stacked>>,
    /// The 3D view's inputs (#69 Part 1): the morph's progress and the comparison layers.
    pub view: ViewInputs,
}

/// One comparison layer's state (VIZ-147, plan §4.5).
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ComparisonState {
    Loading,
    Ready,
    Failed,
}

/// A single series' comparison layer: the panel query at `offset_days` back, its samples shifted
/// forward by the same.
#[derive(Clone, Debug)]
pub struct Comparison {
    pub offset_days: u32,
    pub state: ComparisonState,
    pub data: Option<Arc<Chunk>>,
}

/// An event marker's detail (ADR-0023, T27 I-5): its label and, for a ranged event, its end.
#[derive(Clone, Debug, PartialEq)]
pub struct EventMark {
    pub id: String,
    pub at_ms: f64,
    /// A ranged event's end, ms (T27 I-5): its band; None for a point.
    pub end_ms: Option<f64>,
    /// The kind's glyph (TS `EventGlyph`): `◆` deploy, `⚙` config, `⚑` flag, none for a note.
    pub glyph: Option<char>,
    pub title: String,
}

/// The 3D view's inputs of a viewport (#69 Part 1), and the layer inputs it added: the time
/// zone of the time axis and the events' detail.
#[derive(Clone, Debug, Default)]
pub struct ViewInputs {
    /// The zone's offsets over the window ± a span (`zones.ts`); empty = UTC.
    pub zone: Arc<dash_axes::ZoneTable>,
    /// The events' labels and ranges, in call order; empty = no labels.
    pub marks: Arc<[EventMark]>,
    /// The morph's linear progress p (0 in 2D, 1 in orbit): the lane and plane fades.
    pub p: f64,
    /// The −1d and −7d layers of a single series (ignored in 2D).
    pub comparison: Arc<[Comparison]>,
    /// The ribbon → lanes crossfade: its progress, 1 when none runs.
    pub compare_fade: Option<f64>,
    /// The waterfall's front moving (#69 Part 1): the series in front before, and the eased
    /// progress of the move to the current front (`motion.morph-3d`); None when none runs.
    pub front_move: Option<(u32, f64)>,
}

/// A line crossfade (ADR-0039): the series drawn before, faded out over [`FADE_MS`] while the new
/// ones fade in. `now_ms` is the caller's clock at this build.
#[derive(Clone, Debug)]
pub struct Fade {
    pub prev: Arc<Chunk>,
    pub prev_fit: Option<Range64>,
    pub started_ms: f64,
    pub now_ms: f64,
    /// The range morph: the new data sweeps in over this long before the fade; 0 = the fade
    /// alone ([`reveal::REVEAL_MS`] for a reveal).
    pub sweep_ms: f64,
    /// `prev` stacked under the spec's style, as [`Viewport::stacked`].
    pub prev_stacked: Option<Arc<style::Stacked>>,
}

/// The crossfade's length, ms (T02-007).
pub const FADE_MS: f64 = 150.0;

/// All viewports of a page (T02-020).
#[derive(Clone, Debug, Default)]
pub struct Scene {
    pub viewports: Vec<Viewport>,
}
