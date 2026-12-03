//! The 3D lane labels (owner decision 2026-11-30; T27 §4.3): each lane's series name at its
//! right-hand end on the floor (right-aligned just inside the end), along the waterfall's diagonal
//! depth edge (the back end of each lane in the perspective view), in small muted mono text, in
//! the lane's plane along the lane ([`Orientation::Along`]: slid along its lane to stay on the
//! canvas, never turned to face the camera, owner decision 2026-12-01; [`lane_slot`]) or facing
//! the camera ([`Orientation::Facing`]). With many lanes as many as fit without overlap are
//! labelled (owner bug 2026-12-03, [`place`]): the front (selected) lane, the comparison lane and
//! every lane breaching a threshold always, then the hovered lane, then the rest greedily front to
//! back, each region thinned only as much as it needs (a crowded far region never removes a near
//! label), tested on the labels' quads as drawn; "+N more" at the end of the depth edge counts
//! the lanes left unlabelled. The labels are placed again as the camera moves, the ones already
//! shown keeping their places until they touch, and a label near the limit of legibility fades
//! rather than pops ([`LaneSlot::alpha`]). The hovered lane's label is drawn over the others while
//! it is hovered ([`hover_label`]). Long names are cut in the middle with an
//! ellipsis. A lane is named by the host's display name (the 2D legend's, the spec's
//! `laneNames`), else by its label set. A label is a pick target: hovering it shows the lane's
//! row, clicking it selects the lane ([`pick_label`]). Labels fade in with the scene, so the
//! morph's 2D end and a front pose are the 2D picture (T27-011).

use dash_axes::PlotRect;
use dash_axes::labels::measure;
use dash_marks::{Align, Baseline, Chip, FontKind, TextAnchor, TextRun};
use dash_tokens::{ColourRole, Theme, colour};

use crate::Size64;
use crate::camera::Camera;
use crate::hover::{Pick3d, Pick3dItem, series_name};

/// The gap between a lane's end and its label's right edge, CSS px.
pub const LABEL_GAP_CSS: f64 = 6.0;

/// How far above the floor a label's baseline sits, CSS px.
pub const LABEL_LIFT_CSS: f64 = 3.0;

/// A label anchor's world point: (CSS x, CSS y) on the lane's plane.
pub fn anchor_point(plot: &PlotRect) -> [f64; 2] {
    [
        plot.x + plot.width - LABEL_GAP_CSS,
        plot.y + plot.height - LABEL_LIFT_CSS,
    ]
}

/// The gap kept between two labels' quads as drawn, CSS px (close lanes thin more). Two labels
/// both shown the last time they were placed stay until they touch ([`LabelsIn::prev`]).
pub const LANE_GAP_CSS: f64 = 4.0;

/// The widest a label is drawn, CSS px (twice `size.crumb-max`): longer names are cut in the
/// middle.
pub fn max_label_css() -> f64 {
    2.0 * f64::from(dash_tokens::size::CRUMB_MAX)
}

/// One labelled lane.
#[derive(Clone, Debug, PartialEq)]
pub struct LaneLabel {
    /// The series key and its lane (in the front order).
    pub key: u64,
    pub lane: u16,
    /// As drawn (cut in the middle when long) and in full.
    pub text: String,
    pub full: String,
    /// The drawn text's width, CSS px.
    pub width: f64,
}

/// The labels of a 3D form and how many lanes went unlabelled.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct LaneLabels {
    pub labels: Vec<LaneLabel>,
    pub more: u32,
    /// Where "+N more" sits: the first free slot past the deepest label, up the depth edge.
    pub more_lane: f32,
}

/// `s` cut in the middle with an ellipsis so it measures at most `max` CSS px.
pub fn middle_ellipsis(s: &str, max: f64) -> String {
    if measure(s) <= max {
        return s.to_owned();
    }
    let chars: Vec<char> = s.chars().collect();
    let mut keep = chars.len();
    while keep > 1 {
        keep -= 1;
        let head = keep.div_ceil(2);
        let tail = keep / 2;
        let cut: String = chars[..head]
            .iter()
            .chain(std::iter::once(&'…'))
            .chain(chars[chars.len() - tail..].iter())
            .collect();
        if measure(&cut) <= max {
            return cut;
        }
    }
    "…".to_owned()
}

/// What the labels are placed for.
pub struct LabelsIn<'a> {
    /// The drawn items (their chunks, shown series and lanes).
    pub items: &'a [Pick3dItem],
    /// The camera the labels are placed for (a morph's end pose).
    pub camera: &'a Camera,
    pub css: Size64,
    pub plot: PlotRect,
    /// World units per lane.
    pub spacing: f64,
    /// Lanes always labelled: the front (selected) lane, the comparison lane, breaching lanes.
    pub always: &'a [u16],
    /// The host's names by series key (the spec's `laneNames`: the 2D legend's display names).
    pub names: &'a LaneNames,
    /// How the labels lie (the workspace's "Labels" option).
    pub orientation: Orientation,
    /// The hovered (emphasised) lane: placed after the `always` ones, so its neighbours give way.
    pub hovered: Option<u16>,
    /// The lanes labelled the last time (none at a build): two of them keep their places until
    /// their quads touch, so a slow camera move does not flicker the labels.
    pub prev: &'a [u16],
    /// Every drawn lane's label as [`lane_texts`] gives them, when already measured; None measures
    /// them from `items` and `names`.
    pub texts: Option<&'a [LaneLabel]>,
}

/// The host's lane names by series key, 16 lower-case hex digits (the spec's `laneNames`).
pub type LaneNames = std::collections::BTreeMap<String, String>;

/// A series' lane name: the host's display name, else its label set (`name{k="v"}`).
pub fn lane_name(names: &LaneNames, key: u64, labels: &[(String, String)]) -> String {
    names
        .get(&format!("{key:016x}"))
        .cloned()
        .unwrap_or_else(|| series_name(labels))
}

/// The CSS position of a lane's label anchor under `camera`; None behind the eye.
pub fn anchor_css(
    camera: &Camera,
    css: Size64,
    plot: &PlotRect,
    spacing: f64,
    lane: f64,
) -> Option<glam::DVec2> {
    let vp = camera.view_proj_in(css, plot);
    let [x, y] = anchor_point(plot);
    let q = vp * glam::DVec4::new(x, y, lane * spacing, 1.0);
    (q.w > 1e-12).then(|| {
        glam::DVec2::new(
            (q.x / q.w + 1.0) * 0.5 * css.w,
            (1.0 - q.y / q.w) * 0.5 * css.h,
        )
    })
}

/// A label's box on screen (x0, y0, x1, y1), CSS px: right-aligned at its anchor, its baseline
/// on it.
pub fn label_box(at: glam::DVec2, width: f64) -> [f64; 4] {
    let h = dash_axes::label_height();
    [at.x - width, at.y - h, at.x, at.y + 2.0]
}

/// How the lane labels lie (owner decision 2026-11-30, a viewer option of the 3D workspace):
/// along the lanes, in each lane's plane (the default), or facing the camera.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, serde::Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Orientation {
    #[default]
    Along,
    Facing,
}

/// CSS px of world point `p` (CSS x, CSS y, world z) and whether it is in front of the eye.
fn project(vp: &glam::DMat4, css: Size64, p: glam::DVec3) -> Option<glam::DVec2> {
    let q = *vp * p.extend(1.0);
    (q.w > 1e-12).then(|| {
        glam::DVec2::new(
            (q.x / q.w + 1.0) * 0.5 * css.w,
            (1.0 - q.y / q.w) * 0.5 * css.h,
        )
    })
}

/// The sine of the angle between a lane label's axes on screen at and below which its plane is
/// seen edge-on (or mirrored, at 0 and below) and the label is hidden (owner decision 2026-12-01);
/// it fades in up to [`LANE_EDGE_ON_FULL`] (owner bug 2026-12-03: no popping as the camera turns).
pub const LANE_EDGE_ON_SIN: f64 = 0.15;
/// The sine from which a lane label shows at full opacity.
pub const LANE_EDGE_ON_FULL: f64 = 0.3;

/// The on-screen length of one CSS px along a lane label's text, at its scale, at and below which
/// the lane runs too steeply into the screen to read along and the label is hidden; it fades in
/// up to [`LANE_RUN_FULL`].
pub const LANE_RUN_MIN: f64 = 0.25;
/// The run from which a lane label shows at full opacity.
pub const LANE_RUN_FULL: f64 = 0.4;

/// How far below `LANE_TEXT_MIN_PX` a lane label's em fades out, CSS px: hidden at
/// `LANE_TEXT_MIN_PX - LANE_EM_FADE_PX`, whole from `LANE_TEXT_MIN_PX`.
pub const LANE_EM_FADE_PX: f64 = 1.0;

/// 0 at and below `lo`, 1 from `hi`, smooth between (the text pass's `fade_in`).
fn fade_in(lo: f64, hi: f64, x: f64) -> f64 {
    if x <= lo {
        return 0.0;
    }
    let t = ((x - lo) / (hi - lo)).clamp(0.0, 1.0);
    t * t * (3.0 - 2.0 * t)
}

/// The positions a lane label tries along its lane, from its end to its start, and the bisection
/// steps that then find the one nearest the end where it shows whole (the text pass's
/// `SLIDE_STEPS`, `SLIDE_BISECT`).
pub const LANE_SLIDE_STEPS: u32 = 32;
pub const LANE_SLIDE_BISECT: u32 = 10;

/// A lane label's padding around its text on its chip, CSS px (the text pass's `LANE_PAD`).
pub const LANE_LABEL_PAD: f64 = 4.0;
/// The space a lane label keeps from the canvas's edges, CSS px (the text pass's `LANE_EDGE`).
pub const LANE_LABEL_EDGE: f64 = 2.0;

/// A lane-plane label's frame (the text pass's `TextAnchor::Lane`, mirrored here) with its anchor
/// at CSS x `x` on the lane: its anchor in the world and the world step of one CSS px along the
/// text and down it, each axis turned so the text reads left to right and upright from any camera
/// (seen from behind or below its plane, one axis flips: never mirrored) and scaled so its em reads
/// at its size (at most `LANE_TEXT_MAX_SCALE`). None when the anchor is behind the eye, or the
/// plane is too small on screen (its em at or below `LANE_TEXT_MIN_PX` − [`LANE_EM_FADE_PX`] at
/// that scale, or its run at or below [`LANE_RUN_MIN`]) or edge-on ([`LANE_EDGE_ON_SIN`]): the
/// label is then hidden there; near those limits it fades ([`LaneSlot::alpha`]). It never faces
/// the camera (owner decision 2026-12-01).
pub fn lane_frame_at(
    camera: &Camera,
    css: Size64,
    plot: &PlotRect,
    spacing: f64,
    lane: f64,
    x: f64,
) -> Option<(glam::DVec3, glam::DVec3, glam::DVec3)> {
    let vp = camera.view_proj_in(css, plot);
    let f = camera.floor().clamp(0.0, 1.0);
    let [_, ay] = anchor_point(plot);
    frame_at(&vp, css, plot, f, glam::DVec3::new(x, ay, lane * spacing))
        .map(|(b, ex, ey, _)| (b, ex, ey))
}

/// [`lane_frame_at`] at the lane's right-hand end (where the label sits when it shows whole).
pub fn lane_frame(
    camera: &Camera,
    css: Size64,
    plot: &PlotRect,
    spacing: f64,
    lane: f64,
) -> Option<(glam::DVec3, glam::DVec3, glam::DVec3)> {
    let [ax, _] = anchor_point(plot);
    lane_frame_at(camera, css, plot, spacing, lane, ax)
}

/// [`lane_frame_at`]'s frame and its opacity (1 well inside the limits of legibility, fading to 0
/// at them).
fn frame_at(
    vp: &glam::DMat4,
    css: Size64,
    plot: &PlotRect,
    f: f64,
    base: glam::DVec3,
) -> Option<(glam::DVec3, glam::DVec3, glam::DVec3, f64)> {
    let stretch = f64::from(dash_marks::desc::FLOOR_TEXT_STRETCH);
    let ex = glam::DVec3::X;
    let ey = glam::DVec3::new(0.0, 1.0 - f, -f * stretch / plot.height.max(1e-6));
    let b = project(vp, css, base)?;
    let sx0 = project(vp, css, base + ex)? - b;
    let sy0 = project(vp, css, base + ey)? - b;
    let gx = if sx0.x < 0.0 { -1.0 } else { 1.0 };
    let gy = if sy0.y < 0.0 { -1.0 } else { 1.0 };
    let (sx, sy) = (sx0 * gx, sy0 * gy);
    let size = f64::from(dash_tokens::font::size::XS);
    let em = sy.length() * size;
    let k = (size / em.max(1e-9)).clamp(1.0, f64::from(dash_marks::desc::LANE_TEXT_MAX_SCALE));
    let min = f64::from(dash_marks::desc::LANE_TEXT_MIN_PX);
    // Readable in its plane: not mirrored and not edge-on, its em and its run large enough; it
    // fades near each limit.
    let sin = sx.perp_dot(sy) / (sx.length() * sy.length()).max(1e-12);
    let alpha = fade_in(LANE_EDGE_ON_SIN, LANE_EDGE_ON_FULL, sin)
        .min(fade_in(min - LANE_EM_FADE_PX, min, em * k))
        .min(fade_in(LANE_RUN_MIN, LANE_RUN_FULL, sx.length() * k));
    (alpha > 0.0).then_some((base, ex * gx * k, ey * gy * k, alpha))
}

/// A lane label's place in its lane's plane (Along): its anchor on the lane (the right-hand end
/// of the text as laid), the world step of one CSS px along the text and down it, and its box on
/// screen (CSS px, its chip's padding included; it runs past the canvas when the label is clipped),
/// and its opacity there.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct LaneSlot {
    pub base: glam::DVec3,
    pub ex: glam::DVec3,
    pub ey: glam::DVec3,
    pub bbox: [f64; 4],
    /// 1 well inside the limits of legibility, fading to 0 (hidden) at them (owner bug
    /// 2026-12-03): the text pass multiplies the label's opacity by it.
    pub alpha: f64,
}

/// The label of `width` with its anchor at `x` on the lane at world z `z`: None where it cannot
/// be read, a corner is behind the eye, or (`first` aside, its own end) it would leave its lane
/// past the lane's start.
#[allow(clippy::too_many_arguments)]
fn slot_at(
    vp: &glam::DMat4,
    css: Size64,
    plot: &PlotRect,
    f: f64,
    z: f64,
    x: f64,
    width: f64,
    first: bool,
) -> Option<LaneSlot> {
    let [_, ay] = anchor_point(plot);
    let (base, ex, ey, alpha) = frame_at(vp, css, plot, f, glam::DVec3::new(x, ay, z))?;
    let pad = LANE_LABEL_PAD;
    let left = (x - ex.x * (width + pad)).min(x + ex.x * pad);
    if !first && left < plot.x {
        return None;
    }
    let h = dash_axes::label_height();
    let mut b = [
        f64::INFINITY,
        f64::INFINITY,
        f64::NEG_INFINITY,
        f64::NEG_INFINITY,
    ];
    for (ox, oy) in [
        (-width - pad, -h),
        (pad, -h),
        (-width - pad, 2.0),
        (pad, 2.0),
    ] {
        let p = project(vp, css, base + ex * ox + ey * oy)?;
        b = [b[0].min(p.x), b[1].min(p.y), b[2].max(p.x), b[3].max(p.y)];
    }
    Some(LaneSlot {
        base,
        ex,
        ey,
        bbox: b,
        alpha,
    })
}

/// `b` whole on the canvas, `LANE_LABEL_EDGE` from its edges.
fn whole_on(b: &[f64; 4], css: Size64) -> bool {
    let m = LANE_LABEL_EDGE;
    b[0] >= m && b[1] >= m && b[2] <= css.w - m && b[3] <= css.h - m
}

/// How much of `b` lies on the canvas, CSS px².
fn on_canvas_area(b: &[f64; 4], css: Size64) -> f64 {
    let w = (b[2].min(css.w) - b[0].max(0.0)).max(0.0);
    let h = (b[3].min(css.h) - b[1].max(0.0)).max(0.0);
    w * h
}

/// Where a lane label of `width` CSS px lies along its lane (Along; owner decision 2026-12-01): at
/// the lane's right-hand end when it shows whole there at full opacity, else slid along its lane
/// toward its start to the place nearest the end where it does (owner bug 2026-12-03: a place
/// fading near the limits of legibility counts only when none is fully legible), else the whole
/// place where it is most legible, else (nowhere whole) the place where most of it shows, clipped
/// by the canvas. It stays in its lane's plane and is never turned to face the camera. None
/// (hidden) when no place on its lane shows any of it readably: behind the eye, off the canvas,
/// edge-on or too small. The text pass runs the same search on the GPU.
pub fn lane_slot(
    camera: &Camera,
    css: Size64,
    plot: &PlotRect,
    spacing: f64,
    lane: f64,
    width: f64,
) -> Option<LaneSlot> {
    Lens::new(camera, css, plot, spacing, Orientation::Along).slot(lane, width)
}

/// A camera's view of the lane labels, its view-projection worked out once for many labels.
struct Lens<'a> {
    vp: glam::DMat4,
    f: f64,
    css: Size64,
    plot: &'a PlotRect,
    spacing: f64,
    orientation: Orientation,
}

impl<'a> Lens<'a> {
    fn new(
        camera: &Camera,
        css: Size64,
        plot: &'a PlotRect,
        spacing: f64,
        orientation: Orientation,
    ) -> Self {
        Self {
            vp: camera.view_proj_in(css, plot),
            f: camera.floor().clamp(0.0, 1.0),
            css,
            plot,
            spacing,
            orientation,
        }
    }

    /// [`lane_slot`].
    fn slot(&self, lane: f64, width: f64) -> Option<LaneSlot> {
        slide(
            &self.vp,
            self.css,
            self.plot,
            self.f,
            lane * self.spacing,
            width,
        )
    }

    /// [`quad_of`].
    fn quad(&self, lane: f64, width: f64) -> Option<(Quad, bool)> {
        match self.orientation {
            Orientation::Along => {
                let s = self.slot(lane, width)?;
                let q = slot_quad(&self.vp, self.css, &s, width)?;
                Some((q, whole_on(&s.bbox, self.css)))
            }
            Orientation::Facing => {
                let [x, y] = anchor_point(self.plot);
                let at = project(
                    &self.vp,
                    self.css,
                    glam::DVec3::new(x, y, lane * self.spacing),
                )?;
                Some((box_quad(kept_in(facing_box(at, width), self.css)), true))
            }
        }
    }
}

/// [`lane_slot`]'s search on the lane at world z `z`.
fn slide(
    vp: &glam::DMat4,
    css: Size64,
    plot: &PlotRect,
    f: f64,
    z: f64,
    width: f64,
) -> Option<LaneSlot> {
    let [ax, _] = anchor_point(plot);
    let at =
        |t: f64, first: bool| slot_at(vp, css, plot, f, z, ax - (ax - plot.x) * t, width, first);
    let good = |s: &LaneSlot| whole_on(&s.bbox, css) && s.alpha >= 1.0;
    let steps = f64::from(LANE_SLIDE_STEPS);
    let mut best: Option<(f64, LaneSlot)> = None;
    let mut faded: Option<LaneSlot> = None;
    for i in 0..=LANE_SLIDE_STEPS {
        let t = f64::from(i) / steps;
        let Some(s) = at(t, i == 0) else {
            continue;
        };
        if good(&s) {
            if i == 0 {
                return Some(s);
            }
            // The place nearest the end where it shows whole, between the last step and this.
            let (mut lo, mut hi, mut found) = (t, f64::from(i - 1) / steps, s);
            for _ in 0..LANE_SLIDE_BISECT {
                let mid = 0.5 * (lo + hi);
                match at(mid, false) {
                    Some(m) if good(&m) => {
                        lo = mid;
                        found = m;
                    }
                    _ => hi = mid,
                }
            }
            return Some(found);
        }
        if whole_on(&s.bbox, css) {
            if faded.is_none_or(|b| s.alpha > b.alpha) {
                faded = Some(s);
            }
            continue;
        }
        let area = on_canvas_area(&s.bbox, css);
        if area > best.map_or(0.0, |(a, _)| a) {
            best = Some((area, s));
        }
    }
    faded.or(best.map(|(_, s)| s))
}

/// `b` moved inside the canvas, `LANE_LABEL_EDGE` from its edges (as the text pass moves a
/// facing label): a label facing the camera is moved inwards, never hidden.
fn kept_in(b: [f64; 4], css: Size64) -> [f64; 4] {
    let m = LANE_LABEL_EDGE;
    let shift = |lo: f64, hi: f64, max: f64| {
        if lo < m {
            m - lo
        } else if hi > max - m {
            max - m - hi
        } else {
            0.0
        }
    };
    let (dx, dy) = (shift(b[0], b[2], css.w), shift(b[1], b[3], css.h));
    [b[0] + dx, b[1] + dy, b[2] + dx, b[3] + dy]
}

/// A facing label's box: right-aligned at `at`, its baseline on it, its chip's padding.
fn facing_box(at: glam::DVec2, width: f64) -> [f64; 4] {
    let h = dash_axes::label_height();
    [
        at.x - width - LANE_LABEL_PAD,
        at.y - h,
        at.x + LANE_LABEL_PAD,
        at.y + 2.0,
    ]
}

/// A label's box on screen (x0, y0, x1, y1), CSS px, for `orientation`, as the text pass draws
/// it: along the lanes its [`lane_slot`]'s (None: hidden); facing the camera kept inside the
/// canvas (None only when its anchor is behind the eye).
pub fn screen_box(
    camera: &Camera,
    css: Size64,
    plot: &PlotRect,
    spacing: f64,
    orientation: Orientation,
    lane: f64,
    width: f64,
) -> Option<[f64; 4]> {
    match orientation {
        Orientation::Along => lane_slot(camera, css, plot, spacing, lane, width).map(|s| s.bbox),
        Orientation::Facing => {
            let at = anchor_css(camera, css, plot, spacing, lane)?;
            Some(kept_in(facing_box(at, width), css))
        }
    }
}

/// A label's quad on screen as drawn, CSS px: its chip's corners in order (top left, top right,
/// bottom right, bottom left as laid in its plane), a convex quad.
pub type Quad = [glam::DVec2; 4];

/// The quad of `slot`'s label of `width` (None when a corner is behind the eye).
fn slot_quad(vp: &glam::DMat4, css: Size64, s: &LaneSlot, width: f64) -> Option<Quad> {
    let (h, pad) = (dash_axes::label_height(), LANE_LABEL_PAD);
    let mut q = [glam::DVec2::ZERO; 4];
    for (k, (ox, oy)) in [
        (-width - pad, -h),
        (pad, -h),
        (pad, 2.0),
        (-width - pad, 2.0),
    ]
    .into_iter()
    .enumerate()
    {
        q[k] = project(vp, css, s.base + s.ex * ox + s.ey * oy)?;
    }
    Some(q)
}

fn box_quad(b: [f64; 4]) -> Quad {
    [
        glam::DVec2::new(b[0], b[1]),
        glam::DVec2::new(b[2], b[1]),
        glam::DVec2::new(b[2], b[3]),
        glam::DVec2::new(b[0], b[3]),
    ]
}

/// A lane label's quad as the text pass draws it for `orientation` and whether it shows whole on
/// the canvas: along the lanes its [`lane_slot`]'s (None: hidden); facing the camera its box kept
/// inside the canvas (None only when its anchor is behind the eye).
fn quad_of(
    camera: &Camera,
    css: Size64,
    plot: &PlotRect,
    spacing: f64,
    orientation: Orientation,
    lane: f64,
    width: f64,
) -> Option<(Quad, bool)> {
    Lens::new(camera, css, plot, spacing, orientation).quad(lane, width)
}

/// A lane label's quad as drawn when it shows whole on the canvas (slid along its lane as far as
/// it needs), readable: the place [`place`] gives it; None when no place on its lane shows it whole.
pub fn label_quad(
    camera: &Camera,
    css: Size64,
    plot: &PlotRect,
    spacing: f64,
    orientation: Orientation,
    lane: f64,
    width: f64,
) -> Option<Quad> {
    quad_of(camera, css, plot, spacing, orientation, lane, width)
        .and_then(|(q, whole)| whole.then_some(q))
}

/// Whether two labels' quads come within `gap` CSS px of each other (a separating-axis test on the
/// quads' edge normals: apart when, along one, their extents are `gap` or more apart). Slanted
/// labels clash only where their text does, not where their axis-aligned boxes do.
pub fn quads_clash(a: &Quad, b: &Quad, gap: f64) -> bool {
    let span = |q: &Quad, n: glam::DVec2| {
        q.iter()
            .map(|p| n.dot(*p))
            .fold((f64::INFINITY, f64::NEG_INFINITY), |(lo, hi), d| {
                (lo.min(d), hi.max(d))
            })
    };
    for q in [a, b] {
        for i in 0..4 {
            let e = q[(i + 1) % 4] - q[i];
            let n = glam::DVec2::new(-e.y, e.x).normalize_or_zero();
            if n == glam::DVec2::ZERO {
                continue;
            }
            let ((alo, ahi), (blo, bhi)) = (span(a, n), span(b, n));
            if ahi + gap <= blo || bhi + gap <= alo {
                return false;
            }
        }
    }
    true
}

/// A quad's axis-aligned box grown by `m` (a cheap first test before [`quads_clash`]).
fn bounds(q: &Quad, m: f64) -> [f64; 4] {
    q.iter().fold(
        [
            f64::INFINITY,
            f64::INFINITY,
            f64::NEG_INFINITY,
            f64::NEG_INFINITY,
        ],
        |b, p| {
            [
                b[0].min(p.x - m),
                b[1].min(p.y - m),
                b[2].max(p.x + m),
                b[3].max(p.y + m),
            ]
        },
    )
}

fn boxes_meet(a: &[f64; 4], b: &[f64; 4]) -> bool {
    a[0] <= b[2] && b[0] <= a[2] && a[1] <= b[3] && b[1] <= a[3]
}

/// One placed label's quad, its bounds and whether it was shown the last time.
struct Taken {
    quad: Quad,
    bounds: [f64; 4],
    prev: bool,
}

impl Taken {
    fn new(quad: Quad, prev: bool) -> Self {
        Self {
            bounds: bounds(&quad, LANE_GAP_CSS),
            quad,
            prev,
        }
    }

    /// Clashes with `o`: within [`LANE_GAP_CSS`], or touching when both were shown last time.
    fn clashes(&self, o: &Taken) -> bool {
        let gap = if self.prev && o.prev {
            0.0
        } else {
            LANE_GAP_CSS
        };
        boxes_meet(&self.bounds, &o.bounds) && quads_clash(&self.quad, &o.quad, gap)
    }
}

/// Every drawn lane's label, front to back (one per lane): its name cut in the middle and its
/// width. [`place`] measures them once per build ([`Pick3d::texts`]), not at every camera move.
pub fn lane_texts(items: &[Pick3dItem], names: &LaneNames) -> Vec<LaneLabel> {
    let mut lanes: Vec<(u16, u64, String)> = items
        .iter()
        .flat_map(|it| {
            (0..it.shown.min(it.lanes.len())).map(move |s| {
                let key = it.chunk.series[s].key_hash;
                (
                    it.lanes[s],
                    key,
                    lane_name(names, key, &it.chunk.series[s].labels),
                )
            })
        })
        .collect();
    lanes.sort_by_key(|(lane, ..)| *lane);
    lanes.dedup_by_key(|(lane, ..)| *lane);
    lanes
        .into_iter()
        .map(|(lane, key, full)| {
            let text = middle_ellipsis(&full, max_label_css());
            let width = measure(&text);
            LaneLabel {
                key,
                lane,
                text,
                full,
                width,
            }
        })
        .collect()
}

/// Places the labels (see the module; owner bug 2026-12-03), greedily: the `always` lanes (each
/// labelled, shown wherever its lane shows it), then the hovered lane, then the lanes labelled the
/// last time, then the rest, each group front to back. A lane is kept when its quad as drawn shows
/// whole on the canvas (slid along its lane as far as it needs) and clashes with no label kept
/// before it, so each region thins only as much as it needs: near lanes with room keep their
/// labels however crowded the far ones are, and a crowded run keeps every lane that fits after the
/// last kept (an even spread at its own stride). The last labels keep their places until they
/// touch and come before new ones, so a slow camera move changes a label only where it must. "+N
/// more" counts the lanes left without a label on screen.
pub fn place(l: &LabelsIn) -> LaneLabels {
    let own;
    let lanes: &[LaneLabel] = match l.texts {
        Some(t) => t,
        None => {
            own = lane_texts(l.items, l.names);
            &own
        }
    };
    let deepest = lanes.last().map_or(0, |lb| lb.lane);
    let lens = Lens::new(l.camera, l.css, &l.plot, l.spacing, l.orientation);
    let quad = |lb: &LaneLabel| lens.quad(f64::from(lb.lane), lb.width);
    let sorted = |v: &[u16]| {
        let mut v = v.to_vec();
        v.sort_unstable();
        v
    };
    let (always_set, prev_set) = (sorted(l.always), sorted(l.prev));
    let always = |lane: u16| always_set.binary_search(&lane).is_ok();
    let was = |lane: u16| prev_set.binary_search(&lane).is_ok();
    let mut order: Vec<usize> = (0..lanes.len()).collect();
    order.sort_by_cached_key(|i| {
        let lane = lanes[*i].lane;
        let group = if always(lane) {
            0u8
        } else if l.hovered == Some(lane) {
            1
        } else if was(lane) {
            2
        } else {
            3
        };
        (group, lane)
    });
    let mut out: Vec<LaneLabel> = Vec::new();
    let mut taken: Vec<Taken> = Vec::new();
    let mut shown = 0usize;
    for i in order {
        let lb = lanes[i].clone();
        let q = quad(&lb);
        if always(lb.lane) {
            // Always labelled: drawn wherever its lane shows it (clipped when nowhere whole).
            if let Some((q, _)) = q {
                taken.push(Taken::new(q, was(lb.lane)));
                shown += 1;
            }
            out.push(lb);
            continue;
        }
        let Some((q, true)) = q else { continue };
        let t = Taken::new(q, was(lb.lane));
        if taken.iter().any(|o| o.clashes(&t)) {
            continue;
        }
        taken.push(t);
        shown += 1;
        out.push(lb);
    }
    out.sort_by_key(|lb| lb.lane);
    let mut more = (lanes.len() - shown) as u32;
    let more_lane = if more == 0 {
        f32::from(deepest)
    } else {
        let (lane, dropped) = more_slot(l, &lens, &mut out, &taken, more, deepest);
        more += u32::from(dropped);
        lane
    };
    LaneLabels {
        labels: out,
        more,
        more_lane,
    }
}

/// The fewest lanes past the deepest one the "+N more" hint tries before a gap below, and the most
/// lanes below the deepest label it tries then.
const MORE_REACH: u32 = 8;
const MORE_BELOW: u32 = 64;

/// The lane of the "+N more" hint: the first lane past the deepest label (up the depth edge) where
/// it shows whole, clear of every label, else the first such gap below it, else the deepest thinned
/// label's place (that label then goes: true).
fn more_slot(
    l: &LabelsIn,
    lens: &Lens,
    out: &mut Vec<LaneLabel>,
    taken: &[Taken],
    more: u32,
    deepest: u16,
) -> (f32, bool) {
    let width = measure(&format!("+{} more", more + 1));
    let free = |lane: u32| {
        let q = lens
            .quad(f64::from(lane), width)
            .and_then(|(q, whole)| whole.then_some(q));
        q.is_some_and(|q| {
            let t = Taken::new(q, false);
            !taken.iter().any(|o| o.clashes(&t))
        })
    };
    let top = out.iter().map(|lb| u32::from(lb.lane)).max().unwrap_or(0);
    // Up the depth edge past the deepest lane by as many lanes as the deepest label is short of
    // it, and at least `MORE_REACH`, so the hint finds room before it takes a label's place.
    let short = u32::from(deepest) - top.min(u32::from(deepest));
    let reach = u32::from(deepest) + 1 + short.max(MORE_REACH);
    if let Some(lane) = (top + 1..=reach).find(|k| free(*k)) {
        return (lane as f32, false);
    }
    if let Some(lane) = (top.saturating_sub(MORE_BELOW)..top)
        .rev()
        .find(|k| free(*k))
    {
        return (lane as f32, false);
    }
    match out.iter().rposition(|lb| !l.always.contains(&lb.lane)) {
        Some(i) => (f32::from(out.remove(i).lane), true),
        None => (f32::from(deepest), false),
    }
}

/// The run of a lane label (or the "+N more" hint) at `lane`: a billboard at the lane's
/// right-hand end on the floor, fading in with the scene.
pub fn run(
    text: String,
    plot: &PlotRect,
    lane: f32,
    theme: Theme,
    orientation: Orientation,
) -> TextRun {
    // A chip in the scene's colour behind it, so it reads over dense lanes.
    let [ax, ay] = anchor_point(plot);
    let (w, h) = (measure(&text), dash_axes::label_height());
    let pad = f64::from(dash_tokens::space::S_1);
    let chip = Chip {
        colour: colour(theme, ColourRole::SceneChip),
        rect: [
            (ax - w - pad) as f32,
            (ay - h + 2.0) as f32,
            (w + 2.0 * pad) as f32,
            h as f32,
        ],
        radius: dash_tokens::radius::TAG,
    };
    TextRun {
        text,
        at: [ax as f32, ay as f32],
        lane,
        align: Align::Right,
        baseline: Baseline::Alphabetic,
        font: FontKind::Mono,
        size_px: dash_tokens::font::size::XS,
        colour: colour(theme, ColourRole::TextMuted),
        chip: Some(chip),
        anchor: match orientation {
            Orientation::Along => TextAnchor::Lane,
            Orientation::Facing => TextAnchor::Billboard,
        },
        fade: true,
        scene: true,
    }
}

/// The runs of `labels`: each label, then "+N more" past the deepest lane when lanes went
/// unlabelled.
pub fn runs(
    labels: &LaneLabels,
    plot: &PlotRect,
    theme: Theme,
    orientation: Orientation,
) -> Vec<TextRun> {
    let mut out: Vec<TextRun> = labels
        .labels
        .iter()
        .map(|lb| {
            run(
                lb.text.clone(),
                plot,
                f32::from(lb.lane),
                theme,
                orientation,
            )
        })
        .collect();
    if labels.more > 0 {
        let more = run(
            format!("+{} more", labels.more),
            plot,
            labels.more_lane,
            theme,
            orientation,
        );
        out.push(more);
    }
    out
}

/// The labels of `p3` placed again for `camera` (owner bug 2026-12-03): as the camera moves the
/// labels follow it, each region thinned only as much as it needs at the new pose; the labels shown
/// so far ([`Pick3d::labels`]) keep their places until they touch, and `hovered` is placed after
/// the always-labelled lanes. Under a morph, place for its end pose.
pub fn relabel(p3: &Pick3d, camera: &Camera, css: Size64, hovered: Option<u16>) -> LaneLabels {
    let prev: Vec<u16> = p3.labels.iter().map(|lb| lb.lane).collect();
    place(&LabelsIn {
        items: &p3.items,
        camera,
        css,
        plot: p3.plot,
        spacing: p3.spacing,
        always: &p3.always,
        names: &p3.names,
        orientation: p3.orientation,
        hovered,
        prev: &prev,
        texts: Some(&p3.texts),
    })
}

/// Whether `r` is a lane label's run (or the "+N more" hint's): it fades with the planes and the
/// scene (the text pass's lane-label flags), which no other run does.
pub fn is_lane_run(r: &TextRun) -> bool {
    r.fade && r.scene
}

/// `list` with its lane label runs replaced by `labels`' (in the place of the old ones, the rest of
/// the list as it was). False when the list has no lane label runs to replace.
pub fn swap_runs(
    list: &mut dash_marks::DrawList,
    labels: &LaneLabels,
    plot: &PlotRect,
    theme: Theme,
    orientation: Orientation,
) -> bool {
    for item in &mut list.items {
        let dash_marks::MarkItem::Text { runs: r, .. } = item else {
            continue;
        };
        let Some(at) = r.iter().position(is_lane_run) else {
            continue;
        };
        r.retain(|x| !is_lane_run(x));
        let new = runs(labels, plot, theme, orientation);
        r.splice(at..at, new);
        return true;
    }
    false
}

/// The hovered lane's label at full contrast (owner decision 2026-11-30): in `text`, over its own
/// label when it has one, added when it has none; None when the lane is not drawn.
pub fn hover_label(p3: &Pick3d, key: u64, theme: Theme) -> Option<TextRun> {
    let (lane, name) = p3.items.iter().find_map(|it| {
        (0..it.shown.min(it.lanes.len()))
            .find(|s| it.chunk.series[*s].key_hash == key)
            .map(|s| {
                (
                    it.lanes[s],
                    lane_name(&p3.names, key, &it.chunk.series[s].labels),
                )
            })
    })?;
    let mut r = run(
        middle_ellipsis(&name, max_label_css()),
        &p3.plot,
        f32::from(lane),
        theme,
        p3.orientation,
    );
    // Full contrast: the text colour, untinted by the scene.
    r.colour = colour(theme, ColourRole::Text);
    r.scene = false;
    Some(r)
}

/// The label under CSS point (x, y), when the scene shows them: its series key and lane.
pub fn pick_label(p3: &Pick3d, camera: &Camera, css: Size64, x: f64, y: f64) -> Option<(u64, u16)> {
    if camera.scene() < 0.5 {
        return None;
    }
    let at = glam::DVec2::new(x, y);
    // On its quad as drawn (slanted labels' boxes overlap where their text does not).
    p3.labels.iter().find_map(|lb| {
        let (q, _) = quad_of(
            camera,
            css,
            &p3.plot,
            p3.spacing,
            p3.orientation,
            f64::from(lb.lane),
            lb.width,
        )?;
        let side = |i: usize| (q[(i + 1) % 4] - q[i]).perp_dot(at - q[i]);
        let s: Vec<f64> = (0..4).map(side).collect();
        let inside = s.iter().all(|v| *v >= 0.0) || s.iter().all(|v| *v <= 0.0);
        inside.then_some((lb.key, lb.lane))
    })
}

/// The lanes of `items` whose series cross one of the spec's thresholds (owner decision
/// 2026-11-30): at or above it, or at or below it under `thresholdDirection: below`.
pub fn breaching(items: &[Pick3dItem], spec: &crate::LineSpec) -> Vec<u16> {
    let below = spec.threshold_direction == crate::ThresholdDirection::Below;
    let lines: Vec<f64> = spec
        .thresholds
        .iter()
        .filter_map(|t| t.value.filter(|v| v.is_finite()))
        .collect();
    if lines.is_empty() {
        return Vec::new();
    }
    let mut out = Vec::new();
    for it in items {
        for s in 0..it.shown.min(it.lanes.len()) {
            let crosses = it.chunk.series_values(s).iter().any(|v| {
                v.is_finite()
                    && lines
                        .iter()
                        .any(|t| if below { *v <= *t } else { *v >= *t })
            });
            if crosses {
                out.push(it.lanes[s]);
            }
        }
    }
    out
}
