//! The 3D lane labels (owner decision 2026-11-30; T27 §4.3): each lane's series name at its
//! right-hand end on the floor (right-aligned just inside the end, so it never leaves the canvas), along the waterfall's diagonal depth edge (the back end of each
//! lane in the perspective view), in small muted mono text that faces the camera. With many lanes
//! as many as fit without overlap are labelled: the front (selected) lane, the comparison lane and
//! every lane breaching a threshold always, the rest thinned evenly, and "+N more" at the end of
//! the depth edge; the hovered lane's label is added while it is hovered ([`hover_label`]). Long
//! names are cut in the middle with an ellipsis. A lane is named by the host's display name (the
//! 2D legend's, the spec's `laneNames`), else by its label set. A label is a pick target: hovering it shows the
//! lane's row, clicking it selects the lane ([`pick_label`]). Labels fade in with the scene, so
//! the morph's 2D end and a front pose are the 2D picture (T27-011).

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

/// The gap kept between labels lying along the lanes, CSS px (close lanes thin more).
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

/// A lane-plane label's frame (the text pass's `TextAnchor::Lane`, mirrored here): its anchor in
/// the world and the world step of one CSS px along the text and down it, each axis turned so the
/// text reads left to right and upright from any camera (seen from behind or below its plane, one
/// axis flips: never mirrored) and scaled so its em reads at its size (at most
/// `LANE_TEXT_MAX_SCALE`). None when the anchor is behind the eye, or the plane is too small or too
/// skewed on screen to read: the label then faces the camera instead (it is never hidden).
pub fn lane_frame(
    camera: &Camera,
    css: Size64,
    plot: &PlotRect,
    spacing: f64,
    lane: f64,
) -> Option<(glam::DVec3, glam::DVec3, glam::DVec3)> {
    let vp = camera.view_proj_in(css, plot);
    let [ax, ay] = anchor_point(plot);
    let base = glam::DVec3::new(ax, ay, lane * spacing);
    let f = camera.floor().clamp(0.0, 1.0);
    let stretch = f64::from(dash_marks::desc::FLOOR_TEXT_STRETCH);
    let ex = glam::DVec3::X;
    let ey = glam::DVec3::new(0.0, 1.0 - f, -f * stretch / plot.height.max(1e-6));
    let b = project(&vp, css, base)?;
    let sx0 = project(&vp, css, base + ex)? - b;
    let sy0 = project(&vp, css, base + ey)? - b;
    let gx = if sx0.x < 0.0 { -1.0 } else { 1.0 };
    let gy = if sy0.y < 0.0 { -1.0 } else { 1.0 };
    let (sx, sy) = (sx0 * gx, sy0 * gy);
    let size = f64::from(dash_tokens::font::size::XS);
    let em = sy.length() * size;
    let k = (size / em.max(1e-9)).clamp(1.0, f64::from(dash_marks::desc::LANE_TEXT_MAX_SCALE));
    let min = f64::from(dash_marks::desc::LANE_TEXT_MIN_PX);
    // Readable in its plane: not mirrored, its baseline within 60° of level and its down within
    // 60° of the screen's down.
    let upright = sx.perp_dot(sy) > 0.0 && sx.x >= 0.5 * sx.length() && sy.y >= 0.5 * sy.length();
    (em * k >= min && upright).then_some((base, ex * gx * k, ey * gy * k))
}

/// A lane label's place in its lane's plane (Along): its anchor on the lane (the right-hand end
/// of the text as read), the world step of one CSS px along the text and down it, and its box on
/// screen (CSS px, its chip's padding included; it runs past the canvas when the label is clipped).
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct LaneSlot {
    pub base: glam::DVec3,
    pub ex: glam::DVec3,
    pub ey: glam::DVec3,
    pub bbox: [f64; 4],
}

/// [`lane_frame`] with the anchor at CSS x `x` on the lane.
pub fn lane_frame_at(
    camera: &Camera,
    css: Size64,
    plot: &PlotRect,
    spacing: f64,
    lane: f64,
    _x: f64,
) -> Option<(glam::DVec3, glam::DVec3, glam::DVec3)> {
    lane_frame(camera, css, plot, spacing, lane)
}

/// Where a lane label of `width` CSS px lies along its lane (Along); None when it is hidden.
pub fn lane_slot(
    camera: &Camera,
    css: Size64,
    plot: &PlotRect,
    spacing: f64,
    lane: f64,
    width: f64,
) -> Option<LaneSlot> {
    let (base, ex, ey) = lane_frame(camera, css, plot, spacing, lane)?;
    let vp = camera.view_proj_in(css, plot);
    let h = dash_axes::label_height();
    let pad = LANE_LABEL_PAD;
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
        let p = project(&vp, css, base + ex * ox + ey * oy)?;
        b = [b[0].min(p.x), b[1].min(p.y), b[2].max(p.x), b[3].max(p.y)];
    }
    Some(LaneSlot {
        base,
        ex,
        ey,
        bbox: b,
    })
}

/// A lane label's padding around its text on its chip, CSS px (the text pass's `LANE_PAD`).
pub const LANE_LABEL_PAD: f64 = 4.0;
/// The space a lane label keeps from the canvas's edges, CSS px (the text pass's `LANE_EDGE`).
pub const LANE_LABEL_EDGE: f64 = 2.0;

/// `b` moved inside the canvas, `LANE_LABEL_EDGE` from its edges (as the text pass moves the
/// label): a lane label is moved inwards, never hidden.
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

/// A label's box on screen (x0, y0, x1, y1), CSS px, for `orientation`, kept inside the canvas
/// as the text pass keeps it; None only when its anchor is behind the eye.
pub fn screen_box(
    camera: &Camera,
    css: Size64,
    plot: &PlotRect,
    spacing: f64,
    orientation: Orientation,
    lane: f64,
    width: f64,
) -> Option<[f64; 4]> {
    let at = anchor_css(camera, css, plot, spacing, lane)?;
    let frame = match orientation {
        Orientation::Along => lane_frame(camera, css, plot, spacing, lane),
        Orientation::Facing => None,
    };
    let b = match frame {
        None => facing_box(at, width),
        Some((base, ex, ey)) => {
            let vp = camera.view_proj_in(css, plot);
            let h = dash_axes::label_height();
            let pad = LANE_LABEL_PAD;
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
                let p = project(&vp, css, base + ex * ox + ey * oy)?;
                b = [b[0].min(p.x), b[1].min(p.y), b[2].max(p.x), b[3].max(p.y)];
            }
            // Larger than the canvas in its plane: facing the camera instead.
            let m = 2.0 * LANE_LABEL_EDGE;
            if b[2] - b[0] > css.w - m || b[3] - b[1] > css.h - m {
                facing_box(at, width)
            } else {
                b
            }
        }
    };
    Some(kept_in(b, css))
}

fn overlaps(a: &[f64; 4], b: &[f64; 4]) -> bool {
    a[0] < b[2] && b[0] < a[2] && a[1] < b[3] && b[1] < a[3]
}

/// Places the labels (see the module): the `always` lanes, then every k-th of the others for the
/// smallest k whose labels overlap neither each other nor the `always` ones (those that would
/// are dropped).
pub fn place(l: &LabelsIn) -> LaneLabels {
    // Every drawn lane: (lane, key, full name), front to back.
    let mut lanes: Vec<(u16, u64, String)> = l
        .items
        .iter()
        .flat_map(|it| {
            (0..it.shown.min(it.lanes.len())).map(move |s| {
                let key = it.chunk.series[s].key_hash;
                (
                    it.lanes[s],
                    key,
                    lane_name(l.names, key, &it.chunk.series[s].labels),
                )
            })
        })
        .collect();
    lanes.sort_by_key(|(lane, ..)| *lane);
    lanes.dedup_by_key(|(lane, ..)| *lane);
    let deepest = lanes.last().map_or(0, |(lane, ..)| *lane);
    let label = |(lane, key, full): &(u16, u64, String)| {
        let text = middle_ellipsis(full, max_label_css());
        let width = measure(&text);
        LaneLabel {
            key: *key,
            lane: *lane,
            text,
            full: full.clone(),
            width,
        }
    };
    // A label's box, None when it would leave the canvas (it is not drawn).
    let boxed = |lb: &LaneLabel| {
        let b = screen_box(
            l.camera,
            l.css,
            &l.plot,
            l.spacing,
            l.orientation,
            f64::from(lb.lane),
            lb.width,
        );
        // Along the lanes the labels keep a gap between them, so close lanes thin more.
        b.map(|b| match l.orientation {
            Orientation::Along => [b[0] - LANE_GAP_CSS, b[1] - LANE_GAP_CSS, b[2], b[3]],
            Orientation::Facing => b,
        })
        .filter(|b| b[0] >= 0.0 && b[1] >= 0.0 && b[2] <= l.css.w && b[3] <= l.css.h)
    };
    let mut out: Vec<LaneLabel> = Vec::new();
    let mut taken: Vec<[f64; 4]> = Vec::new();
    for e in lanes.iter().filter(|(lane, ..)| l.always.contains(lane)) {
        let lb = label(e);
        if let Some(b) = boxed(&lb) {
            taken.push(b);
        }
        out.push(lb);
    }
    let rest: Vec<LaneLabel> = lanes
        .iter()
        .filter(|(lane, ..)| !l.always.contains(lane))
        .map(label)
        .collect();
    let boxes: Vec<Option<[f64; 4]>> = rest.iter().map(boxed).collect();
    for k in 1..=rest.len().max(1) {
        let mut picks: Vec<usize> = Vec::new();
        let mut last: Option<[f64; 4]> = None;
        let mut clean = true;
        for i in (0..rest.len()).step_by(k) {
            let Some(b) = boxes[i] else { continue };
            if taken.iter().any(|t| overlaps(t, &b)) {
                continue;
            }
            if last.is_some_and(|p| overlaps(&p, &b)) {
                clean = false;
                break;
            }
            last = Some(b);
            picks.push(i);
        }
        if clean {
            out.extend(picks.into_iter().map(|i| rest[i].clone()));
            break;
        }
    }
    out.sort_by_key(|lb| lb.lane);
    let more = (lanes.len() - out.len()) as u32;
    let more_lane = if more == 0 {
        f32::from(deepest)
    } else {
        more_slot(l, &mut out, more, deepest)
    };
    LaneLabels {
        more: (lanes.len() - out.len()) as u32,
        labels: out,
        more_lane,
    }
}

/// The lane of the "+N more" hint: the first lane past the deepest label (up the depth edge)
/// whose box is on the canvas and clear of every label, else the first such gap below it, else
/// the deepest thinned label's place (that label then goes).
fn more_slot(l: &LabelsIn, out: &mut Vec<LaneLabel>, more: u32, deepest: u16) -> f32 {
    let width = measure(&format!("+{} more", more + 1));
    let at = |lane: f64, w: f64| {
        screen_box(l.camera, l.css, &l.plot, l.spacing, l.orientation, lane, w)
            .filter(|b| b[0] >= 0.0 && b[1] >= 0.0 && b[2] <= l.css.w && b[3] <= l.css.h)
    };
    let boxes: Vec<[f64; 4]> = out
        .iter()
        .filter_map(|lb| at(f64::from(lb.lane), lb.width))
        .collect();
    let free = |lane: u32| {
        at(f64::from(lane), width).is_some_and(|b| !boxes.iter().any(|o| overlaps(o, &b)))
    };
    let top = out.iter().map(|lb| u32::from(lb.lane)).max().unwrap_or(0);
    let reach = u32::from(deepest) + 1 + (u32::from(deepest) - top.min(u32::from(deepest)));
    if let Some(lane) = (top + 1..=reach).find(|k| free(*k)) {
        return lane as f32;
    }
    if let Some(lane) = (0..top).rev().find(|k| free(*k)) {
        return lane as f32;
    }
    match out.iter().rposition(|lb| !l.always.contains(&lb.lane)) {
        Some(i) => f32::from(out.remove(i).lane),
        None => f32::from(deepest),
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
    p3.labels.iter().find_map(|lb| {
        let b = screen_box(
            camera,
            css,
            &p3.plot,
            p3.spacing,
            p3.orientation,
            f64::from(lb.lane),
            lb.width,
        )?;
        (at.x >= b[0] && at.x <= b[2] && at.y >= b[1] && at.y <= b[3]).then_some((lb.key, lb.lane))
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
