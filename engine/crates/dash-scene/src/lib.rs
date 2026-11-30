//! The scene model (T02-020): viewports, cameras, specs, frame summaries and the frame build
//! (plan #68 §3.8). No GPU dependency: `dash-marks` is used for its descriptions only.

pub mod area;
pub mod axes;
mod build;
pub mod camera;
pub mod draw_style;
pub mod hover;
pub mod interpolation;
pub mod layer;
pub mod reveal;
pub mod selection;
mod spec;
pub mod style;
mod summary;

pub use area::{AreaPiece, PieceClass, area_pieces, join_ends};
pub use build::{Built, StageInfo, build, build_frame};
pub use camera::{Camera, PlotCamera, YRange};
pub use selection::{SelectionIn, emphasis, matched, selection_band};
pub use spec::{
    LineSpec, MAX_THRESHOLDS, SpecError, ThresholdLine, ThresholdState, ValueRange, VisSpec,
};
pub use summary::{
    CommitEvent, Excluded, FrameSummary, Gesture, TimeWindow, ValueAxisSummary, ValueCommit,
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
