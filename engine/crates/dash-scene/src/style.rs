//! Line styles (T27 §4.2, T27-003, T27-004, T27-010; #405): the spec's `style`, the stacks and the
//! styled fill's bands, the Rust mirror of the client's `vis/style.ts` (`stackSeries`) and
//! `canvas2d/fill.ts` (`bandPolygons`, `fillPaint`, `hueShift`, `schemePieces`), operation for
//! operation in f64, checked against the same `engine/fixtures/style-stack.json` and
//! `style-bands.json`.
//!
//! The stacks build on the CPU in the render worker (L2): each group in legend order on the union
//! of its sample times; a value that is not finite adds 0 and leaves its own top NaN; `percent`
//! divides by the group's sum of |v| (×100; a sum of 0 gives 0); a value ≥ 0 piles up from 0, one
//! < 0 down from 0. The band of each series runs from its base (a stacked series' bottom, else the
//! plot's floor) to its line over each of the line's joins, split where its top crosses its base
//! and clipped to the plot. The stacked bands stay in data space ([`Stacked`]: times, tops, bases)
//! so the 3D depth layers of T27 §4.3 (#69, #410) can place each layer at its own z.

use std::sync::Arc;

use dash_axes::PlotRect;
use dash_scales::{Range64, tick_y};
use dash_tokens::Rgba8;
use dash_wire::{Chunk, ChunkBuilder, ChunkId, SeriesMeta};

use crate::interpolation::{
    BandJoin, Interpolation, Nulls, gap_above_of, interpolate_joins, missing_data_changed,
    transforms_missing, zero_nulls,
};
use crate::spec::{ThresholdLine, ThresholdState};

/// A fill's gradient (T27-003).
#[derive(Clone, Copy, Debug, PartialEq, Eq, serde::Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Gradient {
    None,
    Opacity,
    Hue,
    Scheme,
}

/// A styled fill: `opacity` 0–100 and its gradient.
#[derive(Clone, Copy, Debug, PartialEq, serde::Deserialize)]
pub struct FillValue {
    pub opacity: f64,
    pub gradient: Gradient,
}

/// TS `FillStyle`: `'auto'` (the ADR-0036 area), `null` (none) or a value.
#[derive(Clone, Copy, Debug, Default, PartialEq)]
pub enum Fill {
    #[default]
    Auto,
    None,
    Value(FillValue),
}

impl<'de> serde::Deserialize<'de> for Fill {
    fn deserialize<D: serde::Deserializer<'de>>(d: D) -> Result<Self, D::Error> {
        #[derive(serde::Deserialize)]
        #[serde(untagged)]
        enum Wire {
            Auto(AutoTag),
            Value(FillValue),
        }
        #[derive(serde::Deserialize)]
        enum AutoTag {
            #[serde(rename = "auto")]
            Auto,
        }
        Ok(match Option::<Wire>::deserialize(d)? {
            None => Fill::None,
            Some(Wire::Auto(AutoTag::Auto)) => Fill::Auto,
            Some(Wire::Value(v)) => Fill::Value(v),
        })
    }
}

/// A stack's mode (T27-004).
#[derive(Clone, Copy, Debug, PartialEq, Eq, serde::Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum StackMode {
    Normal,
    Percent,
    /// Nothing adds up: each series is filled as far as the group's first.
    Band,
}

/// TS `StackStyle`.
#[derive(Clone, Debug, PartialEq, Eq, serde::Deserialize)]
pub struct StackStyle {
    pub mode: StackMode,
    pub group: String,
}

/// TS `LineStyle` (T27 §5): the I-1 members, fill and stack (#405), and the I-2 draw members
/// (#406, [`crate::draw_style`]), each absent one at its seam default (today's picture).
#[derive(Clone, Debug, Default, PartialEq, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LineStyle {
    #[serde(default)]
    pub fill: Fill,
    #[serde(default)]
    pub stack: Option<StackStyle>,
    /// Absent = line.
    #[serde(default)]
    pub draw: crate::draw_style::DrawStyle,
    /// CSS px, 0–10; None = the `chart-line` token.
    #[serde(default)]
    pub width: Option<f64>,
    /// Absent or null = solid.
    #[serde(default)]
    pub dash: crate::draw_style::Dash,
    /// Absent = never (a board panel resolves its default, auto).
    #[serde(default)]
    pub points: crate::draw_style::PointsMode,
    /// The points' diameter, CSS px; None = 5.
    #[serde(default)]
    pub point_size: Option<f64>,
    /// T27-005: draw −v (hover keeps v).
    #[serde(default)]
    pub negate_y: bool,
    /// Absent = 0.8 of the step, centred.
    #[serde(default)]
    pub bar: crate::draw_style::BarStyle,
    /// Absent = linear (T27-002, #407).
    #[serde(default)]
    pub interpolation: crate::interpolation::Interpolation,
    /// Absent = gap.
    #[serde(default)]
    pub nulls: crate::interpolation::Nulls,
    /// Break a join between finite samples further apart than this, ms; None = never.
    #[serde(default)]
    pub gap_above_ms: Option<f64>,
}

/// Which way thresholds are worse (the `scheme` fill's steps): the line spec's
/// `thresholdDirection` (T27-007), one type for the threshold areas and the fill.
pub use crate::spec::ThresholdDirection as Direction;

/// One series' stack, as `stack_series` returns it: the drawn times and tops, the band's bases
/// (None: unstacked, the floor) and the series' own values on those times.
#[derive(Clone, Debug, PartialEq)]
pub struct StackedSeries {
    pub times: Vec<f64>,
    pub top: Vec<f64>,
    pub base: Option<Vec<f64>>,
    pub raw: Vec<f64>,
}

/// The sorted union of the members' times; the first member's when every member shares them.
fn union_times(members: &[&[f64]]) -> Vec<f64> {
    let first = members.first().copied().unwrap_or(&[]);
    if members.iter().all(|m| *m == first) {
        return first.to_vec();
    }
    let mut all: Vec<f64> = members.iter().flat_map(|m| m.iter().copied()).collect();
    all.sort_by(f64::total_cmp);
    all.dedup();
    all
}

/// `values` (on `own`) on `times`, a sorted superset of `own`: NaN where there is no sample.
fn on_times(own: &[f64], values: &[f64], times: &[f64]) -> Vec<f64> {
    if own == times {
        return values.to_vec();
    }
    let mut out = vec![f64::NAN; times.len()];
    let mut j = 0;
    for (k, t) in times.iter().enumerate() {
        if j >= own.len() {
            break;
        }
        if *t == own[j] {
            out[k] = values[j];
            j += 1;
        }
    }
    out
}

/// A series' times and values with its stack: the axis group it is on (0 left) and its mode and
/// group (None: unstacked); and whether it is negated (T27-005), its values those drawn.
pub type StackInput = (Vec<f64>, Vec<f64>, Option<(u8, StackStyle)>, bool);

/// TS `stackSeries`: each series' (times, values) with its stack (None: unstacked), in legend
/// order; groups are (axis, mode, group), so each axis piles on its own (T27-004). A 0 of a negated
/// series belongs to the pile below, as TS has it.
pub fn stack_series(series: &[StackInput]) -> Vec<StackedSeries> {
    let mut out: Vec<StackedSeries> = series
        .iter()
        .map(|(t, v, _, _)| StackedSeries {
            times: t.clone(),
            top: v.clone(),
            base: None,
            raw: v.clone(),
        })
        .collect();
    let mut groups: Vec<(&(u8, StackStyle), Vec<usize>)> = Vec::new();
    for (i, (_, _, st, _)) in series.iter().enumerate() {
        let Some(st) = st else { continue };
        match groups.iter_mut().find(|(g, _)| *g == st) {
            Some((_, idx)) => idx.push(i),
            None => groups.push((st, vec![i])),
        }
    }
    for (g, idx) in groups {
        let own: Vec<&[f64]> = idx.iter().map(|&i| series[i].0.as_slice()).collect();
        let times = union_times(&own);
        let n = times.len();
        let values: Vec<Vec<f64>> = idx
            .iter()
            .map(|&i| on_times(&series[i].0, &series[i].1, &times))
            .collect();
        if g.1.mode == StackMode::Band {
            band(&idx, &times, &values, &mut out);
            continue;
        }
        let pct = g.1.mode == StackMode::Percent;
        let mut sum = vec![0.0f64; n];
        if pct {
            for v in &values {
                for (s, x) in sum.iter_mut().zip(v) {
                    if x.is_finite() {
                        *s += x.abs();
                    }
                }
            }
        }
        let mut pos = vec![0.0f64; n];
        let mut neg = vec![0.0f64; n];
        for (m, &i) in idx.iter().enumerate() {
            let v = &values[m];
            let below = series[i].3;
            let mut top = vec![f64::NAN; n];
            let mut base = vec![f64::NAN; n];
            for k in 0..n {
                let x0 = v[k];
                if !x0.is_finite() {
                    continue;
                }
                let total = sum[k];
                let x = if pct {
                    if total == 0.0 {
                        0.0
                    } else {
                        x0 / total * 100.0
                    }
                } else {
                    x0
                };
                // A percent pile never passes ±100 (TS `stackSeries`).
                if x > 0.0 || (x == 0.0 && !below) {
                    base[k] = pos[k];
                    pos[k] += x;
                    if pct && pos[k] > 100.0 {
                        pos[k] = 100.0;
                    }
                    top[k] = pos[k];
                } else {
                    base[k] = neg[k];
                    neg[k] += x;
                    if pct && neg[k] < -100.0 {
                        neg[k] = -100.0;
                    }
                    top[k] = neg[k];
                }
            }
            out[i] = StackedSeries {
                times: times.clone(),
                top,
                base: Some(base),
                raw: v.clone(),
            };
        }
    }
    out
}

/// TS `stackSeries`, `band`: the values as they are, each but the first filled as far as the first (at a
/// time that one hasn't, as far as itself).
fn band(idx: &[usize], times: &[f64], values: &[Vec<f64>], out: &mut [StackedSeries]) {
    for (m, &i) in idx.iter().enumerate() {
        let v = &values[m];
        let base = (m > 0).then(|| {
            (values[0].iter().zip(v))
                .map(|(first, own)| match (own.is_finite(), first.is_finite()) {
                    (true, true) => *first,
                    _ => *own,
                })
                .collect()
        });
        out[i] = StackedSeries {
            times: times.to_vec(),
            top: v.clone(),
            base,
            raw: v.clone(),
        };
    }
}

/// A frame's data as drawn under a stacking style: `chunk` holds the shown series' tops on their
/// group's times (and the rest unchanged); `bases[s]` is series s's band bottom per sample (None:
/// unstacked); `raw` is each sample's own value, parallel to `chunk.values` (what tooltips show).
#[derive(Clone, Debug, PartialEq)]
pub struct Stacked {
    /// The data it was built from (a cache key).
    pub source: ChunkId,
    /// The stack (None: none), the negative-Y transform and the missing-data handling (T27-002,
    /// #407) it was built under (cache keys).
    pub style: Option<StackStyle>,
    pub negate: bool,
    pub nulls: Nulls,
    pub gap_above_ms: Option<f64>,
    pub chunk: Arc<Chunk>,
    pub bases: Vec<Option<Vec<f64>>>,
    pub raw: Arc<[f64]>,
    pub percent: bool,
    /// Each series' axis group it was stacked in (T27-004: a stack per group and axis; empty: one
    /// axis), a cache key.
    pub axes: Vec<u8>,
    /// How many series it stacks (the first `shown`: the spec's cap), a cache key.
    pub shown: usize,
    /// The series' own styles it was built under (#565, `style_groups::own_values_key`; 0: none),
    /// a cache key.
    pub own: u64,
}

impl Stacked {
    /// Whether this was built from `source` under `style`'s value transforms, on the axis groups
    /// `axes` and for the first `shown` series (a cache hit: the members, their shares and bases).
    pub fn built_for_axes(
        &self,
        source: ChunkId,
        style: &LineStyle,
        axes: &[u8],
        shown: usize,
    ) -> bool {
        self.built_for(source, style) && self.axes == axes && self.shown == shown
    }

    /// Whether this was built from `source` under `spec` ([`stack_spec`]).
    fn built_under(&self, source: &Chunk, spec: &crate::spec::LineSpec, own: u64) -> bool {
        self.own == own
            && self.built_for_axes(
                source.id,
                &spec.style,
                &spec.axis_groups(source),
                spec.stack_members(source),
            )
    }

    /// Whether this was built from `source` under `style`'s value transforms on one axis.
    pub fn built_for(&self, source: ChunkId, style: &LineStyle) -> bool {
        self.source == source
            && self.style == style.stack
            && self.negate == style.negate_y
            && self.nulls == style.nulls
            && self.gap_above_ms == gap_above_of(style)
    }
}

/// The times of series `s` of `c`.
fn times_of(c: &Chunk, s: usize) -> Vec<f64> {
    let n = (c.offsets[s + 1] - c.offsets[s]) as usize;
    (0..n).map(|k| c.t_ms(s, k)).collect()
}

/// Whether `style` draws other values than the data's: a stack, the negative-Y transform or the
/// missing-data handling (T27-002).
pub fn transforms_values(style: &LineStyle) -> bool {
    style.stack.is_some() || style.negate_y || transforms_missing(style)
}

/// The first `shown` series of `c` as drawn under `style` (one group: the panel's style), as a
/// chunk `id`: a NaN drawn as 0 under `zero` (T27-002), negated (T27-005, every series), stacked
/// (T27-004), then `connect` and the break-above on each drawn series (T27-002); `raw` keeps each
/// sample's own value (a zeroed NaN stays NaN). None when `style` transforms no value, or a series
/// cannot be rebuilt.
pub fn stack_chunk(c: &Chunk, shown: usize, style: &LineStyle, id: ChunkId) -> Option<Stacked> {
    stack_chunk_in(c, shown, style, id, &[])
}

/// [`stack_chunk`] with each series' axis group (`axes[s]`, absent: 0): the series of each axis
/// stack apart (T27-004: a stack per group and axis), so a `percent` stack's shares and every
/// base are its axis's own.
pub fn stack_chunk_in(
    c: &Chunk,
    shown: usize,
    style: &LineStyle,
    id: ChunkId,
    axes: &[u8],
) -> Option<Stacked> {
    stack_styles(c, shown, style, &|_| style, id, axes)
}

/// `source` as `spec` draws it, each series under its own style (#565): `cached` when it was built
/// so, else built with `id`; None when no style transforms a value (or without an id).
pub fn stack_spec(
    spec: &crate::spec::LineSpec,
    source: &Chunk,
    cached: Option<&Arc<Stacked>>,
    id: impl FnOnce() -> Option<ChunkId>,
) -> Option<Arc<Stacked>> {
    use crate::style_groups::{own_values_key, style_for};
    let own = own_values_key(spec);
    if own == 0 && !transforms_values(&spec.style) {
        return None;
    }
    if let Some(c) = cached.filter(|c| c.built_under(source, spec, own)) {
        return Some(c.clone());
    }
    let (axes, shown) = (spec.axis_groups(source), spec.stack_members(source));
    let mut built = if own == 0 {
        stack_chunk_in(source, shown, &spec.style, id()?, &axes)?
    } else {
        // A second axis's plain series transform their values as the panel does.
        let styles: Vec<_> = source
            .series
            .iter()
            .map(|m| style_for(spec, m.key_hash, false))
            .collect();
        if !styles.iter().any(|s| transforms_values(s)) {
            return None;
        }
        let of = |s: usize| &*styles[s];
        stack_styles(source, shown, &spec.style, &of, id()?, &axes)?
    };
    built.own = own;
    Some(Arc::new(built))
}

/// [`stack_chunk_in`] with each series' style (`of(s)`); `panel` names the frame's in the keys.
fn stack_styles<'a>(
    c: &Chunk,
    shown: usize,
    panel: &LineStyle,
    of: &dyn Fn(usize) -> &'a LineStyle,
    id: ChunkId,
    axes: &[u8],
) -> Option<Stacked> {
    if !(0..c.series.len()).any(|s| transforms_values(of(s))) {
        return None;
    }
    let st = panel.stack.clone();
    let shown = shown.min(c.series.len());
    let input: Vec<StackInput> = (0..c.series.len())
        .map(|s| {
            let (v, style) = (c.series_values(s), of(s));
            let v = if style.nulls == Nulls::Zero {
                zero_nulls(v)
            } else {
                v.to_vec()
            };
            let v = if style.negate_y {
                v.iter().map(|x| -x).collect()
            } else {
                v
            };
            let axis = axes.get(s).copied().unwrap_or(0);
            let own = style.stack.clone().filter(|_| s < shown).map(|g| (axis, g));
            (times_of(c, s), v, own, style.negate_y)
        })
        .collect();
    let stacked = stack_series(&input);
    let mut b = ChunkBuilder::explicit(id);
    let mut raw = Vec::with_capacity(c.values.len());
    let mut bases = Vec::with_capacity(stacked.len());
    for (s, out) in stacked.into_iter().enumerate() {
        let meta: SeriesMeta = c.series[s].clone();
        // The data's own values on the drawn times: never zeroed, never negated.
        let own = on_times(&input[s].0, c.series_values(s), &out.times);
        let missing = missing_data_changed(
            &out.times,
            &out.top,
            out.base.as_deref(),
            &own,
            of(s).nulls,
            gap_above_of(of(s)),
        );
        match missing {
            Some(m) => {
                b.push_series(meta, Some(&m.ts), &m.top).ok()?;
                raw.extend_from_slice(&m.raw);
                bases.push(m.base);
            }
            None => {
                b.push_series(meta, Some(&out.times), &out.top).ok()?;
                raw.extend_from_slice(&own);
                bases.push(out.base);
            }
        }
    }
    Some(Stacked {
        source: c.id,
        percent: st.as_ref().is_some_and(|s| s.mode == StackMode::Percent),
        style: st,
        negate: panel.negate_y,
        nulls: panel.nulls,
        gap_above_ms: gap_above_of(panel),
        chunk: Arc::new(b.finish()),
        bases,
        raw: Arc::from(raw),
        axes: axes.to_vec(),
        shown,
        own: 0,
    })
}

/// A point, CSS px.
pub type Pt = [f64; 2];

/// Sutherland–Hodgman against one line: keeps `p[axis] ≥ c` (`keep_above`) or `≤ c`.
fn clip_plane(poly: &[Pt], axis: usize, c: f64, keep_above: bool) -> Vec<Pt> {
    let other = 1 - axis;
    let inside = |p: &Pt| {
        if keep_above {
            p[axis] >= c
        } else {
            p[axis] <= c
        }
    };
    let cross = |a: &Pt, b: &Pt| {
        let t = (c - a[axis]) / (b[axis] - a[axis]);
        let o = a[other] + t * (b[other] - a[other]);
        if axis == 0 { [c, o] } else { [o, c] }
    };
    let mut out = Vec::with_capacity(poly.len() + 2);
    for k in 0..poly.len() {
        let a = &poly[k];
        let b = &poly[(k + 1) % poly.len()];
        let (ia, ib) = (inside(a), inside(b));
        if ia {
            out.push(*a);
        }
        if ia != ib {
            out.push(cross(a, b));
        }
    }
    out
}

/// Twice the polygon's area, unsigned.
fn area2(p: &[Pt]) -> f64 {
    let mut a = 0.0;
    for k in 0..p.len() {
        let (u, v) = (p[k], p[(k + 1) % p.len()]);
        a += u[0] * v[1] - v[0] * u[1];
    }
    a.abs()
}

/// The smallest twice-area kept, CSS px² (TS `MIN_AREA2`).
const MIN_AREA2: f64 = 1e-9;

/// TS `clipRect`: `poly` clipped to the rectangle; empty when no area is left.
pub fn clip_rect(poly: &[Pt], r: &PlotRect) -> Vec<Pt> {
    let mut p = clip_plane(poly, 0, r.x, true);
    p = clip_plane(&p, 0, r.x + r.width, false);
    p = clip_plane(&p, 1, r.y, true);
    p = clip_plane(&p, 1, r.y + r.height, false);
    if p.len() >= 3 && area2(&p) > MIN_AREA2 {
        p
    } else {
        Vec::new()
    }
}

/// TS `joinPolys`.
fn join_polys(j: &BandJoin) -> Vec<Vec<Pt>> {
    let d0 = j.b0 - j.t0;
    let d1 = j.b1 - j.t1;
    if d0 == 0.0 && d1 == 0.0 {
        return Vec::new();
    }
    if (d0 > 0.0 && d1 < 0.0) || (d0 < 0.0 && d1 > 0.0) {
        let s = d0 / (d0 - d1);
        let xm = j.x0 + s * (j.x1 - j.x0);
        let ym = j.t0 + s * (j.t1 - j.t0);
        return vec![
            vec![[j.x0, j.t0], [xm, ym], [j.x0, j.b0]],
            vec![[xm, ym], [j.x1, j.t1], [j.x1, j.b1]],
        ];
    }
    vec![vec![[j.x0, j.t0], [j.x1, j.t1], [j.x1, j.b1], [j.x0, j.b0]]]
}

/// TS `columnCount`.
pub(crate) fn column_count(plot: &PlotRect) -> usize {
    plot.width.floor().max(0.0) as usize
}

/// TS `columnOf`: the column of `t` in [lo, hi] over `n` columns, clamped.
pub(crate) fn column_of(t: f64, w: Range64, n: usize) -> usize {
    let x = ((t - w.lo) / (w.hi - w.lo) * n as f64).floor();
    x.max(0.0).min(n as f64 - 1.0) as usize
}

/// The index of the first time ≥ `t` (> `t` when `after`).
pub(crate) fn first_at(ts: &[f64], t: f64, after: bool) -> usize {
    let (mut lo, mut hi) = (0, ts.len());
    while lo < hi {
        let mid = (lo + hi) / 2;
        if if after { ts[mid] <= t } else { ts[mid] < t } {
            lo = mid + 1;
        } else {
            hi = mid;
        }
    }
    lo
}

/// TS `fillEnd`: the value that the fill of an unstacked series ends at, in the axis's scale units
/// (T27-003, #888): 0 where a linear axis has it, else the end of the axis nearest to 0. Any other
/// scale: the axis's low end.
pub fn fill_end(domain: Range64, linear: bool) -> f64 {
    if !linear || domain.lo >= 0.0 {
        return domain.lo;
    }
    domain.hi.min(0.0)
}

/// TS `fillFloor` of [`fill_end`]: its row; the plot's floor for the axis's low end, exactly.
pub fn fill_floor(plot: &PlotRect, domain: Range64, linear: bool) -> f64 {
    let end = fill_end(domain, linear);
    if end == domain.lo {
        plot.y + plot.height
    } else {
        tick_y(end, domain.lo, domain.hi, plot.y, plot.height)
    }
}

/// TS `bandPolygons`: the band polygons of one series (CSS px, clipped to the plot): `top` its
/// drawn values, `base` its band's bottom per sample (None: the plot's floor), on `domain`, with
/// straight joins.
pub fn band_polygons(
    ts: &[f64],
    top: &[f64],
    base: Option<&[f64]>,
    w: Range64,
    plot: &PlotRect,
    domain: Range64,
) -> Vec<Vec<Pt>> {
    let floor = plot.y + plot.height;
    band_polygons_in(ts, top, base, w, plot, domain, Interpolation::Linear, floor)
}

/// TS `bandPolygons` with its `floor` (the row an unstacked band ends at) and its `mode`: the joins bend as the line's do (T27-002, #407,
/// [`crate::interpolation::interpolate_joins`]) before they are cut into polygons.
#[allow(clippy::too_many_arguments)]
pub fn band_polygons_in(
    ts: &[f64],
    top: &[f64],
    base: Option<&[f64]>,
    w: Range64,
    plot: &PlotRect,
    domain: Range64,
    mode: Interpolation,
    floor: f64,
) -> Vec<Vec<Pt>> {
    let n = column_count(plot);
    if n == 0 || w.hi.partial_cmp(&w.lo) != Some(std::cmp::Ordering::Greater) {
        return Vec::new();
    }
    let y = |v: f64| tick_y(v, domain.lo, domain.hi, plot.y, plot.height);
    let finite = |i: usize| top[i].is_finite() && base.is_none_or(|b| b[i].is_finite());
    let yt = |i: usize| y(top[i]);
    let yb = |i: usize| base.map_or(floor, |b| y(b[i]));
    // (column, first, last, gap_lead) per drawn column.
    let mut cols: Vec<(usize, usize, usize, bool)> = Vec::new();
    let mut gap = false;
    for (i, &t) in ts.iter().enumerate().take(top.len()) {
        if !(t >= w.lo && t <= w.hi) {
            continue;
        }
        if !finite(i) {
            gap = true;
            continue;
        }
        let x = column_of(t, w, n);
        match cols.last_mut() {
            Some(c) if c.0 == x => c.2 = i,
            _ => cols.push((x, i, i, gap)),
        }
        gap = false;
    }
    let mut joins = Vec::new();
    let join = |x0: f64, i: usize, x1: f64, j: usize| BandJoin {
        x0,
        x1,
        t0: yt(i),
        t1: yt(j),
        b0: yb(i),
        b1: yb(j),
    };
    let span = w.hi - w.lo;
    let x_of = |t: f64| {
        if t >= w.lo && t <= w.hi {
            plot.x + column_of(t, w, n) as f64 + 0.5
        } else {
            plot.x + (t - w.lo) / span * plot.width
        }
    };
    let len = ts.len().min(top.len());
    let edge = |a: Option<usize>| -> Option<BandJoin> {
        let a = a?;
        if a + 1 >= len || !finite(a) || !finite(a + 1) {
            return None;
        }
        let (ta, tb) = (ts[a], ts[a + 1]);
        (tb > ta).then(|| join(x_of(ta), a, x_of(tb), a + 1))
    };
    let (left, right) = if len < 2 {
        (None, None)
    } else {
        (
            first_at(&ts[..len], w.lo, false).checked_sub(1),
            first_at(&ts[..len], w.hi, true).checked_sub(1),
        )
    };
    joins.extend(edge(left));
    for k in 1..cols.len() {
        let (p, c) = (cols[k - 1], cols[k]);
        if c.3 {
            continue;
        }
        joins.push(join(
            plot.x + p.0 as f64 + 0.5,
            p.2,
            plot.x + c.0 as f64 + 0.5,
            c.1,
        ));
    }
    if right != left {
        joins.extend(edge(right));
    }
    let mut out = Vec::new();
    for j in &interpolate_joins(joins, mode) {
        if ![j.t0, j.t1, j.b0, j.b1].iter().all(|v| v.is_finite()) || j.x1 <= j.x0 {
            continue;
        }
        for p in join_polys(j) {
            let c = clip_rect(&p, plot);
            if !c.is_empty() {
                out.push(c);
            }
        }
    }
    out
}

fn to_linear(c: f64) -> f64 {
    if c <= 0.04045 {
        c / 12.92
    } else {
        ((c + 0.055) / 1.055).powf(2.4)
    }
}

fn to_srgb(c: f64) -> f64 {
    if c <= 0.0031308 {
        12.92 * c
    } else {
        1.055 * c.powf(1.0 / 2.4) - 0.055
    }
}

/// TS `hueShift`: the colour's OKLCH hue turned by `deg`, clipped to sRGB (alpha kept).
pub fn hue_shift(c: Rgba8, deg: f64) -> Rgba8 {
    let ch = |k: usize| to_linear(f64::from(c.0[k]) / 255.0);
    let (r, g, b) = (ch(0), ch(1), ch(2));
    let l = (0.4122214708 * r + 0.5363325363 * g + 0.0514459929 * b).cbrt();
    let m = (0.2119034982 * r + 0.6806995451 * g + 0.1073969566 * b).cbrt();
    let s = (0.0883024619 * r + 0.2817188376 * g + 0.6299787005 * b).cbrt();
    let big_l = 0.2104542553 * l + 0.793617785 * m - 0.0040720468 * s;
    let big_a = 1.9779984951 * l - 2.428592205 * m + 0.4505937099 * s;
    let big_b = 0.0259040371 * l + 0.7827717662 * m - 0.808675766 * s;
    let chroma = big_a.hypot(big_b);
    let h = big_b.atan2(big_a) + deg * std::f64::consts::PI / 180.0;
    let (a2, b2) = (chroma * h.cos(), chroma * h.sin());
    let l2 = (big_l + 0.3963377774 * a2 + 0.2158037573 * b2).powi(3);
    let m2 = (big_l - 0.1055613458 * a2 - 0.0638541728 * b2).powi(3);
    let s2 = (big_l - 0.0894841775 * a2 - 1.291485548 * b2).powi(3);
    let out = [
        4.0767416621 * l2 - 3.3077115913 * m2 + 0.2309699292 * s2,
        -1.2684380046 * l2 + 2.6097574011 * m2 - 0.3413193965 * s2,
        -0.0041960863 * l2 - 0.7034186147 * m2 + 1.707614701 * s2,
    ];
    let q = |v: f64| (to_srgb(v.clamp(0.0, 1.0)) * 255.0).round() as u8;
    Rgba8([q(out[0]), q(out[1]), q(out[2]), c.0[3]])
}

/// The hue turn of the `hue` gradient, each way (TS `HUE_TURN`).
pub const HUE_TURN: f64 = 12.0;

/// TS `FillPaint`: (colour, alpha) at the plot's edge farthest from the fill's floor and at the floor.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct FillPaint {
    pub top: (Rgba8, f64),
    pub bottom: (Rgba8, f64),
}

/// TS `fillPaint`.
pub fn fill_paint(fill: FillValue, c: Rgba8, alpha_mul: f64) -> FillPaint {
    let a = fill.opacity / 100.0 * alpha_mul;
    match fill.gradient {
        Gradient::Opacity => FillPaint {
            top: (c, a),
            bottom: (c, 0.0),
        },
        Gradient::Hue => FillPaint {
            top: (hue_shift(c, HUE_TURN), a),
            bottom: (hue_shift(c, -HUE_TURN), a),
        },
        Gradient::None | Gradient::Scheme => FillPaint {
            top: (c, a),
            bottom: (c, a),
        },
    }
}

fn severity(s: ThresholdState) -> u8 {
    match s {
        ThresholdState::Watch => 1,
        ThresholdState::Degraded => 2,
        ThresholdState::Failing => 3,
    }
}

/// TS `stepState`: the most severe step `v` crosses; None for none.
pub fn step_state(lines: &[ThresholdLine], dir: Direction, v: f64) -> Option<ThresholdState> {
    let mut best: Option<ThresholdState> = None;
    for l in lines {
        let Some(x) = l.value.filter(|x| x.is_finite()) else {
            continue;
        };
        let hit = match dir {
            Direction::Above => v >= x,
            Direction::Below => v <= x,
        };
        if hit && best.is_none_or(|b| severity(l.state) > severity(b)) {
            best = Some(l.state);
        }
    }
    best
}

/// TS `schemeBands`: the plot cut at the rows of the finite thresholds inside it, top to bottom,
/// each band `(y0, y1, state)` with the state of the step its middle row lies in (None: no step
/// crossed). The fill's pieces and the line's strokes share them.
pub fn scheme_bands(
    lines: &[ThresholdLine],
    dir: Direction,
    plot: &PlotRect,
    domain: Range64,
) -> Vec<(f64, f64, Option<ThresholdState>)> {
    let bottom = plot.y + plot.height;
    let mut rows: Vec<f64> = lines
        .iter()
        .filter_map(|l| l.value.filter(|v| v.is_finite()))
        .map(|v| tick_y(v, domain.lo, domain.hi, plot.y, plot.height))
        .filter(|r| *r > plot.y && *r < bottom)
        .collect();
    rows.sort_by(f64::total_cmp);
    rows.dedup();
    let mut cuts = vec![plot.y];
    cuts.extend(rows);
    cuts.push(bottom);
    let value_at = |yr: f64| domain.lo + (bottom - yr) / plot.height * (domain.hi - domain.lo);
    cuts.windows(2)
        .map(|w| {
            (
                w[0],
                w[1],
                step_state(lines, dir, value_at((w[0] + w[1]) / 2.0)),
            )
        })
        .collect()
}

/// TS `schemePieces`: `polys` cut at the rows of the finite thresholds inside the plot
/// (`scheme_bands`), top to bottom, each with its band's state.
pub fn scheme_pieces(
    polys: &[Vec<Pt>],
    lines: &[ThresholdLine],
    dir: Direction,
    plot: &PlotRect,
    domain: Range64,
) -> Vec<(Vec<Pt>, Option<ThresholdState>)> {
    let mut out = Vec::new();
    for (y0, y1, state) in scheme_bands(lines, dir, plot, domain) {
        for p in polys {
            let c = clip_plane(&clip_plane(p, 1, y0, true), 1, y1, false);
            if c.len() >= 3 && area2(&c) > MIN_AREA2 {
                out.push((c, state));
            }
        }
    }
    out
}

/// A canvas alpha as `withAlpha` writes it: rounded to 1/255.
fn alpha8(a: f64) -> f64 {
    (a.clamp(0.0, 1.0) * 255.0).round() / 255.0
}

/// The triangles of `polys` (fans) with each vertex's straight-alpha sRGB colour from `paint`,
/// linear in y from the row `floor` (the fill's; `paint.bottom`) to the plot's edge farthest from
/// it, the same above and below (TS `fillGradient`).
pub fn paint_triangles(
    polys: &[Vec<Pt>],
    paint: &FillPaint,
    plot: &PlotRect,
    floor: f64,
    out: &mut Vec<dash_marks::desc::FillVertex>,
) {
    let top = paint.top.0.to_f32();
    let bot = paint.bottom.0.to_f32();
    let (ta, ba) = (alpha8(paint.top.1), alpha8(paint.bottom.1));
    let low = plot.y + plot.height;
    let reach = (floor - plot.y).max(low - floor);
    // From 0 at `paint.top` to 1 at the floor.
    let colour_at = |y: f64| {
        let f = if floor >= low {
            (y - plot.y) / plot.height
        } else {
            1.0 - (y - floor).abs() / reach
        }
        .clamp(0.0, 1.0);
        let mix = |a: f32, b: f32| (f64::from(a) + (f64::from(b) - f64::from(a)) * f) as f32;
        [
            mix(top[0], bot[0]),
            mix(top[1], bot[1]),
            mix(top[2], bot[2]),
            (ta + (ba - ta) * f) as f32,
        ]
    };
    let vertex = |p: &Pt| dash_marks::desc::FillVertex {
        pos: [p[0] as f32, p[1] as f32],
        colour: colour_at(p[1]),
    };
    for p in polys {
        for k in 1..p.len().saturating_sub(1) {
            out.extend([vertex(&p[0]), vertex(&p[k]), vertex(&p[k + 1])]);
        }
    }
}
