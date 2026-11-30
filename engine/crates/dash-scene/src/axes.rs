//! A line's value axes on the engine (T27-006; #408): the Rust mirror of the client's
//! `canvas2d/axesLayout.ts` (`usesAxes`, `seriesSide`, `lineAxes`, `scaledFrame`,
//! `linesInPlotUnits`): which side each series is drawn on, the left and right axis models of
//! `dash_axes::scale` over the drawn data, their layout beside the plot (`dash_axes::lay_out_sides`),
//! what they do not show, and the drawn chunk in the left axis's plot units.
//!
//! The plot-units chunk ([`scale_chunk`]) keeps the drawn chunk's shape: each series' values (and
//! its stacked bases) through `plot_units` on its side's axis, its raw values in data units (the
//! hover reads them), so the Line, Fill and Marks items, the hover and the 3D forms (#69, #410)
//! draw it with the one linear y mapping of the left axis. It is rebuilt by each build that needs
//! it (a log or symlog left axis, or a series on the right), under an id derived from its source and
//! domains, so the renderer's caches keep it while the domains hold.

use std::sync::Arc;

use dash_axes::scale::{
    AxisInput, AxisModel, AxisSpec, Exclusions, Side, axis_exclusions, plot_units, resolve_axis,
    to_scale,
};
use dash_axes::{Band, Sides, SidesIn, VisKind, label_height, lay_out_sides, layout_plot};
use dash_scales::Range64;
use dash_tokens::Rgba8;
use dash_wire::{Chunk, ChunkBuilder, ChunkId};

use crate::spec::{LineSpec, ThresholdLine};
use crate::style::{SeriesAxis, Stacked};

/// TS `seriesSide`: a series' side, from its `seriesStyle` axis, else the spec style's; `hidden`
/// is left.
pub fn series_side(spec: &LineSpec, key_hash: u64) -> Side {
    let key = format!("{key_hash:016x}");
    let axis = spec
        .series_style
        .get(&key)
        .map_or(spec.style.axis, |s| s.axis);
    if axis == SeriesAxis::Right {
        Side::Right
    } else {
        Side::Left
    }
}

/// TS `usesAxes`: the spec has axes or a series bound right.
pub fn uses_axes(spec: &LineSpec) -> bool {
    !spec.axes.is_empty()
        || spec.style.axis == SeriesAxis::Right
        || spec
            .series_style
            .values()
            .any(|s| s.axis == SeriesAxis::Right)
}

/// The stored axis of `side` (the first one).
fn axis_of(spec: &LineSpec, side: Side) -> Option<&AxisSpec> {
    spec.axes.iter().find(|a| a.side == side)
}

/// A line's laid-out axes.
#[derive(Clone, Debug, PartialEq)]
pub struct LineAxes {
    /// The left axis's layout: `sides.axis` maps plot units.
    pub sides: Sides,
    pub left: AxisModel,
    pub right: Option<AxisModel>,
    /// Each axis's colour when both are drawn (VIZ-019): its first series' palette colour.
    pub left_colour: Option<Rgba8>,
    pub right_colour: Option<Rgba8>,
    /// A hard limit fixes an axis: the marks are clipped to the plot.
    pub fixed: bool,
    pub excluded: Exclusions,
    /// Per series of the chunk: its side.
    pub side_of: Vec<Side>,
}

impl LineAxes {
    /// The left axis's domain in data units (the summary, the stage, the pin).
    pub fn data(&self) -> Range64 {
        Range64 {
            lo: self.left.min,
            hi: self.left.max,
        }
    }
}

/// The finite and the positive extent of the series `which` of `c` (inside `fit` when given).
fn extents(c: &Chunk, which: &[usize], fit: Option<Range64>) -> (Option<Range64>, Option<Range64>) {
    let (mut min, mut max) = (f64::INFINITY, f64::NEG_INFINITY);
    let (mut pmin, mut pmax) = (f64::INFINITY, f64::NEG_INFINITY);
    for &s in which {
        for (k, &v) in c.series_values(s).iter().enumerate() {
            let t = c.t_ms(s, k);
            if fit.is_some_and(|f| !(t >= f.lo && t <= f.hi)) {
                continue;
            }
            if !v.is_finite() {
                continue;
            }
            min = min.min(v);
            max = max.max(v);
            if v > 0.0 {
                pmin = pmin.min(v);
                pmax = pmax.max(v);
            }
        }
    }
    let r = |lo: f64, hi: f64| (lo != f64::INFINITY).then_some(Range64 { lo, hi });
    (r(min, max), r(pmin, pmax))
}

/// TS `withLines`: `e` widened to every finite threshold (> 0 on log).
fn with_lines(e: Option<Range64>, lines: &[ThresholdLine], log: bool) -> Option<Range64> {
    let (mut lo, mut hi) = e.map_or((f64::INFINITY, f64::NEG_INFINITY), |e| (e.lo, e.hi));
    for v in lines.iter().filter_map(|l| l.value) {
        if !v.is_finite() || (log && v.partial_cmp(&0.0) != Some(std::cmp::Ordering::Greater)) {
            continue;
        }
        lo = lo.min(v);
        hi = hi.max(v);
    }
    (lo != f64::INFINITY).then_some(Range64 { lo, hi })
}

/// What [`line_axes`] reads.
#[derive(Clone, Debug)]
pub struct LineAxesIn<'a> {
    pub spec: &'a LineSpec,
    /// The drawn chunk, data units (stacked, negated, its missing data handled).
    pub chunk: &'a Chunk,
    pub shown: usize,
    pub css_w: f64,
    pub css_h: f64,
    pub event_band: f64,
    pub band: Band,
    pub pin: Option<Range64>,
    pub fit: Option<Range64>,
    pub window: Range64,
    pub unit: &'a dash_units::Unit,
    pub theme: dash_tokens::Theme,
}

/// TS `lineAxes`: the axes of the drawn chunk, laid out (see the module comment).
pub fn line_axes(a: &LineAxesIn<'_>) -> LineAxes {
    let spec = a.spec;
    let side_of: Vec<Side> = a
        .chunk
        .series
        .iter()
        .map(|m| series_side(spec, m.key_hash))
        .collect();
    let shown = a.shown.min(a.chunk.series.len());
    let left_idx: Vec<usize> = (0..shown).filter(|s| side_of[*s] == Side::Left).collect();
    let right_idx: Vec<usize> = (0..shown).filter(|s| side_of[*s] == Side::Right).collect();
    let left_spec = axis_of(spec, Side::Left);
    let right_spec = axis_of(spec, Side::Right);
    let height = layout_plot(VisKind::Line, a.css_w, a.css_h, 0.0, a.event_band).height;
    let base = dash_units::tick_base(a.unit);
    let (all, positive) = extents(a.chunk, &left_idx, a.fit);
    let l_all = with_lines(all, &spec.thresholds, false);
    // A negated linear line keeps 0 at the top of its auto domain (T27-005).
    let linear = left_spec.is_none_or(|s| s.scale == dash_axes::scale::AxisScale::Linear);
    let l_extent = l_all.map(|e| {
        if linear && spec.style.negate_y && e.hi < 0.0 {
            Range64 { lo: e.lo, hi: 0.0 }
        } else {
            e
        }
    });
    let left = resolve_axis(&AxisInput {
        spec: left_spec,
        pin: a.pin,
        extent: l_extent,
        positive: with_lines(positive, &spec.thresholds, true),
        height,
        label_height: label_height(),
        base,
    });
    let right = (!right_idx.is_empty()).then(|| {
        let (all, positive) = extents(a.chunk, &right_idx, a.fit);
        resolve_axis(&AxisInput {
            spec: right_spec,
            pin: None,
            extent: all,
            positive,
            height,
            label_height: label_height(),
            base,
        })
    });
    let sides = lay_out_sides(&SidesIn {
        kind: VisKind::Line,
        css_w: a.css_w,
        css_h: a.css_h,
        event_band: a.event_band,
        band: a.band,
        unit: a.unit,
        left: &left,
        left_spec,
        right: right.as_ref(),
        right_spec,
        manual: a.pin.is_some(),
    });
    let both = sides.left_visible && sides.right_labels.is_some();
    let pal = dash_tokens::series_palette(a.theme);
    let colour = |idx: &[usize]| {
        idx.first().map(|s| {
            let m = &a.chunk.series[*s];
            pal[usize::from(dash_colour::series_colour_index(m.key_hash, &m.labels)) % 8]
        })
    };
    let mut excluded = Exclusions::default();
    let samples = |s: usize| {
        let n = (a.chunk.offsets[s + 1] - a.chunk.offsets[s]) as usize;
        let vs = a.chunk.series_values(s);
        (0..n).map(move |k| (a.chunk.t_ms(s, k), vs[k]))
    };
    for &s in &left_idx {
        axis_exclusions(samples(s), a.window, &left, a.pin.is_some(), &mut excluded);
    }
    if let Some(r) = &right {
        for &s in &right_idx {
            axis_exclusions(samples(s), a.window, r, false, &mut excluded);
        }
    }
    LineAxes {
        fixed: left.fixed || right.as_ref().is_some_and(|r| r.fixed),
        left_colour: if both { colour(&left_idx) } else { None },
        right_colour: if both { colour(&right_idx) } else { None },
        sides,
        left,
        right,
        excluded,
        side_of,
    }
}

/// TS `linesInPlotUnits`: the thresholds on the left axis in plot units.
pub fn lines_in_plot_units(lines: &[ThresholdLine], la: &LineAxes) -> Vec<ThresholdLine> {
    lines
        .iter()
        .map(|l| ThresholdLine {
            value: l.value.map(|v| to_scale(v, la.left.scale)),
            ..l.clone()
        })
        .collect()
}

/// Whether the drawn chunk needs [`scale_chunk`]: a non-linear left axis or a series on the right.
pub fn needs_scaling(la: &LineAxes) -> bool {
    la.left.scale != dash_axes::scale::AxisScale::Linear || la.right.is_some()
}

/// The id bits of a plot-units chunk: bit 57 and 30 bits of an FNV-1a hash of its scales, domains
/// and sides, over its source's id.
pub fn scaled_id(source: ChunkId, la: &LineAxes) -> ChunkId {
    let mut h: u64 = 0xcbf2_9ce4_8422_2325;
    let mut eat = |w: u64| {
        for byte in w.to_le_bytes() {
            h ^= u64::from(byte);
            h = h.wrapping_mul(0x0100_0000_01b3);
        }
    };
    let scale_bits = |s: dash_axes::scale::AxisScale| match s {
        dash_axes::scale::AxisScale::Linear => (0, 0),
        dash_axes::scale::AxisScale::Log { base } => (1, base.to_bits()),
        dash_axes::scale::AxisScale::Symlog { linear_threshold } => (2, linear_threshold.to_bits()),
    };
    for m in std::iter::once(&la.left).chain(la.right.as_ref()) {
        let (k, p) = scale_bits(m.scale);
        eat(k);
        eat(p);
        eat(m.lo.to_bits());
        eat(m.hi.to_bits());
    }
    for s in &la.side_of {
        eat(u64::from(*s == Side::Right));
    }
    ChunkId(source.0 ^ (1 << 57) ^ ((h & 0x3fff_ffff) << 20))
}

/// TS `scaledFrame`: the drawn chunk `c` (with `stacked`'s bases, or none) in plot units, as a
/// [`Stacked`] whose raw values are the data's (`stacked`'s raw, else `c`'s values); None when a
/// series cannot be rebuilt.
pub fn scale_chunk(
    c: &Chunk,
    stacked: Option<&Stacked>,
    la: &LineAxes,
    spec: &LineSpec,
    id: ChunkId,
) -> Option<Stacked> {
    let mut b = ChunkBuilder::explicit(id);
    let mut bases = Vec::with_capacity(c.series.len());
    for s in 0..c.series.len() {
        let axis = match (series_side(spec, c.series[s].key_hash), &la.right) {
            (Side::Right, Some(r)) => r,
            _ => &la.left,
        };
        let map = |v: f64| plot_units(v, axis, &la.left);
        let n = (c.offsets[s + 1] - c.offsets[s]) as usize;
        let times: Vec<f64> = (0..n).map(|k| c.t_ms(s, k)).collect();
        let values: Vec<f64> = c.series_values(s).iter().map(|v| map(*v)).collect();
        b.push_series(c.series[s].clone(), Some(&times), &values)
            .ok()?;
        let base = stacked
            .and_then(|st| st.bases.get(s))
            .and_then(|b| b.as_ref())
            .map(|b| b.iter().map(|v| map(*v)).collect::<Vec<f64>>());
        bases.push(base);
    }
    let raw: Arc<[f64]> =
        stacked.map_or_else(|| Arc::from(c.values.as_slice()), |st| st.raw.clone());
    Some(Stacked {
        source: c.id,
        style: stacked.and_then(|st| st.style.clone()),
        negate: stacked.is_some_and(|st| st.negate),
        nulls: stacked.map_or(crate::interpolation::Nulls::Gap, |st| st.nulls),
        gap_above_ms: stacked.and_then(|st| st.gap_above_ms),
        chunk: Arc::new(b.finish()),
        bases,
        raw,
        percent: stacked.is_some_and(|st| st.percent),
    })
}
