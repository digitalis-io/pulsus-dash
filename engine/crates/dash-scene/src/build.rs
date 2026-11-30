//! `build`: one viewport to its draw list and `a11y` summary (plan #68 §3.8, §4.1). A pure
//! function of the viewport: the caller sets the camera and the band (D-GESTURE). [`build_frame`]
//! also returns the stage (plan #68 C2a2) and what picking reads (plan #68 C2b): the chunk, the
//! series shown, the view and the value axis of the list. Plan #68 C2c1: thresholds widen the auto
//! domain, events reserve the label band, and both are drawn as a layer `Overlay` item. Plan #68
//! C2c2: the selection tags the Line item with its emphasis and puts its band first in that item.

use dash_axes::{PlotRect, VisKind, event_band, value_axis};
use dash_marks::desc::{Area, DrawList, Emphasis, MarkItem, Reveal};
use dash_scales::Range64;
use dash_scales::encode::{axis_map, choose_encoding, is_far};
use dash_tokens::{ColourRole, colour, series_palette};
use std::sync::Arc;

use dash_wire::Chunk;

use crate::axes::{
    LineAxes, LineAxesIn, line_axes, lines_in_plot_units, needs_scaling, scale_chunk, scaled_id,
    uses_axes,
};
use crate::camera::{Camera, YRange, js_round};
use crate::draw_style::{
    DrawStyle, Parts, PointsMode, StyledSeries, auto_points_shown, point_size_of, replaces_stroke,
    style_shapes, width_of,
};
use crate::layer::{event_shapes, threshold_shapes, with_thresholds};
use crate::reveal::{Phase, head_shapes, phase};
use crate::selection::{emphasis, matched, selection_band};
use crate::spec::VisSpec;
use crate::style::{
    Fill, FillPaint, Gradient, Stacked, band_polygons_in, fill_paint, paint_triangles,
    scheme_pieces, stack_chunk,
};
use crate::summary::{Excluded, FrameSummary, ValueAxisSummary};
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

/// ADR-0036: the area of a Line item: asked for by the spec (with the `auto` fill, T27-003), 1–4
/// series shown, no selection at all (keys or an interval, matched or not) and 2D (no lanes);
/// `opacity.chart-area` ÷ shown, so the stacked tint stays within it.
fn area_of(
    spec: &crate::spec::LineSpec,
    shown: usize,
    selection: &crate::selection::SelectionIn,
    lanes: &Option<Vec<u16>>,
) -> Option<Area> {
    let selected =
        !selection.keys.is_empty() || selection.from_ms.is_some() || selection.to_ms.is_some();
    // The area is the plain line's: none under bars, points only or no stroke (#406).
    let auto = spec.style.fill == Fill::Auto && !replaces_stroke(&spec.style);
    (spec.area && auto && (1..=MAX_AREA_SERIES).contains(&shown) && !selected && lanes.is_none())
        .then(|| Area {
            alpha_top: dash_tokens::opacity::CHART_AREA / shown as f32,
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
}

/// One build of a viewport (plan #68 C2b §3.2): the draw list, summary, stage and what picking
/// reads; `pick` is Some exactly when `stage` is.
#[derive(Clone, Debug)]
pub struct Built {
    pub list: DrawList,
    pub summary: Option<FrameSummary>,
    pub stage: Option<StageInfo>,
    pub pick: Option<std::sync::Arc<crate::hover::PickSnap>>,
    /// A line's axes (T27-006, #408) when it has stored axes or a right axis: both models, the
    /// layout with the right axis's labels and each axis's title and colour, for the axis text
    /// the engine draws with #69.
    pub axes: Option<Arc<crate::axes::LineAxes>>,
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
pub fn build_frame(v: &Viewport) -> Built {
    let mut palette = [colour(v.theme, ColourRole::ChartGrid); 10];
    palette[..8].copy_from_slice(&series_palette(v.theme));
    palette[9] = colour(v.theme, ColourRole::ChartAxis);
    let Camera::Plot2D(cam) = v.camera;
    let view_proj = v.camera.view_proj(Size64 {
        w: v.css.w,
        h: v.css.h,
    });
    let mut list = DrawList {
        clear: colour(v.theme, ColourRole::Surface1),
        css: (v.css.w, v.css.h),
        dpr: v.dpr,
        view_proj: view_proj.to_cols_array_2d().map(|c| c.map(|x| x as f32)),
        palette,
        clip: None,
        items: Vec::new(),
    };
    let none = |list| Built {
        list,
        summary: None,
        stage: None,
        pick: None,
        axes: None,
    };
    let (VisSpec::Line(spec), Some(source)) = (&v.spec, &v.data) else {
        return none(list);
    };
    // The data as drawn (T27-004): stacked under the spec's style, from the caller's cache when it
    // is of this data and stack.
    let stacked = stacked_of(spec, source, v.stacked.as_ref());
    let data_chunk = stacked.as_ref().map_or(source, |s| &s.chunk);
    let window = cam.x;
    if !(window.lo.is_finite() && window.hi.is_finite() && window.hi > window.lo) {
        return none(list);
    }
    let shown = data_chunk
        .series
        .len()
        .min(spec.max_series.min(MAX_LANES) as usize);
    let (min, max, last) = line_stats(data_chunk, shown, v.fit);
    let manual = match cam.y {
        YRange::Manual(r) => Some(r),
        YRange::Auto => None,
    };
    // The auto domain includes every finite threshold (TS `lineModel`); the summary's min and max
    // stay the data's. The event label band is reserved once the frame holds an event (ADR-0023).
    let (lo, hi) = with_thresholds(min, max, &spec.thresholds);
    // A negated line keeps 0 at the top of its auto domain (T27-005, TS `negatedExtent`).
    let hi = if spec.style.negate_y && hi < 0.0 {
        0.0
    } else {
        hi
    };
    // A percent stack's axis shows 0–100 % (T27-004).
    let percent = dash_units::Unit::Percent;
    let unit = if stacked.as_ref().is_some_and(|s| s.percent) {
        &percent
    } else {
        &spec.unit
    };
    // T27-006 (#408): the stored axes and a right axis; the drawn chunk in the left axis's plot
    // units when a scale or the right axis needs it (`axes::scale_chunk`).
    let axes = uses_axes(spec).then(|| {
        line_axes(&LineAxesIn {
            spec,
            chunk: data_chunk,
            shown,
            css_w: v.css.w,
            css_h: v.css.h,
            event_band: event_band(VisKind::Line, v.events.len()),
            band: v.band,
            pin: manual,
            fit: v.fit,
            window,
            unit,
            theme: v.theme,
        })
    });
    let stacked = match &axes {
        Some(la) if needs_scaling(la) => {
            let id = scaled_id(data_chunk.id, la);
            scale_chunk(data_chunk, stacked.as_deref(), la, spec, id).map(Arc::new)
        }
        _ => stacked,
    };
    let chunk = stacked.as_ref().map_or(source, |s| &s.chunk);
    let axis = match &axes {
        Some(la) => la.sides.axis.clone(),
        None => value_axis(
            VisKind::Line,
            v.css.w,
            v.css.h,
            lo,
            hi,
            manual,
            unit,
            v.band,
            event_band(VisKind::Line, v.events.len()),
        ),
    };
    // The data-units domain: the summary's and the stage's (the camera's pins are data units).
    let data_domain = axes.as_ref().map_or(axis.domain, LineAxes::data);
    // The thresholds where they are drawn: the left axis's plot units.
    let mapped_lines = axes
        .as_ref()
        .map(|la| lines_in_plot_units(&spec.thresholds, la));
    let lines_drawn: &[crate::spec::ThresholdLine] =
        mapped_lines.as_deref().unwrap_or(&spec.thresholds);
    let plot = axis.plot;
    if !(plot.width > 0.0 && plot.height > 0.0) {
        return none(list);
    }
    let summary = FrameSummary {
        kind: VisKind::Line,
        series_total: chunk.series.len() as u32,
        series_shown: shown as u32,
        from_ms: window.lo,
        to_ms: window.hi,
        min,
        max,
        last,
        plot,
        value_axis: Some(ValueAxisSummary {
            min: data_domain.lo,
            max: data_domain.hi,
            manual: axis.manual,
        }),
        excluded: axes
            .as_ref()
            .map(|la| la.excluded)
            .filter(|e| e.non_positive > 0 || e.outside > 0)
            .map(|e| Excluded {
                non_positive: e.non_positive,
                outside: e.outside,
            }),
    };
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
    let line_of = |c: &Arc<Chunk>,
                   emphasis: Option<Emphasis>,
                   area: Option<Area>,
                   reveal: Option<Reveal>| {
        let n_shown = c.series.len().min(spec.max_series.min(MAX_LANES) as usize);
        choose_encoding(c.finite.map(Range64::from), axis.domain, plot.height * dpr).map(|enc| {
            let m = axis_map(&enc, axis.domain, plot.height);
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
                    .map(|s| dash_colour::series_colour_index(s.key_hash, &s.labels))
                    .collect(),
                lanes: None,
                emphasis,
                width_css: width_of(&spec.style) as f32,
                far: is_far(&enc, c.finite),
                area,
                reveal,
            }
        })
    };
    // A data crossfade (ADR-0039): the previous line under the new one, each composited at its
    // share of the 150 ms (the dim layer's compositing, every series unmatched); the axes, the
    // summary and the hover are the new data's from the first frame. The range morph's reveal
    // first sweeps the new line (and its area) in over the previous one, with a glowing head on
    // each series, then fades the previous one out under it.
    let fade_p = v
        .fade
        .as_ref()
        .and_then(|f| phase(f.now_ms - f.started_ms, f.sweep_ms).map(|p| (f, p)));
    let mut heads = Vec::new();
    let faded = |c: &Arc<Chunk>, alpha: f32| {
        let n_shown = c.series.len().min(spec.max_series.min(MAX_LANES) as usize);
        let mut e = emphasis(vec![false; n_shown], v.theme);
        e.dimmed = alpha;
        Some(e)
    };
    let own = || matched(chunk, shown, &v.selection).map(|m| emphasis(m, v.theme));
    let own_area = area_of(spec, shown, &v.selection, &None);
    // The draw style's shapes (T27-001, #406): in place of the Line item's strokes (dash, dot,
    // bars, points only, no stroke), or a solid line's points over it.
    let mctx = MarksCtx {
        spec,
        plot: &plot,
        window,
        domain: axis.domain,
        theme: v.theme,
    };
    let own_matched = matched(chunk, shown, &v.selection);
    let styled = |c: &Arc<Chunk>,
                  st: Option<&Stacked>,
                  line: Option<MarkItem>,
                  alpha: f64,
                  m: Option<&[bool]>,
                  reveal_x_css: Option<f32>,
                  counted: bool|
     -> Vec<MarkItem> {
        if replaces_stroke(&spec.style) {
            let all = Parts {
                strokes: true,
                points: true,
            };
            return marks_item(&mctx, c, st, alpha, m, all, reveal_x_css, counted)
                .into_iter()
                .collect();
        }
        let mut items: Vec<MarkItem> = line.into_iter().collect();
        if spec.style.points != PointsMode::Never {
            let points = Parts {
                strokes: false,
                points: true,
            };
            items.extend(marks_item(
                &mctx,
                c,
                st,
                alpha,
                m,
                points,
                reveal_x_css,
                false,
            ));
        }
        items
    };
    // The styled fill of the new data (T27-003), before its strokes; none under bars (they take
    // the fill opacity as their own).
    let own_fill = |reveal_x_css: Option<f32>| {
        if spec.style.draw == DrawStyle::Bars {
            return None;
        }
        let ctx = FillCtx {
            spec,
            thresholds: lines_drawn,
            plot: &plot,
            window,
            domain: axis.domain,
            theme: v.theme,
        };
        let m = matched(chunk, shown, &v.selection);
        fill_item(
            &ctx,
            chunk,
            shown,
            stacked.as_deref(),
            m.as_deref(),
            reveal_x_css,
        )
    };
    match fade_p {
        Some((f, Phase::Sweep(e))) => {
            // The previous line in full (no area), the new one left of the sweep.
            let x = plot.x + e * plot.width;
            let prev = scaled_prev(spec, &f.prev, f.prev_stacked.as_ref(), axes.as_ref());
            let prev_c = prev.as_ref().map_or(&f.prev, |s| &s.chunk);
            let prev_line = line_of(prev_c, None, None, None);
            list.items.extend(styled(
                prev_c,
                prev.as_deref(),
                prev_line,
                1.0,
                None,
                None,
                false,
            ));
            list.items.extend(own_fill(Some(x as f32)));
            let rv = Reveal {
                x_css: x as f32,
                head: true,
            };
            let line = line_of(chunk, own(), own_area, Some(rv));
            list.items.extend(styled(
                chunk,
                stacked.as_deref(),
                line,
                1.0,
                own_matched.as_deref(),
                Some(x as f32),
                true,
            ));
            let t = window.lo + e * (window.hi - window.lo);
            let pal = series_palette(v.theme);
            let colours: Vec<_> = chunk.series[..shown]
                .iter()
                .map(|s| {
                    pal[usize::from(dash_colour::series_colour_index(s.key_hash, &s.labels)) % 8]
                })
                .collect();
            heads = head_shapes(chunk, &colours, &axis, &plot, x, t);
        }
        Some((f, Phase::Fade { t, after_sweep })) => {
            let t = t as f32;
            let prev_st = scaled_prev(spec, &f.prev, f.prev_stacked.as_ref(), axes.as_ref());
            let prev = prev_st.as_ref().map_or(&f.prev, |s| &s.chunk);
            let prev_line = line_of(prev, faded(prev, 1.0 - t), None, None);
            list.items.extend(styled(
                prev,
                prev_st.as_deref(),
                prev_line,
                f64::from(1.0 - t),
                None,
                None,
                false,
            ));
            list.items.extend(own_fill(None));
            let (line, alpha) = if after_sweep {
                (line_of(chunk, own(), own_area, None), 1.0)
            } else {
                // No shaded area during a crossfade alone: the two areas would add up.
                (line_of(chunk, faded(chunk, t), None, None), f64::from(t))
            };
            list.items.extend(styled(
                chunk,
                stacked.as_deref(),
                line,
                alpha,
                own_matched.as_deref(),
                None,
                true,
            ));
        }
        None => {
            list.items.extend(own_fill(None));
            let line = line_of(chunk, own(), own_area, None);
            list.items.extend(styled(
                chunk,
                stacked.as_deref(),
                line,
                1.0,
                own_matched.as_deref(),
                None,
                true,
            ));
        }
    }
    // The layer marks (plan #68 C2c1 §4.2, C2c2 §4.2): the selection band, thresholds, then events
    // (Canvas 2D's order), over the series and under the hover overlay; inside the plot by
    // construction.
    let mut shapes: Vec<_> = selection_band(&plot, window, &v.selection, v.dpr, v.theme)
        .into_iter()
        .collect();
    shapes.extend(threshold_shapes(&axis, lines_drawn, v.theme));
    shapes.extend(event_shapes(&plot, window, &v.events, axis.manual, v.theme));
    shapes.extend(heads);
    if !shapes.is_empty() {
        list.items.push(MarkItem::Overlay { shapes });
    }
    // A hard limit (T27-006) clips the marks to the plot as the pin does.
    if axis.manual || axes.as_ref().is_some_and(|la| la.fixed) {
        list.clip = Some(rect(&plot));
    }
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
    };
    let pick = crate::hover::PickSnap {
        chunk: chunk.clone(),
        shown: shown as u32,
        view: window,
        axis,
        raw: stacked.as_ref().map(|s| s.raw.clone()),
    };
    Built {
        list,
        summary: Some(summary),
        stage: Some(stage),
        pick: Some(std::sync::Arc::new(pick)),
        axes: axes.map(Arc::new),
    }
}

/// The id bits a stack built here (no cached [`Stacked`]) gives its chunk: the source's id with bit
/// 62 set, and bit 61 for percent, so the renderer's caches never mix it with another stack.
const STACK_ID_BIT: u64 = 1 << 62;
const PERCENT_ID_BIT: u64 = 1 << 61;
/// Bit 60: the negative-Y transform (#406).
const NEGATE_ID_BIT: u64 = 1 << 60;
/// Bit 59: the missing-data handling (#407), with bits 40 to 58 from its settings.
const MISSING_ID_BIT: u64 = 1 << 59;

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
    if !crate::style::transforms_values(&spec.style) {
        return None;
    }
    let st = spec.style.stack.as_ref();
    if let Some(c) = cached.filter(|c| c.built_for(source.id, &spec.style)) {
        return Some(c.clone());
    }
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
    let shown = source
        .series
        .len()
        .min(spec.max_series.min(MAX_LANES) as usize);
    let id = dash_wire::ChunkId(source.id.0 ^ bits);
    stack_chunk(source, shown, &spec.style, id).map(Arc::new)
}

/// The crossfade's previous data as drawn (`stacked_of`), in the current axes' plot units when
/// they need it (T27-006).
fn scaled_prev(
    spec: &crate::spec::LineSpec,
    prev: &Arc<Chunk>,
    cached: Option<&Arc<Stacked>>,
    axes: Option<&LineAxes>,
) -> Option<Arc<Stacked>> {
    let st = stacked_of(spec, prev, cached);
    match axes {
        Some(la) if needs_scaling(la) => {
            let c = st.as_ref().map_or(prev, |s| &s.chunk);
            scale_chunk(c, st.as_deref(), la, spec, scaled_id(c.id, la)).map(Arc::new)
        }
        _ => st,
    }
}

/// What a styled fill reads of the frame.
struct FillCtx<'a> {
    spec: &'a crate::spec::LineSpec,
    /// The thresholds in the plot's units (T27-006: the left axis's scale).
    thresholds: &'a [crate::spec::ThresholdLine],
    plot: &'a PlotRect,
    window: Range64,
    domain: Range64,
    theme: dash_tokens::Theme,
}

/// The styled fill of the first `shown` series of `chunk` (T27-003): None unless the spec fills
/// with a value. Each series' band (from its stacked base, else the floor) in its colour, the
/// unmatched ones of a selection at `opacity.dimmed`; `scheme` paints each threshold step's piece
/// in its state colour.
fn fill_item(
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
    for s in 0..shown.min(chunk.series.len()) {
        let n = (chunk.offsets[s + 1] - chunk.offsets[s]) as usize;
        let ts: Vec<f64> = (0..n).map(|k| chunk.t_ms(s, k)).collect();
        let base = stacked
            .and_then(|st| st.bases.get(s))
            .and_then(|b| b.as_deref());
        let polys = band_polygons_in(
            &ts,
            chunk.series_values(s),
            base,
            c.window,
            c.plot,
            c.domain,
            c.spec.style.interpolation,
        );
        if polys.is_empty() {
            continue;
        }
        let meta = &chunk.series[s];
        let colour = pal[usize::from(dash_colour::series_colour_index(
            meta.key_hash,
            &meta.labels,
        )) % 8];
        let dim = matched.is_some_and(|m| !m.get(s).copied().unwrap_or(false));
        let mul = if dim {
            f64::from(dash_tokens::opacity::DIMMED)
        } else {
            1.0
        };
        if fv.gradient == Gradient::Scheme {
            let a = fv.opacity / 100.0 * mul;
            let pieces = scheme_pieces(
                &polys,
                c.thresholds,
                c.spec.threshold_direction,
                c.plot,
                c.domain,
            );
            for (poly, state) in pieces {
                let col = state.map_or(colour, |st| {
                    dash_tokens::colour(c.theme, crate::layer::state_role(st))
                });
                let paint = FillPaint {
                    top: (col, a),
                    bottom: (col, a),
                };
                paint_triangles(&[poly], &paint, c.plot, &mut vertices);
            }
            continue;
        }
        paint_triangles(&polys, &fill_paint(fv, colour, mul), c.plot, &mut vertices);
    }
    Some(MarkItem::Fill {
        vertices,
        reveal_x_css,
    })
}

/// What the draw-style shapes read of the frame.
struct MarksCtx<'a> {
    spec: &'a crate::spec::LineSpec,
    plot: &'a PlotRect,
    window: Range64,
    domain: Range64,
    theme: dash_tokens::Theme,
}

/// The draw-style shapes of the shown series of `chunk` (T27-001, `draw_style::style_shapes`), each
/// at `alpha` of its colour (× `opacity.dimmed` when a selection leaves it unmatched), as one Marks
/// item clipped to the plot; None when nothing is drawn and the item stands for no Line.
#[allow(clippy::too_many_arguments)]
fn marks_item(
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
    let pal = series_palette(m.theme);
    let mut shapes = Vec::new();
    // Points over a plain line with `auto`: decided before the times are gathered (a dense series,
    // the common case, draws none and allocates nothing).
    let auto_only = !parts.strokes
        && m.spec.style.draw == DrawStyle::Line
        && m.spec.style.points == PointsMode::Auto;
    for s in 0..shown {
        let n = (chunk.offsets[s + 1] - chunk.offsets[s]) as usize;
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
            continue;
        }
        let ts: Vec<f64> = (0..n).map(|k| chunk.t_ms(s, k)).collect();
        let base = stacked
            .and_then(|st| st.bases.get(s))
            .and_then(|b| b.as_deref());
        let meta = &chunk.series[s];
        let colour = pal[usize::from(dash_colour::series_colour_index(
            meta.key_hash,
            &meta.labels,
        )) % 8];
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
        style_shapes(
            &mut shapes,
            &series,
            &m.spec.style,
            m.window,
            m.plot,
            m.domain,
            parts,
        );
    }
    if shapes.is_empty() && !counted {
        return None;
    }
    Some(MarkItem::Marks {
        series: if counted { shown as u32 } else { 0 },
        shapes,
        clip: rect(m.plot),
        reveal_x_css,
    })
}
