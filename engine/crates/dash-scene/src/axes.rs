//! A line's value axes on the engine (T27-006; #408 on #69 Part 1's per-group axes): the scale,
//! soft and hard limits, decimals, placement and label of each axis group's `AxisSpec`.
//!
//! `build` splits the series into the left and the right group (#69 Part 1: a series is on the
//! right when a right axis is specified and its `seriesStyle` says `right`), each drawn on its own
//! axis. An axis whose spec is plain (linear, no limits, the unit's digits, `auto`;
//! [`AxisSpec::is_plain`]) keeps #69 Part 1's axis; any other is a `dash_axes::scale` model over
//! its group's drawn data ([`group_model`]), laid out as a [`ValueAxis`] in its scale units
//! ([`primary_axis`], [`second_axis`]). Each group's series are drawn in their axis's scale units
//! ([`scale_groups`]): the same linear y mapping over the axis's [lo, hi] then serves the line,
//! fill, shapes, hover and the 3D lanes of the group. The values an axis does not show (≤ 0 on log,
//! outside a hard limit) are counted for the summary ([`exclusions`]).
//!
//! An axis's label is drawn level above its tick labels (left-aligned at the frame's left edge for
//! the left axis, right-aligned at the plot's right edge for the right one), in a band of one label
//! line and `space.1` above the plot ([`title_band`]); both renderers draw it so.

use std::sync::Arc;

use dash_axes::scale::{AxisInput, AxisModel, AxisScale, Exclusions, axis_exclusions, to_scale};
use dash_axes::{AxisLabel, Band, PlotRect, ValueAxis, VisKind, label_height, label_width};
use dash_scales::Range64;
use dash_wire::{Chunk, ChunkBuilder, ChunkId};

use crate::spec::{AxisSide, AxisSpec, LineSpec, Placement, ThresholdLine};
use crate::style::Stacked;

fn tok(x: f32) -> f64 {
    x.to_string().parse().unwrap_or(f64::from(x))
}

/// The spec's axis of `side` (the first one).
pub fn axis_of(spec: &LineSpec, side: AxisSide) -> Option<&AxisSpec> {
    spec.axes.iter().find(|a| a.side == side)
}

/// The unit of the axis on `side` (ADR-0071, #421): its spec's `unit`, else the line's.
pub fn unit_of(spec: &LineSpec, side: AxisSide) -> &dash_units::Unit {
    axis_of(spec, side)
        .and_then(|a| a.unit.as_ref())
        .unwrap_or(&spec.unit)
}

/// Whether `a` needs a scale model (it is specified and not plain).
pub fn modelled(a: Option<&AxisSpec>) -> bool {
    a.is_some_and(|a| !a.is_plain())
}

/// Whether `a` draws its tick band (absent or `auto`).
pub fn visible(a: Option<&AxisSpec>) -> bool {
    a.is_none_or(|a| a.placement != Placement::Hidden)
}

/// The label (title) of `a` when it is drawn: visible and not empty.
pub fn title_of(a: Option<&AxisSpec>) -> Option<&str> {
    a.filter(|a| a.placement != Placement::Hidden && !a.label.is_empty())
        .map(|a| a.label.as_str())
}

/// The title band above the plot: one label line and `space.1` when an axis drawn has a label.
pub fn title_band(titled: bool) -> f64 {
    if titled {
        label_height() + tok(dash_tokens::space::S_1)
    } else {
        0.0
    }
}

/// The y of the titles' middle: in the title band, just above the plot.
pub fn title_y(plot: &PlotRect) -> f64 {
    plot.y - tok(dash_tokens::space::S_1) - label_height() / 2.0
}

/// The finite and the positive extent of the first `n` series of `c` (inside `fit` when given).
pub fn extents(c: &Chunk, n: usize, fit: Option<Range64>) -> (Option<Range64>, Option<Range64>) {
    let (mut min, mut max) = (f64::INFINITY, f64::NEG_INFINITY);
    let (mut pmin, mut pmax) = (f64::INFINITY, f64::NEG_INFINITY);
    for s in 0..n.min(c.series.len()) {
        for (k, &v) in c.series_values(s).iter().enumerate() {
            if !v.is_finite() {
                continue;
            }
            let t = c.t_ms(s, k);
            if fit.is_some_and(|f| !(t >= f.lo && t <= f.hi)) {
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

/// What [`group_model`] reads of a group.
#[derive(Clone, Debug)]
pub struct GroupIn<'a> {
    pub axis: &'a AxisSpec,
    /// The group's chunk (data units) and how many of its series the axis is scaled to (the ones
    /// the 2D view draws, so the morph's 2D endpoint is the 2D picture; a late group's all).
    pub chunk: &'a Chunk,
    pub scaled: usize,
    pub fit: Option<Range64>,
    /// The pin (#93; the primary axis only), data units.
    pub pin: Option<Range64>,
    /// The thresholds (the primary axis only).
    pub thresholds: &'a [ThresholdLine],
    /// A negated linear line keeps 0 at the top of its auto domain (T27-005).
    pub negate: bool,
    pub height: f64,
    pub unit: &'a dash_units::Unit,
}

/// The `dash_axes::scale` model of a group's axis over its drawn data (TS `resolveAxis`).
pub fn group_model(g: &GroupIn<'_>) -> AxisModel {
    let (all, positive) = extents(g.chunk, g.scaled, g.fit);
    let linear = g.axis.scale == AxisScale::Linear;
    let extent = with_lines(all, g.thresholds, false).map(|e| {
        if linear && g.negate && e.hi < 0.0 {
            Range64 { lo: e.lo, hi: 0.0 }
        } else {
            e
        }
    });
    let spec = g.axis.scale_spec();
    dash_axes::scale::resolve_axis(&AxisInput {
        spec: Some(&spec),
        pin: g.pin,
        extent,
        positive: with_lines(positive, g.thresholds, true),
        height: g.height,
        label_height: label_height(),
        base: dash_units::tick_base(g.unit),
    })
}

/// The tick texts of `m` under `a`'s decimals.
fn texts(m: &AxisModel, a: &AxisSpec, unit: &dash_units::Unit) -> Vec<String> {
    dash_units::tick_texts(&m.ticks, unit, a.decimals)
}

/// What [`primary_axis`] reads.
#[derive(Clone, Debug)]
pub struct PrimaryIn<'a> {
    pub model: &'a AxisModel,
    pub axis: &'a AxisSpec,
    pub css_w: f64,
    pub css_h: f64,
    /// The event band plus the title band.
    pub top_band: f64,
    /// The alert lanes' band under the plot (#526 part B; 0 in 3D).
    pub lane_band: f64,
    pub band: Band,
    pub unit: &'a dash_units::Unit,
    pub manual: bool,
}

/// The primary axis of a modelled group laid out as `value_axis` lays out today's: its band
/// measured (at least `min_value_band`) or held, none when hidden; the domain, ticks and label
/// positions in scale units, the labels in data units (with the axis's decimals).
pub fn primary_axis(p: &PrimaryIn<'_>) -> ValueAxis {
    let shown = visible(Some(p.axis));
    let mut texts = if shown {
        texts(p.model, p.axis, p.unit)
    } else {
        Vec::new()
    };
    let band_w = if !shown {
        0.0
    } else {
        match p.band {
            Band::Measure => {
                let w = label_width(&texts).max(dash_axes::min_value_band(VisKind::Line, p.unit));
                dash_axes::band_or_none(VisKind::Line, p.css_w, w, &mut texts)
            }
            Band::Fixed(w) => w,
        }
    };
    let plot = dash_axes::layout_plot(
        VisKind::Line,
        p.css_w,
        p.css_h,
        band_w,
        p.top_band,
        p.lane_band,
    );
    let mut axis = ValueAxis {
        plot,
        domain: Range64 {
            lo: p.model.lo,
            hi: p.model.hi,
        },
        ticks: if shown {
            p.model.at.clone()
        } else {
            Vec::new()
        },
        labels: Vec::new(),
        manual: p.manual,
        band_w,
    };
    axis.labels = p
        .model
        .at
        .iter()
        .zip(texts)
        .map(|(u, text)| {
            let fits = label_width(std::slice::from_ref(&text)) <= band_w;
            AxisLabel {
                y_css: axis.y(*u),
                text,
                fits,
            }
        })
        .collect();
    axis
}

/// The second axis of a modelled group (#69 Part 1's `forms::right_axis` with the model): its
/// ticks over the left axis's plot height; the plot gives up its label band (none when hidden).
pub fn second_axis(
    left: &mut ValueAxis,
    model: &AxisModel,
    a: &AxisSpec,
    unit: &dash_units::Unit,
) -> ValueAxis {
    let shown = visible(Some(a));
    let mut texts = if shown {
        texts(model, a, unit)
    } else {
        Vec::new()
    };
    let mut band = if shown { label_width(&texts) } else { 0.0 };
    if shown {
        let take = band + tok(dash_tokens::size::CHART_TICK) + tok(dash_tokens::space::S_1);
        match dash_axes::plot_beside(left.plot.width, take, &mut texts) {
            Some(w) => left.plot.width = w,
            None => band = 0.0,
        }
    }
    let mut ra = ValueAxis {
        plot: left.plot,
        domain: Range64 {
            lo: model.lo,
            hi: model.hi,
        },
        ticks: if shown { model.at.clone() } else { Vec::new() },
        labels: Vec::new(),
        manual: false,
        band_w: band,
    };
    ra.labels = model
        .at
        .iter()
        .zip(texts)
        .map(|(u, text)| AxisLabel {
            y_css: ra.y(*u),
            text,
            fits: true,
        })
        .collect();
    ra
}

/// Whether a model draws its group off the data units: a log or symlog scale, or (in 3D, where the
/// plot's clip does not reach the lanes) a hard limit.
pub fn transforms(m: &AxisModel, three_d: bool) -> bool {
    m.scale != AxisScale::Linear || (three_d && m.fixed)
}

/// `v` as its group draws it: in `m`'s scale units; NaN outside a hard limit when `clip`.
pub(crate) fn drawn(v: f64, m: &AxisModel, clip: bool) -> f64 {
    if clip && m.fixed && v.is_finite() && (v < m.min || v > m.max) {
        return f64::NAN;
    }
    to_scale(v, m.scale)
}

/// The id bits of a chunk drawn in scale units: bit 57 and 30 bits of an FNV-1a hash of each
/// group's scale, domain and clip and of each series' group, over its source's id.
pub fn scaled_id(
    source: ChunkId,
    models: &[Option<&AxisModel>],
    group: &[u8],
    clip: bool,
) -> ChunkId {
    let mut h: u64 = 0xcbf2_9ce4_8422_2325;
    let mut eat = |w: u64| {
        for byte in w.to_le_bytes() {
            h ^= u64::from(byte);
            h = h.wrapping_mul(0x0100_0000_01b3);
        }
    };
    for m in models.iter().flatten() {
        let (k, p) = match m.scale {
            AxisScale::Linear => (0, 0),
            AxisScale::Log { base } => (1, base.to_bits()),
            AxisScale::Symlog { linear_threshold } => (2, linear_threshold.to_bits()),
        };
        eat(k);
        eat(p);
        eat(m.lo.to_bits());
        eat(m.hi.to_bits());
    }
    eat(u64::from(clip));
    for g in group {
        eat(u64::from(*g));
    }
    ChunkId(source.0 ^ (1 << 57) ^ ((h & 0x3fff_ffff) << 20))
}

/// The drawn chunk `c` (with `stacked`'s bases, or none) with each series `s` in the scale units of
/// `models[group[s]]` (a series of no model unchanged; NaN outside a hard limit when `clip`), as a
/// [`Stacked`] whose raw values are the data's (`stacked`'s raw, else `c`'s values); None when a
/// series cannot be rebuilt.
pub fn scale_groups(
    c: &Chunk,
    stacked: Option<&Stacked>,
    models: &[Option<&AxisModel>],
    group: &[u8],
    clip: bool,
    id: ChunkId,
) -> Option<Stacked> {
    let mut b = ChunkBuilder::explicit(id);
    let mut bases = Vec::with_capacity(c.series.len());
    for s in 0..c.series.len() {
        let m = group
            .get(s)
            .and_then(|g| models.get(usize::from(*g)))
            .copied()
            .flatten();
        let map = |v: f64| m.map_or(v, |m| drawn(v, m, clip));
        // A log axis has no 0: the first pile of a stack stands on the axis's floor (T27-004, #883).
        let map_base = |v: f64| match m {
            Some(m) if matches!(m.scale, AxisScale::Log { .. }) && v <= 0.0 => m.lo,
            _ => map(v),
        };
        let n = (c.offsets[s + 1] - c.offsets[s]) as usize;
        let times: Vec<f64> = (0..n).map(|k| c.t_ms(s, k)).collect();
        let values: Vec<f64> = c.series_values(s).iter().map(|v| map(*v)).collect();
        b.push_series(c.series[s].clone(), Some(&times), &values)
            .ok()?;
        let base = stacked
            .and_then(|st| st.bases.get(s))
            .and_then(|b| b.as_ref())
            .map(|b| b.iter().map(|v| map_base(*v)).collect::<Vec<f64>>());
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
        axes: stacked.map(|st| st.axes.clone()).unwrap_or_default(),
        shown: stacked.map_or(0, |st| st.shown),
        own: stacked.map_or(0, |st| st.own),
    })
}

/// The values the group's axis `m` does not show (TS `axisExclusions`), over the first `n` series
/// of its chunk `c` (data units) in `window`, added to `out`.
pub fn exclusions(
    c: &Chunk,
    n: usize,
    window: Range64,
    m: &AxisModel,
    pinned: bool,
    out: &mut Exclusions,
) {
    for s in 0..n.min(c.series.len()) {
        let vs = c.series_values(s);
        let samples = (0..vs.len()).map(|k| (c.t_ms(s, k), vs[k]));
        axis_exclusions(samples, window, m, pinned, out);
    }
}

/// The thresholds in the primary axis's scale units (where they are drawn).
pub fn lines_in_scale(lines: &[ThresholdLine], scale: AxisScale) -> Vec<ThresholdLine> {
    lines
        .iter()
        .map(|l| ThresholdLine {
            value: l.value.map(|v| to_scale(v, scale)),
            ..l.clone()
        })
        .collect()
}
