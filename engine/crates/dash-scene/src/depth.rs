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
    /// The lanes the 2D view draws (`LineDepth::fade_from`, `fade_right`): natural lanes below
    /// `fade_from`, and the right axis's `fade_right.1` from `fade_right.0`; the others fade in
    /// over p ∈ [0.5, 1] (§4.5a).
    pub fade_from: u32,
    pub fade_right: (u32, u32),
}

/// The fade over p ∈ [0.5, 1]: 0 up to ½, a smoothstep to 1 (WGSL `fade_in` is the same).
fn second_half(p: f64) -> f32 {
    let x = ((p - 0.5) * 2.0).clamp(0.0, 1.0);
    (x * x * (3.0 - 2.0 * x)) as f32
}

/// The alpha of `lane` at morph progress `p`: 1 below `fade_from`, else the second-half fade.
pub fn lane_alpha(lane: u32, fade_from: u32, p: f64) -> f32 {
    if lane < fade_from {
        1.0
    } else {
        second_half(p)
    }
}

/// The alpha of the overlay planes at morph progress `p` (T27-012: they fade in over [0.5, 1]).
pub fn plane_alpha(p: f64) -> f32 {
    second_half(p)
}

/// The box depth of `lanes` lanes, world units (plot heights): a square-ish stack for a few lanes,
/// growing slowly past nine lanes (owner decision 2026-11-30: the spacing scales with the lane
/// count, so a few lanes are not sparse and a fleet does not collapse).
pub fn box_depth(lanes: u32) -> f64 {
    match lanes {
        0 | 1 => 0.25,
        n => {
            let n = f64::from(n);
            (0.18 * n).clamp(0.5, 1.6) + 0.4 * (n / 9.0).max(1.0).ln()
        }
    }
}

/// The plan of `shown` series, `cap_2d` of them in 2D: one lane per series in legend order, the
/// lanes past the 2D cap fading in; `gap_after` adds a one-lane gap after that many lanes (the
/// right axis, §4.6).
pub fn plan_lanes(shown: u32, cap_2d: u32, gap_after: Option<u32>) -> DepthPlan {
    let lanes: Vec<u16> = (0..shown)
        .map(|s| {
            let gap = gap_after.is_some_and(|g| s >= g);
            (s + u32::from(gap)).min(u32::from(u16::MAX)) as u16
        })
        .collect();
    let lane_count = lanes.last().map_or(1, |l| u32::from(*l) + 1);
    let depth = box_depth(lane_count);
    DepthPlan {
        lanes,
        lane_count,
        spacing: if lane_count > 1 {
            depth / f64::from(lane_count - 1)
        } else {
            depth
        },
        depth,
        fade_from: if shown > cap_2d { cap_2d } else { u32::MAX },
        fade_right: (0, 0),
    }
}

/// The lane of natural lane `i` (the plan's: left series, a gap, right series) when the series of
/// natural lane `front` is in front (#69 Part 1): that series at lane 0, the lanes before it one
/// lane back each, the rest where they were.
pub fn front_order(i: u32, front: u32) -> u32 {
    if i == front {
        0
    } else if i < front {
        i + 1
    } else {
        i
    }
}

/// Where `lane` (of the order with natural lane `to` in front) is drawn while the front moves from
/// natural lane `from` to `to`, `k` ∈ [0, 1] of the way: its series' lane in the old order at
/// k = 0, `lane` at k = 1. Lanes past both fronts never move. The line shaders' `lane_pos`.
pub fn lane_position(lane: u32, from: u32, to: u32, k: f64) -> f64 {
    let i = natural_lane(lane, to);
    let old = f64::from(front_order(i, from));
    old + (f64::from(lane) - old) * k.clamp(0.0, 1.0)
}

/// The natural lane (the plan's order) of `lane` when the series of natural lane `front` is in
/// front: the inverse of [`front_order`].
pub fn natural_lane(lane: u32, front: u32) -> u32 {
    if lane == 0 {
        front
    } else if lane <= front {
        lane - 1
    } else {
        lane
    }
}

/// Whether `lane` of a Line item is drawn from the morph's start, as in the 2D view (the line
/// shader's `item_alpha`): its natural lane below `fade_from` or in the right axis's range.
pub fn lane_visible_2d(lane: u32, depth: &dash_marks::LineDepth) -> bool {
    let n = natural_lane(lane, depth.front_move.1);
    let (r0, rn) = depth.fade_right;
    n < depth.fade_from || (n >= r0 && n < r0.saturating_add(rn))
}
