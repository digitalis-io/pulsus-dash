//! The line's 3D form (#69 Part 1, plan §3.1, §4.5, §4.5a, §4.6; T27 §4.3): lanes, the single
//! series' comparison layers or ribbon, the right axis behind a one-lane gap, the overlays as front
//! quads, planes and slabs, and the view a morph changes ([`apply_view`]: only uniforms).

use std::sync::Arc;

use dash_axes::{AxisLabel, PlotRect, ValueAxis, label_height, label_width};
use dash_marks::desc::{Emphasis, LineDepth, MarkItem, Reveal};
use dash_marks::{
    Align, Baseline, DepthMode, DrawList, FontKind, OverlayShape, PlaneQuad, PlaneRule, TextAnchor,
    TextRun, View3d,
};
use dash_scales::Range64;
use dash_tokens::{ColourRole, Rgba8, Theme, colour};
use dash_units::Unit;
use dash_wire::{Chunk, ChunkBuilder, ChunkId, SeriesMeta};

use crate::build::AutoArea;
use crate::camera::Camera;
use crate::depth::DepthPlan;
use crate::spec::{LineSpec, ThresholdDisplay, ThresholdState};
use crate::{ComparisonState, Size64, ViewInputs};

/// What a new view needs of a built list (plan §3.1): its plot and its 3D box.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Info3d {
    pub plot: PlotRect,
    /// The box's depth and the lane spacing, world units (plot heights).
    pub depth: f64,
    pub spacing: f64,
    /// The back wall's lane.
    pub back_lane: f32,
    /// The theme (the waterfall's colours).
    pub theme: Theme,
    /// The lines' halo in the scene (the spec's `glow`: off under forced colours).
    pub glow: bool,
}

/// Sets the list's view for `camera` at morph progress `p` (plan §3.1–§3.3): its `view_proj`, the
/// depth mode (`Test` once t > 0), the lane spacing, the fades, the billboards (p = 1) and the
/// depth cue. Nothing else of the list changes.
pub fn apply_view(list: &mut DrawList, camera: &Camera, p: f64, css: Size64, info: &Info3d) {
    let t = camera.morph_t();
    let vp = camera.view_proj_in(css, &info.plot);
    list.view_proj = vp.to_cols_array_2d().map(|c| c.map(|x| x as f32));
    list.depth = if t > 0.0 {
        DepthMode::Test
    } else {
        DepthMode::Off
    };
    let cue = camera.depth_cue(css, &info.plot);
    list.view = View3d {
        lane_spacing: info.spacing as f32,
        morph_t: t as f32,
        p: p as f32,
        plot_h: info.plot.height as f32,
        plot_x: info.plot.x as f32,
        billboards: p >= 1.0,
        back_lane: info.back_lane,
        cue: cue.map(|c| c as f32),
        waterfall: camera.waterfall() as f32,
        floor: camera.floor() as f32,
        wf_lane: dash_marks::desc::waterfall_lanes(info.theme),
        wf_compare: colour(info.theme, ColourRole::WaterfallCompare),
        wf_front: colour(info.theme, ColourRole::WaterfallSelected),
        scene: dash_marks::desc::Scene3d {
            strength: camera.scene() as f32,
            ..dash_marks::desc::Scene3d::of(info.theme, info.glow)
        },
        // Set by the presenter from the hover (owner decision 2026-11-30).
        hover: None,
    };
}

/// The series `idx` of `chunk` as a chunk of their own (the right axis's split, §4.6), with an id
/// derived from the chunk's and `tag`, so a rebuild hits the renderer's resident buffers.
pub fn subset(chunk: &Chunk, idx: &[usize], tag: u64) -> Chunk {
    subset_as(chunk, idx, ChunkId(chunk.id.0 ^ (tag << 52)))
}

/// [`subset`] with the id `id`.
pub(crate) fn subset_as(chunk: &Chunk, idx: &[usize], id: ChunkId) -> Chunk {
    let mut b = ChunkBuilder::explicit(id);
    for &s in idx {
        let vs = chunk.series_values(s);
        let ts: Vec<f64> = (0..vs.len()).map(|k| chunk.t_ms(s, k)).collect();
        let meta = SeriesMeta {
            key_hash: chunk.series[s].key_hash,
            labels: chunk.series[s].labels.clone(),
        };
        // A series that was valid in the chunk is valid again.
        let _ = b.push_series(meta, Some(&ts), vs);
    }
    b.finish()
}

fn tok(x: f32) -> f64 {
    x.to_string().parse().unwrap_or(f64::from(x))
}

/// The chart's one axis moved to the right (every series on the right axis, T27-006): the same
/// domain and ticks (manual range, thresholds and fit included); the plot gives up the label band
/// on the right instead of the left (the left axis is built with no band).
pub fn axis_to_right(axis: &mut ValueAxis) -> ValueAxis {
    let mut texts: Vec<String> = axis.labels.iter().map(|l| l.text.clone()).collect();
    let mut band = label_width(&texts);
    let take = band + tok(dash_tokens::size::CHART_TICK) + tok(dash_tokens::space::S_1);
    match dash_axes::plot_beside(axis.plot.width, take, &mut texts) {
        Some(w) => axis.plot.width = w,
        None => band = 0.0,
    }
    let mut ra = axis.clone();
    ra.band_w = band;
    for (l, text) in ra.labels.iter_mut().zip(texts) {
        l.text = text;
        l.fits = true;
    }
    ra
}

/// The right axis (T27-006, §4.6): ticks over its series' [min(0, lo), hi] on the left axis's plot
/// height; the plot gives up the right axis's label band.
pub fn right_axis(
    left: &mut ValueAxis,
    rmin: Option<f64>,
    rmax: Option<f64>,
    unit: &Unit,
    _css_h: f64,
) -> ValueAxis {
    let (lo, hi) = (rmin.unwrap_or(0.0).min(0.0), rmax.unwrap_or(0.0));
    let height = left.plot.height;
    let base = dash_units::tick_base(unit);
    let vt = dash_scales::value_ticks(lo, hi, height, label_height(), base)
        .unwrap_or_else(|| dash_scales::extreme_ticks(lo, hi, height, label_height()));
    let mut texts: Vec<String> = vt
        .ticks
        .iter()
        .map(|t| dash_units::format_value(*t, unit))
        .collect();
    let mut band = label_width(&texts);
    let take = band + tok(dash_tokens::size::CHART_TICK) + tok(dash_tokens::space::S_1);
    match dash_axes::plot_beside(left.plot.width, take, &mut texts) {
        Some(w) => left.plot.width = w,
        None => band = 0.0,
    }
    let mut ra = ValueAxis {
        plot: left.plot,
        domain: Range64 {
            lo: vt.min,
            hi: vt.max,
        },
        ticks: vt.ticks.clone(),
        labels: Vec::new(),
        manual: false,
        band_w: band,
    };
    ra.labels = vt
        .ticks
        .iter()
        .zip(texts)
        .map(|(t, text)| AxisLabel {
            y_css: ra.y(*t),
            text,
            fits: true,
        })
        .collect();
    ra
}

/// The inputs of the 3D lines.
pub struct Lines3d<'a> {
    pub spec: &'a LineSpec,
    pub left: &'a Arc<Chunk>,
    pub right: Option<&'a Arc<Chunk>>,
    pub axis: &'a ValueAxis,
    pub right_axis: Option<&'a ValueAxis>,
    pub plan: &'a DepthPlan,
    pub single: bool,
    pub view: &'a ViewInputs,
    /// The waterfall's front lane: the selected series' lane, else the first's (u32::MAX: none).
    pub front_lane: u32,
    /// The front lane is a click-selection (`LineDepth::selected`).
    pub selected: bool,
    /// The front's move (`LineDepth::front_move`).
    pub front_move: (u32, u32, f32),
    /// The comparison lane (`LineDepth::compare_lane`).
    pub compare_lane: u32,
    /// The comparison layers as their lanes draw them (#410: the line style's curve).
    pub restyle: &'a dyn Fn(&Arc<Chunk>) -> Arc<Chunk>,
    /// A comparison layer's fill on its lane (#410), fading with it.
    pub compare_fill: &'a dyn Fn(&Arc<Chunk>, u16) -> Option<MarkItem>,
    /// ADR-0036's area as the 2D view draws it (`build::auto_area`): the lanes' fill ribbon.
    pub area: Option<AutoArea>,
    /// The draw style's marks on the lanes (#410 part 2: bars' boxes, points' sprites), drawn
    /// with the item before them: the left lanes', or a single series' main line.
    pub marks: Option<MarkItem>,
    /// A comparison layer's marks on its lane (#410 part 2), fading with it.
    pub compare_marks: &'a dyn Fn(&Arc<Chunk>, u16) -> Option<MarkItem>,
    /// The stack's group totals (#410 part 2: one per axis group), last.
    pub totals: Vec<MarkItem>,
}

/// A Line item maker (`build`'s `line_of`).
pub trait LineOf:
    Fn(
    &Arc<Chunk>,
    &ValueAxis,
    Option<Emphasis>,
    Option<AutoArea>,
    Option<Reveal>,
    Option<Vec<u16>>,
    LineDepth,
) -> Option<MarkItem>
{
}

impl<F> LineOf for F where
    F: Fn(
        &Arc<Chunk>,
        &ValueAxis,
        Option<Emphasis>,
        Option<AutoArea>,
        Option<Reveal>,
        Option<Vec<u16>>,
        LineDepth,
    ) -> Option<MarkItem>
{
}

/// How a single series shows in 3D (§4.5): the ribbon until both comparisons settle and while none
/// is ready; else the ready ones on lanes 1 (−1d) and 2 (−7d), fading in over the crossfade.
pub fn comparison_mode(view: &ViewInputs) -> (bool, Vec<(u16, Arc<Chunk>)>) {
    let comps = &view.comparison;
    let settled = comps.len() == 2 && comps.iter().all(|c| c.state != ComparisonState::Loading);
    let ready: Vec<(u16, Arc<Chunk>)> = comps
        .iter()
        .filter(|c| c.state == ComparisonState::Ready)
        .filter_map(|c| {
            let lane = if c.offset_days <= 1 { 1 } else { 2 };
            c.data.clone().map(|d| (lane, d))
        })
        .collect();
    let ribbon = !settled || ready.is_empty();
    (ribbon, if ribbon { Vec::new() } else { ready })
}

/// Pushes the 3D Line items (§4.5, §4.5a, §4.6), `fill` (the lanes' styled fill, #410) before the
/// item it is drawn with: the left lanes', or a single series' main line (its ribbon while that
/// shows, past the middle of the crossfade its plain line); the marks (#410 part 2) right after
/// that item, a comparison layer's after its own; the stack's group total last.
pub fn push_lines_3d(
    list: &mut DrawList,
    l: &Lines3d,
    line_of: &impl LineOf,
    fill: Option<MarkItem>,
) {
    push_lanes_3d(list, l, line_of, fill);
    list.items.extend(l.totals.iter().cloned());
}

fn push_lanes_3d(list: &mut DrawList, l: &Lines3d, line_of: &impl LineOf, fill: Option<MarkItem>) {
    let mut fill = fill;
    let left_n = l.left.series.len().min(l.plan.lanes.len());
    // The area as the 2D view draws it (ADR-0036), so the front pose is the 2D picture (T27-011).
    let area = l.area;
    if l.single {
        let (ribbon, ready) = comparison_mode(l.view);
        // The 150 ms after both comparisons settle (§4.5): the ribbon fades out while the main
        // line's plain form and the lanes fade in, so the picture never drops the ribbon at once.
        let k = l.view.compare_fade.unwrap_or(1.0).clamp(0.0, 1.0) as f32;
        let crossfade = !ribbon && k < 1.0;
        // The main series' fill keeps its own alpha whichever item it is drawn with (#410), so
        // it stays whole through the ribbon's crossfade: with the first item drawn.
        list.items.extend(fill.take());
        if ribbon || crossfade {
            let as_ribbon = LineDepth {
                fade_from: u32::MAX,
                fade_right: (0, 0),
                ribbon: true,
                alpha: if crossfade { 1.0 - k } else { 1.0 },
                angular: false,
                front_lane: u32::MAX,
                selected: false,
                front_move: (0, 0, 1.0),
                compare_lane: u32::MAX,
            };
            list.items.extend(line_of(
                l.left,
                l.axis,
                None,
                None,
                None,
                Some(vec![0]),
                as_ribbon,
            ));
        }
        if !ribbon {
            let plain = LineDepth {
                fade_from: u32::MAX,
                fade_right: (0, 0),
                ribbon: false,
                alpha: k,
                angular: false,
                // The waterfall (owner decision 2026-11-30): the series is the selected lane.
                front_lane: 0,
                selected: l.selected,
                front_move: (0, 0, 1.0),
                compare_lane: 1,
            };
            list.items.extend(line_of(
                l.left,
                l.axis,
                None,
                area,
                None,
                Some(vec![0]),
                plain,
            ));
        }
        // The main series' marks with its last item (they keep their own alpha).
        list.items.extend(l.marks.clone());
        for (lane, chunk) in ready {
            let n = chunk.series.len().min(1);
            if n == 0 {
                continue;
            }
            // Its fill on its lane (#410), drawn with its Line item and fading with it.
            list.items.extend((l.compare_fill)(&chunk, lane));
            list.items.extend(line_of(
                &(l.restyle)(&chunk),
                l.axis,
                None,
                None,
                None,
                Some(vec![lane]),
                LineDepth {
                    fade_from: 0,
                    fade_right: (0, 0),
                    ribbon: false,
                    alpha: k,
                    angular: true,
                    // −1d is the waterfall's comparison lane (warm), −7d a back lane (cool).
                    front_lane: 0,
                    selected: l.selected,
                    front_move: (0, 0, 1.0),
                    compare_lane: 1,
                },
            ));
            list.items.extend((l.compare_marks)(&chunk, lane));
        }
        return;
    }
    let depth = LineDepth {
        fade_from: l.plan.fade_from,
        fade_right: l.plan.fade_right,
        ribbon: false,
        alpha: 1.0,
        angular: false,
        front_lane: l.front_lane,
        selected: l.selected,
        front_move: l.front_move,
        compare_lane: l.compare_lane,
    };
    list.items.extend(fill);
    list.items.extend(line_of(
        l.left,
        l.axis,
        None,
        area,
        None,
        Some(l.plan.lanes[..left_n].to_vec()),
        depth,
    ));
    list.items.extend(l.marks.clone());
    if let (Some(rc), Some(ra)) = (l.right, l.right_axis) {
        let lanes = l.plan.lanes[left_n..].to_vec();
        list.items
            .extend(line_of(rc, ra, None, None, None, Some(lanes), depth));
    }
}

/// The inputs of the 3D overlays.
pub struct Overlays3d<'a> {
    pub plot: &'a PlotRect,
    pub axis: &'a ValueAxis,
    pub spec: &'a LineSpec,
    pub window: Range64,
    pub events: &'a [f64],
    pub under: &'a [OverlayShape],
    pub over: &'a [OverlayShape],
    /// The time axis's ticks: on the front plane, in the scene's label colour as it comes in.
    pub ticks: &'a [OverlayShape],
    /// How many of `under` are threshold areas (first): the 2D picture's only (owner decision
    /// 2026-12-01).
    pub threshold_areas: usize,
    /// The time axis's major ticks' x, CSS px: the threshold nets' lines across the lanes.
    pub tick_x: &'a [f64],
    /// World z between two lanes at p = 1, plot heights (the nets' grid pitch).
    pub spacing: f64,
    pub back_lane: f32,
    pub theme: Theme,
}

fn with_alpha(c: Rgba8, a: f32) -> Rgba8 {
    let [r, g, b, _] = c.0;
    Rgba8([r, g, b, (a * 255.0).round().clamp(0.0, 255.0) as u8])
}

fn front(css: [f32; 4], colour: Rgba8) -> PlaneQuad {
    PlaneQuad {
        origin: [css[0], css[1], 0.0],
        u: [css[2], 0.0, 0.0],
        v: [0.0, css[3], 0.0],
        colour,
        fade: false,
        scene: false,
        rule: PlaneRule::Face,
        fade_out: false,
    }
}

/// The overlays in 3D (T27 §4.3, §4.6): every 2D shape on the front plane (so the front pose is
/// the 2D picture; the threshold areas fade out over p ∈ [0.5, 1]), then, fading in over
/// p ∈ [0.5, 1]: each threshold line as a net spanning x and z (owner decision 2026-12-01: no
/// fill; see [`threshold_net`]), the time regions and ranged events under the series as slabs
/// (their top and right faces), event markers as vertical planes through every lane.
pub fn planes_3d(o: &Overlays3d) -> Vec<PlaneQuad> {
    let mut out = Vec::new();
    for (k, s) in o.under.iter().chain(o.over).enumerate() {
        if let OverlayShape::Rect { css, colour } = *s {
            out.push(PlaneQuad {
                fade_out: k < o.threshold_areas,
                ..front(css, colour)
            });
        }
    }
    for s in o.ticks {
        if let OverlayShape::Rect { css, colour } = *s {
            out.push(PlaneQuad {
                scene: true,
                ..front(css, colour)
            });
        }
    }
    let back = o.back_lane;
    let plane_a = dash_tokens::opacity::PLANE;
    let p = o.plot;
    for s in o.under.iter().skip(o.threshold_areas) {
        if let OverlayShape::Rect { css, colour } = *s {
            let c = with_alpha(colour, plane_a.min(f32::from(colour.0[3]) / 255.0 * 2.0));
            // Top face.
            out.push(face(
                [css[0], css[1], 0.0],
                [css[2], 0.0, 0.0],
                [0.0, 0.0, back],
                c,
            ));
            // Right face.
            out.push(face(
                [css[0] + css[2], css[1], 0.0],
                [0.0, css[3], 0.0],
                [0.0, 0.0, back],
                c,
            ));
        }
    }
    if matches!(
        o.spec.threshold_display,
        ThresholdDisplay::Lines | ThresholdDisplay::LinesAndAreas
    ) {
        for l in &o.spec.thresholds {
            let Some(v) = l.value.filter(|v| v.is_finite()) else {
                continue;
            };
            let y = o.axis.y(v);
            if !(y >= p.y && y <= p.y + p.height) {
                continue;
            }
            let role = match l.state {
                ThresholdState::Watch => ColourRole::Watch,
                ThresholdState::Degraded => ColourRole::Degraded,
                ThresholdState::Failing => ColourRole::Failing,
            };
            threshold_net(o, y as f32, colour(o.theme, role), &mut out);
        }
    }
    let muted = with_alpha(colour(o.theme, ColourRole::TextMuted), plane_a);
    let w = o.window;
    for t in o
        .events
        .iter()
        .filter(|t| t.is_finite() && **t >= w.lo && **t <= w.hi)
    {
        let x = p.x + (t - w.lo) / (w.hi - w.lo) * p.width;
        out.push(face(
            [x as f32, p.y as f32, 0.0],
            [0.0, p.height as f32, 0.0],
            [0.0, 0.0, back],
            muted,
        ));
    }
    out
}

/// A lit face fading in with the planes.
fn face(origin: [f32; 3], u: [f32; 3], v: [f32; 3], colour: Rgba8) -> PlaneQuad {
    PlaneQuad {
        origin,
        u,
        v,
        colour,
        fade: true,
        scene: false,
        rule: PlaneRule::Face,
        fade_out: false,
    }
}

/// The threshold net's alphas (owner decision 2026-12-01): the front edge, the side and back
/// edges, the front edge's glow (two wider rules under it) and the grid.
pub const NET_FRONT_ALPHA: f32 = 1.0;
pub const NET_EDGE_ALPHA: f32 = 0.7;
pub const NET_GLOW_ALPHA: f32 = 0.16;
pub const NET_GRID_ALPHA: f32 = 0.22;
/// The net's rule widths on screen, CSS px: the front edge, the other edges and the grid, and the
/// front edge's glow.
pub const NET_FRONT_W: f32 = 1.25;
pub const NET_EDGE_W: f32 = 1.0;
pub const NET_GLOW_W: [f32; 2] = [6.0, 3.5];
/// The grid's pitch on screen, CSS px, about: lanes are skipped when they crowd closer.
pub const NET_PITCH_PX: f64 = 28.0;
/// The share of a lane step a lane gap keeps on screen, about (the looks foreshorten the depth).
const DEPTH_ON_SCREEN: f64 = 0.7;

/// A rule of the net from `origin` along `dir`, `width` CSS px wide on screen, fading in with the
/// planes; dashed or solid.
fn rule(origin: [f32; 3], dir: [f32; 3], rule: PlaneRule, colour: Rgba8) -> PlaneQuad {
    PlaneQuad {
        origin,
        u: dir,
        v: [0.0; 3],
        colour,
        fade: true,
        scene: false,
        rule,
        fade_out: false,
    }
}

/// One threshold's net at CSS row `y` (owner decision 2026-12-01): no fill; its outline in the
/// state colour `c` (the front edge strongest, [`NET_FRONT_W`] px with a soft glow when the scene
/// glows; the side and back edges at [`NET_EDGE_ALPHA`]) and inside it a faint dashed grid in the
/// same colour at [`NET_GRID_ALPHA`]: a line along time at every lane (every k-th when the lanes
/// crowd, so the lines stay about [`NET_PITCH_PX`] apart on screen) and one across the lanes at
/// each of the time axis's major ticks. Its front edge is the 2D dashed threshold line it
/// collapses to; at a front pose the rules are not drawn (T27-011).
fn threshold_net(o: &Overlays3d, y: f32, c: Rgba8, out: &mut Vec<PlaneQuad>) {
    let p = o.plot;
    let (x0, w) = (p.x as f32, p.width as f32);
    let back = o.back_lane;
    let along_x = [w, 0.0, 0.0];
    let along_z = [0.0, 0.0, back];
    let grid = PlaneRule::Dashed {
        width_css: NET_EDGE_W,
    };
    let grid_c = with_alpha(c, NET_GRID_ALPHA);
    // The grid first, under the outline. A lane's gap on screen, CSS px, about.
    let lane_px = (o.spacing * p.height * DEPTH_ON_SCREEN).max(1.0);
    let stride = (NET_PITCH_PX / lane_px).ceil().max(1.0) as u32;
    let lanes = back.round() as u32;
    for lane in (stride..lanes).step_by(stride as usize) {
        out.push(rule([x0, y, lane as f32], along_x, grid, grid_c));
    }
    let inset = 4.0 * f64::from(NET_EDGE_W);
    for &x in o.tick_x {
        if x > p.x + inset && x < p.x + p.width - inset {
            out.push(rule([x as f32, y, 0.0], along_z, grid, grid_c));
        }
    }
    // The side and back edges.
    let edge = PlaneRule::Solid {
        width_css: NET_EDGE_W,
    };
    let edge_c = with_alpha(c, NET_EDGE_ALPHA);
    out.push(rule([x0, y, 0.0], along_z, edge, edge_c));
    out.push(rule([x0 + w, y, 0.0], along_z, edge, edge_c));
    out.push(rule([x0, y, back], along_x, edge, edge_c));
    // The front edge, its glow under it.
    if o.spec.glow {
        for width_css in NET_GLOW_W {
            out.push(rule(
                [x0, y, 0.0],
                along_x,
                PlaneRule::Solid { width_css },
                with_alpha(c, NET_GLOW_ALPHA),
            ));
        }
    }
    out.push(rule(
        [x0, y, 0.0],
        along_x,
        PlaneRule::Solid {
            width_css: NET_FRONT_W,
        },
        with_alpha(c, NET_FRONT_ALPHA),
    ));
}

/// The 3D lanes' floor (owner decision 2026-11-30): a faint accent-tinted plane under the lanes
/// (`scene-floor-plane`), each lane's baseline, a thin strip along x on the plot's floor (the
/// value axis's minimum) in the waterfall's front hue (the front lane's in the selected colour) at
/// 0.35 opacity, and the floor grid's depth lines at the time ticks in the scene's cool
/// `scene-grid`; all fading in with the planes.
pub fn lane_floor(
    plot: &PlotRect,
    lanes: &[u16],
    front: Option<u16>,
    tick_x: &[f64],
    back_lane: f32,
    theme: Theme,
) -> Vec<PlaneQuad> {
    let floor = (plot.y + plot.height) as f32;
    let lane_c = with_alpha(dash_marks::desc::waterfall_lanes(theme)[0], 0.35);
    let front_c = with_alpha(colour(theme, ColourRole::WaterfallSelected), 0.35);
    let mut seen = std::collections::BTreeSet::new();
    // The floor plane first, under the baselines and the grid.
    let mut out = vec![PlaneQuad {
        origin: [plot.x as f32, floor, 0.0],
        u: [plot.width as f32, 0.0, 0.0],
        v: [0.0, 0.0, back_lane],
        colour: colour(theme, ColourRole::SceneFloorPlane),
        fade: true,
        scene: false,
        rule: PlaneRule::Face,
        fade_out: false,
    }];
    // At most about 40 baselines: every lane up to 40, then every k-th (and the front one), so a
    // fleet's floor never fills in.
    let stride = lanes.len().div_ceil(40).max(1) as u16;
    for &l in lanes {
        if (l % stride != 0 && Some(l) != front) || !seen.insert(l) {
            continue;
        }
        // A thin strip in the floor's plane: edge-on (unseen) at a front pose, so the front pose
        // stays the 2D picture (T27-011).
        out.push(PlaneQuad {
            origin: [plot.x as f32, floor, f32::from(l) - 0.03],
            u: [plot.width as f32, 0.0, 0.0],
            v: [0.0, 0.0, 0.06],
            colour: if Some(l) == front { front_c } else { lane_c },
            fade: true,
            scene: false,
            rule: PlaneRule::Face,
            fade_out: false,
        });
    }
    let grid = colour(theme, ColourRole::SceneGrid);
    for &x in tick_x {
        out.push(PlaneQuad {
            origin: [x as f32 - 0.5, floor, 0.0],
            u: [1.0, 0.0, 0.0],
            v: [0.0, 0.0, back_lane],
            colour: grid,
            fade: true,
            scene: false,
            rule: PlaneRule::Face,
            fade_out: false,
        });
    }
    out
}

/// The comparison lanes' offset labels (§4.5): `−1d` and `−7d` billboards at their lanes' left
/// ends, fading in with the lanes.
pub fn comparison_labels(plot: &PlotRect, view: &ViewInputs, theme: Theme) -> Vec<TextRun> {
    let (ribbon, ready) = comparison_mode(view);
    if ribbon {
        return Vec::new();
    }
    ready
        .iter()
        .map(|(lane, _)| TextRun {
            text: if *lane == 1 { "−1d" } else { "−7d" }.to_owned(),
            at: [plot.x as f32, plot.y as f32],
            lane: f32::from(*lane),
            align: Align::Left,
            baseline: Baseline::Top,
            font: FontKind::Mono,
            size_px: dash_tokens::font::size::XS,
            colour: colour(theme, ColourRole::TextMuted),
            chip: None,
            anchor: TextAnchor::Billboard,
            fade: true,
            scene: false,
        })
        .collect()
}
