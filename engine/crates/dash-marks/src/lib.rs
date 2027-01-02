//! Mark descriptions (feature-free; `dash-scene` depends only on these) and, under feature `gpu`,
//! the M1 line pipeline with GPU decimation (plan #68 §3.10), the overlay pipeline (plan #68
//! C2b) and the styled fill pipeline (#405).

pub mod boxes;
pub mod desc;
#[cfg(feature = "gpu")]
mod fill;
#[cfg(feature = "gpu")]
pub mod line;
#[cfg(feature = "gpu")]
mod overlay;
#[cfg(feature = "gpu")]
mod planes;
#[cfg(feature = "gpu")]
mod ramp;
#[cfg(feature = "gpu")]
pub mod text;

pub use desc::{
    Align, Area, BandPattern, Baseline, Chip, ColourMode, ColourMorph, DepthMode, DrawList,
    DrawnEvent, Emphasis, EmphasisMode, FillVertex, FontKind, LaneFill, LaneMarks, LineBand,
    LineDash, LineDepth, MARK_BOX_DEPTH, MARK_SPRITE_PUSH, MAX_LINE_BANDS, MUTED_SLOT, MarkItem,
    OTHER_SLOT, OverlayShape, PALETTE_SLOTS, PlaneQuad, PlaneRule, RULE_DASH_CSS, RampRows, Reveal,
    TextAnchor, TextRun, View3d, slot_of,
};
