//! The line style's 3D forms per lane (T27 §4.3, T27-011; #410).
//!
//! **Strokes.** A lane draws the same 2D curve as the 2D picture (the row "interpolation, nulls,
//! dash, width, negative-Y"). For smooth and step joins the 2D marks' path of each series
//! (`draw_style::series_path`, its joins bent by the interpolation) becomes the samples of the
//! lane's Line item ([`stroke_chunk`]), so every lane keeps the 3D look of a line (its colour,
//! width in screen px, halo, veil, hover, fades) and its front pose is the 2D marks' path; a
//! vertex at a drawn column's centre maps back to that column, so the Line item's decimation
//! reproduces the path's joins. A dash or dots are not cut here: the Line item carries the
//! pattern ([`line_dash`]) and the renderer cuts it on screen along the presented path, so its
//! period is in CSS px in every look and at any distance, with butt dash ends, and nothing is
//! enumerated per dash. The pick hits the drawn path ([`stroke_chunk`]'s samples) and reads the
//! data. Nulls and negative-Y are the data as drawn (`style::stack_chunk`) and need nothing here.
//!
//! **Fills.** A lane's styled fill (the row "fill / gradient", and a stack's layers) is the 2D
//! fill's triangles of its series ([`series_fill`], shared with the 2D build): from zero (`fill_floor`) or
//! its stack base to its line, the gradient vertical in the lane's plane. [`fill_lanes`] groups
//! them by lane in the 2D fill's order; the renderer draws them with the lanes (`dash-marks`
//! `line::fill3d`): under the strokes as in 2D at the morph's start, then, as the look comes in,
//! over the lanes behind them, the nearest fill per pixel only (nearest by the lanes as
//! presented), laid over the scene in the waterfall so it hides the lanes behind it; its geometry
//! is uploaded once ([`LaneFill::id`]).

use dash_axes::PlotRect;
use dash_marks::MarkItem;
use dash_marks::desc::{FillVertex, LaneFill, LineDash};
use dash_scales::Range64;
use dash_tokens::{Rgba8, Theme};
use dash_wire::{Chunk, ChunkBuilder, ChunkId};

use crate::draw_style::{Dash, DrawStyle, Stroke, dot_period, series_path, stroke_of, width_of};
use crate::interpolation::interpolate_pieces;
use crate::spec::LineSpec;
use crate::style::{
    Fill, FillPaint, FillValue, Gradient, LineStyle, Pt, Stacked, band_polygons_in, column_count,
    fill_paint, paint_triangles, scheme_pieces,
};

/// The frame the 2D marks of a lane are drawn in: the time window, the plot and the value domain
/// (the lane's axis's, in its scale's units).
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct LaneFrame {
    pub window: Range64,
    pub plot: PlotRect,
    pub domain: Range64,
    /// The row its axis's unstacked fills end at (`style::fill_floor`), CSS px.
    pub floor: f64,
}

/// Whether a Line item over the data draws `style`'s 2D stroke itself: a solid stroke with
/// linear joins. A dash or dots need the path's pieces, cut at the window with the phase their
/// hidden part gives them (the decimation keeps no sample outside the window); bars and points
/// draw no stroke (their marks are `lane_marks`'s), so their lanes' chunk is all gaps.
pub fn plain_stroke(style: &LineStyle) -> bool {
    style.interpolation == crate::interpolation::Interpolation::Linear
        && matches!(stroke_of(style), Stroke::Solid { .. })
}

/// The lanes' stroke pattern on screen (T27-001, T27 §4.3): a dash's on and off, or the dots'
/// period (`3 × width + 1`), CSS px; None for a solid line, no stroke, bars or points.
pub fn line_dash(style: &LineStyle) -> Option<LineDash> {
    match stroke_of(style) {
        Stroke::Dash { on, off, .. } => Some(LineDash::Dash {
            on_css: on as f32,
            off_css: off as f32,
        }),
        Stroke::Dot { width } => Some(LineDash::Dot {
            period_css: dot_period(width) as f32,
        }),
        Stroke::Solid { .. } | Stroke::None => None,
    }
}

/// The 2D stroke's path of one series as polylines in CSS px (the 2D marks' `style_shapes`
/// before the pattern): its path's pieces bent by the interpolation, a lone sample a piece of one
/// vertex, in time order; a solid piece shortened by half the width at its ends (its round caps
/// end where the 2D butt ends do). A dash or dots are cut from it on screen by the renderer
/// ([`line_dash`]). Empty for no stroke (width 0).
pub fn stroke_pieces(ts: &[f64], vs: &[f64], style: &LineStyle, f: &LaneFrame) -> Vec<Vec<Pt>> {
    let stroke = stroke_of(style);
    if stroke == Stroke::None {
        return Vec::new();
    }
    let path = series_path(ts, vs, f.window, &f.plot, f.domain);
    let pieces = interpolate_pieces(&path.pieces, style.interpolation);
    match stroke {
        Stroke::Solid { width } => pieces
            .into_iter()
            .map(|p| {
                if p.len() < 2 {
                    p
                } else {
                    butt_ends(&p, width / 2.0)
                }
            })
            .collect(),
        _ => pieces,
    }
}

fn dist(a: Pt, b: Pt) -> f64 {
    ((b[0] - a[0]).powi(2) + (b[1] - a[1]).powi(2)).sqrt()
}

/// `run` (≥ 2 vertices) shortened by `r` at each end along itself, so the round caps a lane draws
/// reach where the 2D marks' butt ends do (a run of ≤ 2r: a dot at its middle).
pub fn butt_ends(run: &[Pt], r: f64) -> Vec<Pt> {
    let len: f64 = run.windows(2).map(|w| dist(w[0], w[1])).sum();
    if r.partial_cmp(&0.0) != Some(std::cmp::Ordering::Greater) || run.len() < 2 {
        return run.to_vec();
    }
    // The point `d` along `run`, and the index of the vertex after it.
    let at = |d: f64| -> (Pt, usize) {
        let mut acc = 0.0;
        for (k, w) in run.windows(2).enumerate() {
            let l = dist(w[0], w[1]);
            if acc + l >= d && l > 0.0 {
                let f = (d - acc) / l;
                return (
                    [
                        w[0][0] + (w[1][0] - w[0][0]) * f,
                        w[0][1] + (w[1][1] - w[0][1]) * f,
                    ],
                    k + 1,
                );
            }
            acc += l;
        }
        (run[run.len() - 1], run.len())
    };
    if len <= 2.0 * r {
        let (m, _) = at(len / 2.0);
        return vec![m, m];
    }
    let (a, ka) = at(r);
    let (b, kb) = at(len - r);
    let mut out = vec![a];
    // The vertices strictly between the cut points.
    out.extend(run.iter().take(kb).skip(ka).copied());
    out.push(b);
    out
}

/// The part of `piece` (x non-decreasing) between `x0` and `x1`.
fn clip_x(piece: &[Pt], x0: f64, x1: f64) -> Vec<Pt> {
    let at = |a: Pt, b: Pt, x: f64| -> Pt {
        let d = b[0] - a[0];
        if d.abs() < 1e-12 {
            return b;
        }
        [x, a[1] + (b[1] - a[1]) * (x - a[0]) / d]
    };
    let mut out = Vec::new();
    for (k, p) in piece.iter().enumerate() {
        if k > 0 {
            let prev = piece[k - 1];
            if prev[0] < x0 && p[0] > x0 {
                out.push(at(prev, *p, x0));
            }
            if prev[0] < x1 && p[0] > x1 {
                out.push(at(prev, *p, x1));
            }
        }
        if p[0] >= x0 && p[0] <= x1 {
            out.push(*p);
        }
    }
    out
}

/// The samples of a Line item that draws `pieces` (CSS px) in frame `f`: each vertex's time from
/// its x in the drawn columns' space (a column's centre back to that column) and its value from y
/// on the domain, a gap between pieces; the times nudged by a thousandth of a column where vertices
/// share an x (a step's corner, a column's capsule, a dot), so they increase. Clipped to the plot's
/// columns, as the 2D marks are to the plot.
pub fn path_samples(pieces: &[Vec<Pt>], f: &LaneFrame) -> (Vec<f64>, Vec<f64>) {
    let (ts, vs, _) = path_samples_lead(pieces, f);
    (ts, vs)
}

/// The length, CSS px, of `piece` (x non-decreasing) before it reaches `x0`.
fn lead_before(piece: &[Pt], x0: f64) -> f64 {
    let mut lead = 0.0;
    for w in piece.windows(2) {
        let (a, b) = (w[0], w[1]);
        if b[0] <= x0 {
            lead += dist(a, b);
            continue;
        }
        if a[0] < x0 {
            let f = (x0 - a[0]) / (b[0] - a[0]);
            lead += dist(a, b) * f;
        }
        break;
    }
    lead
}

/// [`path_samples`], and how much of the first piece lies before the plot's left edge, CSS px
/// along it (a pattern's phase where the drawn piece starts, carried arithmetically).
pub fn path_samples_lead(pieces: &[Vec<Pt>], f: &LaneFrame) -> (Vec<f64>, Vec<f64>, f64) {
    let n = column_count(&f.plot) as f64;
    let span = f.window.hi - f.window.lo;
    let (mut ts, mut vs) = (Vec::new(), Vec::new());
    let mut lead = 0.0;
    if !(n > 0.0 && span > 0.0 && f.plot.height > 0.0) {
        return (ts, vs, lead);
    }
    let nudge = span / n * 1e-3;
    let t_of = |x: f64| f.window.lo + (x - f.plot.x) / n * span;
    let floor = f.plot.y + f.plot.height;
    let v_of = |y: f64| f.domain.lo + (floor - y) / f.plot.height * (f.domain.hi - f.domain.lo);
    let push = |ts: &mut Vec<f64>, vs: &mut Vec<f64>, t: f64, v: f64| {
        let t = ts.last().map_or(t, |last: &f64| t.max(last + nudge));
        ts.push(t);
        vs.push(v);
    };
    for piece in pieces {
        let kept = clip_x(piece, f.plot.x, f.plot.x + n);
        if kept.is_empty() {
            continue;
        }
        match ts.last() {
            Some(&last) => push(&mut ts, &mut vs, last, f64::NAN),
            None => lead = lead_before(piece, f.plot.x),
        }
        for p in kept {
            push(&mut ts, &mut vs, t_of(p[0]), v_of(p[1]));
        }
    }
    (ts, vs, lead)
}

/// An id for a lane chunk of `source` under `style` in `f` (`tag` tells the groups apart): the
/// same inputs give the same id, so a rebuild reuses the renderer's buffers.
fn lane_id(source: ChunkId, style: &LineStyle, f: &LaneFrame, shown: usize, tag: u64) -> ChunkId {
    let mut h: u64 = 0xcbf2_9ce4_8422_2325;
    let mut eat = |w: u64| {
        for byte in w.to_le_bytes() {
            h ^= u64::from(byte);
            h = h.wrapping_mul(0x0100_0000_01b3);
        }
    };
    let (dash, on, off) = match style.dash {
        Dash::Solid => (0, 0.0, 0.0),
        Dash::Dot => (1, 0.0, 0.0),
        Dash::Dash { on, off } => (2, on, off),
    };
    eat(dash);
    // A bars or points style draws no stroke: never the same chunk as a line's (#410 part 2).
    eat(style.draw as u64);
    eat(f64::to_bits(on));
    eat(f64::to_bits(off));
    eat(style.interpolation as u64);
    eat(width_of(style).to_bits());
    for x in [
        f.window.lo,
        f.window.hi,
        f.plot.x,
        f.plot.y,
        f.plot.width,
        f.plot.height,
        f.domain.lo,
        f.domain.hi,
    ] {
        eat(x.to_bits());
    }
    eat(shown as u64);
    eat(tag);
    ChunkId(source.0 ^ (1 << 55) ^ ((h & 0x3fff_ffff) << 20))
}

/// The chunk the 3D lanes of the first `shown` series of `chunk` draw under `style` (T27 §4.3):
/// None when the data draws it (a plain stroke, [`plain_stroke`]); else each series' 2D stroke
/// ([`stroke_pieces`]) as its samples ([`path_samples`]), the series' meta kept; a series with no
/// stroke is one gap. None too if a series cannot be built (the plain line is drawn).
pub fn stroke_chunk(
    chunk: &Chunk,
    shown: usize,
    style: &LineStyle,
    f: &LaneFrame,
    tag: u64,
) -> Option<Chunk> {
    stroke_lanes(chunk, shown, style, f, tag).map(|l| l.0)
}

/// [`stroke_chunk`] and each series' pattern phase at its first drawn vertex, CSS px (the part
/// of its first piece before the window, along the plot, modulo the pattern's period; 0 without
/// a pattern): the Line item's `dash_start`.
pub fn stroke_lanes(
    chunk: &Chunk,
    shown: usize,
    style: &LineStyle,
    f: &LaneFrame,
    tag: u64,
) -> Option<(Chunk, Vec<f32>)> {
    if plain_stroke(style) {
        return None;
    }
    let period = match line_dash(style) {
        Some(LineDash::Dash { on_css, off_css }) => f64::from(on_css + off_css),
        Some(LineDash::Dot { period_css }) => f64::from(period_css),
        None => 0.0,
    };
    let shown = shown.min(chunk.series.len());
    let mut b = ChunkBuilder::explicit(lane_id(chunk.id, style, f, shown, tag));
    let mut starts = Vec::with_capacity(shown);
    for s in 0..shown {
        let n = (chunk.offsets[s + 1] - chunk.offsets[s]) as usize;
        let ts: Vec<f64> = (0..n).map(|k| chunk.t_ms(s, k)).collect();
        let pieces = stroke_pieces(&ts, chunk.series_values(s), style, f);
        let (mut t, mut v, lead) = path_samples_lead(&pieces, f);
        if t.is_empty() {
            t.push(f.window.lo);
            v.push(f64::NAN);
        }
        starts.push(if period > 0.0 {
            lead.rem_euclid(period) as f32
        } else {
            0.0
        });
        b.push_series(chunk.series[s].clone(), Some(&t), &v).ok()?;
    }
    Some((b.finish(), starts))
}

/// What a lane's fill reads of the frame.
#[derive(Clone, Copy, Debug)]
pub struct FillLanes<'a> {
    pub spec: &'a LineSpec,
    pub frame: LaneFrame,
    pub theme: Theme,
}

/// The styled fill of one series in its series colour (T27-003, the 2D fill's series colouring):
/// its band (from `base`, else `f.floor`, to `top`, the joins bent as the line's) in `colour`,
/// alpha × `mul`; `scheme` paints each threshold step's piece in its state colour. Appended to
/// `out`.
#[allow(clippy::too_many_arguments)]
pub fn series_fill(
    fv: FillValue,
    spec: &LineSpec,
    f: &LaneFrame,
    theme: Theme,
    ts: &[f64],
    top: &[f64],
    base: Option<&[f64]>,
    colour: Rgba8,
    mul: f64,
    out: &mut Vec<FillVertex>,
) {
    let polys = band_polygons_in(
        ts,
        top,
        base,
        f.window,
        &f.plot,
        f.domain,
        spec.style.interpolation,
        f.floor,
    );
    if polys.is_empty() {
        return;
    }
    // A stack's paint runs to the plot's floor.
    let floor = if base.is_some() {
        f.plot.y + f.plot.height
    } else {
        f.floor
    };
    if fv.gradient == Gradient::Scheme {
        let a = fv.opacity / 100.0 * mul;
        let pieces = scheme_pieces(
            &polys,
            &spec.thresholds,
            spec.threshold_direction,
            &f.plot,
            f.domain,
        );
        for (poly, state) in pieces {
            let col = state.map_or(colour, |st| {
                dash_tokens::colour(theme, crate::layer::state_role(st))
            });
            let paint = FillPaint {
                top: (col, a),
                bottom: (col, a),
            };
            paint_triangles(&[poly], &paint, &f.plot, floor, out);
        }
        return;
    }
    paint_triangles(&polys, &fill_paint(fv, colour, mul), &f.plot, floor, out);
}

/// The lanes' styled fill of the first `shown` series of `chunk` on `lanes` (one per series, T27
/// §4.3 "fill / gradient", a stack's layers): each series' 2D fill ([`series_fill`], from its
/// stack base in `stacked`, else the floor), grouped by lane in series order (the 2D fill's
/// order: the renderer's under pass keeps it, its over pass goes front to back). None unless
/// the spec fills with a value (bars take the fill opacity as their own; `auto` is the line's own
/// ribbon) or nothing is filled. A series a selection leaves unmatched (`matched`) carries the 2D
/// view's `opacity.dimmed` to the morph's 2D end; `follow_item`: the fill fades with its Line item
/// (a comparison layer's).
pub fn fill_lanes(
    c: &FillLanes<'_>,
    chunk: &Chunk,
    shown: usize,
    stacked: Option<&Stacked>,
    lanes: &[u16],
    matched: Option<&[bool]>,
    follow_item: bool,
) -> Option<MarkItem> {
    let Fill::Value(fv) = c.spec.style.fill else {
        return None;
    };
    if c.spec.style.draw == DrawStyle::Bars {
        return None;
    }
    let pal = dash_tokens::series_palette(c.theme);
    let mut per_lane: Vec<(u16, Vec<FillVertex>)> = Vec::new();
    let mut below = Vec::new();
    let mut series = Vec::new();
    for (s, &lane) in lanes.iter().enumerate().take(shown.min(chunk.series.len())) {
        let n = (chunk.offsets[s + 1] - chunk.offsets[s]) as usize;
        let ts: Vec<f64> = (0..n).map(|k| chunk.t_ms(s, k)).collect();
        let base = stacked
            .and_then(|st| st.bases.get(s))
            .and_then(|b| b.as_deref());
        let meta = &chunk.series[s];
        let colour = pal[usize::from(dash_colour::series_colour_index(
            meta.key_hash,
            &meta.labels,
        )) % 8];
        let mut v = Vec::new();
        series_fill(
            fv,
            c.spec,
            &c.frame,
            c.theme,
            &ts,
            chunk.series_values(s),
            base,
            colour,
            1.0,
            &mut v,
        );
        if !v.is_empty() {
            let path = series_path(
                &ts,
                chunk.series_values(s),
                c.frame.window,
                &c.frame.plot,
                c.frame.domain,
            );
            let top = interpolate_pieces(&path.pieces, c.spec.style.interpolation);
            below.extend(v.iter().map(|x| {
                let p = [f64::from(x.pos[0]), f64::from(x.pos[1])];
                line_dist(&top, p[0], p[1]).map_or(f32::MAX, |d| d as f32)
            }));
            let dim = matched.is_some_and(|m| !m.get(s).copied().unwrap_or(false));
            let mul = if dim {
                dash_tokens::opacity::DIMMED
            } else {
                1.0
            };
            let [r, g, b, _] = colour.0;
            series.push([r, g, b, (mul * 255.0).round() as u8]);
            per_lane.push((lane, v));
        }
    }
    if per_lane.is_empty() {
        return None;
    }
    let runs: Vec<(u16, u32)> = per_lane.iter().map(|(l, v)| (*l, v.len() as u32)).collect();
    let vertices: Vec<FillVertex> = per_lane.into_iter().flat_map(|(_, v)| v).collect();
    let id = fill_id(&runs, &vertices, &below, &series, follow_item);
    Some(MarkItem::Fill {
        vertices: vertices.into(),
        reveal_x_css: None,
        ramp: None,
        lanes: Some(LaneFill {
            id,
            runs,
            series,
            follow_item,
            owner: None,
            below_css: below.into(),
        }),
    })
}

/// A hash of a lane fill's geometry and baked paint: its GPU copy's key.
fn fill_id(
    runs: &[(u16, u32)],
    vertices: &[FillVertex],
    below: &[f32],
    series: &[[u8; 4]],
    follow: bool,
) -> u64 {
    let mut h: u64 = 0xcbf2_9ce4_8422_2325;
    let mut eat = |w: u32| {
        for byte in w.to_le_bytes() {
            h ^= u64::from(byte);
            h = h.wrapping_mul(0x0100_0000_01b3);
        }
    };
    eat(u32::from(follow));
    for (l, n) in runs {
        eat(u32::from(*l));
        eat(*n);
    }
    for c in series {
        eat(u32::from_le_bytes(*c));
    }
    for v in vertices {
        for x in v.pos.iter().chain(&v.colour) {
            eat(x.to_bits());
        }
    }
    for b in below {
        eat(b.to_bits());
    }
    h
}

/// How far, CSS px, row `y` at `x` lies from the line `pieces` (x non-decreasing each, in x
/// order), either way (a negative stack's band lies above its line); where the line runs
/// vertically at `x`, from its nearest row there. None outside every piece.
fn line_dist(pieces: &[Vec<Pt>], x: f64, y: f64) -> Option<f64> {
    let i = pieces.partition_point(|p| p.last().is_none_or(|l| l[0] < x));
    let piece = pieces
        .get(i)
        .filter(|p| p.first().is_some_and(|a| a[0] <= x))?;
    let k = piece.partition_point(|p| p[0] < x);
    let mut best: Option<f64> = None;
    let mut take = |row: f64| {
        let d = (y - row).abs();
        best = Some(best.map_or(d, |b: f64| b.min(d)));
    };
    // Every vertex at x, and the segment crossing x.
    for p in piece[k..].iter().take_while(|p| p[0] == x) {
        take(p[1]);
    }
    if k > 0 && k < piece.len() && piece[k][0] > x {
        let (a, b) = (piece[k - 1], piece[k]);
        take(a[1] + (b[1] - a[1]) * (x - a[0]) / (b[0] - a[0]));
    }
    best
}
