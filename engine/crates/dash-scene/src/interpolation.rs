//! Interpolation and missing data (T27-002, T27-010; #407): how a line joins its drawn columns and
//! what it draws at a missing value, the Rust mirror of the client's `vis/interpolation.ts`
//! (`interpolatePieces`, `interpolateJoins`, `smoothTangents`, `missingData`, `zeroNulls`),
//! operation for operation in f64, checked against the same `engine/fixtures/style-interp.json`.
//!
//! Missing data is a data-space transform of the chunk as drawn ([`crate::style::stack_chunk`]),
//! so every pass, the fill and the 3D forms (#410) read the same samples: `zero` draws a NaN as 0
//! before the values are negated and stacked (its raw value stays NaN: the hover reads "no
//! value"); then, on each drawn series, `connect` drops a NaN run whose bracketing finite samples
//! are less than `below_ms` apart (None: any run), and `gap_above_ms` inserts a NaN half way
//! between two finite samples further apart than it.
//!
//! Interpolation is a screen-space transform of the joins between drawn columns (a line's path,
//! a fill's band joins); a decimated column keeps its min/max capsule (T02-015). `StepAfter` holds
//! each value to the next column, `StepBefore` holds the next value from the previous one, and
//! `Smooth` is the monotone cubic of Fritsch and Carlson over the chain of joins: a vertex shared
//! by two joins takes the mean of their secants (0 where they differ in sign, so the curve never
//! passes a local extreme), each join's pair is scaled into the circle of radius 3, and a chain's
//! end takes its join's secant. A join under [`SMOOTH_MIN_PX`] stays straight; a longer one is cut
//! into at most [`SMOOTH_MAX_STEPS`] steps of about [`SMOOTH_STEP_PX`].

use crate::style::{LineStyle, Pt};

/// How a line joins its drawn columns (TS `Interpolation`).
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum Interpolation {
    #[default]
    Linear,
    Smooth,
    StepBefore,
    StepAfter,
}

/// What a line draws at a missing value (TS `NullsStyle`).
#[derive(Clone, Copy, Debug, Default, PartialEq, serde::Deserialize)]
#[serde(tag = "mode", rename_all = "camelCase")]
pub enum Nulls {
    #[default]
    Gap,
    Zero,
    Connect {
        /// The longest bracketing span bridged, ms; None = any.
        #[serde(rename = "belowMs", default)]
        below_ms: Option<f64>,
    },
}

/// A join shorter than this, CSS px, stays straight under `Smooth`.
pub const SMOOTH_MIN_PX: f64 = 4.0;
/// The length of a smooth join's steps, CSS px.
pub const SMOOTH_STEP_PX: f64 = 2.0;
/// At most this many steps per smooth join.
pub const SMOOTH_MAX_STEPS: f64 = 64.0;

/// TS `gapAboveOf`: the break-above of `style`, ms; None = never.
pub fn gap_above_of(style: &LineStyle) -> Option<f64> {
    style.gap_above_ms.filter(|g| *g > 0.0)
}

/// TS `transformsMissing`: whether `style` changes the drawn samples for missing data.
pub fn transforms_missing(style: &LineStyle) -> bool {
    style.nulls != Nulls::Gap || gap_above_of(style).is_some()
}

/// TS `zeroNulls`: every value that is not finite drawn as 0.
pub fn zero_nulls(vs: &[f64]) -> Vec<f64> {
    vs.iter()
        .map(|v| if v.is_finite() { *v } else { 0.0 })
        .collect()
}

/// A drawn series after [`missing_data`] (TS `MissingOut`).
#[derive(Clone, Debug, PartialEq)]
pub struct MissingOut {
    pub ts: Vec<f64>,
    pub top: Vec<f64>,
    pub base: Option<Vec<f64>>,
    pub raw: Vec<f64>,
}

/// TS `missingData`: `connect` and the break-above on one drawn series (`top` its drawn values,
/// `base` its band's bottoms, `raw` its own values, all parallel to `ts`). A sample is missing when
/// its top or base is not finite. None when nothing changes.
pub fn missing_data_changed(
    ts: &[f64],
    top: &[f64],
    base: Option<&[f64]>,
    raw: &[f64],
    nulls: Nulls,
    gap_above_ms: Option<f64>,
) -> Option<MissingOut> {
    let n = ts.len().min(top.len());
    let fin = |k: usize| top[k].is_finite() && base.is_none_or(|b| b[k].is_finite());
    let mut keep = vec![true; n];
    let mut dropped = false;
    if let Nulls::Connect { below_ms } = nulls {
        let mut k = 0;
        while k < n {
            if fin(k) {
                k += 1;
                continue;
            }
            let mut j = k;
            while j < n && !fin(j) {
                j += 1;
            }
            // The run k..j, bracketed by finite samples at k − 1 and j.
            if k > 0 && j < n {
                let span = ts[j] - ts[k - 1];
                if below_ms.is_none_or(|b| span < b) {
                    keep[k..j].fill(false);
                    dropped = true;
                }
            }
            k = j;
        }
    }
    let g = gap_above_ms.filter(|g| *g > 0.0);
    let breaks_at = |p: usize, k: usize| g.is_some_and(|g| fin(p) && fin(k) && ts[k] - ts[p] > g);
    let mut breaks = 0;
    let mut prev: Option<usize> = None;
    for (k, kept) in keep.iter().enumerate() {
        if !kept {
            continue;
        }
        if prev.is_some_and(|p| breaks_at(p, k)) {
            breaks += 1;
        }
        prev = Some(k);
    }
    if !dropped && breaks == 0 {
        return None;
    }
    let len = breaks + keep.iter().filter(|k| **k).count();
    let mut out = MissingOut {
        ts: Vec::with_capacity(len),
        top: Vec::with_capacity(len),
        base: base.map(|_| Vec::with_capacity(len)),
        raw: Vec::with_capacity(len),
    };
    let mut prev: Option<usize> = None;
    for (k, kept) in keep.iter().enumerate() {
        if !kept {
            continue;
        }
        let t = ts[k];
        if let Some(p) = prev.filter(|p| breaks_at(*p, k)) {
            out.ts.push((ts[p] + t) / 2.0);
            out.top.push(f64::NAN);
            if let Some(b) = out.base.as_mut() {
                b.push(f64::NAN);
            }
            out.raw.push(f64::NAN);
        }
        out.ts.push(t);
        out.top.push(top[k]);
        if let (Some(b), Some(src)) = (out.base.as_mut(), base) {
            b.push(src[k]);
        }
        out.raw.push(raw.get(k).copied().unwrap_or(f64::NAN));
        prev = Some(k);
    }
    Some(out)
}

/// TS `missingData`: [`missing_data_changed`], or the input as it is.
pub fn missing_data(
    ts: &[f64],
    top: &[f64],
    base: Option<&[f64]>,
    raw: &[f64],
    nulls: Nulls,
    gap_above_ms: Option<f64>,
) -> MissingOut {
    missing_data_changed(ts, top, base, raw, nulls, gap_above_ms).unwrap_or_else(|| MissingOut {
        ts: ts.to_vec(),
        top: top.to_vec(),
        base: base.map(<[f64]>::to_vec),
        raw: raw.to_vec(),
    })
}

/// One join from (x0, y0) to (x1, y1), CSS px, x1 > x0 (TS `Seg`).
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Seg {
    pub x0: f64,
    pub y0: f64,
    pub x1: f64,
    pub y1: f64,
}

/// TS `smoothTangents`: the Fritsch–Carlson tangents (dy/dx) at both ends of each join of a
/// chain; `linked[k]` says join k starts where join k − 1 ends.
pub fn smooth_tangents(segs: &[Seg], linked: &[bool]) -> (Vec<f64>, Vec<f64>) {
    let n = segs.len();
    let d: Vec<f64> = segs.iter().map(|s| (s.y1 - s.y0) / (s.x1 - s.x0)).collect();
    let mut m0 = d.clone();
    let mut m1 = d.clone();
    let linked_at = |k: usize| linked.get(k).copied().unwrap_or(false);
    for k in 1..n {
        if !linked_at(k) {
            continue;
        }
        let (a, b) = (d[k - 1], d[k]);
        let m = if a * b > 0.0 { (a + b) / 2.0 } else { 0.0 };
        m1[k - 1] = m;
        m0[k] = m;
    }
    for k in 0..n {
        let dk = d[k];
        if dk == 0.0 {
            continue;
        }
        let a = m0[k] / dk;
        let b = m1[k] / dk;
        let s = a * a + b * b;
        if s.partial_cmp(&9.0) != Some(std::cmp::Ordering::Greater) {
            continue;
        }
        let tau = 3.0 / s.sqrt();
        m0[k] = tau * a * dk;
        m1[k] = tau * b * dk;
        if k > 0 && linked_at(k) {
            m1[k - 1] = m0[k];
        }
        if k + 1 < n && linked_at(k + 1) {
            m0[k + 1] = m1[k];
        }
    }
    (m0, m1)
}

/// TS `smoothSteps`: the steps a smooth join of width `dx` is cut into (1: straight).
pub fn smooth_steps(dx: f64) -> usize {
    if dx.partial_cmp(&SMOOTH_MIN_PX) != Some(std::cmp::Ordering::Less) && !dx.is_nan() {
        SMOOTH_MAX_STEPS.min((dx / SMOOTH_STEP_PX).ceil()) as usize
    } else {
        1
    }
}

/// TS `hermite`: the cubic Hermite value at `s` ∈ [0, 1] of a join of width `dx`.
pub fn hermite(y0: f64, y1: f64, m0: f64, m1: f64, dx: f64, s: f64) -> f64 {
    let s2 = s * s;
    let s3 = s2 * s;
    let h00 = 2.0 * s3 - 3.0 * s2 + 1.0;
    let h10 = s3 - 2.0 * s2 + s;
    let h01 = -2.0 * s3 + 3.0 * s2;
    let h11 = s3 - s2;
    h00 * y0 + h10 * dx * m0 + h01 * y1 + h11 * dx * m1
}

/// One piece under a step: a corner on each join between columns.
fn step_piece(piece: &[Pt], after: bool) -> Vec<Pt> {
    let mut out = Vec::with_capacity(piece.len() * 2);
    out.extend(piece.first().copied());
    for w in piece.windows(2) {
        let (a, b) = (w[0], w[1]);
        if b[0] > a[0] {
            out.push(if after { [b[0], a[1]] } else { [a[0], b[1]] });
        }
        out.push(b);
    }
    out
}

/// One piece under `Smooth`: each join between columns replaced with its curve's steps.
fn smooth_piece(piece: &[Pt]) -> Vec<Pt> {
    let mut segs = Vec::new();
    let mut linked = Vec::new();
    let mut seg_of = Vec::with_capacity(piece.len());
    let mut prev_join = false;
    for w in piece.windows(2) {
        let (a, b) = (w[0], w[1]);
        if b[0] > a[0] {
            linked.push(prev_join);
            seg_of.push(Some(segs.len()));
            segs.push(Seg {
                x0: a[0],
                y0: a[1],
                x1: b[0],
                y1: b[1],
            });
            prev_join = true;
        } else {
            seg_of.push(None);
            prev_join = false;
        }
    }
    let (m0, m1) = smooth_tangents(&segs, &linked);
    let mut out = Vec::with_capacity(piece.len());
    out.extend(piece.first().copied());
    for (b, seg) in piece.iter().skip(1).zip(&seg_of) {
        if let Some(k) = *seg {
            let s = segs[k];
            let dx = s.x1 - s.x0;
            let steps = smooth_steps(dx);
            for q in 1..steps {
                let f = q as f64 / steps as f64;
                out.push([s.x0 + dx * f, hermite(s.y0, s.y1, m0[k], m1[k], dx, f)]);
            }
        }
        out.push(*b);
    }
    out
}

/// TS `interpolatePieces`: a line's path under `mode` (linear: the pieces as they are).
pub fn interpolate_pieces(pieces: &[Vec<Pt>], mode: Interpolation) -> Vec<Vec<Pt>> {
    pieces
        .iter()
        .map(|piece| {
            if piece.len() < 2 {
                return piece.clone();
            }
            match mode {
                Interpolation::Linear => piece.clone(),
                Interpolation::StepAfter => step_piece(piece, true),
                Interpolation::StepBefore => step_piece(piece, false),
                Interpolation::Smooth => smooth_piece(piece),
            }
        })
        .collect()
}

/// One join of a fill's band: x0 → x1, its top and bottom rows at each end (TS `BandJoin`).
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct BandJoin {
    pub x0: f64,
    pub x1: f64,
    pub t0: f64,
    pub t1: f64,
    pub b0: f64,
    pub b1: f64,
}

/// TS `interpolateJoins`: a fill's band joins (in order) under `mode`.
pub fn interpolate_joins(joins: Vec<BandJoin>, mode: Interpolation) -> Vec<BandJoin> {
    match mode {
        Interpolation::Linear => joins,
        Interpolation::StepAfter => joins
            .into_iter()
            .map(|j| BandJoin {
                t1: j.t0,
                b1: j.b0,
                ..j
            })
            .collect(),
        Interpolation::StepBefore => joins
            .into_iter()
            .map(|j| BandJoin {
                t0: j.t1,
                b0: j.b1,
                ..j
            })
            .collect(),
        Interpolation::Smooth => smooth_joins(&joins),
    }
}

/// The smooth band joins: each join cut into the steps of its top's and its base's curves.
fn smooth_joins(joins: &[BandJoin]) -> Vec<BandJoin> {
    let linked: Vec<bool> = (0..joins.len())
        .map(|k| {
            k > 0 && {
                let (p, j) = (&joins[k - 1], &joins[k]);
                p.x1 == j.x0 && p.t1 == j.t0 && p.b1 == j.b0
            }
        })
        .collect();
    let seg = |y0: f64, y1: f64, j: &BandJoin| Seg {
        x0: j.x0,
        y0,
        x1: j.x1,
        y1,
    };
    let tops: Vec<Seg> = joins.iter().map(|j| seg(j.t0, j.t1, j)).collect();
    let bases: Vec<Seg> = joins.iter().map(|j| seg(j.b0, j.b1, j)).collect();
    let (tm0, tm1) = smooth_tangents(&tops, &linked);
    let (bm0, bm1) = smooth_tangents(&bases, &linked);
    let mut out = Vec::with_capacity(joins.len());
    for (k, j) in joins.iter().enumerate() {
        let dx = j.x1 - j.x0;
        let steps = smooth_steps(dx);
        if steps == 1 {
            out.push(*j);
            continue;
        }
        let (mut x, mut t, mut b) = (j.x0, j.t0, j.b0);
        for q in 1..=steps {
            let f = q as f64 / steps as f64;
            let (nx, nt, nb) = if q == steps {
                (j.x1, j.t1, j.b1)
            } else {
                (
                    j.x0 + dx * f,
                    hermite(j.t0, j.t1, tm0[k], tm1[k], dx, f),
                    hermite(j.b0, j.b1, bm0[k], bm1[k], dx, f),
                )
            };
            out.push(BandJoin {
                x0: x,
                x1: nx,
                t0: t,
                t1: nt,
                b0: b,
                b1: nb,
            });
            (x, t, b) = (nx, nt, nb);
        }
    }
    out
}
