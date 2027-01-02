//! Hover and click picking on the f64 originals of a presentation (plan #68 C2b §3.2; ADR-0025,
//! ADR-0030 decision 2): Rust ports of the Canvas 2D line rules, so both engines answer alike
//! (`unit:hover-parity` checks them against `engine/fixtures/hover.json`):
//!
//! | Rust | TS |
//! |---|---|
//! | [`nearest_index`] | `canvas2d/pick.ts` `nearestIndex`: binary search, ties to the lower index |
//! | [`hover_at`] | `canvas2d/pick.ts` `hoverAt` with `hoverRows` (line): the rows of every shown series whose nearest sample is within half its own mean step, NaN omitted |
//! | [`nearest_line`] | `canvas2d/pick.ts` `nearestLine` (#535): the shown series whose line passes nearest the pointer within 8 CSS px, ties to the earlier |
//! | [`pick_item`] | `canvas2d/select.ts` `pickItem` → `pickLine`: the row nearest the pointer's y, ties to the earlier |
//! | [`nearest_row`] | `canvas2d/pick.ts` `nearestRow` (#583, T27-016): of the rows with a finite drawn value, the one nearest the pointer's y on its own axis, ties to the earlier; the hover's `nearest` and the click |
//! | [`series_name`] | `data/frames.ts` `seriesName`: `__name__` first, the other keys sorted by UTF-16 code unit |
//! | [`overlay_item`] | `canvas2d/draw.ts` `drawOverlay`: crosshair, dots inside the plot, box band |
//!
//! The arithmetic is the TS's, operation for operation, so every f64 is bit-equal.

use std::sync::Arc;

use dash_axes::{PlotRect, ValueAxis};
use dash_marks::desc::{MarkItem, OverlayShape};
use dash_scales::Range64;
use dash_tokens::{ColourRole, Theme, colour, series_palette};
use dash_wire::Chunk;
use serde::Serialize;

use crate::camera::js_round;

/// What a presentation picks on: its chunk, the series it shows (a prefix), its time view and its
/// value axis (`axis.plot` is the plot).
#[derive(Clone, Debug, PartialEq)]
pub struct PickSnap {
    /// The colours given to series (T28-004): the rows' are those drawn.
    pub colours: crate::spec::SeriesColours,
    pub chunk: Arc<Chunk>,
    pub shown: u32,
    pub view: Range64,
    pub axis: ValueAxis,
    /// A stacked chunk's own values, parallel to `chunk.values` (T27-004): a row's `value`, its
    /// top the row's `drawn`; None when nothing is stacked.
    pub raw: Option<Arc<[f64]>>,
    /// The 3D form's layout (#69 Part 1): None in 2D.
    pub three_d: Option<Pick3d>,
    /// The first group's series in `chunk` (#583, T27-006): the left (primary) group's source
    /// indices when the series are split between two axes; None = the first `shown` (identity).
    pub first_index: Option<Vec<u32>>,
    /// The second axis group as drawn in 2D (#583, T27-006): absent unless split and not late.
    pub second: Option<PickGroup>,
}

/// The second axis group as drawn in 2D (#583, T27-006): its own chunk (in its own axis's scale
/// units), the series of it the 2D view shows (a prefix), its axis and its own values.
#[derive(Clone, Debug, PartialEq)]
pub struct PickGroup {
    pub chunk: Arc<Chunk>,
    pub shown: u32,
    pub axis: ValueAxis,
    /// The group's own values parallel to `chunk.values` when they differ (a stack's, a scale's);
    /// None = `chunk`'s values are its own.
    pub raw: Option<Arc<[f64]>>,
    /// Each series' index in the source chunk (`right_idx`).
    pub index: Vec<u32>,
}

/// One Line item of the 3D form as drawn (#69 Part 1): its chunk, the series it draws (a prefix),
/// their lanes and the value domain of its axis, and the scale its values are drawn in (T27-006,
/// #408: a pick reports the data value).
#[derive(Clone, Debug, PartialEq)]
pub struct Pick3dItem {
    /// The stroke as presented when it is not the data's (#410: smooth or step joins, the
    /// lanes' samples): the pick hits it, then reads `chunk` at the hit's time. None: `chunk`.
    pub drawn: Option<Arc<Chunk>>,
    pub chunk: Arc<Chunk>,
    pub shown: usize,
    pub lanes: Vec<u16>,
    pub domain: Range64,
    pub scale: dash_axes::scale::AxisScale,
    /// Its series' own values parallel to `chunk.values` when they differ (a stack's tops, a
    /// scale's units); None = `chunk`'s values are its own (#583).
    pub raw: Option<Arc<[f64]>>,
    /// Each series' index in the source chunk, for the rows' source order (#583).
    pub index: Vec<u32>,
    /// The draw style's marks as presented (#410: bars' boxes, points' sprites): the pick hits
    /// them too and reads the sample each stands for. None: no marks.
    pub marks: Option<Arc<PickMarks>>,
    /// The item's alpha as drawn (a comparison layer's crossfade progress; 1 otherwise).
    pub alpha: f32,
    /// The item shows only as the view leaves the front pose (a comparison layer's).
    pub angular: bool,
    /// The item's lane fades (`LineDepth::fade_from`, `fade_right`): its lanes shown from the
    /// morph's start; the others from its middle on (a comparison layer's: all of them).
    pub fade_from: u32,
    pub fade_right: (u32, u32),
    /// A comparison layer's offset ("−1d"), named in its tooltip row.
    pub tag: Option<String>,
    /// How the item's lanes are styled in the look (`LineDepth::front_lane`, `selected`,
    /// `compare_lane` of the Line item its marks are drawn with).
    pub front_lane: u32,
    pub selected: bool,
    pub compare_lane: u32,
    /// Its marks fade with it (a comparison layer's); false: they keep their own alpha.
    pub follow: bool,
    /// Its strokes' width, CSS px: a stroke shows at a pixel within half of it and the
    /// anti-aliased half pixel.
    pub width: f64,
}

/// The marks of a Pick3dItem's series as drawn in 3D (#410; T27 §4.3): per series of the item,
/// its boxes and sprites, CSS px in its lane's plane, each with the time it stands for.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct PickMarks {
    pub series: Vec<Vec<PickMark>>,
    /// Per series, the 2D view's multiplier of its marks' alpha (a selection's dimming).
    pub dims: Vec<f32>,
}

/// One drawn mark (#410): its geometry, the sample it stands for (its time `t` and own value `v`,
/// data units: what the hover's row reads) and its alpha (0: not drawn, never picked).
#[derive(Clone, Copy, Debug, PartialEq)]
pub enum PickMark {
    /// A bar: its 2D rect (x0, y0, x1, y1, CSS px) in its lane's plane; in the look an M11 box
    /// `MARK_BOX_DEPTH` lanes deep centred on the lane. Its own sample (a decimated column's:
    /// the nearest finite one to its centre).
    Box {
        css: [f64; 4],
        t: f64,
        v: f64,
        alpha: f32,
    },
    /// A point: its centre (CSS px in its lane's plane) and radius (CSS px on screen); in the
    /// look an M4 sprite `MARK_SPRITE_PUSH` lanes toward the eye, clipped to the plot in its
    /// lane's plane. The finite sample nearest its column's time.
    Sprite {
        centre: [f64; 2],
        r: f64,
        t: f64,
        v: f64,
        alpha: f32,
    },
}

/// The 3D form's layout as the renderer draws it (#69 Part 1): its Line items, the lane spacing
/// (world units at t = 1), the front's move, the plot and the time view.
#[derive(Clone, Debug, PartialEq)]
pub struct Pick3d {
    pub items: Vec<Pick3dItem>,
    pub spacing: f64,
    pub front_move: (u32, u32, f64),
    pub plot: PlotRect,
    pub view: Range64,
    /// The lane labels drawn (owner decision 2026-11-30): pick targets as the lanes are.
    pub labels: Vec<crate::lane_labels::LaneLabel>,
    /// The lanes always labelled (the front lane, breaching lanes): the labels are placed again
    /// as the camera moves ([`crate::lane_labels::relabel`]).
    pub always: Vec<u16>,
    /// Every drawn lane's label, measured once at the build ([`crate::lane_labels::lane_texts`]).
    pub texts: std::sync::Arc<[crate::lane_labels::LaneLabel]>,
    /// The host's lane names (the spec's `laneNames`): a hovered lane's label.
    pub names: std::sync::Arc<crate::lane_labels::LaneNames>,
    /// How the lane labels lie (the workspace's "Labels" option).
    pub orientation: crate::lane_labels::Orientation,
    /// A single series' comparison layers as drawn (#410 part 2): their marks are pick targets
    /// (their lines and labels are not).
    pub compare: Vec<Pick3dItem>,
    /// The deepest lane and the waterfall's back-lane opacity (the lanes' style).
    pub back_lane: f32,
    pub wf_alpha: f32,
}

/// How near a lane's line a click must be, CSS px.
pub const PICK_3D_PX: f64 = 8.0;

/// Lines this near the click (CSS px: the line's half width and the anti-aliased pixel) cover it:
/// among them the one in front wins, as the renderer's depth test draws it.
pub const COVER_3D_PX: f64 = dash_tokens::size::CHART_LINE as f64 / 2.0 + 1.0;

impl Pick3d {
    /// The world z of `lane` as drawn (the front's move included).
    fn z_of(&self, lane: u16) -> f64 {
        let (from, to, k) = self.front_move;
        crate::depth::lane_position(u32::from(lane), from, to, k) * self.spacing
    }

    /// Where `lane` is drawn, lanes (the front's move included).
    fn lane_pos(&self, lane: u16) -> f64 {
        let (from, to, k) = self.front_move;
        crate::depth::lane_position(u32::from(lane), from, to, k)
    }

    /// Whether `lane` of item `it` is one its 2D view draws (shown from the morph's start).
    fn lane_in_2d(&self, it: &Pick3dItem, lane: u16) -> bool {
        let n = crate::depth::natural_lane(u32::from(lane), self.front_move.1);
        let (r0, rn) = it.fade_right;
        n < it.fade_from || (n >= r0 && n < r0.saturating_add(rn))
    }

    /// Whether `lane` of item `it` shows at the morph's linear progress `p` (its 2D lanes from the
    /// start, the others from the morph's middle on, as the line shader's `item_alpha` fades them).
    fn lane_shown(&self, it: &Pick3dItem, lane: u16, p: f64) -> bool {
        self.lane_in_2d(it, lane) || crate::depth::lane_alpha(u32::MAX, 0, p) > 1.0 / 512.0
    }

    /// Series `key`'s world z and the world y (plot heights) of its sample nearest `t`; None when
    /// it is not drawn.
    pub fn lane_and_y(&self, key: u64, t: f64) -> Option<(f64, f64)> {
        for it in &self.items {
            for s in 0..it.shown.min(it.lanes.len()) {
                if it.chunk.series[s].key_hash != key {
                    continue;
                }
                let n = it.chunk.offsets[s + 1] - it.chunk.offsets[s];
                let k = (0..n as usize).min_by(|a, b| {
                    let da = (it.chunk.t_ms(s, *a) - t).abs();
                    let db = (it.chunk.t_ms(s, *b) - t).abs();
                    da.total_cmp(&db)
                })?;
                let v = it.chunk.series_values(s)[k];
                let y = (v - it.domain.lo) / (it.domain.hi - it.domain.lo);
                return Some((self.z_of(it.lanes[s]), y));
            }
        }
        None
    }
}

/// What the 3D pick hit (#410 part 2): the series, its sample's time and own value, the lane it is
/// drawn on (the Line items' lane number) and, for a mark, its tooltip row (its own value; a
/// comparison layer's named for its offset), which the hover shows in place of the data's.
#[derive(Clone, Debug, PartialEq)]
pub struct Hit3d {
    pub key: u64,
    pub t_ms: f64,
    pub value: f64,
    pub lane: u16,
    pub row: Option<HoverRowOut>,
}

/// How a list is presented beyond its camera (#410 part 2): what a pick must know to see what the
/// renderer draws. `p` the morph's linear progress (the lanes' fades); `hover` the emphasised lane
/// and how far its emphasis has come (`View3d::hover`: the other lanes dimmed, it thicker); `dpr`
/// the device px per CSS px (anti-aliased coverage is per device pixel).
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct PickView {
    pub p: f64,
    pub hover: Option<(u32, f32)>,
    pub dpr: f64,
}

impl PickView {
    /// At progress `p`, no hover, one device px per CSS px.
    pub fn at(p: f64) -> Self {
        Self {
            p,
            hover: None,
            dpr: 1.0,
        }
    }
}

/// The 3D click (#69 Part 1): the drawn series whose line or mark lies under CSS point (x, y), as
/// presented under `camera` and `view`; its sample. None in 2D or away from everything drawn.
pub fn pick_item_3d(
    s: &PickSnap,
    camera: &crate::Camera,
    view: &PickView,
    css: crate::Size64,
    x: f64,
    y: f64,
) -> Option<HoverItem> {
    pick_3d(s, camera, view, css, x, y).map(|h| HoverItem::Point {
        key: format!("{:016x}", h.key),
        t_ms: h.t_ms,
        value: h.value,
    })
}

/// A pick candidate: the series, time, own value, lane and, for a mark, its item and series.
#[derive(Clone, Copy)]
struct Cand {
    key: u64,
    t: f64,
    v: f64,
    lane: u16,
    mark: Option<(bool, usize, usize)>,
}

/// [`pick_item_3d`] with the hit's lane and row (the hover's, [`hover_at_3d`]).
///
/// What shows where (#410 part 2), as the renderer presents it at the scene's strength s: the
/// strokes and, from s > 0, the marks' boxes and sprites, depth-tested (the nearest covering one
/// wins); while s < 1, the marks as the 2D shapes in their lanes' planes, drawn over the strokes in
/// the 2D order (a later one over an earlier one); the boxes' pass is drawn over them. A lane
/// shows by its item's fades at `p` (the lanes past the 2D cap and a comparison layer's from the
/// morph's middle on, a comparison layer as it crossfades and as the view leaves the front pose);
/// a mark of alpha 0 never. Away from every cover, the nearest line or sprite within reach.
pub fn pick_3d(
    s: &PickSnap,
    camera: &crate::Camera,
    view: &PickView,
    css: crate::Size64,
    x: f64,
    y: f64,
) -> Option<Hit3d> {
    let p = view.p;
    let dpr = view.dpr.max(1e-3);
    let p3 = s.three_d.as_ref()?;
    let plot = &p3.plot;
    let span = p3.view.hi - p3.view.lo;
    if !(span > 0.0 && plot.width > 0.0 && plot.height > 0.0) {
        return None;
    }
    // A lane's label is its lane (owner decision 2026-11-30): its last sample.
    if let Some((key, _)) = crate::lane_labels::pick_label(p3, camera, css, x, y) {
        let last = p3.items.iter().find_map(|it| {
            let si =
                (0..it.shown.min(it.lanes.len())).find(|s| it.chunk.series[*s].key_hash == key)?;
            let vs = it.chunk.series_values(si);
            (0..vs.len())
                .rev()
                .find(|k| vs[*k].is_finite() && it.chunk.t_ms(si, *k).is_finite())
                .map(|k| {
                    (
                        it.chunk.t_ms(si, k),
                        dash_axes::scale::from_scale(vs[k], it.scale),
                        it.lanes[si],
                    )
                })
        });
        if let Some((t_ms, value, lane)) = last {
            return Some(Hit3d {
                key,
                t_ms,
                value,
                lane,
                row: None,
            });
        }
    }
    let vp = camera.view_proj_in(css, plot);
    let project = |x: f64, y: f64, z: f64| {
        let q = vp * glam::DVec4::new(x, y, z, 1.0);
        (q.w > 1e-12).then(|| {
            (
                glam::DVec2::new(
                    (q.x / q.w + 1.0) * 0.5 * css.w,
                    (1.0 - q.y / q.w) * 0.5 * css.h,
                ),
                q.z / q.w,
            )
        })
    };
    // CSS px and the presented depth (clip z / w: smaller is nearer, as the depth test keeps).
    let to_css = |t: f64, v: f64, z: f64, d: &Range64| {
        let cx = plot.x + (t - p3.view.lo) / span * plot.width;
        let cy = plot.y + (1.0 - (v - d.lo) / (d.hi - d.lo)) * plot.height;
        project(cx, cy, z)
    };
    let at = glam::DVec2::new(x, y);
    // The lanes as presented: their spacing grows with the morph.
    let mt = camera.morph_t();
    let lane_z = |l: u16| p3.z_of(l) * mt;
    let strength = camera.scene().clamp(0.0, 1.0);
    let cue = camera.depth_cue(css, plot)[3] as f32;
    let (q, floor) = (camera.waterfall() as f32, camera.floor() as f32);
    let visible = |it: &Pick3dItem, lane: u16| {
        let a = it.alpha * if it.angular { cue } else { 1.0 };
        a > ALPHA_CUT && p3.lane_shown(it, lane, p)
    };
    // The 3D look's lanes as `marks3d.wgsl` styles them (`common.wgsl` `lane_colour`): the
    // alpha a lane's marks take, by its item's style.
    let styled = |it: &Pick3dItem, lane: u16| -> f32 {
        if it.front_lane == u32::MAX
            || (it.selected && u32::from(lane) == it.front_lane)
            || u32::from(lane) == it.compare_lane
        {
            return 1.0;
        }
        let depth = (p3.lane_pos(lane) as f32 / p3.back_lane.max(1.0)).clamp(0.0, 1.0);
        let fade = 1.0 - floor * dash_tokens::opacity::DEPTH_FADE * depth;
        (1.0 + (p3.wf_alpha - 1.0) * q) * fade
    };
    // The marks' item alpha (`item_alpha`): a comparison layer's fades with its item, the main
    // marks keep their own; the lanes past the 2D cap from the morph's middle on.
    let item_alpha = |it: &Pick3dItem, lane: u16| -> f32 {
        let own = if it.follow {
            it.alpha * if it.angular { cue } else { 1.0 }
        } else {
            1.0
        };
        let lane = if p3.lane_in_2d(it, lane) {
            1.0
        } else {
            crate::depth::lane_alpha(u32::MAX, 0, p)
        };
        own * lane
    };
    // The hover's emphasis of `lane` (`hover_of`): (its own, the others' dimming), 0..1.
    let hover_of = |lane: u16| -> (f32, f32) {
        match view.hover {
            Some((l, k)) => {
                let k = k.clamp(0.0, 1.0);
                if l == u32::from(lane) {
                    (k, 0.0)
                } else {
                    (0.0, k)
                }
            }
            None => (0.0, 0.0),
        }
    };
    // A mark's alpha in a pass (`mark_colour`): its 2D alpha lifted toward its undimmed one by the
    // scene, its lane's style and fades, the pass's weight (the 2D shapes 1 − s, the boxes s); in
    // the look (`look`) the hover's dimming of the other lanes.
    let mark_alpha = |it: &Pick3dItem, lane: u16, a: f32, dim: f32, weight: f32, look: bool| {
        let s = strength as f32;
        let undimmed = (a / dim.max(1e-3)).min(1.0);
        let hover = if look {
            1.0 - 0.4 * hover_of(lane).1
        } else {
            1.0
        };
        (a + (undimmed - a) * s) * styled(it, lane) * item_alpha(it, lane) * weight * hover
    };
    // A lane's stroke width against its item's (`lane_width`): the look's styling and the hover.
    let lane_width = |it: &Pick3dItem, lane: u16| -> f64 {
        let styled = if it.front_lane == u32::MAX {
            1.0
        } else if u32::from(lane) == it.front_lane && it.selected {
            1.0 + q * (FRONT_LANE_WIDTH - 1.0)
        } else if u32::from(lane) == it.compare_lane {
            1.0
        } else {
            let depth = (p3.lane_pos(lane) as f32 / p3.back_lane.max(1.0)).clamp(0.0, 1.0);
            let persp = 1.0 - floor * (0.3 + 0.1 * depth);
            (1.0 - q * (1.0 - BACK_LANE_WIDTH)) * persp
        };
        f64::from(styled * (1.0 + 0.5 * hover_of(lane).0))
    };
    // The presentation at the pointer, as the renderer draws it in the list's order: each Line
    // item's strokes (depth-tested and written: `zbuf`), then its marks' 2D shapes (not tested:
    // over everything drawn before them, a later one over an earlier one); after every Line item
    // the boxes' and sprites' pass (depth-tested against the strokes and each other). `top` is
    // what shows; `near` the nearest within reach where nothing covers.
    let mut top: Option<Cand> = None;
    let mut zbuf = f64::INFINITY;
    let mut boxes: Option<(f64, Cand)> = None;
    let mut near: Option<(f64, Cand)> = None;
    let keep = |slot: &mut Option<(f64, Cand)>, rank: f64, c: Cand| {
        if slot.is_none_or(|(r, _)| rank < r) {
            *slot = Some((rank, c));
        }
    };
    let dz = p3.spacing * mt;
    let shape = |flat: bool| MarkShape {
        flat,
        half: f64::from(dash_marks::MARK_BOX_DEPTH) / 2.0 * dz,
        push: f64::from(dash_marks::MARK_SPRITE_PUSH) * dz,
        plot: *plot,
        dpr,
    };
    let (in_3d, in_2d) = (shape(false), shape(true));
    let compare_from = p3.items.len();
    for (ii, it) in p3.items.iter().chain(&p3.compare).enumerate() {
        // The item's strokes (a comparison layer's are not pick targets).
        // (depth, candidate) and whether it shows at the pointer's pixel.
        // The nearest stroke drawn at the pointer's pixel (coverage > 0) and the nearest depth
        // its prepass writes there (coverage ≥ 0.5).
        let mut stroke: Option<(f64, Cand)> = None;
        let mut writes = f64::INFINITY;
        if ii < compare_from
            && it.domain.hi.partial_cmp(&it.domain.lo) == Some(std::cmp::Ordering::Greater)
        {
            // #410: the stroke as presented (smooth or step joins), resolved to the data's
            // sample nearest the hit's time.
            let geo = it.drawn.as_ref().unwrap_or(&it.chunk);
            for si in 0..it.shown.min(it.lanes.len()).min(geo.series.len()) {
                let lane = it.lanes[si];
                if !visible(it, lane) {
                    continue;
                }
                let z = lane_z(lane);
                // The capsule's radius on screen, device px (`line.wgsl`).
                let r = it.width / 2.0 * lane_width(it, lane) * dpr;
                let vs = geo.series_values(si);
                // A candidate at distance `d` (CSS px) from a capsule of radius `rad` (device px) at
                // `depth`: covering where its coverage `clamp(rad + 0.5 − d)` is positive (out to
                // the presented radius and its anti-aliased fringe), writing depth where it is at
                // least half (the prepass); else, within PICK_3D_PX, a proximity candidate only.
                let mut consider = |d: f64, rad: f64, depth: f64, cand: Cand| {
                    let cov = rad + 0.5 - d * dpr;
                    if cov > 0.0 {
                        if stroke.is_none_or(|(r, _)| depth < r) {
                            stroke = Some((depth, cand));
                        }
                        if cov >= 0.5 {
                            writes = writes.min(depth);
                        }
                    } else if d <= PICK_3D_PX {
                        keep(&mut near, d, cand);
                    }
                };
                let cand_at = |t: f64, v: f64| Cand {
                    key: it.chunk.series[si].key_hash,
                    t,
                    v: dash_axes::scale::from_scale(v, it.scale),
                    lane,
                    mark: None,
                };
                // The run's last vertex and how many finite samples it has: a lone one is drawn
                // as a dot of the stroke's full width (`line.wgsl` kind 2).
                let mut prev: Option<(glam::DVec2, f64, f64, f64)> = None;
                let mut run = 0usize;
                let lone =
                    |prev: Option<(glam::DVec2, f64, f64, f64)>,
                     run: usize,
                     consider: &mut dyn FnMut(f64, f64, f64, Cand)| {
                        if let (Some((c, cz, t, v)), 1) = (prev, run) {
                            let (bt, bv) = match it.drawn {
                                None => (t, v),
                                Some(_) => nearest_sample(&it.chunk, si, t).unwrap_or((t, v)),
                            };
                            consider((at - c).length(), 2.0 * r, cz, cand_at(bt, bv));
                        }
                    };
                for (k, &v) in vs.iter().enumerate() {
                    let t = geo.t_ms(si, k);
                    let at_v = if t.is_finite() && v.is_finite() {
                        to_css(t, v, z, &it.domain)
                    } else {
                        None
                    };
                    let Some((c, cz)) = at_v else {
                        lone(prev, run, &mut consider);
                        prev = None;
                        run = 0;
                        continue;
                    };
                    if let Some((a, az, ta, va)) = prev {
                        let ab = c - a;
                        let l2 = ab.length_squared();
                        let u = if l2 > 0.0 {
                            ((at - a).dot(ab) / l2).clamp(0.0, 1.0)
                        } else {
                            0.0
                        };
                        let d = (at - (a + ab * u)).length();
                        if d * dpr < r + 0.5 || d <= PICK_3D_PX {
                            let (bt, bv) = match it.drawn {
                                None if u < 0.5 => (ta, va),
                                None => (t, v),
                                Some(_) => nearest_sample(&it.chunk, si, ta + (t - ta) * u)
                                    .unwrap_or((t, v)),
                            };
                            consider(d, r, az + (cz - az) * u, cand_at(bt, bv));
                        }
                    }
                    prev = Some((c, cz, t, v));
                    run += 1;
                }
                lone(prev, run, &mut consider);
            }
        }
        // Drawn over what came before it where it passes the depth test; only its prepass's
        // pixels write depth.
        if let Some((d, c)) = stroke
            && d <= zbuf
        {
            top = Some(c);
        }
        zbuf = zbuf.min(writes);
        // #410 part 2: the item's marks, each reading the sample it stands for (its own value,
        // as the hover's row does).
        let Some(pm) = it.marks.as_deref() else {
            continue;
        };
        let n = it.shown.min(it.lanes.len()).min(it.chunk.series.len());
        for (si, marks) in pm.series.iter().enumerate().take(n) {
            let lane = it.lanes[si];
            if !p3.lane_shown(it, lane, p) {
                continue;
            }
            let dim = pm.dims.get(si).copied().unwrap_or(1.0);
            let z = lane_z(lane);
            for mk in marks {
                let (PickMark::Box { t, v, alpha, .. } | PickMark::Sprite { t, v, alpha, .. }) =
                    *mk;
                let cand = Cand {
                    key: it.chunk.series[si].key_hash,
                    t,
                    v,
                    lane,
                    mark: Some((ii >= compare_from, ii, si)),
                };
                // The 2D shapes in the lanes' planes, at 1 − s: over what is drawn before them,
                // where the fragment's alpha (by its pixel's coverage) passes the cut-off.
                let a2 = mark_alpha(it, lane, alpha, dim, (1.0 - strength) as f32, false);
                if a2 > ALPHA_CUT
                    && let Some((true, _, cov)) = mark_hit(mk, z, &in_2d, at, &project)
                    && a2 * cov > ALPHA_CUT
                {
                    top = Some(cand);
                }
                // The boxes' and sprites' pass, at s: a later instance over an earlier one at the
                // same depth (`LessEqual`).
                let a3 = mark_alpha(it, lane, alpha, dim, strength as f32, true);
                if a3 > ALPHA_CUT {
                    match mark_hit(mk, z, &in_3d, at, &project) {
                        Some((true, d, cov)) if a3 * cov > ALPHA_CUT => {
                            if boxes.is_none_or(|(r, _)| d <= r) {
                                boxes = Some((d, cand));
                            }
                        }
                        Some((false, d, _)) => keep(&mut near, d, cand),
                        _ => {}
                    }
                }
            }
        }
    }
    // The boxes' and sprites' pass, after every Line item: over what lies behind it.
    if let Some((d, c)) = boxes
        && d <= zbuf
    {
        top = Some(c);
    }
    let win = top.or_else(|| near.map(|(_, c)| c))?;
    let row = win.mark.map(|(compare, ii, si)| {
        let it = if compare {
            &p3.compare[ii - compare_from]
        } else {
            &p3.items[ii]
        };
        let meta = &it.chunk.series[si];
        let name = series_name(&meta.labels);
        HoverRowOut {
            key: format!("{:016x}", meta.key_hash),
            name: match &it.tag {
                Some(t) => format!("{name} {t}"),
                None => name,
            },
            colour_index: s.colours.of(meta),
            value: win.v,
            drawn: None,
            on_second: false,
        }
    });
    Some(Hit3d {
        key: win.key,
        t_ms: win.t,
        value: win.v,
        lane: win.lane,
        row,
    })
}

/// The alpha below which the marks' and lines' shaders discard a fragment (1/512): nothing drawn,
/// nothing picked.
const ALPHA_CUT: f32 = 1.0 / 512.0;

/// The waterfall's line widths against the item's (`dash-marks` `gpu.rs`): its back lanes thin,
/// its selected lane thicker.
const BACK_LANE_WIDTH: f32 = 0.6;
const FRONT_LANE_WIDTH: f32 = 1.5;

/// How near, CSS px, a pointer outside a sprite still picks it (#410 part 2): a box is picked only
/// where it is drawn.
pub const PICK_SPRITE_PX: f64 = 4.0;

/// How the marks are presented for a pick (#410 part 2): `flat` the 2D shapes in their lanes'
/// planes (the scene not in), else boxes `half` deep either side of their lane and sprites
/// `push` toward the eye (world z units), clipped to `plot` in their lanes' planes.
struct MarkShape {
    flat: bool,
    half: f64,
    push: f64,
    plot: PlotRect,
    /// Device px per CSS px: coverage is per device pixel.
    dpr: f64,
}

/// Whether the pointer at `at` hits mark `mk` of the lane at world z `z`, as `project` (CSS px and
/// world z → screen CSS px and depth) presents it under `shape`: (covers, the depth where it covers
/// else the distance). A mark not drawn (alpha 0) is never hit. A bar covers where its rect (flat)
/// or one of its box's faces lies under the pointer, at the nearest such face's depth there; a
/// sprite where the pointer is within its radius (and the anti-aliased pixel) and in the plot in
/// its lane's plane, else near it within [`PICK_SPRITE_PX`].
fn mark_hit(
    mk: &PickMark,
    z: f64,
    shape: &MarkShape,
    at: glam::DVec2,
    project: &dyn Fn(f64, f64, f64) -> Option<(glam::DVec2, f64)>,
) -> Option<(bool, f64, f32)> {
    match *mk {
        PickMark::Sprite {
            centre, r, alpha, ..
        } => {
            if alpha <= 1.0 / 512.0 {
                return None;
            }
            // The sprite's centre: `push` toward the eye in the look (whichever side it is seen
            // from), in the plane when flat.
            let (c, depth) = if shape.flat {
                project(centre[0], centre[1], z)?
            } else {
                let a = project(centre[0], centre[1], z - shape.push);
                let b = project(centre[0], centre[1], z + shape.push);
                match (a, b) {
                    (Some(a), Some(b)) => {
                        if b.1 < a.1 {
                            b
                        } else {
                            a
                        }
                    }
                    (a, b) => a.or(b)?,
                }
            };
            // The plot's clip in the lane's plane (the shader's Jacobian at the centre).
            let (p0, _) = project(centre[0], centre[1], z)?;
            let (px, _) = project(centre[0] + 1.0, centre[1], z)?;
            let (py, _) = project(centre[0], centre[1] + 1.0, z)?;
            let (jx, jy) = (px - p0, py - p0);
            let det = jx.perp_dot(jy);
            if det.abs() > 1e-9 {
                let d = at - c;
                let q = glam::DVec2::new(centre[0], centre[1])
                    + glam::DVec2::new(jy.y * d.x - jy.x * d.y, -jx.y * d.x + jx.x * d.y) / det;
                let p = &shape.plot;
                if q.x < p.x || q.x > p.x + p.width || q.y < p.y || q.y > p.y + p.height {
                    return None;
                }
            }
            // The disc's coverage of the pointer's pixel (`fs`: clamp(r + 0.5 − d), device px).
            let dist = (at - c).length();
            let cov = (r * shape.dpr + 0.5 - dist * shape.dpr).clamp(0.0, 1.0);
            if cov > 0.0 {
                Some((true, depth, cov as f32))
            } else if dist - r <= PICK_SPRITE_PX {
                Some((false, dist - r, 0.0))
            } else {
                None
            }
        }
        PickMark::Box { css, alpha, .. } => {
            if alpha <= 1.0 / 512.0 {
                return None;
            }
            // The corners (bit 0: x1, bit 1: y1, bit 2: the back), as `marks3d.wgsl` builds them;
            // flat, front and back are the lane's plane.
            let h = if shape.flat { 0.0 } else { shape.half };
            let mut p = [(glam::DVec2::ZERO, 0.0); 8];
            for (i, slot) in p.iter_mut().enumerate() {
                let x = if i & 1 != 0 { css[2] } else { css[0] };
                let y = if i & 2 != 0 { css[3] } else { css[1] };
                let zz = if i & 4 != 0 { z + h } else { z - h };
                *slot = project(x, y, zz)?;
            }
            const FACES: [[usize; 4]; 6] = [
                [0, 2, 3, 1],
                [4, 5, 7, 6],
                [0, 4, 6, 2],
                [1, 3, 7, 5],
                [0, 1, 5, 4],
                [2, 6, 7, 3],
            ];
            let faces: &[[usize; 4]] = if shape.flat { &FACES[..1] } else { &FACES };
            let mut nearest: Option<f64> = None;
            for f in faces {
                for tri in [[f[0], f[1], f[2]], [f[0], f[2], f[3]]] {
                    if let Some(d) = in_triangle(at, tri.map(|i| p[i])) {
                        nearest = Some(nearest.map_or(d, |n: f64| n.min(d)));
                    }
                }
            }
            // The 2D rect's coverage of the pointer's pixel (`fs`: the pixel's overlap with the
            // rect along each of its axes, device px), its anti-aliased edge included.
            if shape.flat {
                let (o, ex, ey) = (p[0].0, p[1].0 - p[0].0, p[2].0 - p[0].0);
                let det = ex.perp_dot(ey);
                if det.abs() < 1e-12 {
                    return None;
                }
                let d = at - o;
                let (u, v) = (d.perp_dot(ey) / det, ex.perp_dot(d) / det);
                let overlap = |f: f64, len: f64| {
                    let (a, w) = (f * len * shape.dpr, len * shape.dpr);
                    ((a + 0.5).min(w) - (a - 0.5).max(0.0)).clamp(0.0, 1.0)
                };
                let cov = overlap(u, ex.length()) * overlap(v, ey.length());
                return (cov > 0.0).then_some((true, p[0].1, cov as f32));
            }
            nearest.map(|d| (true, d, 1.0))
        }
    }
}

/// The depth at `at` when it lies in the screen triangle `v` (its corners' depths interpolated:
/// screen-linear for a plane), else None.
fn in_triangle(at: glam::DVec2, v: [(glam::DVec2, f64); 3]) -> Option<f64> {
    let [(a, za), (b, zb), (c, zc)] = v;
    let area = (b - a).perp_dot(c - a);
    if area.abs() < 1e-12 {
        return None;
    }
    let w1 = (at - a).perp_dot(c - a) / area;
    let w2 = (b - a).perp_dot(at - a) / area;
    let w0 = 1.0 - w1 - w2;
    let eps = -1e-9;
    (w0 >= eps && w1 >= eps && w2 >= eps).then_some(w0 * za + w1 * zb + w2 * zc)
}

/// Series `s` of `c`'s finite sample nearest time `t`: (its time, its value). The nearest finite
/// sample on each side of `t`, then the nearer of the two by time (ties to the earlier).
pub fn nearest_sample(c: &Chunk, s: usize, t: f64) -> Option<(f64, f64)> {
    let k = nearest_finite_index(c, s, t)?;
    Some((c.t_ms(s, k), c.series_values(s)[k]))
}

/// The index of [`nearest_sample`]'s sample.
pub fn nearest_finite_index(c: &Chunk, s: usize, t: f64) -> Option<usize> {
    let vs = c.series_values(s);
    let n = vs.len();
    // The first index with a time ≥ t.
    let (mut lo, mut hi) = (0, n);
    while lo < hi {
        let mid = (lo + hi) / 2;
        if c.t_ms(s, mid) < t {
            lo = mid + 1;
        } else {
            hi = mid;
        }
    }
    let after = (lo..n).find(|j| vs[*j].is_finite());
    let before = (0..lo).rev().find(|j| vs[*j].is_finite());
    let pick = match (before, after) {
        (Some(b), Some(a)) => {
            if (c.t_ms(s, a) - t).abs() < (t - c.t_ms(s, b)).abs() {
                a
            } else {
                b
            }
        }
        (Some(b), None) => b,
        (None, Some(a)) => a,
        (None, None) => return None,
    };
    Some(pick)
}

/// Where the hover is: nowhere, at a pointer (CSS px) or at a key index (the keyboard crosshair).
#[derive(Clone, Copy, Debug, PartialEq)]
pub enum HoverAt {
    None,
    Pointer { x: f64, y: f64 },
    Key(u32),
}

/// The TS `HoverEvent.source`.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum Source {
    Pointer,
    Keyboard,
}

/// The TS `HoverEvent`.
#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct HoverOut {
    pub source: Source,
    pub t_ms: f64,
    pub x_css: f64,
    pub y_css: f64,
    pub rows: Vec<HoverRowOut>,
    /// The hovered series' key (its row emphasised): in 3D the lane under the pointer, in 2D the
    /// line nearest the pointer within [`PICK_LINE_PX`] (#535); absent for the keyboard.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub lane: Option<String>,
    /// T27-016 (#583): the row nearest the pointer's y (the click's rule, [`nearest_row`]), within
    /// [`NEAREST_PX`]; 2D line pointer hovers only.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub nearest: Option<String>,
    /// The y of the `lane`'s row, else the `nearest`'s, CSS px: where its dot is (T27-016). 2D only.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub point_y: Option<f64>,
    /// In 3D the lane the pointer is on (#410 part 2: a comparison layer's is not its series'):
    /// the emphasis and the crosshair stand there. Not serialised.
    #[serde(skip)]
    pub hit_lane: Option<u16>,
}

/// The TS `HoverRow` of a line.
#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct HoverRowOut {
    /// The series key, 16 lower-case hex digits.
    pub key: String,
    pub name: String,
    pub colour_index: u8,
    pub value: f64,
    /// Where the value is drawn when that differs: a stacked series' top (T27-004).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub drawn: Option<f64>,
    /// The row is the second axis group's (#583): its y is that axis's. Not serialised.
    #[serde(skip)]
    pub on_second: bool,
}

impl HoverRowOut {
    /// The value the row is drawn at.
    pub fn drawn_value(&self) -> f64 {
        self.drawn.unwrap_or(self.value)
    }
}

/// The TS `HoverItem` of a line.
#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum HoverItem {
    Point {
        key: String,
        #[serde(rename = "tMs")]
        t_ms: f64,
        value: f64,
    },
}

/// The index of the time nearest `t_ms` among `n` increasing times `t(0..n)` (binary search; ties
/// to the lower index); None when `n` is 0.
pub fn nearest_index(n: usize, t: impl Fn(usize) -> f64, t_ms: f64) -> Option<usize> {
    if n == 0 {
        return None;
    }
    let (mut lo, mut hi) = (0, n - 1);
    while lo < hi {
        let mid = (lo + hi) >> 1;
        if t(mid) < t_ms {
            lo = mid + 1;
        } else {
            hi = mid;
        }
    }
    // lo is the first index with t ≥ t_ms (or n − 1).
    if lo > 0 && t_ms - t(lo - 1) <= t(lo) - t_ms {
        return Some(lo - 1);
    }
    Some(lo)
}

/// Samples of series `s`.
fn len(c: &Chunk, s: usize) -> usize {
    (c.offsets[s + 1] - c.offsets[s]) as usize
}

/// The row of series `s` of `c` at `t_ms` (TS `hoverRows`, line): its sample nearest `t_ms` if
/// within half its own mean step (`always`: whatever the distance), and finite as drawn; its own
/// value from `raw` when given (a stack's, a scale's, T27-004), drawn at the chunk's value.
fn row_of(
    colours: &crate::spec::SeriesColours,
    c: &Chunk,
    raw: Option<&[f64]>,
    s: usize,
    t_ms: f64,
    always: bool,
    on_second: bool,
) -> Option<HoverRowOut> {
    let n = len(c, s);
    let t = |k: usize| c.t_ms(s, k);
    let j = nearest_index(n, t, t_ms)?;
    // Half the mean sample step of the series; ∞ for one sample.
    let half = if n > 1 {
        (t(n - 1) - t(0)) / (n - 1) as f64 / 2.0
    } else {
        f64::INFINITY
    };
    if !always && (t(j) - t_ms).abs() > half {
        return None;
    }
    let top = c.series_values(s)[j];
    if !top.is_finite() {
        return None;
    }
    // A stacked series (T27-004): its own value, drawn at its top.
    let (value, drawn) = match raw {
        Some(raw) => (raw[c.offsets[s] as usize + j], Some(top)),
        None => (top, None),
    };
    let meta = &c.series[s];
    Some(HoverRowOut {
        key: format!("{:016x}", meta.key_hash),
        name: series_name(&meta.labels),
        colour_index: colours.of(meta),
        value,
        drawn,
        on_second,
    })
}

impl PickSnap {
    /// The first group's shown series.
    fn first_len(&self) -> usize {
        let n = self
            .first_index
            .as_ref()
            .map_or(self.chunk.series.len(), Vec::len);
        (self.shown as usize).min(n)
    }

    /// The `k`th shown series of the first group: its index in `chunk`, which is its source index.
    fn first_at(&self, k: usize) -> usize {
        self.first_index.as_ref().map_or(k, |f| f[k] as usize)
    }

    /// The second group's shown series (none without one).
    fn second_len(&self) -> usize {
        self.second.as_ref().map_or(0, |g| {
            (g.shown as usize)
                .min(g.chunk.series.len())
                .min(g.index.len())
        })
    }

    /// Each shown series of both groups in source order (T27-006, the TS pick's order): whether it
    /// is the second group's, and its index in that group's chunk.
    fn each_series(&self, mut f: impl FnMut(bool, usize)) {
        let (n1, n2) = (self.first_len(), self.second_len());
        let second_src = |b: usize| {
            self.second
                .as_ref()
                .map_or(usize::MAX, |g| g.index[b] as usize)
        };
        let (mut a, mut b) = (0, 0);
        while a < n1 || b < n2 {
            let sa = if a < n1 { self.first_at(a) } else { usize::MAX };
            let sb = if b < n2 { second_src(b) } else { usize::MAX };
            if sa <= sb {
                f(false, sa);
                a += 1;
            } else {
                f(true, b);
                b += 1;
            }
        }
    }

    /// A group's chunk, axis and own values.
    fn group(&self, second: bool) -> (&Chunk, &ValueAxis, Option<&[f64]>) {
        match (second, self.second.as_ref()) {
            (true, Some(g)) => (&*g.chunk, &g.axis, g.raw.as_deref()),
            _ => (&*self.chunk, &self.axis, self.raw.as_deref()),
        }
    }

    /// The reference series (TS `pick.ref`): the first shown series in source order, source
    /// series 0 whichever group holds it; its group and index there.
    fn reference(&self) -> Option<(bool, usize)> {
        let mut first = None;
        self.each_series(|g, s| {
            if first.is_none() {
                first = Some((g, s));
            }
        });
        first
    }

    /// The reference times' count (none when nothing is shown).
    fn ref_len(&self) -> usize {
        self.reference().map_or(0, |(g, s)| len(self.group(g).0, s))
    }

    fn ref_at(&self, i: usize) -> f64 {
        match self.reference() {
            Some((g, s)) if i < len(self.group(g).0, s) => self.group(g).0.t_ms(s, i),
            _ => f64::NAN,
        }
    }

    /// TS `hoverRows` (line) at reference index `i`: (tMs, rows), both groups' rows in source
    /// order.
    fn rows_at(&self, i: usize) -> (f64, Vec<HoverRowOut>) {
        let t_ms = self.ref_at(i);
        let mut rows = Vec::new();
        self.each_series(|g, s| {
            let (c, _, raw) = self.group(g);
            if let Some(r) = row_of(&self.colours, c, raw, s, t_ms, false, g) {
                rows.push(r);
            }
        });
        (t_ms, rows)
    }

    /// The CSS y of a row, on its group's axis (T27-006).
    pub fn row_y(&self, r: &HoverRowOut) -> f64 {
        self.group(r.on_second).1.y(r.drawn_value())
    }

    /// The 3D hover's rows at `t_ms` (#583, T27-016): every series the 3D form draws (beyond the
    /// 2D cap and on a late axis group too), in source order, each at its sample nearest `t_ms`
    /// if within half its own mean step; `lane`'s at its nearest sample whatever the distance.
    fn rows_at_3d(&self, t_ms: f64, lane: Option<u64>) -> Vec<HoverRowOut> {
        let Some(p3) = self.three_d.as_ref() else {
            return Vec::new();
        };
        let mut order: Vec<(u32, usize, usize)> = Vec::new();
        for (i, it) in p3.items.iter().enumerate() {
            for s in 0..it.shown.min(it.lanes.len()).min(it.chunk.series.len()) {
                let src = it.index.get(s).copied().unwrap_or(s as u32);
                order.push((src, i, s));
            }
        }
        order.sort_by_key(|o| o.0);
        order
            .iter()
            .filter_map(|&(_, i, s)| {
                let it = &p3.items[i];
                let own = lane == Some(it.chunk.series[s].key_hash);
                row_of(
                    &self.colours,
                    &it.chunk,
                    it.raw.as_deref(),
                    s,
                    t_ms,
                    own,
                    false,
                )
            })
            .collect()
    }

    /// The time at CSS x.
    fn t_at(&self, x: f64) -> f64 {
        let (plot, v) = (&self.axis.plot, self.view);
        v.lo + ((x - plot.x) / plot.width) * (v.hi - v.lo)
    }

    /// The CSS x of time `t`.
    fn x_of(&self, t: f64) -> f64 {
        let (plot, v) = (&self.axis.plot, self.view);
        plot.x + ((t - v.lo) / (v.hi - v.lo)) * plot.width
    }
}

/// The keyboard crosshair of `at` validated against `s` (code review r1): the main thread sends
/// key indices from the stage it has, which can be an older presentation's (a `setData` that
/// shortened series 0 before its stage arrived). An index past the last sample becomes the last
/// sample, so End still means "last"; with no sample there is no hover. Pointer and none pass
/// through. [`hover_at`] stays the TS rule; the worker calls it with this.
pub fn key_on(s: &PickSnap, at: HoverAt) -> HoverAt {
    match at {
        HoverAt::Key(i) => match s.ref_len() {
            0 => HoverAt::None,
            n => HoverAt::Key(i.min(u32::try_from(n - 1).unwrap_or(u32::MAX))),
        },
        other => other,
    }
}

/// The hover at `at` (TS `hoverAt`, line): the keyboard crosshair at a reference index (y = the
/// plot's top), or the pointer's nearest reference sample; None for no hover or no sample.
pub fn hover_at(s: &PickSnap, at: HoverAt) -> Option<HoverOut> {
    let plot = &s.axis.plot;
    match at {
        HoverAt::None => None,
        HoverAt::Key(i) => {
            let (t_ms, rows) = s.rows_at(i as usize);
            Some(HoverOut {
                source: Source::Keyboard,
                t_ms,
                x_css: s.x_of(t_ms),
                y_css: plot.y,
                rows,
                lane: None,
                nearest: None,
                point_y: None,
                hit_lane: None,
            })
        }
        HoverAt::Pointer { x, y } => {
            let i = nearest_index(s.ref_len(), |k| s.ref_at(k), s.t_at(x))?;
            let (t_ms, rows) = s.rows_at(i);
            // T27-016 (#583): the row nearest the pointer's y, on its own axis.
            let nearest = nearest_row(&rows, |r| s.row_y(r), y)
                .filter(|r| (s.row_y(r) - y).abs() <= NEAREST_PX)
                .map(|r| r.key.clone());
            let lane = nearest_line(s, x, y);
            let point = lane.as_ref().or(nearest.as_ref());
            let point_y = point
                .and_then(|k| rows.iter().find(|r| r.key == *k))
                .map(|r| s.row_y(r))
                .filter(|y| y.is_finite());
            Some(HoverOut {
                source: Source::Pointer,
                t_ms,
                x_css: s.x_of(t_ms),
                y_css: y,
                rows,
                lane,
                nearest,
                point_y,
                hit_lane: None,
            })
        }
    }
}

/// How near a 2D line the pointer must be for its series to be the hovered one, CSS px (#535).
pub const PICK_LINE_PX: f64 = 8.0;

/// How far from the pointer's y the hover's `nearest` row may be drawn, CSS px (T27-016).
pub const NEAREST_PX: f64 = 40.0;

/// The first index of `n` increasing times `t(0..n)` at or after `t_ms` (`n` when none).
fn lower_bound(n: usize, t: impl Fn(usize) -> f64, t_ms: f64) -> usize {
    let (mut lo, mut hi) = (0, n);
    while lo < hi {
        let mid = (lo + hi) >> 1;
        if t(mid) < t_ms {
            lo = mid + 1;
        } else {
            hi = mid;
        }
    }
    lo
}

/// The hovered series of a 2D pointer at CSS (x, y) (TS `nearestLine`, #535): of the shown
/// series, the one whose drawn line (its segments between consecutive finite samples, and each
/// finite sample) passes nearest the pointer, within [`PICK_LINE_PX`]; ties to the earlier series.
/// Only the samples within [`PICK_LINE_PX`] of x in time, and one either side, are measured.
/// Its key, 16 lower-case hex digits; None away from every line.
pub fn nearest_line(s: &PickSnap, x: f64, y: f64) -> Option<String> {
    let plot = &s.axis.plot;
    if !(plot.width > 0.0 && s.view.hi > s.view.lo) {
        return None;
    }
    let t0 = s.t_at(x - PICK_LINE_PX);
    let t1 = s.t_at(x + PICK_LINE_PX);
    let mut best: Option<(u64, f64)> = None;
    // Every shown series in source order, each on its own group's axis (#583, T27-006).
    s.each_series(|g, si| {
        let (c, axis, _) = s.group(g);
        let n = len(c, si);
        if n == 0 {
            return;
        }
        let t = |k: usize| c.t_ms(si, k);
        let vs = c.series_values(si);
        let a = lower_bound(n, t, t0).saturating_sub(1);
        let b = lower_bound(n, t, t1).min(n - 1);
        let at = |k: usize| -> Option<(f64, f64)> {
            let (tk, vk) = (t(k), vs[k]);
            (tk.is_finite() && vk.is_finite()).then(|| (s.x_of(tk), axis.y(vk)))
        };
        for k in a..=b {
            let Some((xa, ya)) = at(k) else {
                continue;
            };
            // The segment to the next finite sample, else the sample alone (zero length).
            let (xb, yb) = (if k < b { at(k + 1) } else { None }).unwrap_or((xa, ya));
            let ex = xb - xa;
            let ey = yb - ya;
            let l2 = ex * ex + ey * ey;
            let u = if l2 > 0.0 {
                ((x - xa) * ex + (y - ya) * ey) / l2
            } else {
                0.0
            };
            // TS `u < 0 ? 0 : u > 1 ? 1 : u` (u is finite).
            let u = u.clamp(0.0, 1.0);
            let dx = x - (xa + ex * u);
            let dy = y - (ya + ey * u);
            let d = (dx * dx + dy * dy).sqrt();
            if d <= PICK_LINE_PX && best.is_none_or(|(_, bd)| d < bd) {
                best = Some((c.series[si].key_hash, d));
            }
        }
    });
    best.map(|(key, _)| format!("{key:016x}"))
}

/// The point under a click at (x, y) (TS `pickItem` → `pickLine`): of the hover rows at the
/// nearest reference sample, the one whose y is nearest; None for no row.
pub fn pick_item(s: &PickSnap, x: f64, y: f64) -> Option<HoverItem> {
    let plot = &s.axis.plot;
    if !(plot.width > 0.0 && s.view.hi > s.view.lo) {
        return None;
    }
    let i = nearest_index(s.ref_len(), |k| s.ref_at(k), s.t_at(x))?;
    let (t_ms, rows) = s.rows_at(i);
    // T27-016 (#583): the hover's `nearest` row, each on its own axis.
    nearest_row(&rows, |r| s.row_y(r), y).map(|r| HoverItem::Point {
        key: r.key.clone(),
        t_ms,
        value: r.value,
    })
}

/// T27-016 (#583; TS `nearestRow`): of the rows with a finite drawn value, the one whose y
/// (`y_of`) is nearest `y`; on an exact tie the earlier row. None when no row qualifies.
pub fn nearest_row(
    rows: &[HoverRowOut],
    y_of: impl Fn(&HoverRowOut) -> f64,
    y: f64,
) -> Option<&HoverRowOut> {
    let mut best: Option<(&HoverRowOut, f64)> = None;
    for r in rows {
        if !r.drawn_value().is_finite() {
            continue;
        }
        let d = (y_of(r) - y).abs();
        // A value the axis cannot place (a NaN y) is no nearer than any other.
        if !d.is_finite() {
            continue;
        }
        // Rows are in draw order: a tie keeps the earlier one.
        if best.is_none_or(|(_, b)| d < b) {
            best = Some((r, d));
        }
    }
    best.map(|(r, _)| r)
}

/// `"v"` with `\`, `"` and newlines escaped (TS `quoted`).
fn quoted(v: &str) -> String {
    let v = v
        .replace('\\', "\\\\")
        .replace('"', "\\\"")
        .replace('\n', "\\n");
    format!("\"{v}\"")
}

/// `name{k="v", …}`: `__name__` first (empty when absent), the other keys sorted by UTF-16 code
/// unit as JS sorts strings (TS `seriesName`).
pub fn series_name(labels: &[(String, String)]) -> String {
    let name = labels
        .iter()
        .find(|(k, _)| k == "__name__")
        .map_or("", |(_, v)| v.as_str());
    let mut pairs: Vec<&(String, String)> =
        labels.iter().filter(|(k, _)| k != "__name__").collect();
    pairs.sort_by(|a, b| a.0.encode_utf16().cmp(b.0.encode_utf16()));
    let body: Vec<String> = pairs
        .iter()
        .map(|(k, v)| format!("{k}={}", quoted(v)))
        .collect();
    format!("{name}{{{}}}", body.join(", "))
}

/// Which rows have a dot on the crosshair: all, or the one the tooltip is about (T27-016 `single`).
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Dots<'a> {
    All,
    One(Option<&'a str>),
}

impl<'a> Dots<'a> {
    /// The one of `h` (TS `dotOf`): the hovered line, else the nearest row; of the keyboard the
    /// host's emphasised series, its selected row.
    pub fn one(h: &'a HoverOut, host: Option<&'a str>) -> Self {
        Self::One(match h.source {
            Source::Keyboard => host,
            Source::Pointer => h.lane.as_deref().or(h.nearest.as_deref()),
        })
    }

    fn has(self, key: &str) -> bool {
        match self {
            Self::All => true,
            Self::One(k) => k == Some(key),
        }
    }
}

/// The overlay of a presentation (TS `drawOverlay`, in its order, unclipped): with a hover, the
/// 1 px crosshair at `round(x)` (`text-muted`) and a dot of radius 2 × `chart-line` per row whose y
/// is inside the plot (its series colour; `dots`: of every row, or of one); with a box band, the
/// band (`brush`).
pub fn overlay_item(
    s: &PickSnap,
    h: Option<&HoverOut>,
    dots: Dots<'_>,
    box_x: Option<(f64, f64)>,
    theme: Theme,
) -> MarkItem {
    let plot = &s.axis.plot;
    let mut shapes = Vec::new();
    if let Some(h) = h {
        shapes.push(OverlayShape::Rect {
            css: [
                js_round(h.x_css) as f32,
                plot.y as f32,
                1.0,
                plot.height as f32,
            ],
            colour: colour(theme, ColourRole::TextMuted),
        });
        let palette = series_palette(theme);
        for r in h.rows.iter().filter(|r| dots.has(&r.key)) {
            // Each row on its own axis (T27-006).
            let y = s.row_y(r);
            // A manual value axis can leave a value outside the plot: no dot there.
            if !(y >= plot.y && y <= plot.y + plot.height) {
                continue;
            }
            shapes.push(OverlayShape::Disc {
                centre: [h.x_css as f32, y as f32],
                r_css: 2.0 * dash_tokens::size::CHART_LINE,
                colour: palette[usize::from(r.colour_index) % palette.len()],
            });
        }
    }
    if let Some((x0, x)) = box_x {
        shapes.push(OverlayShape::Rect {
            css: [
                x0.min(x) as f32,
                plot.y as f32,
                (x - x0).abs() as f32,
                plot.height as f32,
            ],
            colour: colour(theme, ColourRole::Brush),
        });
    }
    MarkItem::Overlay { shapes }
}

/// The 3D hover (owner decision 2026-11-30): the pointer resolves to the nearest visible lane and
/// its time with the depth-aware pick of a click ([`pick_item_3d`]): the hover's time is the
/// picked sample's, its rows every drawn series' sample nearest it within half its own step (the
/// lane's own row always, #583), with the hovered lane's key. Away from every line (the empty
/// floor): None. A key index is the time step of the keyboard crosshair, placed on the front lane,
/// with the 2D rows.
pub fn hover_at_3d(
    s: &PickSnap,
    camera: &crate::Camera,
    view: &PickView,
    css: crate::Size64,
    at: HoverAt,
) -> Option<HoverOut> {
    match at {
        HoverAt::None => None,
        HoverAt::Key(i) => {
            let (t_ms, rows) = s.rows_at(i as usize);
            let p3 = s.three_d.as_ref()?;
            let plot = &p3.plot;
            let cx = s.x_of(t_ms);
            let q = camera.view_proj_in(css, plot)
                * glam::DVec4::new(cx, plot.y + plot.height / 2.0, 0.0, 1.0);
            let (x_css, y_css) = if q.w > 1e-12 {
                (
                    (q.x / q.w + 1.0) * 0.5 * css.w,
                    (1.0 - q.y / q.w) * 0.5 * css.h,
                )
            } else {
                (cx, plot.y)
            };
            Some(HoverOut {
                source: Source::Keyboard,
                t_ms,
                x_css,
                y_css,
                rows,
                lane: None,
                nearest: None,
                point_y: None,
                hit_lane: None,
            })
        }
        HoverAt::Pointer { x, y } => {
            // #583 (T27-016): the picked lane's sample time; its row that sample, the others
            // each series' sample nearest it (every drawn lane, beyond the 2D cap too).
            let hit = pick_3d(s, camera, view, css, x, y)?;
            let mut rows = s.rows_at_3d(hit.t_ms, Some(hit.key));
            // #410 part 2: a mark's row is the mark's (its own value; a comparison layer's).
            if let Some(row) = hit.row {
                match rows.iter_mut().find(|r| r.key == row.key) {
                    Some(r) => *r = row,
                    None => rows.insert(0, row),
                }
            }
            Some(HoverOut {
                source: Source::Pointer,
                t_ms: hit.t_ms,
                x_css: x,
                y_css: y,
                rows,
                lane: Some(format!("{:016x}", hit.key)),
                nearest: None,
                point_y: None,
                hit_lane: Some(hit.lane),
            })
        }
    }
}

/// The 3D crosshair of a hover (owner decision 2026-11-30): a vertical marker on the hovered lane
/// at its time, and a thin time slice across every lane on the floor, in `colour`. Empty without
/// a 3D layout or a hovered lane.
pub fn crosshair_3d(
    s: &PickSnap,
    h: &HoverOut,
    colour: dash_tokens::Rgba8,
) -> Vec<dash_marks::PlaneQuad> {
    let Some(p3) = s.three_d.as_ref() else {
        return Vec::new();
    };
    let plot = &p3.plot;
    let span = p3.view.hi - p3.view.lo;
    if !(span > 0.0 && p3.spacing > 0.0) {
        return Vec::new();
    }
    let x = (plot.x + (h.t_ms - p3.view.lo) / span * plot.width) as f32;
    let back = p3
        .items
        .iter()
        .flat_map(|it| it.lanes.iter().take(it.shown))
        .map(|l| p3.z_of(*l) / p3.spacing)
        .fold(0.0f64, f64::max) as f32;
    let w = 1.5f32;
    let floor = (plot.y + plot.height) as f32;
    let mut out = vec![dash_marks::PlaneQuad {
        origin: [x - w / 2.0, floor, 0.0],
        u: [w, 0.0, 0.0],
        v: [0.0, 0.0, back],
        colour,
        fade: false,
        scene: false,
        rule: dash_marks::PlaneRule::Face,
        fade_out: false,
    }];
    // The pointer's own lane (a comparison layer's included), else its series'.
    let lane = match h.hit_lane {
        Some(l) => Some((p3.z_of(l), 0.0)),
        None => h
            .lane
            .as_deref()
            .and_then(|k| u64::from_str_radix(k, 16).ok())
            .and_then(|k| p3.lane_and_y(k, h.t_ms)),
    };
    if let Some((z, _)) = lane {
        out.push(dash_marks::PlaneQuad {
            origin: [x - w / 2.0, plot.y as f32, (z / p3.spacing) as f32],
            u: [w, 0.0, 0.0],
            v: [0.0, plot.height as f32, 0.0],
            colour,
            fade: false,
            scene: false,
            rule: dash_marks::PlaneRule::Face,
            fade_out: false,
        });
    }
    out
}
