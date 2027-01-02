//! `build`: one viewport to its draw list and `a11y` summary (plan #68 §3.8, §4.1). A pure
//! function of the viewport: the caller sets the camera and the band (D-GESTURE). [`build_frame`]
//! also returns the stage (plan #68 C2a2) and what picking reads (plan #68 C2b): the chunk, the
//! series shown, the view and the value axis of the list. Plan #68 C2c1: thresholds widen the auto
//! domain, events reserve the label band, and both are drawn as a layer `Overlay` item. Plan #68
//! C2c2: the selection tags the Line item with its emphasis and puts its band first in that item.

use dash_axes::{PlotRect, ValueAxis, VisKind, event_band, value_axis};
use dash_marks::desc::{
    Area, BandPattern, ColourMode, ColourMorph, DrawList, Emphasis, LineBand, LineDepth,
    MAX_LINE_BANDS, MarkItem, RampRows, Reveal,
};
use dash_scales::Range64;
use dash_scales::encode::{axis_map, choose_encoding, is_far};
use dash_tokens::{ColourRole, OTHER_COLOUR, Rgba8, colour, series_palette};
use std::sync::Arc;

use dash_wire::Chunk;

use crate::axes::{self, GroupIn, PrimaryIn};
use crate::camera::{Camera, YRange, js_round};
use crate::depth::{DepthPlan, MAX_SERIES_3D, front_order, plan_lanes};
use crate::draw_style::{
    DrawStyle, Parts, PointsMode, StyledSeries, auto_points_shown, point_size_of, replaces_stroke,
    style_shapes, width_of,
};
use crate::forms;
use crate::layer::{event_shapes, threshold_shapes, with_thresholds};
use crate::mixed::{self, Emit, LanesIn, MixedIn, TotalIn};
use crate::reveal::{Phase, head_shapes, phase};
use crate::selection::{matched, selection_band};
use crate::spec::{AxisSide, LineSpec, VisSpec};
use crate::style::{
    Fill, Gradient, Stacked, band_polygons_in, fill_floor, fill_paint, paint_triangles,
    scheme_bands, scheme_pieces,
};
use crate::style_groups::{has_own, plain_of, style_for, style_groups};
use crate::summary::{Excluded, FrameSummary, ValueAxisSummary};
use crate::text_layer::{self, LayerText};
use crate::{Size64, Viewport};

/// The most lanes an instance can carry (16 bits).
const MAX_LANES: u32 = 65_535;

/// The first sample index of series `s` with `t ≥ x` (`t > x` when `after`).
fn lower_bound(chunk: &Chunk, s: usize, n: usize, x: f64, after: bool) -> usize {
    let (mut lo, mut hi) = (0, n);
    while lo < hi {
        let mid = (lo + hi) / 2;
        let t = chunk.t_ms(s, mid);
        if if after { t <= x } else { t < x } {
            lo = mid + 1;
        } else {
            hi = mid;
        }
    }
    lo
}

/// TS `lineStats`: min and max over every finite shown value; last = the highest last finite value.
/// With `fit` (#304 §A.8), only the samples with `lo ≤ t ≤ hi`, by binary search on the times.
fn line_stats(
    chunk: &Chunk,
    shown: usize,
    fit: Option<Range64>,
) -> (Option<f64>, Option<f64>, Option<f64>) {
    let (mut min, mut max, mut last) = (f64::INFINITY, f64::NEG_INFINITY, f64::NEG_INFINITY);
    for s in 0..shown {
        let mut last_of = f64::NAN;
        let all = chunk.series_values(s);
        let (a, b) = fit.map_or((0, all.len()), |f| {
            (
                lower_bound(chunk, s, all.len(), f.lo, false),
                lower_bound(chunk, s, all.len(), f.hi, true),
            )
        });
        for v in all[a..b.max(a)].iter().filter(|v| v.is_finite()) {
            min = min.min(*v);
            max = max.max(*v);
            last_of = *v;
        }
        if last_of.is_finite() && last_of > last {
            last = last_of;
        }
    }
    if min == f64::INFINITY {
        return (None, None, None);
    }
    (
        Some(min),
        Some(max),
        (last != f64::NEG_INFINITY).then_some(last),
    )
}

/// The most series a line area is drawn under (ADR-0036).
const MAX_AREA_SERIES: usize = 4;

/// ADR-0036's area before its axis is known.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct AutoArea {
    pub alpha_top: f32,
    /// Under a stack: it runs to the plot's floor.
    pub stacked: bool,
}

/// Whether an axis is linear: the only one whose fills end at zero (T27-003).
fn linear(scale: dash_axes::scale::AxisScale) -> bool {
    scale == dash_axes::scale::AxisScale::Linear
}

/// ADR-0036: the area of a Line item: asked for by the spec (with the `auto` fill, T27-003), 1–4
/// series shown, no selection at all (keys or an interval, matched or not) and 2D (no lanes);
/// `opacity.chart-area` ÷ shown, so the stacked tint stays within it.
pub(crate) fn area_of(
    spec: &crate::spec::LineSpec,
    shown: usize,
    selection: &crate::selection::SelectionIn,
    lanes: &Option<Vec<u16>>,
) -> Option<AutoArea> {
    auto_area(spec, shown, selection).filter(|_| lanes.is_none())
}

/// ADR-0036's area as the 2D view draws it over `shown` series: asked for by the spec with the
/// `auto` fill, under the plain line (none under bars, points only, no stroke, or a dash, dots,
/// step or smooth joins, #406, #407), 1–4 series, no selection. The 3D lanes' fill ribbon follows
/// it, so the morph's 2D end is the 2D picture (#410).
pub(crate) fn auto_area(
    spec: &crate::spec::LineSpec,
    shown: usize,
    selection: &crate::selection::SelectionIn,
) -> Option<AutoArea> {
    let selected =
        !selection.keys.is_empty() || selection.from_ms.is_some() || selection.to_ms.is_some();
    let auto = spec.style.fill == Fill::Auto && !replaces_stroke(&spec.style);
    (spec.area && auto && (1..=MAX_AREA_SERIES).contains(&shown) && !selected).then(|| AutoArea {
        alpha_top: dash_tokens::opacity::CHART_AREA / shown as f32,
        stacked: spec.style.stack.is_some(),
    })
}

fn rect(p: &PlotRect) -> [f32; 4] {
    [p.x as f32, p.y as f32, p.width as f32, p.height as f32]
}

/// What the main thread's camera controller reads of a presentation (plan #68 C2a2 §3.3): its
/// plot, its value domain (None: no value axis) and the value-label band width it used, CSS px.
#[derive(Clone, Debug, PartialEq)]
pub struct StageInfo {
    pub plot: PlotRect,
    pub domain: Option<Range64>,
    pub band_w: f64,
    /// Samples of series 0 when a series is shown, else 0: the keyboard crosshair's range.
    pub pick_count: u32,
    /// The 3D form's world box depth (#69 Part 1): the view controller fits its pose to it.
    pub box_depth: f64,
}

/// One build of a viewport (plan #68 C2b §3.2): the draw list, summary, stage and what picking
/// reads; `pick` is Some exactly when `stage` is.
#[derive(Clone, Debug)]
pub struct Built {
    pub list: DrawList,
    pub summary: Option<FrameSummary>,
    pub stage: Option<StageInfo>,
    pub pick: Option<std::sync::Arc<crate::hover::PickSnap>>,
    /// What a new view needs to redraw this list without building it again (plan §3.1).
    pub view3d: Option<forms::Info3d>,
    /// The lanes of the list's 3D form (`probe-instances`).
    pub plan: Option<DepthPlan>,
    /// The waterfall's front series (#69 Part 1): None in 2D or without lanes to order.
    pub front: Option<u32>,
}

/// The draw list of `v` and its summary. No data, no window, an unsupported kind or an empty plot
/// → the clear only and no summary (as the interim renderer draws no layer).
pub fn build(v: &Viewport) -> (DrawList, Option<FrameSummary>) {
    let b = build_frame(v);
    (b.list, b.summary)
}

/// [`build`] with the stage of the list (its plot, value domain, band (`band_w`: the held band, or
/// the measured one) and pick count) and its pick snapshot; both None exactly when there is no
/// summary (no data, no window, an unsupported kind or an empty plot).
///
/// #69 Part 1: a viewport whose camera is 3D (`Morph` or `Orbit3D`) builds the 3D form (plan §4.5,
/// §4.5a, §4.6): up to [`MAX_SERIES_3D`] series, one lane each (the ones past the 2D cap fading in
/// over p ∈ [0.5, 1]), a single series against its comparison layers or as a ribbon, the right
/// axis's lanes behind a one-lane gap, the overlays as front quads and planes and slabs, the labels
/// on the plot plane. Every instance carries its lane, so a new view only calls [`forms::apply_view`].
pub fn build_frame(v: &Viewport) -> Built {
    let mut palette = [colour(v.theme, ColourRole::ChartGrid); dash_marks::PALETTE_SLOTS];
    let series = series_palette(v.theme);
    palette[..8].copy_from_slice(&series[..8]);
    palette[usize::from(dash_marks::OTHER_SLOT)] = series[usize::from(OTHER_COLOUR)];
    palette[9] = colour(v.theme, ColourRole::ChartAxis);
    palette[usize::from(dash_marks::MUTED_SLOT)] = colour(v.theme, ColourRole::TextMuted);
    let cam = *v.camera.plot();
    let three_d = !matches!(v.camera, Camera::Plot2D(_));
    let css = Size64 {
        w: v.css.w,
        h: v.css.h,
    };
    let view_proj = Camera::Plot2D(cam).view_proj(css);
    let mut list = DrawList {
        clear: colour(v.theme, ColourRole::Surface1),
        css: (v.css.w, v.css.h),
        dpr: v.dpr,
        view_proj: view_proj.to_cols_array_2d().map(|c| c.map(|x| x as f32)),
        palette,
        clip: None,
        items: Vec::new(),
        depth: dash_marks::DepthMode::Off,
        view: dash_marks::View3d::default(),
    };
    let none = |list| Built {
        list,
        summary: None,
        stage: None,
        pick: None,
        view3d: None,
        plan: None,
        front: None,
    };
    let (VisSpec::Line(spec), Some(source)) = (&v.spec, &v.data) else {
        return none(list);
    };
    // The data as drawn (T27-004): stacked under the spec's style, from the caller's cache when it
    // is of this data and stack.
    let stacked = stacked_of(spec, source, v.stacked.as_ref());
    let chunk = stacked.as_ref().map_or(source, |s| &s.chunk);
    let window = cam.x;
    if !(window.lo.is_finite() && window.hi.is_finite() && window.hi > window.lo) {
        return none(list);
    }
    let total = chunk.series.len();
    let cap_2d = spec.max_series.min(MAX_LANES) as usize;
    let cap = if three_d {
        cap_2d.max(MAX_SERIES_3D as usize)
    } else {
        cap_2d
    };
    let shown = total.min(cap);
    // T27-006 (§4.6): with a right axis, the series whose style names it are drawn on it.
    let (mut left_idx, mut right_idx): (Vec<usize>, Vec<usize>) = (0..shown).partition(|s| {
        !(spec.right_axis()
            && spec
                .series_style
                .get(&format!("{:016x}", chunk.series[*s].key_hash))
                .and_then(|st| st.axis)
                == Some(crate::spec::AxisPlacement::Right))
    });
    // The 2D view's series are the first `cap_2d` in data order: a prefix of each group. In 3D an
    // axis group may lie wholly beyond them (a late group). A late left group swaps places: the
    // right group is then the chart's primary axis, as in the 2D view (right only), and the late
    // group is the second, fading in with the morph like every series beyond the 2D cap.
    // From here `left_idx` is the primary group (drawn on `axis`) and `right_idx` the second
    // (drawn on `right_axis`, behind the gap).
    let swapped =
        !left_idx.is_empty() && !right_idx.is_empty() && left_idx.iter().all(|s| *s >= cap_2d);
    if swapped {
        std::mem::swap(&mut left_idx, &mut right_idx);
    }
    // Per group, its series the 2D view draws. Axes are scaled to them, and the others fade in
    // with the morph, so the morph's 2D endpoint is the 2D picture (T27-011) whatever the lanes.
    let left_2d = left_idx.iter().filter(|s| **s < cap_2d).count();
    let right_2d = right_idx.iter().filter(|s| **s < cap_2d).count();
    let split = !right_idx.is_empty() && !left_idx.is_empty();
    // Every shown series on the right axis: one axis, on the right (its scale and labels).
    let right_only = !swapped && !right_idx.is_empty() && left_idx.is_empty();
    // The primary axis is drawn on the right (right only, or a late left group).
    let primary_right = right_only || swapped;
    // The second group is late: none of its series in the 2D view (3D only).
    let late = split && right_2d == 0;
    let (left_chunk, right_chunk) = if split {
        (
            Arc::new(forms::subset(chunk, &left_idx, 1)),
            Some(Arc::new(forms::subset(chunk, &right_idx, 2))),
        )
    } else {
        (chunk.clone(), None)
    };
    let left_shown = if split { left_idx.len() } else { shown };
    let left_scaled = if split { left_2d } else { shown.min(cap_2d) };
    let (min, max, last) = line_stats(&left_chunk, left_scaled, v.fit);
    let manual = match cam.y {
        YRange::Manual(r) => Some(r),
        YRange::Auto => None,
    };
    // The auto domain includes every finite threshold (TS `lineModel`); the summary's min and max
    // stay the data's. The event label band is reserved once the frame holds an event (ADR-0023).
    let (lo, hi) = with_thresholds(min, max, &spec.thresholds);
    // A negated line keeps 0 at the top of its auto domain (T27-005, TS `negatedExtent`).
    // With own styles (#565): when any series of the axis is negated.
    let own = has_own(spec);
    let negates = |idx: &[usize], second: bool| {
        if own {
            idx.iter()
                .any(|s| style_for(spec, chunk.series[*s].key_hash, second).negate_y)
        } else {
            spec.style.negate_y
        }
    };
    let primary_negates = if own && right_only {
        negates(&right_idx, false)
    } else {
        negates(&left_idx, false)
    };
    let hi = if primary_negates && hi < 0.0 { 0.0 } else { hi };
    // T27-006 (#408): each group's axis spec, by the side its series are on (the primary group is
    // the right one when every series is on the right or the left group is late). A plain spec
    // (or none) keeps #69 Part 1's axis; any other is a scale model over its group's drawn data.
    let primary_side = if primary_right {
        AxisSide::Right
    } else {
        AxisSide::Left
    };
    let second_side = if swapped {
        AxisSide::Left
    } else {
        AxisSide::Right
    };
    // Each axis's unit (ADR-0071, #421): its spec's, else the line's; a percent stack's axes show
    // 0–100 % whatever their fields' units (T27-004, as Canvas 2D's `axisUnitOf`).
    let percent = dash_units::Unit::Percent;
    // With own styles the host has written each axis's unit, percent included (#565).
    let percent_stack = !own && stacked.as_ref().is_some_and(|s| s.percent);
    let unit = if percent_stack {
        &percent
    } else {
        axes::unit_of(spec, primary_side)
    };
    let second_unit = if percent_stack {
        &percent
    } else {
        axes::unit_of(spec, second_side)
    };
    let primary_spec = axes::axis_of(spec, primary_side);
    let second_spec = right_chunk
        .as_ref()
        .and_then(|_| axes::axis_of(spec, second_side));
    let primary_title = axes::title_of(primary_spec);
    let second_title = axes::title_of(second_spec);
    let top_band = event_band(VisKind::Line, v.events.len())
        + axes::title_band(primary_title.is_some() || second_title.is_some());
    // The alert lanes' band under the plot (#526 part B §3.2): 2D only, the lanes a DOM layer.
    let lane_band = if three_d {
        0.0
    } else {
        dash_axes::lane_band(spec.alerts.as_ref().map_or(0, |a| a.lane_rows))
    };
    let group_in = |a, pin| GroupIn {
        axis: a,
        chunk: &left_chunk,
        scaled: left_scaled,
        fit: v.fit,
        pin,
        thresholds: &spec.thresholds,
        negate: primary_negates,
        height: dash_axes::layout_plot(VisKind::Line, v.css.w, v.css.h, 0.0, top_band, lane_band)
            .height,
        unit,
    };
    let primary_model = primary_spec
        .filter(|a| !a.is_plain())
        .map(|a| axes::group_model(&group_in(a, manual)));
    // The primary axis on the right: no left label band.
    let primary_band = if primary_right {
        dash_axes::Band::Fixed(0.0)
    } else {
        v.band
    };
    let mut axis = match (&primary_model, primary_spec) {
        (Some(m), Some(a)) => axes::primary_axis(&PrimaryIn {
            model: m,
            axis: a,
            css_w: v.css.w,
            css_h: v.css.h,
            top_band,
            lane_band,
            band: primary_band,
            unit,
            manual: manual.is_some(),
        }),
        _ => value_axis(
            VisKind::Line,
            v.css.w,
            v.css.h,
            lo,
            hi,
            manual,
            unit,
            primary_band,
            top_band,
            lane_band,
        ),
    };
    // T30-002: the value ramp's default domain is the axis's auto domain in data units, never the
    // pin.
    let auto_domain = match (&primary_model, primary_spec) {
        (Some(m), Some(a)) => {
            let auto = if manual.is_some() {
                axes::group_model(&group_in(a, None))
            } else {
                m.clone()
            };
            Range64 {
                lo: auto.min,
                hi: auto.max,
            }
        }
        _ if manual.is_some() => {
            value_axis(
                VisKind::Line,
                v.css.w,
                v.css.h,
                lo,
                hi,
                None,
                unit,
                primary_band,
                top_band,
                lane_band,
            )
            .domain
        }
        _ => axis.domain,
    };
    if primary_right && axes::visible(primary_spec) {
        axis = forms::axis_to_right(&mut axis);
    }
    // The second axis (§4.6): its own ticks over its series the 2D view draws; the plot gives up
    // its band. A late group's axis spans all its series and takes no band (the 2D view has none);
    // its labels fade in with the planes.
    let second_scaled = right_chunk
        .as_ref()
        .map_or(0, |rc| if late { rc.series.len() } else { right_2d });
    let second_model = second_spec
        .filter(|a| !a.is_plain())
        .zip(right_chunk.as_ref())
        .map(|(a, rc)| {
            axes::group_model(&GroupIn {
                axis: a,
                chunk: rc,
                scaled: second_scaled,
                fit: v.fit,
                pin: None,
                thresholds: &[],
                negate: negates(&right_idx, split),
                height: axis.plot.height,
                unit: second_unit,
            })
        });
    let right_axis = right_chunk.as_ref().map(|rc| {
        let make = |axis: &mut ValueAxis| match (&second_model, second_spec) {
            (Some(m), Some(a)) => axes::second_axis(axis, m, a, second_unit),
            _ => {
                let (rmin, rmax, _) = line_stats(rc, second_scaled, v.fit);
                // Its lines hang from 0 as the primary's do; without own styles as before.
                let hangs = own && negates(&right_idx, split);
                let rmax = rmax.map(|m| if hangs { m.max(0.0) } else { m });
                forms::right_axis(axis, rmin, rmax, second_unit, v.css.h)
            }
        };
        if late {
            let keep = axis.plot;
            let mut ra = make(&mut axis);
            axis.plot = keep;
            ra.plot = keep;
            ra
        } else {
            make(&mut axis)
        }
    });
    let plot = axis.plot;
    if !(plot.width > 0.0 && plot.height > 0.0) {
        return none(list);
    }
    // The lanes of the 3D form (always planned: the stage reports its box depth).
    let single = shown == 1 && !split;
    let gap_after = split.then_some(left_idx.len() as u32);
    let mut plan = if single {
        plan_lanes(3, 3, None)
    } else {
        plan_lanes(shown as u32, cap_2d.min(shown) as u32, gap_after)
    };
    if single {
        plan.lanes = vec![0];
        plan.fade_from = u32::MAX;
    } else if split {
        // Natural lanes: the left series, a gap, the right ones.
        let fades = left_2d < left_idx.len() || right_2d < right_idx.len();
        plan.fade_from = if fades { left_2d as u32 } else { u32::MAX };
        plan.fade_right = (left_idx.len() as u32 + 1, right_2d as u32);
    }
    // The waterfall's front (#69 Part 1): the selected series, on either axis, else the first; as
    // its natural lane (the plan's order: the left series, then the right ones behind the gap).
    // Whether the user selected a series (owner decision 2026-11-30: only then is a lane drawn as
    // selected; the first lane in front is no emphasis of its own).
    let selected_series =
        matched(chunk, shown, &v.selection).and_then(|m| m.iter().position(|x| *x));
    let front_natural = selected_series
        .and_then(|s| {
            let j = if split {
                match right_idx.iter().position(|r| *r == s) {
                    Some(k) => left_idx.len() + k,
                    None => left_idx.iter().position(|l| *l == s)?,
                }
            } else {
                s
            };
            plan.lanes.get(j).map(|l| u32::from(*l))
        })
        .unwrap_or(0);
    // The waterfall's front (owner direction, #69 Part 1; VIZ-085): that series moves to lane 0;
    // the lanes before its own one lane back each, the rest where they were (`front_order`); each
    // series keeps its axis. Done before anything reads the lanes (the right wall's labels).
    let reorder = three_d && !single && plan.lanes.len() > 1;
    let front_move = match v.view.front_move {
        _ if !reorder => (0, 0, 1.0),
        Some((from, k)) if k < 1.0 => (from, front_natural, k as f32),
        _ => (front_natural, front_natural, 1.0),
    };
    if reorder {
        for l in plan.lanes.iter_mut() {
            *l = front_order(u32::from(*l), front_natural) as u16;
        }
    }
    // A lane as drawn while the front moves.
    let lane_now = |l: u16| {
        crate::depth::lane_position(
            u32::from(l),
            front_move.0,
            front_move.1,
            f64::from(front_move.2),
        ) as f32
    };
    let (min_all, max_all, last_all) = if split {
        line_stats(chunk, shown, v.fit)
    } else {
        (min, max, last)
    };
    // T27-006 (#408): what each group's axis does not show (data units), then each group's series
    // in its axis's scale units (log, symlog; in 3D NaN outside a hard limit, the lanes being out
    // of the plot's clip), the raw values kept for the hover; the thresholds where the primary
    // axis draws them.
    let mut excluded = dash_axes::scale::Exclusions::default();
    if let Some(m) = &primary_model {
        axes::exclusions(
            &left_chunk,
            left_shown,
            window,
            m,
            manual.is_some(),
            &mut excluded,
        );
    }
    if let (Some(m), Some(rc)) = (&second_model, right_chunk.as_ref()) {
        axes::exclusions(rc, rc.series.len(), window, m, false, &mut excluded);
    }
    let models = [primary_model.as_ref(), second_model.as_ref()];
    let scaling = models
        .iter()
        .flatten()
        .any(|m| axes::transforms(m, three_d));
    // The stack in data units (#410 part 2: its group total is summed there).
    let stacked_data = stacked.clone();
    let stacked = if scaling {
        let mut group = vec![0u8; chunk.series.len()];
        if split {
            for &s in &right_idx {
                group[s] = 1;
            }
        }
        let id = axes::scaled_id(chunk.id, &models, &group, three_d);
        axes::scale_groups(chunk, stacked.as_deref(), &models, &group, three_d, id)
            .map(Arc::new)
            .or(stacked)
    } else {
        stacked
    };
    let chunk = stacked.as_ref().map_or(source, |s| &s.chunk);
    let (left_chunk, right_chunk) = if !scaling {
        (left_chunk, right_chunk)
    } else if split {
        (
            Arc::new(forms::subset(chunk, &left_idx, 1)),
            Some(Arc::new(forms::subset(chunk, &right_idx, 2))),
        )
    } else {
        (chunk.clone(), None)
    };
    // The axes and styles in use (#565): the 2D view is drawn in passes over them, and the lanes
    // when a series has a style of its own. A lane view of one own style is that style's.
    let groups = if own || split || !three_d {
        let mut second = vec![false; shown];
        for &s in right_idx.iter().filter(|_| split) {
            second[s] = true;
        }
        style_groups(spec, &mixed::keys_of(chunk, shown), |s| second[s])
    } else {
        Vec::new()
    };
    let uniform: LineSpec;
    let spec: &LineSpec = match &groups[..] {
        [g] if three_d => {
            uniform = LineSpec {
                style: g.style.clone(),
                series_style: Default::default(),
                ..spec.clone()
            };
            &uniform
        }
        _ => spec,
    };
    let mixed_3d = own && groups.len() > 1;
    let mapped: LineSpec;
    let spec: &LineSpec = match &primary_model {
        Some(m) if m.scale != dash_axes::scale::AxisScale::Linear => {
            mapped = LineSpec {
                thresholds: axes::lines_in_scale(&spec.thresholds, m.scale),
                ..spec.clone()
            };
            &mapped
        }
        _ => spec,
    };
    let mut layer = LayerText::default();
    let colour_of = |c: &Chunk| series_palette(v.theme)[usize::from(spec.colours.of(&c.series[0]))];
    if primary_right {
        // The primary axis on the right: its labels there, in its first series' colour.
        let lane = plan.lanes.first().copied().map_or(0.0, lane_now);
        text_layer::right_labels(&axis, colour_of(&left_chunk), lane, &mut layer);
    } else {
        match &primary_model {
            // A held band's compact labels are of the data values (the model's ticks).
            Some(m) => {
                let mut held = axis.clone();
                held.ticks.clone_from(&m.ticks);
                text_layer::value_labels(&held, unit, v.band, v.theme, &mut layer);
            }
            None => text_layer::value_labels(&axis, unit, v.band, v.theme, &mut layer),
        }
    }
    // The axes' labels (T27-006): level above their tick labels, the right one in its colour.
    let title_y = axes::title_y(&plot);
    let muted = colour(v.theme, ColourRole::TextMuted);
    if let Some(t) = primary_title {
        let c = if primary_right {
            colour_of(&left_chunk)
        } else {
            muted
        };
        text_layer::axis_title(t, &plot, primary_right, title_y, c, &mut layer);
    }
    if let (Some(t), Some(rc)) = (second_title, right_chunk.as_ref()) {
        let c = if swapped { muted } else { colour_of(rc) };
        text_layer::axis_title(t, &plot, !swapped, title_y, c, &mut layer);
    }
    text_layer::time_labels(&plot, lane_band, window, &v.view.zone, v.theme, &mut layer);
    let display = spec.threshold_display;
    use crate::spec::ThresholdDisplay as D;
    if matches!(display, D::Lines | D::LinesAndAreas) {
        text_layer::threshold_label_runs(&axis, &spec.thresholds, v.theme, &mut layer);
    }
    text_layer::event_label_runs(&plot, window, &v.view.marks, v.theme, &mut layer);
    if let Some((ra, rc)) = right_axis.as_ref().zip(right_chunk.as_ref()) {
        let from = layer.runs.len();
        if swapped {
            // The late left group: its labels on the left.
            text_layer::value_labels(ra, second_unit, v.band, v.theme, &mut layer);
        } else {
            let lane = plan
                .lanes
                .get(left_idx.len())
                .copied()
                .map_or(0.0, lane_now);
            text_layer::right_labels(ra, colour_of(rc), lane, &mut layer);
        }
        if late {
            for r in &mut layer.runs[from..] {
                r.fade = true;
            }
        }
    }
    // The primary axis's domain in data units: the summary's and the stage's (the camera's pins
    // are data units).
    let data_domain = primary_model.as_ref().map_or(axis.domain, |m| Range64 {
        lo: m.min,
        hi: m.max,
    });
    let summary = FrameSummary {
        kind: VisKind::Line,
        series_total: total as u32,
        series_shown: shown as u32,
        from_ms: window.lo,
        to_ms: window.hi,
        min: min_all,
        max: max_all,
        last: last_all,
        plot,
        value_axis: Some(ValueAxisSummary {
            min: data_domain.lo,
            max: data_domain.hi,
            manual: axis.manual,
        }),
        threshold_labels: std::mem::take(&mut layer.threshold_boxes),
        event_labels: std::mem::take(&mut layer.event_boxes),
        excluded: (excluded.non_positive > 0 || excluded.outside > 0).then_some(Excluded {
            non_positive: excluded.non_positive,
            outside: excluded.outside,
        }),
    };
    // Under the series: threshold areas, time regions, ranged events (T27-007).
    let mut under = Vec::new();
    let mut threshold_areas = 0;
    if matches!(display, D::Areas | D::LinesAndAreas) {
        under.extend(text_layer::threshold_areas(
            &axis,
            &spec.thresholds,
            spec.threshold_direction,
            v.theme,
        ));
        threshold_areas = under.len();
    }
    under.extend(text_layer::bands(
        &plot,
        window,
        &spec.regions,
        &v.view.marks,
        v.theme,
    ));
    // A board panel's alerts (#526 part B §3.2, T27-013 (b), (c)): the range areas on the primary
    // axis (in its scale units) and the firing tint, after the T27-007 shapes; 2D only.
    if let (false, Some(a)) = (three_d, spec.alerts.as_ref()) {
        let scale = primary_model
            .as_ref()
            .map_or(dash_axes::scale::AxisScale::Linear, |m| m.scale);
        let y = |v: f64| axis.y(dash_axes::scale::to_scale(v, scale));
        under.extend(text_layer::alert_under(&plot, window, &y, a, v.theme));
    }
    if !under.is_empty() && !three_d {
        list.items.push(MarkItem::Overlay {
            shapes: under.clone(),
        });
    }
    let lines = axis
        .labels
        .iter()
        .map(|l| js_round(l.y_css) as f32)
        .collect();
    list.items.push(MarkItem::Guides {
        lines,
        plot: rect(&plot),
        baseline: (js_round(plot.y + plot.height) - 1.0) as f32,
    });
    let dpr = f64::from(v.dpr);
    // T27-003: a `scheme` fill with thresholds strokes each band of the left axis's lines in its
    // step's state colour, cut at the fill's rows (2D only).
    // T30-004: the 2D view's colour source on the primary axis (the value ramp or the threshold
    // bands, their patterns under forced colours); a `scheme` fill's bands otherwise.
    let scale = primary_model
        .as_ref()
        .map_or(dash_axes::scale::AxisScale::Linear, |m| m.scale);
    let colouring = if three_d {
        Colouring::Series
    } else {
        colouring_of(spec, &plot, axis.domain, auto_domain, scale, v.theme)
    };
    let bands = match &colouring {
        Colouring::Series if !three_d => line_bands(spec, &plot, axis.domain, v.theme),
        Colouring::Series | Colouring::Ramp(..) => Vec::new(),
        Colouring::Bands(b) => b.clone(),
    };
    let ramp = match colouring {
        Colouring::Ramp(r, _) => Some(r),
        _ => None,
    };
    // T30-004: in 3D and over the morph, both views' sources in value space.
    let colour_morph = if three_d {
        colour_morph_of(spec, &plot, axis.domain, auto_domain, scale, v.theme)
    } else {
        None
    };
    let line_of = |c: &Arc<Chunk>,
                   ax: &ValueAxis,
                   emphasis: Option<Emphasis>,
                   area: Option<AutoArea>,
                   reveal: Option<Reveal>,
                   lanes: Option<Vec<u16>>,
                   depth: LineDepth| {
        let n_shown = c.series.len().min(cap.min(MAX_LANES as usize));
        choose_encoding(c.finite.map(Range64::from), ax.domain, plot.height * dpr).map(|enc| {
            let m = axis_map(&enc, ax.domain, plot.height);
            let of = if std::ptr::eq(ax, &axis) {
                &primary_model
            } else {
                &second_model
            };
            let area = area.map(|a| Area {
                alpha_top: a.alpha_top,
                floor_css: if a.stacked {
                    plot.y + plot.height
                } else {
                    fill_floor(
                        &plot,
                        ax.domain,
                        of.as_ref().is_none_or(|m| linear(m.scale)),
                    )
                } as f32,
            });
            MarkItem::Line {
                chunk: c.clone(),
                series: 0..n_shown as u32,
                window: (window.lo, window.hi),
                n: plot.width.floor().max(0.0) as u32,
                plot: rect(&plot),
                encoding: enc,
                axis: (m.ku as f32, m.ou as f32),
                colour_slots: c.series[..n_shown]
                    .iter()
                    .map(|s| dash_marks::slot_of(spec.colours.of(s)))
                    .collect(),
                lanes,
                emphasis,
                // A second axis's lines show at a panel width of 0 too (T27-010).
                width_css: if std::ptr::eq(ax, &axis) {
                    width_of(&spec.style)
                } else {
                    width_of(&plain_of(&spec.style))
                } as f32,
                far: is_far(&enc, c.finite),
                area,
                reveal,
                depth,
                // The thresholds are on the primary axis: a second axis's lines keep their colours.
                bands: if std::ptr::eq(ax, &axis) {
                    bands.clone()
                } else {
                    Vec::new()
                },
                ramp: if std::ptr::eq(ax, &axis) { ramp } else { None },
                colour_morph: if std::ptr::eq(ax, &axis) {
                    colour_morph.clone()
                } else {
                    None
                },
                // #410: the style's dash or dots on screen, on the primary axis's lanes (a second
                // axis's keep their plain strokes, as in 2D).
                dash: if three_d && std::ptr::eq(ax, &axis) {
                    crate::lane_forms::line_dash(&spec.style)
                } else {
                    None
                },
                // Set below for a lane chunk (`lane_forms::stroke_lanes`).
                dash_start: None,
                hover_layer: None,
            }
        })
    };
    let mixed_in = MixedIn {
        spec,
        plot: &plot,
        window,
        theme: v.theme,
        axes: [Some(&axis), right_axis.as_ref()],
        models,
        auto_domain,
        three_d,
        selection: &v.selection,
        shown: total.min(cap_2d),
    };
    let mut heads = Vec::new();
    let mut pick3d = None;
    let mut front_of_list = None;
    if three_d {
        let n_left = left_chunk.series.len().min(cap.min(MAX_LANES as usize));
        let front_lane = if reorder { 0 } else { u32::MAX };
        if reorder {
            front_of_list = Some(front_natural);
        }
        // What a click picks on (#69 Part 1): the drawn items, their lanes and axis domains; and
        // what a hover reads (#583): each series' own values and source index.
        let left_n = left_chunk.series.len().min(plan.lanes.len());
        let left_source: Vec<u32> = if split {
            left_idx.iter().map(|s| *s as u32).collect()
        } else {
            (0..left_chunk.series.len() as u32).collect()
        };
        // #410 (T27 §4.3): the lanes draw the 2D curve of the line's style (the primary axis's
        // series, as in 2D; a second axis's keep their plain strokes); the pick hits that curve.
        let lane_frame = crate::lane_forms::LaneFrame {
            window,
            plot,
            domain: axis.domain,
            floor: fill_floor(&plot, axis.domain, linear(scale)),
        };
        // Each lane chunk's series' pattern phase at its first drawn vertex (`dash_start`).
        let starts: std::cell::RefCell<Vec<(dash_wire::ChunkId, Arc<[f32]>)>> =
            std::cell::RefCell::default();
        let styled_left =
            crate::lane_forms::stroke_lanes(&left_chunk, n_left, &spec.style, &lane_frame, 1).map(
                |(c, st)| {
                    starts.borrow_mut().push((c.id, st.into()));
                    Arc::new(c)
                },
            );
        // The drawn data with a hard limit's values kept: the marks are clipped to the plot.
        let unclip = || {
            let base = stacked_data.as_ref().map_or(source, |s| &s.chunk);
            let mut group = vec![0u8; base.series.len()];
            if split {
                for &s in &right_idx {
                    group[s] = 1;
                }
            }
            let id = axes::scaled_id(base.id, &models, &group, false);
            axes::scale_groups(base, stacked_data.as_deref(), &models, &group, false, id)
        };
        // How the Line item the main marks are drawn with styles its lanes (`forms::push_lines_3d`):
        // the lanes' item, or a single series' plain line (its ribbon while comparisons load).
        let main_style: (u32, bool, u32) = if single {
            if forms::comparison_mode(&v.view).0 {
                (u32::MAX, false, u32::MAX)
            } else {
                (0, selected_series.is_some(), 1)
            }
        } else {
            (front_lane, selected_series.is_some(), u32::MAX)
        };
        // Several styles (#565): a Line item and a pick item per style.
        let several = mixed_3d.then(|| {
            // The lane of each series of the drawn chunk.
            let mut lanes = vec![0u16; shown];
            let order = left_idx.iter().chain(&right_idx);
            for (j, s) in order.enumerate() {
                lanes[*s] = plan.lanes.get(j).copied().unwrap_or(0);
            }
            let clipped = models
                .iter()
                .flatten()
                .any(|m| m.fixed && axes::transforms(m, three_d));
            let unclipped = if clipped { unclip() } else { None };
            let depth = LineDepth {
                fade_from: plan.fade_from,
                fade_right: plan.fade_right,
                ribbon: false,
                alpha: 1.0,
                angular: false,
                front_lane,
                selected: selected_series.is_some(),
                front_move,
                compare_lane: u32::MAX,
            };
            let gs = mixed_in.groups(
                groups.clone(),
                chunk,
                stacked.as_deref(),
                matched(chunk, shown, &v.selection).as_deref(),
            );
            let l = LanesIn {
                lanes: &lanes,
                depth,
                unclipped: unclipped.as_ref(),
                chunk,
                stacked: stacked.as_deref(),
            };
            let (mut marks, picks) = mixed::emit_3d(&mixed_in, &l, &gs, &line_of);
            // A total per stack (T27-004), on its front lane.
            if let Some(st) = stacked_data.as_deref() {
                for (second, members) in mixed::stacks_of(&gs) {
                    let of = members.iter().filter_map(|s| lanes.get(*s)).min();
                    let ax = if second {
                        right_axis.as_ref()
                    } else {
                        Some(&axis)
                    };
                    let (Some(&lane), Some(axis)) = (of, ax) else {
                        continue;
                    };
                    let t = TotalIn {
                        stacked: st,
                        model: models[usize::from(second)],
                        axis,
                        frame: lane_frame,
                        style: &spec.style,
                    };
                    let fm = if lane == 0 { (0, 0, 1.0) } else { front_move };
                    marks.extend(mixed::total_item(&t, &members, lane, fm, &line_of));
                }
            }
            (marks, picks)
        });
        let (several, picks) = several.unzip();
        let mut items = vec![crate::hover::Pick3dItem {
            drawn: styled_left.clone(),
            chunk: left_chunk.clone(),
            shown: if single { 1 } else { left_n.min(n_left) },
            lanes: plan.lanes[..left_n].to_vec(),
            domain: axis.domain,
            scale: primary_model
                .as_ref()
                .map_or(dash_axes::scale::AxisScale::Linear, |m| m.scale),
            raw: group_raw(chunk, stacked.as_deref(), split.then_some(&left_idx[..])),
            index: left_source,
            marks: None,
            alpha: 1.0,
            angular: false,
            fade_from: plan.fade_from,
            fade_right: plan.fade_right,
            tag: None,
            front_lane: main_style.0,
            selected: main_style.1,
            compare_lane: main_style.2,
            follow: false,
            width: width_of(&spec.style),
        }];
        if let (Some(rc), Some(ra)) = (right_chunk.as_ref(), right_axis.as_ref()) {
            let lanes = plan.lanes[left_n.min(plan.lanes.len())..].to_vec();
            items.push(crate::hover::Pick3dItem {
                drawn: None,
                chunk: rc.clone(),
                shown: rc.series.len().min(lanes.len()),
                lanes,
                domain: ra.domain,
                scale: second_model
                    .as_ref()
                    .map_or(dash_axes::scale::AxisScale::Linear, |m| m.scale),
                raw: group_raw(chunk, stacked.as_deref(), Some(&right_idx[..])),
                index: right_idx.iter().map(|s| *s as u32).collect(),
                marks: None,
                alpha: 1.0,
                angular: false,
                fade_from: plan.fade_from,
                fade_right: plan.fade_right,
                tag: None,
                front_lane: main_style.0,
                selected: main_style.1,
                compare_lane: main_style.2,
                follow: false,
                width: width_of(&plain_of(&spec.style)),
            });
        }
        if let Some(picks) = picks {
            items = picks;
        }
        // The lane labels (owner decision 2026-11-30), placed for the camera's end pose.
        let end = match v.camera {
            Camera::Morph(m) => Camera::Orbit3D(m.to),
            c => c,
        };
        // The front lane (the selected one when there is a selection) is always labelled, and
        // the hovered one as it is hovered (owner decision 2026-11-30); the front lane is labelled
        // without any emphasis of its own.
        let mut always: Vec<u16> = plan.lanes.first().map(|_| 0u16).into_iter().collect();
        always.extend(crate::lane_labels::breaching(&items, spec));
        let texts: std::sync::Arc<[crate::lane_labels::LaneLabel]> =
            crate::lane_labels::lane_texts(&items, &spec.lane_names).into();
        let labels = crate::lane_labels::place(&crate::lane_labels::LabelsIn {
            items: &items,
            camera: &end,
            css,
            plot,
            spacing: plan.spacing,
            always: &always,
            names: &spec.lane_names,
            orientation: spec.lane_labels,
            hovered: None,
            prev: &[],
            texts: Some(&texts),
        });
        layer.runs.extend(crate::lane_labels::runs(
            &labels,
            &plot,
            v.theme,
            spec.lane_labels,
        ));
        pick3d = Some(crate::hover::Pick3d {
            items,
            spacing: plan.spacing,
            front_move: (front_move.0, front_move.1, f64::from(front_move.2)),
            plot,
            view: window,
            labels: labels.labels,
            always,
            texts,
            names: std::sync::Arc::new(spec.lane_names.clone()),
            orientation: spec.lane_labels,
            compare: Vec::new(),
            back_lane: plan.lane_count.saturating_sub(1).max(1) as f32,
            wf_alpha: f32::from(dash_marks::desc::waterfall_lanes(v.theme)[0].0[3]) / 255.0,
        });
        if let Some(items) = several {
            list.items.extend(items);
        } else {
            // #410 (T27 §4.3): the styled fill in the lanes' planes, each lane's from its stack base
            // or the floor (the primary axis's series, as in 2D), a selection's dimming at the
            // morph's 2D end; a comparison layer's fill fades with its lane.
            let fills = crate::lane_forms::FillLanes {
                spec,
                frame: lane_frame,
                theme: v.theme,
            };
            let lane_matched = matched(&left_chunk, left_shown, &v.selection);
            // A split's primary group on its own series' stack bases (#410 part 2 r4).
            let fill_split = split
                .then(|| stacked.as_deref().map(|st| subset_stack(st, &left_idx)))
                .flatten();
            let lane_fill = crate::lane_forms::fill_lanes(
                &fills,
                &left_chunk,
                left_n,
                if split {
                    fill_split.as_ref()
                } else {
                    stacked.as_deref()
                },
                &plan.lanes[..left_n],
                lane_matched.as_deref(),
                false,
            );
            // A comparison layer as the main lane's values are drawn (#410 r2): negated, its missing
            // data, in the primary axis's scale (log, symlog, hard limits), before its stroke or fill.
            let primary_scales = primary_model
                .as_ref()
                .is_some_and(|m| axes::transforms(m, three_d));
            // `clip` false: a hard limit's values kept (the marks are clipped to the plot as 2D clips
            // them, #410 part 2); with each sample's own value (data units) when it differs.
            let prepare_with = |c: &Arc<Chunk>, clip: bool| -> (Arc<Chunk>, Option<Arc<[f64]>>) {
                let st = stacked_of(spec, c, None);
                let base = st.as_ref().map_or(c, |s| &s.chunk);
                let raw = st.as_ref().map(|s| s.raw.clone());
                if !primary_scales {
                    return (base.clone(), raw);
                }
                let models = [primary_model.as_ref()];
                let clip = clip && three_d;
                let id = axes::scaled_id(base.id, &models, &[0], clip);
                match axes::scale_groups(base, st.as_deref(), &models, &[0], clip, id) {
                    Some(s) => (s.chunk, Some(s.raw)),
                    None => (base.clone(), raw),
                }
            };
            let prepare = |c: &Arc<Chunk>| prepare_with(c, true).0;
            let restyle = |c: &Arc<Chunk>| {
                let c = prepare(c);
                match crate::lane_forms::stroke_lanes(&c, 1, &spec.style, &lane_frame, 3) {
                    Some((l, st)) => {
                        starts.borrow_mut().push((l.id, st.into()));
                        Arc::new(l)
                    }
                    None => c,
                }
            };
            let compare_fill = |c: &Arc<Chunk>, lane: u16| {
                crate::lane_forms::fill_lanes(&fills, &prepare(c), 1, None, &[lane], None, true)
            };
            // #410 part 2 (T27 §4.3 "bars", "points"): the 2D marks of the primary axis's series (as
            // in 2D: a second axis's keep their plain strokes), coloured as the 2D view colours them,
            // in their lanes; a comparison layer's on its lane, fading with it.
            let colouring_2d = colouring_of(spec, &plot, axis.domain, auto_domain, scale, v.theme);
            let mctx = MarksCtx {
                spec,
                plot: &plot,
                window,
                domain: axis.domain,
                theme: v.theme,
                colouring: &colouring_2d,
                fixed: axis.manual || models.iter().flatten().any(|m| m.fixed),
            };
            let marks_in = crate::lane_marks::MarksIn {
                style: &spec.style,
                frame: lane_frame,
                colours: &spec.colours,
                theme: v.theme,
            };
            let parts = crate::lane_marks::mark_parts(&spec.style);
            let mark_scale = primary_model
                .as_ref()
                .map_or(dash_axes::scale::AxisScale::Linear, |m| m.scale);
            // The marks are built from the data as 2D draws it (#410 part 2): a hard limit's values
            // kept, so a bar past it is clipped to the plot as in 2D, not dropped.
            let clipped = primary_model
                .as_ref()
                .is_some_and(|m| m.fixed && axes::transforms(m, three_d));
            let unclipped = if clipped { unclip() } else { None };
            let marks_chunk = match (&unclipped, split) {
                (Some(u), true) => Arc::new(forms::subset(&u.chunk, &left_idx, 1)),
                (Some(u), false) => u.chunk.clone(),
                (None, _) => left_chunk.clone(),
            };
            // A split's primary group: the stack's bases of its own series (`left_idx`), as its chunk
            // is their subset (#410 part 2 r3).
            let split_stack = match (&unclipped, split) {
                (Some(u), true) => Some(subset_stack(u, &left_idx)),
                (None, true) => stacked.as_deref().map(|st| subset_stack(st, &left_idx)),
                (_, false) => None,
            };
            let own_stacked = match (&unclipped, split) {
                (_, true) => split_stack.as_ref(),
                (Some(u), false) => Some(u),
                (None, false) => stacked.as_deref(),
            };
            // Each sample's own value (what the hover's row reads), parallel to the lanes' chunk.
            let left_raw = group_raw(chunk, stacked.as_deref(), split.then_some(&left_idx[..]));
            let own = |s: usize, k: usize| {
                let at = left_chunk.offsets[s] as usize + k;
                match &left_raw {
                    Some(raw) => raw.get(at).copied().unwrap_or(f64::NAN),
                    None => dash_axes::scale::from_scale(
                        marks_chunk
                            .series_values(s)
                            .get(k)
                            .copied()
                            .unwrap_or(f64::NAN),
                        mark_scale,
                    ),
                }
            };
            let lane_marks = crate::lane_marks::lane_marks(
                &marks_in,
                &marks_chunk,
                left_n,
                own_stacked,
                &plan.lanes[..left_n],
                lane_matched.as_deref(),
                false,
                &|s, out| {
                    series_marks(
                        &mctx,
                        &marks_chunk,
                        s,
                        own_stacked,
                        1.0,
                        lane_matched.as_deref(),
                        parts,
                        out,
                    );
                },
                &own,
            );
            let (marks, pick_marks) = lane_marks.unzip();
            if let Some(pm) = pick_marks
                && let Some(first) = pick3d.as_mut().and_then(|p| p.items.first_mut())
            {
                first.marks = Some(Arc::new(pm));
            }
            // A comparison layer's marks on its lane, fading with it, and their pick targets.
            let compare_picks: std::cell::RefCell<Vec<crate::hover::Pick3dItem>> =
                std::cell::RefCell::default();
            let compare_alpha = v.view.compare_fade.unwrap_or(1.0).clamp(0.0, 1.0) as f32;
            let compare_marks = |c: &Arc<Chunk>, lane: u16| {
                let (c, raw) = prepare_with(c, false);
                let own = |s: usize, k: usize| match &raw {
                    Some(raw) => raw
                        .get(c.offsets[s] as usize + k)
                        .copied()
                        .unwrap_or(f64::NAN),
                    None => dash_axes::scale::from_scale(c.series_values(s)[k], mark_scale),
                };
                let (item, pm) = crate::lane_marks::lane_marks(
                    &marks_in,
                    &c,
                    1,
                    None,
                    &[lane],
                    None,
                    true,
                    &|s, out| {
                        series_marks(&mctx, &c, s, None, 1.0, None, parts, out);
                    },
                    &own,
                )?;
                compare_picks.borrow_mut().push(crate::hover::Pick3dItem {
                    drawn: None,
                    chunk: c.clone(),
                    shown: 1,
                    lanes: vec![lane],
                    domain: axis.domain,
                    scale: mark_scale,
                    raw: None,
                    index: vec![0],
                    marks: Some(Arc::new(pm)),
                    alpha: compare_alpha,
                    angular: true,
                    // Drawn with `fade_from` 0: every lane from the morph's middle on.
                    fade_from: 0,
                    fade_right: (0, 0),
                    tag: Some(if lane == 1 { "−1d" } else { "−7d" }.to_owned()),
                    front_lane: 0,
                    selected: selected_series.is_some(),
                    compare_lane: 1,
                    follow: true,
                    width: width_of(&spec.style),
                });
                Some(item)
            };
            // The stack's group totals (T27 §4.3 "stack"; T27-004: per group and axis): a `text-muted`
            // dashed line on the group's front lane, shown as the view leaves the front pose; summed
            // in data units over its members, drawn in its axis's scale.
            let total_of = |members: &[usize],
                            model: Option<&dash_axes::scale::AxisModel>,
                            ax: &ValueAxis,
                            lane: u16,
                            fm: (u32, u32, f32)|
             -> Option<MarkItem> {
                let stacked = stacked_data.as_deref()?;
                let t = TotalIn {
                    stacked,
                    model,
                    axis: ax,
                    frame: lane_frame,
                    style: &spec.style,
                };
                mixed::total_item(&t, members, lane, fm, &line_of)
            };
            let mut group_totals = Vec::new();
            if !single {
                let left_members: Vec<usize> = if split {
                    left_idx.clone()
                } else {
                    (0..left_n).collect()
                };
                // The primary group on the front lane, whichever series moves there.
                group_totals.extend(total_of(
                    &left_members,
                    primary_model.as_ref(),
                    &axis,
                    0,
                    (0, 0, 1.0),
                ));
                // The second group on its own front lane, behind the gap, on its own axis.
                if let (true, Some(ra), Some(&lane)) =
                    (split, right_axis.as_ref(), plan.lanes.get(left_n))
                {
                    group_totals.extend(total_of(
                        &right_idx,
                        second_model.as_ref(),
                        ra,
                        lane,
                        front_move,
                    ));
                }
            }
            // ADR-0036's area as the 2D view draws it (its series count, its selection rule).
            let area = auto_area(spec, total.min(cap_2d), &v.selection);
            forms::push_lines_3d(
                &mut list,
                &forms::Lines3d {
                    front_lane,
                    selected: selected_series.is_some(),
                    front_move,
                    compare_lane: u32::MAX,
                    spec,
                    left: styled_left.as_ref().unwrap_or(&left_chunk),
                    right: right_chunk.as_ref(),
                    axis: &axis,
                    right_axis: right_axis.as_ref(),
                    plan: &plan,
                    single,
                    view: &v.view,
                    restyle: &restyle,
                    compare_fill: &compare_fill,
                    area,
                    marks,
                    compare_marks: &compare_marks,
                    totals: group_totals,
                },
                &line_of,
                lane_fill,
            );
            if let Some(p) = pick3d.as_mut() {
                p.compare = compare_picks.into_inner();
            }
            // Each lane chunk's pattern phases at its series' first drawn vertices.
            let starts = starts.into_inner();
            for i in &mut list.items {
                if let MarkItem::Line {
                    chunk,
                    dash: Some(_),
                    dash_start,
                    ..
                } = i
                    && let Some((_, st)) = starts.iter().find(|(id, _)| *id == chunk.id)
                {
                    *dash_start = Some(st.clone());
                }
            }
        }
    } else {
        // A data crossfade (ADR-0039): the previous line under the new one, each composited at
        // its share of the 150 ms (the dim layer's compositing, every series unmatched); the
        // axes, the summary and the hover are the new data's from the first frame. The range
        // morph's reveal first sweeps the new line (and its area) in over the previous one, with
        // a glowing head on each series, then fades the previous one out under it.
        let fade_p = v
            .fade
            .as_ref()
            .and_then(|f| phase(f.now_ms - f.started_ms, f.sweep_ms).map(|p| (f, p)));
        let settled = matched(chunk, shown, &v.selection);
        let now = mixed_in.groups(groups, chunk, stacked.as_deref(), settled.as_deref());
        // No crossfade with two axes in use.
        let run = fade_p.filter(|_| !split);
        let prev = run.map(|(f, _)| {
            let st = scaled_prev(spec, &f.prev, f.prev_stacked.as_ref(), &models, three_d);
            let c = st.as_ref().map_or(&f.prev, |s| &s.chunk);
            mixed::prev_groups(&mixed_in, c, st.as_deref())
        });
        // The data before, its strokes alone, then the new data over it.
        let before = Emit {
            fills: false,
            areas: false,
            prev: true,
            ..Emit::SETTLED
        };
        let (before, after) = match run.map(|(_, p)| p) {
            Some(Phase::Sweep(e)) => {
                let x = plot.x + e * plot.width;
                let t = window.lo + e * (window.hi - window.lo);
                let pal = series_palette(v.theme);
                let colours: Vec<_> = chunk.series[..shown]
                    .iter()
                    .map(|s| pal[usize::from(spec.colours.of(s))])
                    .collect();
                heads = head_shapes(chunk, &colours, &axis, &plot, x, t);
                let reveal = Some(Reveal {
                    x_css: x as f32,
                    head: true,
                });
                (
                    before,
                    Emit {
                        reveal,
                        ..Emit::SETTLED
                    },
                )
            }
            Some(Phase::Fade { t, after_sweep }) => {
                let t = t as f32;
                let after = if after_sweep {
                    Emit::SETTLED
                } else {
                    // No shaded area during a crossfade alone: the two areas would add up.
                    Emit {
                        fade: Some(t),
                        areas: false,
                        ..Emit::SETTLED
                    }
                };
                (
                    Emit {
                        fade: Some(1.0 - t),
                        ..before
                    },
                    after,
                )
            }
            None => (before, Emit::SETTLED),
        };
        if let Some(prev) = &prev {
            mixed::emit_2d(&mut list, &mixed_in, prev, &line_of, before);
        }
        mixed::emit_2d(&mut list, &mixed_in, &now, &line_of, after);
        // T27-009 (c): never over a transient frame or a selection.
        let problem = problem_keys(spec);
        if settled.is_none() && fade_p.is_none() && !problem.is_empty() {
            mixed::emit_problem(&mut list, &mixed_in, &now, &line_of, &problem);
        }
    }
    // The layer marks (plan #68 C2c1 §4.2, C2c2 §4.2): the selection band, thresholds, then events
    // (Canvas 2D's order), over the series and under the hover overlay; inside the plot by
    // construction. #69 Part 1: the time ticks and threshold leaders with them.
    let mut shapes: Vec<_> = if three_d {
        Vec::new()
    } else {
        selection_band(&plot, window, &v.selection, v.dpr, v.theme)
            .into_iter()
            .collect()
    };
    if matches!(display, D::Lines | D::LinesAndAreas) {
        shapes.extend(threshold_shapes(&axis, &spec.thresholds, v.theme));
    }
    shapes.extend(event_shapes(&plot, window, &v.events, axis.manual, v.theme));
    shapes.extend(heads);
    // The label layer's rules: on the front plane in 3D, else with the text (drawn with fonts only).
    // The time ticks first, as the label layer drew them (2D); in 3D on the front plane, where
    // they take the scene's label colour.
    let ticks = std::mem::take(&mut layer.ticks);
    let mut text_shapes = std::mem::take(&mut layer.over);
    if three_d {
        shapes.append(&mut text_shapes);
    } else {
        text_shapes.splice(0..0, ticks.iter().copied());
    }
    let info = forms::Info3d {
        theme: v.theme,
        glow: spec.glow,
        plot,
        depth: plan.depth,
        spacing: plan.spacing,
        back_lane: plan.lane_count.saturating_sub(1).max(1) as f32,
    };
    if three_d {
        let quads = forms::planes_3d(&forms::Overlays3d {
            plot: &plot,
            axis: &axis,
            spec,
            window,
            events: &v.events,
            under: &under,
            over: &shapes,
            ticks: &ticks,
            threshold_areas,
            tick_x: &layer.tick_x,
            spacing: plan.spacing,
            back_lane: info.back_lane,
            theme: v.theme,
        });
        let mut quads = quads;
        if !single {
            quads.extend(forms::lane_floor(
                &plot,
                &plan.lanes,
                selected_series.map(|_| 0),
                &layer.tick_x,
                info.back_lane,
                v.theme,
            ));
        }
        if !quads.is_empty() {
            list.items.push(MarkItem::Planes { quads });
        }
        if single {
            layer
                .runs
                .extend(forms::comparison_labels(&plot, &v.view, v.theme));
        }
    } else if !shapes.is_empty() {
        list.items.push(MarkItem::Overlay { shapes });
    }
    if !layer.runs.is_empty() || !text_shapes.is_empty() {
        list.items.push(MarkItem::Text {
            runs: layer.runs,
            shapes: text_shapes,
        });
    }
    // A hard limit (T27-006) clips the marks to the plot as the pin does.
    let fixed = models.iter().flatten().any(|m| m.fixed);
    if (axis.manual || fixed) && !three_d {
        list.clip = Some(rect(&plot));
    }
    forms::apply_view(&mut list, &v.camera, v.view.p, css, &info);
    let pick_count = if shown > 0 {
        chunk.offsets[1] - chunk.offsets[0]
    } else {
        0
    };
    let stage = StageInfo {
        plot,
        domain: Some(data_domain),
        band_w: axis.band_w,
        pick_count,
        box_depth: plan.depth,
    };
    let pick = crate::hover::PickSnap {
        colours: spec.colours.clone(),
        chunk: chunk.clone(),
        // The 2D view's series of the primary group (its 2D count): 2D and keyboard hovers and
        // clicks keep the 2D rows in 3D too; a 3D pointer reads every drawn lane (#583).
        shown: left_scaled as u32,
        view: window,
        axis,
        raw: stacked.as_ref().map(|s| s.raw.clone()),
        three_d: pick3d,
        // T27-006 (#583): each group on its own axis, the second as the 2D view draws it (none
        // when late: the 2D view has none of its series).
        first_index: split.then(|| left_idx.iter().map(|s| *s as u32).collect()),
        second: right_chunk
            .as_ref()
            .zip(right_axis.as_ref())
            .filter(|_| split && !late)
            .map(|(rc, ra)| crate::hover::PickGroup {
                chunk: rc.clone(),
                shown: right_2d as u32,
                axis: ra.clone(),
                raw: group_raw(chunk, stacked.as_deref(), Some(&right_idx[..])),
                index: right_idx.iter().map(|s| *s as u32).collect(),
            }),
    };
    Built {
        list,
        summary: Some(summary),
        stage: Some(stage),
        pick: Some(std::sync::Arc::new(pick)),
        view3d: Some(info),
        plan: Some(plan),
        front: front_of_list,
    }
}

/// `st` for the series `idx` of its chunk (a split group's subset, `forms::subset`): their stack
/// bases in that order.
/// The tag of a problem pass's chunk (`forms::subset`, #526 part B §3.2): its id is the drawn
/// chunk's with this tag in its top bits, which is how `selection::emphasise_2d` finds the pass.
pub(crate) const PROBLEM_TAG: u64 = 7;

/// The spec's problem series keys (T27-009 (c)): the 16-hex-digit keys of `alerts.problem`.
fn problem_keys(spec: &LineSpec) -> Vec<u64> {
    spec.alerts.as_ref().map_or_else(Vec::new, |a| {
        a.problem
            .iter()
            .filter_map(|k| u64::from_str_radix(k, 16).ok())
            .collect()
    })
}

/// The indices of `c`'s first `n` series whose key is a problem key.
pub(crate) fn problem_idx(c: &Chunk, n: usize, keys: &[u64]) -> Vec<usize> {
    c.series
        .iter()
        .take(n)
        .enumerate()
        .filter(|(_, m)| keys.contains(&m.key_hash))
        .map(|(s, _)| s)
        .collect()
}

pub(crate) fn subset_stack(st: &Stacked, idx: &[usize]) -> Stacked {
    Stacked {
        bases: idx
            .iter()
            .map(|&s| st.bases.get(s).cloned().flatten())
            .collect(),
        ..st.clone()
    }
}

/// The own values of the series `idx` of `chunk` (all of them for None) when `stacked` holds them
/// (a stack's, a scale's: T27-004, T27-006), parallel to the group's chunk (`forms::subset` keeps
/// every sample); None when the chunk's values are the series' own (#583).
pub(crate) fn group_raw(
    chunk: &Chunk,
    stacked: Option<&Stacked>,
    idx: Option<&[usize]>,
) -> Option<Arc<[f64]>> {
    let raw = &stacked?.raw;
    let Some(idx) = idx else {
        return Some(raw.clone());
    };
    let mut out = Vec::with_capacity(idx.iter().map(|s| len_of(chunk, *s)).sum());
    for &s in idx {
        let (a, b) = (chunk.offsets[s] as usize, chunk.offsets[s + 1] as usize);
        out.extend_from_slice(&raw[a..b]);
    }
    Some(out.into())
}

/// Samples of series `s` of `c`.
fn len_of(c: &Chunk, s: usize) -> usize {
    (c.offsets[s + 1] - c.offsets[s]) as usize
}

/// The id bits a stack built here (no cached [`Stacked`]) gives its chunk: the source's id with bit
/// 62 set, and bit 61 for percent, so the renderer's caches never mix it with another stack.
const STACK_ID_BIT: u64 = 1 << 62;
const PERCENT_ID_BIT: u64 = 1 << 61;
/// Bit 60: the negative-Y transform (#406).
const NEGATE_ID_BIT: u64 = 1 << 60;
/// Bit 59: the missing-data handling (#407), with bits 40 to 58 from its settings.
const MISSING_ID_BIT: u64 = 1 << 59;
/// Bit 39: a stack per axis group (#410 part 2), with a hash of the whole partition.
const AXES_ID_BIT: u64 = 1 << 39;

/// The id bits of `style`'s missing-data handling (T27-002): none for gaps alone; else bit 59 and
/// 19 bits of an FNV-1a hash of the mode, the connect span and the break-above, so two settings
/// never share a renderer cache entry in practice.
fn missing_id_bits(style: &crate::style::LineStyle) -> u64 {
    use crate::interpolation::{Nulls, gap_above_of, transforms_missing};
    if !transforms_missing(style) {
        return 0;
    }
    let (mode, below) = match style.nulls {
        Nulls::Gap => (0u64, f64::NAN),
        Nulls::Zero => (1, f64::NAN),
        Nulls::Connect { below_ms } => (2, below_ms.unwrap_or(f64::INFINITY)),
    };
    let gap = gap_above_of(style).unwrap_or(f64::NAN);
    let mut h: u64 = 0xcbf2_9ce4_8422_2325;
    for w in [mode, below.to_bits(), gap.to_bits()] {
        for byte in w.to_le_bytes() {
            h ^= u64::from(byte);
            h = h.wrapping_mul(0x0100_0000_01b3);
        }
    }
    MISSING_ID_BIT | ((h & 0x7_ffff) << 40)
}

/// `source` stacked under `spec`'s style: `cached` when it is of this data and stack, else built
/// afresh; None when the style does not stack.
fn stacked_of(
    spec: &crate::spec::LineSpec,
    source: &Arc<Chunk>,
    cached: Option<&Arc<Stacked>>,
) -> Option<Arc<Stacked>> {
    crate::style::stack_spec(spec, source, cached, || Some(stacked_id(spec, source)))
}

/// The id of the chunk `source` stacked under `spec`'s styles.
fn stacked_id(spec: &LineSpec, source: &Chunk) -> dash_wire::ChunkId {
    let st = spec.style.stack.as_ref();
    let axes = spec.axis_groups(source);
    let shown = spec.stack_members(source);
    let bits = STACK_ID_BIT
        | if st.is_some_and(|st| st.mode == crate::style::StackMode::Percent) {
            PERCENT_ID_BIT
        } else {
            0
        }
        | if spec.style.negate_y {
            NEGATE_ID_BIT
        } else {
            0
        }
        | missing_id_bits(&spec.style);
    // The members are part of the stack's identity: the whole count (at most a lane per series,
    // 16 bits) in bits 10 to 25.
    let shown_bits = (shown as u64) << 10;
    // The whole axis partition (each series' group) is part of it too: an FNV-1a hash of the
    // assignment, unmasked, over bit 39.
    let axes_bit = if axes.is_empty() {
        0
    } else {
        let mut h: u64 = 0xcbf2_9ce4_8422_2325;
        for (s, a) in axes.iter().enumerate() {
            for byte in (s as u64).to_le_bytes().into_iter().chain([*a]) {
                h ^= u64::from(byte);
                h = h.wrapping_mul(0x0100_0000_01b3);
            }
        }
        AXES_ID_BIT ^ h
    };
    let own = crate::style_groups::own_values_key(spec);
    dash_wire::ChunkId(source.id.0 ^ bits ^ axes_bit ^ shown_bits ^ own)
}

/// The crossfade's previous data as drawn (`stacked_of`; one group: the crossfade is not drawn
/// with two axes), in the primary axis's scale units when it has a model that needs them.
fn scaled_prev(
    spec: &LineSpec,
    prev: &Arc<Chunk>,
    cached: Option<&Arc<Stacked>>,
    models: &[Option<&dash_axes::scale::AxisModel>; 2],
    three_d: bool,
) -> Option<Arc<Stacked>> {
    let st = stacked_of(spec, prev, cached);
    match models[0] {
        Some(m) if axes::transforms(m, three_d) => {
            let c = st.as_ref().map_or(prev, |s| &s.chunk);
            let group = vec![0u8; c.series.len()];
            let id = axes::scaled_id(c.id, &models[..1], &group, three_d);
            axes::scale_groups(c, st.as_deref(), &models[..1], &group, three_d, id)
                .map(Arc::new)
                .or(st)
        }
        _ => st,
    }
}

/// What a styled fill reads of the frame.
pub(crate) struct FillCtx<'a> {
    pub(crate) spec: &'a crate::spec::LineSpec,
    pub(crate) plot: &'a PlotRect,
    pub(crate) window: Range64,
    pub(crate) domain: Range64,
    /// The row its axis's unstacked fills end at (`style::fill_floor`), CSS px.
    pub(crate) floor: f64,
    pub(crate) theme: dash_tokens::Theme,
    pub(crate) colouring: &'a Colouring,
}

/// The 2D view's colour source of a line's primary axis (T30-004).
#[derive(Clone, Debug, Default)]
pub(crate) enum Colouring {
    /// The series colours (and a `scheme` fill's bands).
    #[default]
    Series,
    /// The threshold bands (T30-003): each band's state colour (None under forced colours: the
    /// series colour in its pattern, T30-006), top to bottom.
    Bands(Vec<LineBand>),
    /// The value ramp (T30-002): its rows and the theme's LUT.
    Ramp(RampRows, &'static [u8; 4 * dash_tokens::VALUE_RAMP_TEXELS]),
}

impl Colouring {
    /// The colour of a styled mark or fill piece at CSS row `y`, None for the series colour.
    fn at(&self, y: f64) -> Option<Rgba8> {
        match self {
            Colouring::Series => None,
            Colouring::Bands(b) => b
                .iter()
                .find(|band| y <= f64::from(band.y1_css))
                .or(b.last())
                .and_then(|band| band.colour)
                .map(|c| {
                    let byte = |x: f32| (x.clamp(0.0, 1.0) * 255.0).round() as u8;
                    Rgba8([byte(c[0]), byte(c[1]), byte(c[2]), 255])
                }),
            Colouring::Ramp(r, lut) => {
                let span = f64::from(r.lo_css - r.hi_css);
                let t = if span.abs() > 0.0 {
                    ((f64::from(r.lo_css) - y) / span).clamp(0.0, 1.0)
                } else {
                    0.5
                };
                let k = (t * 255.0).round() as usize;
                Some(Rgba8([lut[4 * k], lut[4 * k + 1], lut[4 * k + 2], 255]))
            }
        }
    }
}

/// The value ramp's LUT of each theme (`dash_tokens::value_ramp_lut`), built once.
fn ramp_lut(theme: dash_tokens::Theme) -> &'static [u8; 4 * dash_tokens::VALUE_RAMP_TEXELS] {
    static LUTS: std::sync::OnceLock<[[u8; 4 * dash_tokens::VALUE_RAMP_TEXELS]; 2]> =
        std::sync::OnceLock::new();
    let luts = LUTS.get_or_init(|| {
        [
            dash_tokens::value_ramp_lut(dash_tokens::Theme::Dark),
            dash_tokens::value_ramp_lut(dash_tokens::Theme::Light),
        ]
    });
    match theme {
        dash_tokens::Theme::Dark => &luts[0],
        dash_tokens::Theme::Light => &luts[1],
    }
}

/// The threshold bands of `spec` on `plot` (T30-003), top to bottom, at the rows of the drawn axis
/// (CSS px): each band's state colour, the base in `ok`; under forced colours (`patterns`) no
/// colour and each band's pattern (T30-006). One band still colours every stroke.
fn threshold_bands(
    spec: &crate::spec::LineSpec,
    plot: &PlotRect,
    drawn: Range64,
    theme: dash_tokens::Theme,
    patterns: bool,
) -> Vec<LineBand> {
    let b = scheme_bands(&spec.thresholds, spec.threshold_direction, plot, drawn);
    let last = b.len().saturating_sub(1);
    let mut out: Vec<LineBand> = b
        .iter()
        .take(MAX_LINE_BANDS)
        .enumerate()
        .map(|(k, (_, y1, state))| LineBand {
            y1_css: if k == last { f32::MAX } else { *y1 as f32 },
            colour: (!patterns).then(|| {
                let role = state.map_or(ColourRole::Ok, crate::layer::state_role);
                dash_tokens::colour(theme, role).to_f32()
            }),
            pattern: if patterns {
                match state {
                    None => BandPattern::Solid,
                    Some(crate::spec::ThresholdState::Watch) => BandPattern::Watch,
                    Some(crate::spec::ThresholdState::Degraded) => BandPattern::Degraded,
                    Some(crate::spec::ThresholdState::Failing) => BandPattern::Failing,
                }
            } else {
                BandPattern::Solid
            },
        })
        .collect();
    if out.len() == 1 {
        out.push(out[0]);
    }
    out
}

/// The index of the base band (no step crossed) among [`threshold_bands`] of `spec` on `plot`.
fn base_band(spec: &crate::spec::LineSpec, plot: &PlotRect, drawn: Range64) -> Option<usize> {
    scheme_bands(&spec.thresholds, spec.threshold_direction, plot, drawn)
        .iter()
        .take(MAX_LINE_BANDS)
        .position(|(_, _, state)| state.is_none())
}

/// The value ramp's rows of `spec` on `plot` (T30-002): the CSS rows of its domain's low and high
/// values on the drawn axis (the spec's `colourDomain`, else `auto`, the axis's auto domain, both in
/// data units; `drawn` in `scale`'s units) and the theme's LUT row; a point domain is the ramp's
/// middle everywhere.
fn ramp_rows(
    spec: &crate::spec::LineSpec,
    plot: &PlotRect,
    drawn: Range64,
    auto: Range64,
    scale: dash_axes::scale::AxisScale,
    theme: dash_tokens::Theme,
) -> RampRows {
    let d = spec
        .colour_domain
        .map_or(auto, |d| Range64 { lo: d.lo, hi: d.hi });
    let bottom = plot.y + plot.height;
    let span = drawn.hi - drawn.lo;
    let row = |x: f64| {
        if span > 0.0 {
            bottom - (x - drawn.lo) / span * plot.height
        } else {
            bottom - plot.height / 2.0
        }
    };
    // A domain end the scale has no value for (log of v <= 0) takes the auto domain's.
    let at = |x: f64, fallback: f64| {
        let u = dash_axes::scale::to_scale(x, scale);
        row(if u.is_finite() {
            u
        } else {
            dash_axes::scale::to_scale(fallback, scale)
        })
    };
    let (mut lo, mut hi) = (at(d.lo, auto.lo), at(d.hi, auto.hi));
    if (lo - hi).abs() <= 1e-9 {
        lo += 1e6;
        hi -= 1e6;
    }
    RampRows {
        lo_css: lo as f32,
        hi_css: hi as f32,
        row: match theme {
            dash_tokens::Theme::Dark => 0,
            dash_tokens::Theme::Light => 1,
        },
    }
}

/// A view's source as drawn (T30-001): thresholds without a step are the value ramp.
fn mode_of(src: crate::spec::ColourSource, steps: bool) -> ColourMode {
    use crate::spec::ColourSource;
    match src {
        ColourSource::Series => ColourMode::Series,
        ColourSource::Value => ColourMode::Ramp,
        ColourSource::Thresholds if steps => ColourMode::Bands,
        ColourSource::Thresholds => ColourMode::Ramp,
        ColourSource::SeriesThresholds if steps => ColourMode::SeriesBands,
        ColourSource::SeriesThresholds => ColourMode::Series,
    }
}

/// The 2D colour source of `spec` on `plot` (T30-001 `d2`, T30-006; TS `colouringOf`): `drawn` is
/// the axis as drawn (in `scale`'s units, as are `spec`'s thresholds), `auto` its auto domain in
/// data units (the ramp's default), and `scale` the primary axis's scale: the ramp follows it
/// (T30-002).
pub(crate) fn colouring_of(
    spec: &crate::spec::LineSpec,
    plot: &PlotRect,
    drawn: Range64,
    auto: Range64,
    scale: dash_axes::scale::AxisScale,
    theme: dash_tokens::Theme,
) -> Colouring {
    let steps = crate::colour::has_steps(&spec.thresholds);
    if spec.band_patterns {
        return if steps {
            Colouring::Bands(threshold_bands(spec, plot, drawn, theme, true))
        } else {
            Colouring::Series
        };
    }
    match spec.colour_by.map(|c| mode_of(c.d2, steps)) {
        Some(ColourMode::Bands) => {
            Colouring::Bands(threshold_bands(spec, plot, drawn, theme, false))
        }
        Some(ColourMode::Ramp) => Colouring::Ramp(
            ramp_rows(spec, plot, drawn, auto, scale, theme),
            ramp_lut(theme),
        ),
        _ => Colouring::Series,
    }
}

/// Colour by in 3D and over the morph (T30-004): both views' sources and the rows their
/// fragments read; None for the look's colouring at both ends (and under forced colours).
pub(crate) fn colour_morph_of(
    spec: &crate::spec::LineSpec,
    plot: &PlotRect,
    drawn: Range64,
    auto: Range64,
    scale: dash_axes::scale::AxisScale,
    theme: dash_tokens::Theme,
) -> Option<ColourMorph> {
    let by = spec.colour_by?;
    if spec.band_patterns {
        return None;
    }
    let steps = crate::colour::has_steps(&spec.thresholds);
    let (d2, d3) = (mode_of(by.d2, steps), mode_of(by.d3, steps));
    if d2 == ColourMode::Series && d3 == ColourMode::Series {
        return None;
    }
    let any = |m: ColourMode| d2 == m || d3 == m;
    let banded = any(ColourMode::Bands) || any(ColourMode::SeriesBands);
    Some(ColourMorph {
        d2,
        d3,
        bands: if banded {
            threshold_bands(spec, plot, drawn, theme, false)
        } else {
            Vec::new()
        },
        base_band: if banded {
            base_band(spec, plot, drawn)
        } else {
            None
        },
        ramp: any(ColourMode::Ramp).then(|| ramp_rows(spec, plot, drawn, auto, scale, theme)),
    })
}

/// The `scheme` bands of a line's strokes (T27-003; TS `schemeBands`), top to bottom: empty unless
/// the spec fills with a `scheme` gradient and a threshold cuts the plot. The last band runs past
/// the plot.
pub(crate) fn line_bands(
    spec: &crate::spec::LineSpec,
    plot: &PlotRect,
    domain: Range64,
    theme: dash_tokens::Theme,
) -> Vec<LineBand> {
    let Fill::Value(fv) = spec.style.fill else {
        return Vec::new();
    };
    if fv.gradient != Gradient::Scheme {
        return Vec::new();
    }
    let b = scheme_bands(&spec.thresholds, spec.threshold_direction, plot, domain);
    if b.len() < 2 {
        return Vec::new();
    }
    let last = b.len() - 1;
    b.iter()
        .take(MAX_LINE_BANDS)
        .enumerate()
        .map(|(k, (_, y1, state))| LineBand {
            y1_css: if k == last { f32::MAX } else { *y1 as f32 },
            colour: state
                .map(|st| dash_tokens::colour(theme, crate::layer::state_role(st)).to_f32()),
            pattern: BandPattern::Solid,
        })
        .collect()
}

/// The styled fill of the first `shown` series of `chunk` (T27-003): None unless the spec fills
/// with a value. Each series' band (from its stacked base, else zero, `c.floor`) in its colour, the
/// unmatched ones of a selection at `opacity.dimmed`; `scheme` paints each threshold step's piece
/// in its state colour.
pub(crate) fn fill_item(
    c: &FillCtx<'_>,
    chunk: &Chunk,
    shown: usize,
    stacked: Option<&Stacked>,
    matched: Option<&[bool]>,
    reveal_x_css: Option<f32>,
) -> Option<MarkItem> {
    let Fill::Value(fv) = c.spec.style.fill else {
        return None;
    };
    let pal = series_palette(c.theme);
    let mut vertices = Vec::new();
    let frame = crate::lane_forms::LaneFrame {
        window: c.window,
        plot: *c.plot,
        domain: c.domain,
        floor: c.floor,
    };
    for s in 0..shown.min(chunk.series.len()) {
        let n = (chunk.offsets[s + 1] - chunk.offsets[s]) as usize;
        let ts: Vec<f64> = (0..n).map(|k| chunk.t_ms(s, k)).collect();
        let base = stacked
            .and_then(|st| st.bases.get(s))
            .and_then(|b| b.as_deref());
        let colour = pal[usize::from(c.spec.colours.of(&chunk.series[s]))];
        let dim = matched.is_some_and(|m| !m.get(s).copied().unwrap_or(false));
        let mul = if dim {
            f64::from(dash_tokens::opacity::DIMMED)
        } else {
            1.0
        };
        // The series colours: the lanes' fills share it (#410, T27 §4.3).
        if matches!(c.colouring, Colouring::Series) {
            crate::lane_forms::series_fill(
                fv,
                c.spec,
                &frame,
                c.theme,
                &ts,
                chunk.series_values(s),
                base,
                colour,
                mul,
                &mut vertices,
            );
            continue;
        }
        let polys = band_polygons_in(
            &ts,
            chunk.series_values(s),
            base,
            c.window,
            c.plot,
            c.domain,
            c.spec.style.interpolation,
            c.floor,
        );
        if polys.is_empty() {
            continue;
        }
        let floor = if base.is_some() {
            c.plot.y + c.plot.height
        } else {
            c.floor
        };
        // T30-004: under a colour source the fill keeps its alpha profile (`hue` and `scheme` as
        // `none`) in each band's colour, or the ramp's (the shader's, per fragment).
        let flat = crate::style::FillValue {
            gradient: if fv.gradient == Gradient::Opacity {
                Gradient::Opacity
            } else {
                Gradient::None
            },
            ..fv
        };
        if matches!(c.colouring, Colouring::Ramp(..)) {
            paint_triangles(
                &polys,
                &fill_paint(flat, colour, mul),
                c.plot,
                floor,
                &mut vertices,
            );
            continue;
        }
        let pieces = scheme_pieces(
            &polys,
            &c.spec.thresholds,
            c.spec.threshold_direction,
            c.plot,
            c.domain,
        );
        for (poly, state) in pieces {
            let role = state.map_or(ColourRole::Ok, crate::layer::state_role);
            let col = dash_tokens::colour(c.theme, role);
            paint_triangles(
                &[poly],
                &fill_paint(flat, col, mul),
                c.plot,
                floor,
                &mut vertices,
            );
        }
    }
    Some(MarkItem::Fill {
        vertices: vertices.into(),
        reveal_x_css,
        ramp: match c.colouring {
            Colouring::Ramp(r, _) => Some(*r),
            _ => None,
        },
        lanes: None,
    })
}

/// What the draw-style shapes read of the frame.
pub(crate) struct MarksCtx<'a> {
    pub(crate) spec: &'a crate::spec::LineSpec,
    pub(crate) plot: &'a PlotRect,
    pub(crate) window: Range64,
    pub(crate) domain: Range64,
    pub(crate) theme: dash_tokens::Theme,
    pub(crate) colouring: &'a Colouring,
    /// A pin or a hard limit fixes an axis: values lie beyond the plot, and the marks end at it.
    pub(crate) fixed: bool,
}

/// A styled mark's row (its centre's): where its colour source is read (T30-004).
fn shape_y(s: &dash_marks::OverlayShape) -> f64 {
    use dash_marks::OverlayShape as S;
    match s {
        S::Segment { a, b, .. } => f64::from(a[1] + b[1]) / 2.0,
        S::Disc { centre, .. } => f64::from(centre[1]),
        S::Rect { css, .. } => f64::from(css[1] + css[3] / 2.0),
    }
}

/// `s` in `c` (its alpha kept).
fn recolour(s: &mut dash_marks::OverlayShape, c: Rgba8) {
    use dash_marks::OverlayShape as S;
    let (S::Segment { colour, .. } | S::Disc { colour, .. } | S::Rect { colour, .. }) = s;
    *colour = Rgba8([c.0[0], c.0[1], c.0[2], colour.0[3]]);
}

/// The draw-style shapes of series `s` of `chunk` (T27-001, `draw_style::style_shapes`) at
/// `alpha` of its colour (× `opacity.dimmed` when a selection leaves it unmatched), each in its
/// colour source's colour at its row (T30-004), appended to `out`; nothing for points over a
/// plain line with `auto` on a dense series (decided before the times are gathered).
#[allow(clippy::too_many_arguments)]
pub(crate) fn series_marks(
    m: &MarksCtx<'_>,
    chunk: &Chunk,
    s: usize,
    stacked: Option<&Stacked>,
    alpha: f64,
    matched: Option<&[bool]>,
    parts: Parts,
    out: &mut Vec<dash_marks::OverlayShape>,
) {
    let n = (chunk.offsets[s + 1] - chunk.offsets[s]) as usize;
    // Points over a plain line with `auto`: decided before the times are gathered (a dense series,
    // the common case, draws none and allocates nothing).
    let auto_only = !parts.strokes
        && m.spec.style.draw == DrawStyle::Line
        && m.spec.style.points == PointsMode::Auto;
    if auto_only
        && !auto_points_shown(
            n,
            |k| chunk.t_ms(s, k),
            chunk.series_values(s),
            m.window,
            m.plot,
            point_size_of(&m.spec.style),
        )
    {
        return;
    }
    let ts: Vec<f64> = (0..n).map(|k| chunk.t_ms(s, k)).collect();
    let base = stacked
        .and_then(|st| st.bases.get(s))
        .and_then(|b| b.as_deref());
    let colour = series_palette(m.theme)[usize::from(m.spec.colours.of(&chunk.series[s]))];
    let dim = matched.is_some_and(|mm| !mm.get(s).copied().unwrap_or(false));
    let a = alpha
        * if dim {
            f64::from(dash_tokens::opacity::DIMMED)
        } else {
            1.0
        };
    let series = StyledSeries {
        ts: &ts,
        vs: chunk.series_values(s),
        base,
        colour,
        alpha: a,
    };
    let from = out.len();
    style_shapes(
        out,
        &series,
        &m.spec.style,
        m.window,
        m.plot,
        m.domain,
        parts,
    );
    // T30-004: each mark in its band's colour or the ramp's at its row.
    if !matches!(m.colouring, Colouring::Series) {
        for sh in &mut out[from..] {
            if let Some(c) = m.colouring.at(shape_y(sh)) {
                recolour(sh, c);
            }
        }
    }
}

/// Where the marks end: at the plot's sides (the samples past the window), and as far over and under it
/// as they stand out from a value at the edge of the axis (#883); at the plot where one is fixed.
fn marks_clip(m: &MarksCtx<'_>) -> [f32; 4] {
    let [x, y, w, h] = rect(m.plot);
    if m.fixed {
        return [x, y, w, h];
    }
    let reach = crate::draw_style::marks_reach(&m.spec.style) as f32;
    [x, y - reach, w, h + 2.0 * reach]
}

/// The draw-style shapes of the shown series of `chunk` ([`series_marks`]) as one Marks item
/// clipped by [`marks_clip`]; None when nothing is drawn and the item stands for no Line.
#[allow(clippy::too_many_arguments)]
pub(crate) fn marks_item(
    m: &MarksCtx<'_>,
    chunk: &Chunk,
    stacked: Option<&Stacked>,
    alpha: f64,
    matched: Option<&[bool]>,
    parts: Parts,
    reveal_x_css: Option<f32>,
    counted: bool,
) -> Option<MarkItem> {
    let shown = chunk
        .series
        .len()
        .min(m.spec.max_series.min(MAX_LANES) as usize);
    let mut shapes = Vec::new();
    for s in 0..shown {
        series_marks(m, chunk, s, stacked, alpha, matched, parts, &mut shapes);
    }
    if shapes.is_empty() && !counted {
        return None;
    }
    Some(MarkItem::Marks {
        series: if counted { shown as u32 } else { 0 },
        shapes: shapes.into(),
        clip: marks_clip(m),
        reveal_x_css,
        lanes: None,
        problem: false,
    })
}
