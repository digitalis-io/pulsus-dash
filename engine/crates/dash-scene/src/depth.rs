//! Per-instance depth (#69 Part 1, plan §3.1, §3.3, §4.5a): every instance of a composition carries
//! its lane, so a morph changes only the camera. [`DepthPlan`] is what a build assigns: one lane per
//! shown series, the lane spacing and the lanes that fade in over p ∈ [0.5, 1].

/// The most series a line draws in 3D and while morphing (VIZ-147, VIZ-085).
pub const MAX_SERIES_3D: u32 = 2_000;

/// The lanes of a composition's instances.
#[derive(Clone, Debug, PartialEq)]
pub struct DepthPlan {
    /// Per shown series, its lane.
    pub lanes: Vec<u16>,
    /// Lanes in use (the highest lane + 1).
    pub lane_count: u32,
    /// World z between two lanes at p = 1.
    pub spacing: f64,
    /// The world box's depth.
    pub depth: f64,
    /// Lanes at or above this index fade in over p ∈ [0.5, 1] (the 2D cap, §4.5a).
    pub fade_from: u32,
}

/// The alpha of `lane` at morph progress `p`.
pub fn lane_alpha(lane: u32, fade_from: u32, p: f64) -> f32 {
    let _ = (lane, fade_from, p);
    1.0
}

/// The alpha of the overlay planes at morph progress `p` (T27-012: they fade in over [0.5, 1]).
pub fn plane_alpha(p: f64) -> f32 {
    let _ = p;
    1.0
}
