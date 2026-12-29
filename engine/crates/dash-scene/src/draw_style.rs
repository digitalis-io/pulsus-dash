//! Draw styles (T27-001, T27-005, T27-010; #406): the line's width, dash, dot, points and bars draw
//! style, the Rust mirror of the client's `vis/drawStyle.ts` (`seriesPath`, `dashRuns`,
//! `dotCentres`, `loneCentres`, `showsPoints`, `barRects`), operation for operation in f64,
//! checked against the same `engine/fixtures/style-draw.json`; and the shapes the renderer draws
//! from them ([`style_shapes`]: anti-aliased segments, discs and rectangles of the shape pipeline,
//! one `MarkItem::Marks` per frame, the same on T1 and T2).
//!
//! A series' path is its drawn columns (one per CSS px) at the column centre: each column's first,
//! min, max and last sample in time order (a decimated column keeps its extremes), joined to the
//! next column unless a NaN lies between them, plus the joins to the samples past each plot edge.
//! Pieces break at a NaN. The geometry is built per frame in plot CSS px from the data-space chunk
//! as drawn (negated, stacked: [`crate::style::Stacked`]), so the 3D forms of T27 §4.3 (#410) take
//! the same chunk and draw it per lane, with width and dash still in screen space.

use dash_axes::PlotRect;
use dash_marks::desc::OverlayShape;
use dash_scales::{Range64, tick_y};
use dash_tokens::Rgba8;

use crate::style::{Fill, LineStyle, Pt, column_count, column_of, first_at};

/// How a series is drawn (T27-001).
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, serde::Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum DrawStyle {
    #[default]
    Line,
    Bars,
    Points,
}

/// TS `DashStyle`: `[on, off]` CSS px, `"dot"`, or null (solid).
#[derive(Clone, Copy, Debug, Default, PartialEq)]
pub enum Dash {
    #[default]
    Solid,
    Dash {
        on: f64,
        off: f64,
    },
    Dot,
}

impl<'de> serde::Deserialize<'de> for Dash {
    fn deserialize<D: serde::Deserializer<'de>>(d: D) -> Result<Self, D::Error> {
        #[derive(serde::Deserialize)]
        #[serde(untagged)]
        enum Wire {
            Dot(DotTag),
            Pair([f64; 2]),
        }
        #[derive(serde::Deserialize)]
        enum DotTag {
            #[serde(rename = "dot")]
            Dot,
        }
        Ok(match Option::<Wire>::deserialize(d)? {
            None => Dash::Solid,
            Some(Wire::Dot(DotTag::Dot)) => Dash::Dot,
            Some(Wire::Pair([on, off])) => Dash::Dash { on, off },
        })
    }
}

/// When a line draws its points (T27-001).
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, serde::Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum PointsMode {
    Auto,
    Always,
    #[default]
    Never,
}

/// A bar's alignment to its sample time.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, serde::Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum BarAlign {
    Before,
    #[default]
    Centre,
    After,
}

/// TS `BarStyle`: `width` of the step (0.1–1) and its alignment.
#[derive(Clone, Copy, Debug, PartialEq, serde::Deserialize)]
pub struct BarStyle {
    pub width: f64,
    pub align: BarAlign,
}

impl Default for BarStyle {
    fn default() -> Self {
        Self {
            width: DEFAULT_BAR_WIDTH,
            align: BarAlign::Centre,
        }
    }
}

/// The default bar width, of the step (T27 §6).
pub const DEFAULT_BAR_WIDTH: f64 = 0.8;
/// The default point diameter, CSS px (T27 §6).
pub const DEFAULT_POINT_SIZE: f64 = 5.0;
/// A bars series with one sample takes this share of the window as its step (TS `LONE_BAR_SHARE`).
pub const LONE_BAR_SHARE: f64 = 1.0 / 20.0;

/// The stroke a style draws (TS `Stroke`).
#[derive(Clone, Copy, Debug, PartialEq)]
pub enum Stroke {
    None,
    Solid { width: f64 },
    Dash { width: f64, on: f64, off: f64 },
    Dot { width: f64 },
}

/// The stroke width of `style`, CSS px (the `chart-line` token when unset).
pub fn width_of(style: &LineStyle) -> f64 {
    style
        .width
        .unwrap_or(f64::from(dash_tokens::size::CHART_LINE))
}

/// The point diameter of `style`, CSS px.
pub fn point_size_of(style: &LineStyle) -> f64 {
    style.point_size.unwrap_or(DEFAULT_POINT_SIZE)
}

/// TS `strokeOf`: none for bars, points or width 0.
pub fn stroke_of(style: &LineStyle) -> Stroke {
    let width = width_of(style);
    if style.draw != DrawStyle::Line || width.partial_cmp(&0.0) != Some(std::cmp::Ordering::Greater)
    {
        return Stroke::None;
    }
    match style.dash {
        Dash::Solid => Stroke::Solid { width },
        Dash::Dot => Stroke::Dot { width },
        Dash::Dash { on, off } => Stroke::Dash { width, on, off },
    }
}

/// TS `marksReach`: how far the style's shapes stand out from a value's row, whole CSS px: a dash's or a
/// step's half width, a dot, a lone sample's disc or a point. 0 for bars, which end at the plot.
pub fn marks_reach(style: &LineStyle) -> f64 {
    let stroke = match stroke_of(style) {
        Stroke::None => 0.0,
        Stroke::Solid { width } | Stroke::Dash { width, .. } | Stroke::Dot { width } => width,
    };
    let point = match (style.draw, style.points) {
        (DrawStyle::Bars, _) | (DrawStyle::Line, PointsMode::Never) => 0.0,
        _ => point_size_of(style) / 2.0,
    };
    stroke.max(point).ceil()
}

/// TS `replacesStroke`: the style draws its own shapes instead of the plain line (a dash, dots,
/// bars, points only, no stroke, or a solid stroke along step or smooth joins, T27-002).
pub fn replaces_stroke(style: &LineStyle) -> bool {
    !matches!(stroke_of(style), Stroke::Solid { .. })
        || style.interpolation != crate::interpolation::Interpolation::Linear
}

/// TS `SeriesPath`.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct SeriesPath {
    /// Polylines, CSS px; a piece of one vertex is a lone sample.
    pub pieces: Vec<Vec<Pt>>,
    /// The vertices of the samples inside the window.
    pub points: Vec<Pt>,
    /// Finite samples inside the window.
    pub count: usize,
    /// CSS px from the first to the last of them (unsnapped).
    pub span_px: f64,
}

/// One column's first, min, max and last sample: (index, value).
#[derive(Clone, Copy)]
struct Agg {
    x: usize,
    first: (usize, f64),
    min: (usize, f64),
    max: (usize, f64),
    last: (usize, f64),
}

/// TS `seriesPath`: the path of one series (CSS px).
pub fn series_path(
    ts: &[f64],
    vs: &[f64],
    w: Range64,
    plot: &PlotRect,
    domain: Range64,
) -> SeriesPath {
    let n = column_count(plot);
    let len = ts.len().min(vs.len());
    if n == 0 || w.hi.partial_cmp(&w.lo) != Some(std::cmp::Ordering::Greater) || len == 0 {
        return SeriesPath::default();
    }
    let span = w.hi - w.lo;
    let lin_x = |t: f64| plot.x + (t - w.lo) / span * plot.width;
    let y = |v: f64| tick_y(v, domain.lo, domain.hi, plot.y, plot.height);
    let fin = |k: usize| vs[k].is_finite();
    let a = first_at(&ts[..len], w.lo, false);
    let b = first_at(&ts[..len], w.hi, true);
    let left_edge = a >= 1 && a < len && fin(a - 1) && fin(a);
    let right_edge = b >= 1 && b < len && fin(b - 1) && fin(b);
    let mut out = SeriesPath::default();
    let mut open = false;
    let mut agg: Option<Agg> = None;
    let (mut first_t, mut last_t) = (f64::NAN, f64::NAN);
    let push = |out: &mut SeriesPath, open: &mut bool, p: Pt| {
        if *open {
            if let Some(cur) = out.pieces.last_mut() {
                cur.push(p);
            }
        } else {
            out.pieces.push(vec![p]);
            *open = true;
        }
    };
    let flush = |out: &mut SeriesPath, open: &mut bool, agg: &mut Option<Agg>| {
        let Some(g) = agg.take() else { return };
        // In time order (first ≤ the extremes ≤ last), each sample once.
        let (e0, e1) = if g.min.0 <= g.max.0 {
            (g.min, g.max)
        } else {
            (g.max, g.min)
        };
        let cx = plot.x + g.x as f64 + 0.5;
        let mut prev = usize::MAX;
        for (k, v) in [g.first, e0, e1, g.last] {
            if k == prev {
                continue;
            }
            prev = k;
            let p = [cx, y(v)];
            push(out, open, p);
            out.points.push(p);
        }
    };
    let from = if left_edge { a - 1 } else { a };
    let to = if right_edge { b + 1 } else { b };
    for k in from..to {
        let (t, v) = (ts[k], vs[k]);
        if !v.is_finite() {
            flush(&mut out, &mut open, &mut agg);
            open = false;
            continue;
        }
        if !(t >= w.lo && t <= w.hi) {
            flush(&mut out, &mut open, &mut agg);
            push(&mut out, &mut open, [lin_x(t), y(v)]);
            continue;
        }
        out.count += 1;
        if first_t.is_nan() {
            first_t = t;
        }
        last_t = t;
        let x = column_of(t, w, n);
        match agg.as_mut() {
            Some(g) if g.x == x => {
                if v < g.min.1 {
                    g.min = (k, v);
                }
                if v > g.max.1 {
                    g.max = (k, v);
                }
                g.last = (k, v);
            }
            _ => {
                flush(&mut out, &mut open, &mut agg);
                let s = (k, v);
                agg = Some(Agg {
                    x,
                    first: s,
                    min: s,
                    max: s,
                    last: s,
                });
            }
        }
    }
    flush(&mut out, &mut open, &mut agg);
    out.span_px = if out.count > 1 {
        lin_x(last_t) - lin_x(first_t)
    } else {
        0.0
    };
    out
}

fn lerp(a: Pt, b: Pt, f: f64) -> Pt {
    [a[0] + (b[0] - a[0]) * f, a[1] + (b[1] - a[1]) * f]
}

fn seg_len(a: Pt, b: Pt) -> f64 {
    let dx = b[0] - a[0];
    let dy = b[1] - a[1];
    (dx * dx + dy * dy).sqrt()
}

/// TS `dashRuns`: `on` CSS px drawn, `off` skipped, from each piece's first vertex, continuous over
/// its vertices; each dash a polyline of ≥ 2 vertices.
pub fn dash_runs(pieces: &[Vec<Pt>], on: f64, off: f64) -> Vec<Vec<Pt>> {
    let mut runs = Vec::new();
    if on.partial_cmp(&0.0) != Some(std::cmp::Ordering::Greater) {
        return runs;
    }
    if off.partial_cmp(&0.0) != Some(std::cmp::Ordering::Greater) {
        return pieces.iter().filter(|p| p.len() >= 2).cloned().collect();
    }
    for piece in pieces {
        if piece.len() < 2 {
            continue;
        }
        let mut drawn = true;
        let mut left = on;
        let mut run: Option<Vec<Pt>> = Some(vec![piece[0]]);
        for i in 1..piece.len() {
            let (a, b) = (piece[i - 1], piece[i]);
            let len = seg_len(a, b);
            let mut pos = 0.0;
            while len - pos >= left {
                pos += left;
                let pt = lerp(a, b, pos / len);
                if drawn {
                    if let Some(mut r) = run.take() {
                        r.push(pt);
                        runs.push(r);
                    }
                } else {
                    run = Some(vec![pt]);
                }
                drawn = !drawn;
                left = if drawn { on } else { off };
            }
            left -= len - pos;
            if drawn && let Some(r) = run.as_mut() {
                r.push(b);
            }
        }
        if let Some(r) = run
            && r.len() >= 2
        {
            runs.push(r);
        }
    }
    runs
}

/// TS `dotPeriod`: the distance between dot centres, CSS px.
pub fn dot_period(width: f64) -> f64 {
    3.0 * width + 1.0
}

/// TS `dotCentres`.
pub fn dot_centres(pieces: &[Vec<Pt>], width: f64) -> Vec<Pt> {
    let mut out = Vec::new();
    let p = dot_period(width);
    for piece in pieces {
        if piece.len() < 2 {
            continue;
        }
        let (mut acc, mut next) = (0.0, 0.0);
        for i in 1..piece.len() {
            let (a, b) = (piece[i - 1], piece[i]);
            let len = seg_len(a, b);
            while next <= acc + len {
                out.push(if len > 0.0 {
                    lerp(a, b, (next - acc) / len)
                } else {
                    a
                });
                next += p;
            }
            acc += len;
        }
    }
    out
}

/// TS `loneCentres`.
pub fn lone_centres(pieces: &[Vec<Pt>]) -> Vec<Pt> {
    pieces
        .iter()
        .filter(|p| p.len() == 1)
        .map(|p| p[0])
        .collect()
}

/// TS `showsPoints`.
pub fn shows_points(mode: PointsMode, path: &SeriesPath, point_size: f64) -> bool {
    if mode == PointsMode::Never || path.count == 0 {
        return false;
    }
    if mode == PointsMode::Always || path.count == 1 {
        return true;
    }
    path.span_px / (path.count - 1) as f64 >= 3.0 * point_size + 4.0
}

/// TS `autoPointsShown`: `shows_points(Auto, series_path(…), point_size)` from one scan of the
/// window's samples (`n` of them, the time of sample k `t_of(k)`), with no allocation.
pub fn auto_points_shown(
    n: usize,
    t_of: impl Fn(usize) -> f64,
    vs: &[f64],
    w: Range64,
    plot: &PlotRect,
    point_size: f64,
) -> bool {
    let len = n.min(vs.len());
    if column_count(plot) == 0
        || w.hi.partial_cmp(&w.lo) != Some(std::cmp::Ordering::Greater)
        || len == 0
    {
        return false;
    }
    let span = w.hi - w.lo;
    let lin_x = |t: f64| plot.x + (t - w.lo) / span * plot.width;
    let bound = |x: f64, after: bool| {
        let (mut lo, mut hi) = (0, len);
        while lo < hi {
            let mid = (lo + hi) / 2;
            let t = t_of(mid);
            if if after { t <= x } else { t < x } {
                lo = mid + 1;
            } else {
                hi = mid;
            }
        }
        lo
    };
    let (a, b) = (bound(w.lo, false), bound(w.hi, true));
    let (mut count, mut first_t, mut last_t) = (0usize, f64::NAN, f64::NAN);
    for (k, v) in vs.iter().enumerate().take(b).skip(a) {
        if !v.is_finite() {
            continue;
        }
        let t = t_of(k);
        count += 1;
        if first_t.is_nan() {
            first_t = t;
        }
        last_t = t;
    }
    let span_px = if count > 1 {
        lin_x(last_t) - lin_x(first_t)
    } else {
        0.0
    };
    let path = SeriesPath {
        count,
        span_px,
        ..SeriesPath::default()
    };
    shows_points(PointsMode::Auto, &path, point_size)
}

/// TS `BarRect`, CSS px.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct BarRect {
    pub x: f64,
    pub y: f64,
    pub w: f64,
    pub h: f64,
}

/// TS `barFloor`.
pub fn bar_floor(domain: Range64) -> f64 {
    if domain.lo <= 0.0 && 0.0 <= domain.hi {
        0.0
    } else {
        domain.lo
    }
}

fn bar_step(ts: &[f64]) -> f64 {
    let mut step = f64::INFINITY;
    for k in 1..ts.len() {
        let d = ts[k] - ts[k - 1];
        if d > 0.0 && d < step {
            step = d;
        }
    }
    if step == f64::INFINITY {
        f64::NAN
    } else {
        step
    }
}

fn clip_bar(x0: f64, y0: f64, x1: f64, y1: f64, plot: &PlotRect) -> Option<BarRect> {
    let cx0 = x0.max(plot.x);
    let cx1 = x1.min(plot.x + plot.width);
    let cy0 = y0.max(plot.y);
    let cy1 = y1.min(plot.y + plot.height);
    (cx1 > cx0 && cy1 > cy0).then_some(BarRect {
        x: cx0,
        y: cy0,
        w: cx1 - cx0,
        h: cy1 - cy0,
    })
}

/// TS `Math.min`/`Math.max` on finite values (both operands finite here).
fn min2(a: f64, b: f64) -> f64 {
    if a < b { a } else { b }
}
fn max2(a: f64, b: f64) -> f64 {
    if a > b { a } else { b }
}

/// TS `barRects`: the bars of one series (CSS px, clipped to the plot).
pub fn bar_rects(
    ts: &[f64],
    vs: &[f64],
    base: Option<&[f64]>,
    w: Range64,
    plot: &PlotRect,
    domain: Range64,
    bar: BarStyle,
) -> Vec<BarRect> {
    bar_rects_timed(ts, vs, base, w, plot, domain, bar)
        .into_iter()
        .map(|(r, _, _)| r)
        .collect()
}

/// [`bar_rects`] with the time each bar stands for and its sample (#410 part 2: the 3D pick reads
/// it): the sample's time and index, or a decimated column's centre and None.
pub fn bar_rects_timed(
    ts: &[f64],
    vs: &[f64],
    base: Option<&[f64]>,
    w: Range64,
    plot: &PlotRect,
    domain: Range64,
    bar: BarStyle,
) -> Vec<(BarRect, f64, Option<usize>)> {
    let mut out = Vec::new();
    let n = column_count(plot);
    let len = ts.len().min(vs.len());
    if n == 0 || w.hi.partial_cmp(&w.lo) != Some(std::cmp::Ordering::Greater) || len == 0 {
        return out;
    }
    let span = w.hi - w.lo;
    let lin_x = |t: f64| plot.x + (t - w.lo) / span * plot.width;
    let y = |v: f64| tick_y(v, domain.lo, domain.hi, plot.y, plot.height);
    let floor = bar_floor(domain);
    let bottom_of = |k: usize| base.map_or(floor, |b| b.get(k).copied().unwrap_or(f64::NAN));
    let a = first_at(&ts[..len], w.lo, false);
    let b = first_at(&ts[..len], w.hi, true);
    if b - a > n {
        let mut lo = vec![f64::INFINITY; n];
        let mut hi = vec![f64::NEG_INFINITY; n];
        for k in a..b {
            let (v, f) = (vs[k], bottom_of(k));
            if !v.is_finite() || !f.is_finite() {
                continue;
            }
            let x = column_of(ts[k], w, n);
            lo[x] = min2(lo[x], min2(v, f));
            hi[x] = max2(hi[x], max2(v, f));
        }
        for x in 0..n {
            let (l, h) = (lo[x], hi[x]);
            // A column without a bar keeps ±∞ (never NaN: only finite values reach it).
            if h < l {
                continue;
            }
            let px = plot.x + x as f64;
            let t = w.lo + (x as f64 + 0.5) / n as f64 * span;
            out.extend(clip_bar(px, y(h), px + 1.0, y(l), plot).map(|r| (r, t, None)));
        }
        return out;
    }
    let step = bar_step(&ts[..len]);
    let width = bar.width
        * if step.is_nan() {
            span * LONE_BAR_SHARE
        } else {
            step
        };
    for k in 0..len {
        let (t, v, f) = (ts[k], vs[k], bottom_of(k));
        if !v.is_finite() || !f.is_finite() {
            continue;
        }
        let t0 = match bar.align {
            BarAlign::Before => t - width,
            BarAlign::After => t,
            BarAlign::Centre => t - width / 2.0,
        };
        let t1 = t0 + width;
        if t1 < w.lo || t0 > w.hi {
            continue;
        }
        let (yv, yf) = (y(v), y(f));
        out.extend(
            clip_bar(lin_x(t0), min2(yv, yf), lin_x(t1), max2(yv, yf), plot)
                .map(|r| (r, t, Some(k))),
        );
    }
    out
}

/// The bars' opacity (TS `barAlpha`): the fill opacity when one is set, else opaque.
pub fn bar_alpha(style: &LineStyle) -> f64 {
    match style.fill {
        Fill::Value(v) => v.opacity / 100.0,
        Fill::Auto | Fill::None => 1.0,
    }
}

/// `c` at `alpha` of opacity (TS `withAlpha` on an opaque colour: round(alpha × 255)).
pub fn with_alpha(c: Rgba8, alpha: f64) -> Rgba8 {
    let a = (alpha.clamp(0.0, 1.0) * 255.0).round() as u8;
    Rgba8([c.0[0], c.0[1], c.0[2], a])
}

/// What [`style_shapes`] draws of a series: the style's own strokes or bars, and the points.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Parts {
    pub strokes: bool,
    pub points: bool,
}

/// One series to draw: its times, drawn values, stacked base, colour and alpha.
#[derive(Clone, Copy, Debug)]
pub struct StyledSeries<'a> {
    pub ts: &'a [f64],
    pub vs: &'a [f64],
    pub base: Option<&'a [f64]>,
    pub colour: Rgba8,
    pub alpha: f64,
}

fn f32p(p: Pt) -> [f32; 2] {
    [p[0] as f32, p[1] as f32]
}

fn discs(out: &mut Vec<OverlayShape>, centres: &[Pt], r: f64, colour: Rgba8) {
    if r.partial_cmp(&0.0) != Some(std::cmp::Ordering::Greater) {
        return;
    }
    out.extend(centres.iter().map(|c| OverlayShape::Disc {
        centre: f32p(*c),
        r_css: r as f32,
        colour,
    }));
}

/// TS `drawStyledSeries` as shapes: the dashes (segments with butt ends and round joins), dots,
/// lone discs, bars and points of one series, appended to `out`.
pub fn style_shapes(
    out: &mut Vec<OverlayShape>,
    s: &StyledSeries<'_>,
    style: &LineStyle,
    w: Range64,
    plot: &PlotRect,
    domain: Range64,
    parts: Parts,
) {
    if style.draw == DrawStyle::Bars {
        if !parts.strokes {
            return;
        }
        let colour = with_alpha(s.colour, bar_alpha(style) * s.alpha);
        for r in bar_rects(s.ts, s.vs, s.base, w, plot, domain, style.bar) {
            out.push(OverlayShape::Rect {
                css: [r.x as f32, r.y as f32, r.w as f32, r.h as f32],
                colour,
            });
        }
        return;
    }
    let path = series_path(s.ts, s.vs, w, plot, domain);
    let colour = with_alpha(s.colour, s.alpha);
    let stroke = stroke_of(style);
    if parts.strokes && stroke != Stroke::None {
        // The joins as the interpolation bends them (T27-002); linear: the path itself.
        let pieces = crate::interpolation::interpolate_pieces(&path.pieces, style.interpolation);
        let segments = |out: &mut Vec<OverlayShape>, runs: &[Vec<Pt>], width: f64| {
            for run in runs {
                let last = run.len().saturating_sub(2);
                for (i, pair) in run.windows(2).enumerate() {
                    out.push(OverlayShape::Segment {
                        a: f32p(pair[0]),
                        b: f32p(pair[1]),
                        half_w_css: (width / 2.0) as f32,
                        round: [i > 0, i < last],
                        colour,
                    });
                }
            }
        };
        match stroke {
            Stroke::Dash { width, on, off } => {
                segments(out, &dash_runs(&pieces, on, off), width);
                discs(out, &lone_centres(&pieces), width, colour);
            }
            Stroke::Solid { width } => {
                segments(out, &pieces, width);
                discs(out, &lone_centres(&pieces), width, colour);
            }
            Stroke::Dot { width } => {
                discs(out, &dot_centres(&pieces, width), width / 2.0, colour);
                discs(out, &lone_centres(&pieces), width, colour);
            }
            Stroke::None => {}
        }
    }
    let ps = point_size_of(style);
    if parts.points && (style.draw == DrawStyle::Points || shows_points(style.points, &path, ps)) {
        discs(out, &path.points, ps / 2.0, colour);
    }
}
