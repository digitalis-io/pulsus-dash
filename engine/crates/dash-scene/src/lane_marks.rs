//! The draw style's marks and the stack's group total in 3D (#410 part 2; T27 §4.3 rows "bars",
//! "points" and "stack", T27-011).
//!
//! **Marks.** A bars or points style (or points over a line) draws its 2D shapes in each series'
//! lane: [`lane_marks`] takes the 2D build's own shapes of each series (its rects or discs, colours
//! and alphas, the colour source's recolouring and a selection's dimming) and gives the Marks item
//! their lanes ([`LaneMarks`]): one run per series in the 2D order, its series' own colour and the
//! 2D view's multiplier. The renderer (`dash-marks` `line::marks3d`) draws each rect as an M11 box
//! [`MARK_BOX_DEPTH`](dash_marks::MARK_BOX_DEPTH) lanes deep centred on its lane (its 2D base and
//! height) and each disc as an M4 sprite of its radius on screen at (t, v, lane); at the morph's
//! 2D end they are the 2D shapes in the 2D order. The lanes' Line item then draws no stroke of its
//! own (bars and points only, `lane_forms::plain_stroke`). The pick hits the marks as presented
//! ([`PickMarks`]) and reads the sample each stands for.
//!
//! **Group total.** A stack's total ([`stack_total`]: each time's sum of the group's drawn values,
//! the shares' sum for `percent`) is a `text-muted` dashed line on the front lane (a Line item of
//! its own, `MUTED_SLOT`), shown only as the view leaves the front pose, so the morph's 2D end
//! stays the 2D picture.

use dash_marks::desc::{LaneMarks, MarkItem, OverlayShape};
use dash_wire::{Chunk, ChunkBuilder, ChunkId, SeriesMeta};

use crate::draw_style::{DrawStyle, Parts, PointsMode, bar_rects_timed};
use crate::hover::{PickMark, PickMarks};
use crate::lane_forms::LaneFrame;
use crate::style::{LineStyle, Stacked, column_count};

/// The group total's dash on screen, CSS px (on, off).
pub const TOTAL_DASH: (f64, f64) = (6.0, 4.0);

/// Whether `style` draws marks of its own: bars, points, or points over its line.
pub fn draws_marks(style: &LineStyle) -> bool {
    style.draw != DrawStyle::Line || style.points != PointsMode::Never
}

/// The parts of the 2D draw-style shapes a lane draws as marks: a bars style's bars, the points.
pub fn mark_parts(style: &LineStyle) -> Parts {
    Parts {
        strokes: style.draw == DrawStyle::Bars,
        points: true,
    }
}

/// What the lanes' marks read of the frame.
#[derive(Clone, Copy, Debug)]
pub struct MarksIn<'a> {
    pub style: &'a LineStyle,
    pub frame: LaneFrame,
    pub theme: dash_tokens::Theme,
}

/// The lanes' marks of the first `shown` series of `chunk` on `lanes` (one per series, T27 §4.3
/// "bars", "points"): `shapes_of(s, out)` appends series s's 2D shapes (the 2D build's own,
/// coloured and dimmed as 2D draws them), grouped by lane in series order. None unless the style
/// draws marks and some are drawn. A series a selection leaves unmatched (`matched`) carries the
/// 2D view's `opacity.dimmed`, lifted to 1 in the look; `follow_item`: the marks fade with their
/// Line item (a comparison layer's). With the item, the marks as the pick hits them, each with
/// the sample it stands for: a bar's own, a point's (or a decimated column's) nearest finite one
/// by time; its time and `own(s, k)`, sample k's own value (data units: a stack's raw value, the
/// value before negative-Y).
#[allow(clippy::too_many_arguments)]
pub fn lane_marks(
    m: &MarksIn<'_>,
    chunk: &Chunk,
    shown: usize,
    stacked: Option<&Stacked>,
    lanes: &[u16],
    matched: Option<&[bool]>,
    follow_item: bool,
    shapes_of: &dyn Fn(usize, &mut Vec<OverlayShape>),
    own: &dyn Fn(usize, usize) -> f64,
) -> Option<(MarkItem, PickMarks)> {
    if !draws_marks(m.style) {
        return None;
    }
    let pal = dash_tokens::series_palette(m.theme);
    let n = shown.min(lanes.len()).min(chunk.series.len());
    let mut shapes: Vec<OverlayShape> = Vec::new();
    let mut runs = Vec::new();
    let mut series = Vec::new();
    let mut pick = PickMarks {
        series: vec![Vec::new(); n],
        dims: vec![1.0; n],
    };
    let f = &m.frame;
    let cols = column_count(&f.plot) as f64;
    let span = f.window.hi - f.window.lo;
    let t_of = |x: f64| f.window.lo + (x - f.plot.x) / cols.max(1.0) * span;
    for (s, &lane) in lanes.iter().enumerate().take(n) {
        let from = shapes.len();
        shapes_of(s, &mut shapes);
        let count = shapes.len() - from;
        if count == 0 {
            continue;
        }
        // The bars' own samples (a bar aligned before or after its sample is not centred on it).
        let bars: Vec<(f64, Option<usize>)> = if m.style.draw == DrawStyle::Bars {
            let k = (chunk.offsets[s + 1] - chunk.offsets[s]) as usize;
            let ts: Vec<f64> = (0..k).map(|j| chunk.t_ms(s, j)).collect();
            let base = stacked
                .and_then(|st| st.bases.get(s))
                .and_then(|b| b.as_deref());
            bar_rects_timed(
                &ts,
                chunk.series_values(s),
                base,
                f.window,
                &f.plot,
                f.domain,
                m.style.bar,
            )
            .into_iter()
            .map(|(_, t, k)| (t, k))
            .collect()
        } else {
            Vec::new()
        };
        // The sample a mark stands for: (its time, its own value).
        let sample = |t: f64, k: Option<usize>| {
            let k = k.or_else(|| crate::hover::nearest_finite_index(chunk, s, t))?;
            Some((chunk.t_ms(s, k), own(s, k)))
        };
        let marks = &mut pick.series[s];
        for (j, sh) in shapes[from..].iter().enumerate() {
            match *sh {
                OverlayShape::Rect { css, colour } => {
                    let [x, y, w, h] = css.map(f64::from);
                    let (t, k) = bars.get(j).copied().unwrap_or((t_of(x + w / 2.0), None));
                    if let Some((t, v)) = sample(t, k) {
                        marks.push(PickMark::Box {
                            css: [x, y, x + w, y + h],
                            t,
                            v,
                            alpha: f32::from(colour.0[3]) / 255.0,
                        });
                    }
                }
                OverlayShape::Disc {
                    centre,
                    r_css,
                    colour,
                } => {
                    let [x, y] = centre.map(f64::from);
                    if let Some((t, v)) = sample(t_of(x), None) {
                        marks.push(PickMark::Sprite {
                            centre: [x, y],
                            r: f64::from(r_css),
                            t,
                            v,
                            alpha: f32::from(colour.0[3]) / 255.0,
                        });
                    }
                }
                OverlayShape::Segment { .. } => {}
            }
        }
        // The series' own colour (the colour sources' input, T30-004).
        let meta = &chunk.series[s];
        let colour = pal[usize::from(dash_colour::series_colour_index(
            meta.key_hash,
            &meta.labels,
        )) % 8];
        let dim = matched.is_some_and(|mm| !mm.get(s).copied().unwrap_or(false));
        let mul = if dim {
            dash_tokens::opacity::DIMMED
        } else {
            1.0
        };
        let [r, g, b, _] = colour.0;
        series.push([r, g, b, (mul * 255.0).round() as u8]);
        pick.dims[s] = mul;
        runs.push((lane, count as u32));
    }
    if runs.is_empty() {
        return None;
    }
    let id = marks_id(&runs, &shapes, &series, follow_item);
    Some((
        MarkItem::Marks {
            series: 0,
            shapes: shapes.into(),
            clip: [
                f.plot.x as f32,
                f.plot.y as f32,
                f.plot.width as f32,
                f.plot.height as f32,
            ],
            reveal_x_css: None,
            lanes: Some(LaneMarks {
                id,
                runs,
                series,
                follow_item,
                owner: None,
            }),
            problem: false,
        },
        pick,
    ))
}

/// A hash of a marks item's geometry and baked paint: its GPU copy's key.
fn marks_id(runs: &[(u16, u32)], shapes: &[OverlayShape], series: &[[u8; 4]], follow: bool) -> u64 {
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
    for s in shapes {
        let (kind, g, c) = match *s {
            OverlayShape::Rect { css, colour } => (0, css, colour),
            OverlayShape::Disc {
                centre,
                r_css,
                colour,
            } => (1, [centre[0], centre[1], r_css, 0.0], colour),
            OverlayShape::Segment {
                a,
                b,
                half_w_css,
                colour,
                ..
            } => (2, [a[0], a[1], b[0] + b[1], half_w_css], colour),
        };
        eat(kind);
        for x in g {
            eat(x.to_bits());
        }
        eat(u32::from_le_bytes(c.0));
    }
    h
}

/// The stack's group total of the members `members` of `st` (T27 §4.3 "stack"; T27-004: one
/// axis group's stacked series): on the union of the members' drawn times (each member's own
/// after its missing-data handling: `connect` drops a bridged null, so a member can have fewer
/// times than another), the sum of the members' drawn values there (each band's top less its
/// base: a negative pile's count down, a `percent` stack's shares; a member without a value at a
/// time adds 0), mapped by `map` (the axis's scale units); NaN where no member has a value, so the
/// total breaks where every member does. One series, its id derived from the stack's and the
/// members. None for fewer than two stacked members.
pub fn stack_total(st: &Stacked, members: &[usize], map: &dyn Fn(f64) -> f64) -> Option<Chunk> {
    let c = &st.chunk;
    let members: Vec<usize> = members
        .iter()
        .copied()
        .filter(|s| *s < c.series.len() && st.bases.get(*s).is_some_and(Option::is_some))
        .collect();
    if members.len() < 2 {
        return None;
    }
    // Each member's (time, drawn value) where both its top and base are finite.
    let mut times: Vec<f64> = Vec::new();
    let per: Vec<Vec<(f64, f64)>> = members
        .iter()
        .map(|&s| {
            let n = (c.offsets[s + 1] - c.offsets[s]) as usize;
            let base = st.bases[s].as_deref().unwrap_or(&[]);
            let tops = c.series_values(s);
            (0..n)
                .filter_map(|k| {
                    let t = c.t_ms(s, k);
                    times.push(t);
                    let (top, b) = (tops[k], base.get(k).copied().unwrap_or(f64::NAN));
                    (top.is_finite() && b.is_finite()).then_some((t, top - b))
                })
                .collect()
        })
        .collect();
    times.retain(|t| t.is_finite());
    times.sort_by(f64::total_cmp);
    times.dedup();
    let mut sum = vec![0.0f64; times.len()];
    let mut any = vec![false; times.len()];
    for vals in &per {
        for &(t, v) in vals {
            if let Ok(k) = times.binary_search_by(|x| x.total_cmp(&t)) {
                sum[k] += v;
                any[k] = true;
            }
        }
    }
    let vs: Vec<f64> = sum
        .iter()
        .zip(&any)
        .map(|(v, a)| if *a { map(*v) } else { f64::NAN })
        .collect();
    let mut h = c.id.0.rotate_left(17) ^ 0x5354_4f54;
    for s in &members {
        h = h.rotate_left(5) ^ (*s as u64);
    }
    let mut b = ChunkBuilder::explicit(ChunkId(h));
    let meta = SeriesMeta {
        key_hash: 0,
        labels: vec![("__name__".to_owned(), "stacked total".to_owned())].into(),
    };
    b.push_series(meta, Some(&times), &vs).ok()?;
    Some(b.finish())
}

/// The group total's stroke (T27 §4.3): the `chart-line` width, dashed [`TOTAL_DASH`], along the
/// stack's own joins.
pub fn total_style(style: &LineStyle) -> LineStyle {
    LineStyle {
        draw: DrawStyle::Line,
        width: Some(f64::from(dash_tokens::size::CHART_LINE)),
        dash: crate::draw_style::Dash::Dash {
            on: TOTAL_DASH.0,
            off: TOTAL_DASH.1,
        },
        interpolation: style.interpolation,
        ..LineStyle::default()
    }
}
