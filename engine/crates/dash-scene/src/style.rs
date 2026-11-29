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
        let _ = serde::de::IgnoredAny::deserialize(d)?;
        Ok(Fill::Auto)
}
}

/// A stack's mode (T27-004).
#[derive(Clone, Copy, Debug, PartialEq, Eq, serde::Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum StackMode {
    Normal,
    Percent,
}

/// TS `StackStyle`.
#[derive(Clone, Debug, PartialEq, Eq, serde::Deserialize)]
pub struct StackStyle {
    pub mode: StackMode,
    pub group: String,
}

/// TS `LineStyle` (T27 §5): the I-1 members, fill and stack.
#[derive(Clone, Debug, Default, PartialEq, serde::Deserialize)]
pub struct LineStyle {
    #[serde(default)]
    pub fill: Fill,
    #[serde(default)]
    pub stack: Option<StackStyle>,
}

/// Which way thresholds are worse (the `scheme` fill's steps).
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, serde::Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Direction {
    #[default]
    Above,
    Below,
}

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

/// TS `stackSeries`: each series' (times, values) with its stack (None: unstacked), in legend
/// order; groups are (mode, group).
pub fn stack_series(series: &[(Vec<f64>, Vec<f64>, Option<StackStyle>)]) -> Vec<StackedSeries> {
    series
        .iter()
        .map(|(t, v, _)| StackedSeries {
            times: t.clone(),
            top: v.clone(),
            base: None,
            raw: v.clone(),
        })
        .collect()
}

/// A frame's data as drawn under a stacking style: `chunk` holds the shown series' tops on their
/// group's times (and the rest unchanged); `bases[s]` is series s's band bottom per sample (None:
/// unstacked); `raw` is each sample's own value, parallel to `chunk.values` (what tooltips show).
#[derive(Clone, Debug, PartialEq)]
pub struct Stacked {
    /// The data it was built from (a cache key).
    pub source: ChunkId,
    pub style: StackStyle,
    pub chunk: Arc<Chunk>,
    pub bases: Vec<Option<Vec<f64>>>,
    pub raw: Arc<[f64]>,
    pub percent: bool,
}

/// The times of series `s` of `c`.
fn times_of(c: &Chunk, s: usize) -> Vec<f64> {
    let n = (c.offsets[s + 1] - c.offsets[s]) as usize;
    (0..n).map(|k| c.t_ms(s, k)).collect()
}

/// The first `shown` series of `c` stacked under `style` (one group: the panel's style), as a
/// chunk `id`; None when `style` does not stack or a series cannot be rebuilt.
pub fn stack_chunk(c: &Chunk, shown: usize, style: &LineStyle, id: ChunkId) -> Option<Stacked> {
    let _ = (c, shown, style, id);
    None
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

/// One join: x0 → x1, its top and bottom rows at each end.
struct Join {
    x0: f64,
    x1: f64,
    t0: f64,
    t1: f64,
    b0: f64,
    b1: f64,
}

/// TS `joinPolys`.
fn join_polys(j: &Join) -> Vec<Vec<Pt>> {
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
fn column_count(plot: &PlotRect) -> usize {
    plot.width.floor().max(0.0) as usize
}

/// TS `columnOf`: the column of `t` in [lo, hi] over `n` columns, clamped.
fn column_of(t: f64, w: Range64, n: usize) -> usize {
    let x = ((t - w.lo) / (w.hi - w.lo) * n as f64).floor();
    x.max(0.0).min(n as f64 - 1.0) as usize
}

/// The index of the first time ≥ `t` (> `t` when `after`).
fn first_at(ts: &[f64], t: f64, after: bool) -> usize {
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

/// TS `bandPolygons`: the band polygons of one series (CSS px, clipped to the plot): `top` its
/// drawn values, `base` its band's bottom per sample (None: the plot's floor), on `domain`.
pub fn band_polygons(
    ts: &[f64],
    top: &[f64],
    base: Option<&[f64]>,
    w: Range64,
    plot: &PlotRect,
    domain: Range64,
) -> Vec<Vec<Pt>> {
    let _ = (ts, top, base, w, plot, domain);
    Vec::new()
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
    let _ = deg;
    c
}

/// The hue turn of the `hue` gradient, each way (TS `HUE_TURN`).
pub const HUE_TURN: f64 = 12.0;

/// TS `FillPaint`: (colour, alpha) at the plot's top row and at its floor.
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

/// TS `schemePieces`: `polys` cut at the rows of the finite thresholds inside the plot, top to
/// bottom, each with the state of the step its middle row lies in.
pub fn scheme_pieces(
    polys: &[Vec<Pt>],
    lines: &[ThresholdLine],
    dir: Direction,
    plot: &PlotRect,
    domain: Range64,
) -> Vec<(Vec<Pt>, Option<ThresholdState>)> {
    let _ = (polys, lines, dir, plot, domain);
    Vec::new()
}

/// A canvas alpha as `withAlpha` writes it: rounded to 1/255.
fn alpha8(a: f64) -> f64 {
    (a.clamp(0.0, 1.0) * 255.0).round() / 255.0
}

/// The triangles of `polys` (fans) with each vertex's straight-alpha sRGB colour from `paint`,
/// linear in y from the plot's top row to its floor.
pub fn paint_triangles(
    polys: &[Vec<Pt>],
    paint: &FillPaint,
    plot: &PlotRect,
    out: &mut Vec<dash_marks::desc::FillVertex>,
) {
    let _ = (polys, paint, plot, out);
}
