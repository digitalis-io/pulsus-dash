//! The engine's own text and the shapes around it (#69 Part 1, plan §4.1): the value labels (in full,
//! compact or on a chip under a held band, T02-011), the time axis and its ticks (T02-018), the
//! threshold labels with their chips and leaders (ADR-0022), the event labels (ADR-0023), and the
//! T27 overlays' 2D shapes — threshold areas, time regions and ranged events (T27-007). Positions
//! are Canvas 2D's (`draw.ts`, `thresholdMark.ts`, `eventMark.ts`), so the summaries' label boxes
//! equal Canvas 2D's.

use dash_axes::labels::{
    EventIn, ThresholdIn, event_labels, held_labels, measure, threshold_labels,
};
use dash_axes::{Band, PlotRect, ValueAxis, ZoneTable, label_height, time_ticks};
use dash_marks::{Align, Baseline, Chip, FontKind, OverlayShape, TextAnchor, TextRun};
use dash_scales::Range64;
use dash_tokens::{ColourRole, Rgba8, Theme, colour};
use dash_units::Unit;

use crate::spec::{ThresholdDirection, ThresholdLine, ThresholdState};
use crate::summary::{EventLabelBox, LabelBox};
use crate::{EventMark, RegionBand};

/// A token as the f64 it was authored as (dash-axes' `tok`).
fn tok(x: f32) -> f64 {
    x.to_string().parse().unwrap_or(f64::from(x))
}

/// The axis face's size, CSS px (`AXIS_FONT`: `font.size.xs`, the mono face).
fn axis_px() -> f32 {
    dash_tokens::font::size::XS
}

/// Everything the layer draws besides the marks: text runs and shapes over the series, shapes
/// under them, and the summary's label boxes.
#[derive(Clone, Debug, Default)]
pub struct LayerText {
    pub runs: Vec<TextRun>,
    pub over: Vec<OverlayShape>,
    pub under: Vec<OverlayShape>,
    pub threshold_boxes: Vec<LabelBox>,
    pub event_boxes: Vec<EventLabelBox>,
    /// The time ticks' x, CSS px (the 3D floor grid's depth lines).
    pub tick_x: Vec<f64>,
    /// The time axis's ticks (drawn with the text in 2D, on the front plane in 3D).
    pub ticks: Vec<OverlayShape>,
}

fn run(text: String, at: [f64; 2], align: Align, baseline: Baseline, colour: Rgba8) -> TextRun {
    TextRun {
        text,
        at: [at[0] as f32, at[1] as f32],
        lane: 0.0,
        align,
        baseline,
        font: FontKind::Mono,
        size_px: axis_px(),
        colour,
        chip: None,
        anchor: TextAnchor::Plane,
        fade: false,
        scene: false,
    }
}

/// The value labels of `axis` (draw.ts `axisTexts` and `drawAxes`, `drawChips`): right-aligned
/// left of the plot, or under a held band the compact form, else whole on a chip in the plot, else
/// omitted (its gridline stays).
pub fn value_labels(axis: &ValueAxis, unit: &Unit, band: Band, theme: Theme, out: &mut LayerText) {
    let plot = &axis.plot;
    let muted = colour(theme, ColourRole::TextMuted);
    let s1 = tok(dash_tokens::space::S_1);
    let x = plot.x - tok(dash_tokens::size::CHART_TICK) - s1;
    let labels: Vec<(String, bool)> = match band {
        // Held without a band (a chart too small for one, `MIN_PLOT_W`): no labels, nor chips.
        Band::Fixed(w) if w <= 0.0 => return,
        Band::Fixed(w) => held_labels(&axis.ticks, unit, w, plot.width)
            .into_iter()
            .map(|l| (l.text, l.chip))
            .collect(),
        Band::Measure => axis
            .labels
            .iter()
            .map(|l| (l.text.clone(), false))
            .collect(),
    };
    for ((text, chip), l) in labels.into_iter().zip(&axis.labels) {
        if text.is_empty() {
            continue;
        }
        if !chip {
            out.runs.push(axis_run(run(
                text,
                [x, l.y_css],
                Align::Right,
                Baseline::Middle,
                muted,
            )));
            continue;
        }
        let h = label_height();
        let w = measure(&text);
        let pad = s1.min((plot.width - w) / 2.0).max(0.0);
        let cw = w + 2.0 * pad;
        let radius = tok(dash_tokens::radius::DEFAULT).min(h / 2.0).min(cw / 2.0);
        let mut r = run(
            text,
            [plot.x + pad, l.y_css],
            Align::Left,
            Baseline::Middle,
            muted,
        );
        r.chip = Some(Chip {
            colour: colour(theme, ColourRole::Surface2),
            rect: [
                plot.x as f32,
                (l.y_css - h / 2.0) as f32,
                cw as f32,
                h as f32,
            ],
            radius: radius as f32,
        });
        out.runs.push(axis_run(r));
    }
}

/// `r` as an axis label: it takes the 3D scene's label colour as the scene comes in.
fn axis_run(r: TextRun) -> TextRun {
    TextRun { scene: true, ..r }
}

/// The time axis (draw.ts `drawAxes`): a tick under the plot and its label centred below it; a
/// line's alert lanes' band (`lane_band`, #526 part B) between the plot and the ticks.
pub fn time_labels(
    plot: &PlotRect,
    lane_band: f64,
    window: Range64,
    zone: &ZoneTable,
    theme: Theme,
    out: &mut LayerText,
) {
    let muted = colour(theme, ColourRole::TextMuted);
    let tick = tok(dash_tokens::size::CHART_TICK);
    let s1 = tok(dash_tokens::space::S_1);
    let bottom = plot.y + plot.height + lane_band;
    let ticks = time_ticks(
        window.lo,
        window.hi,
        plot.width,
        zone,
        &measure,
        tok(dash_tokens::space::S_2),
    );
    for t in ticks {
        let x = dash_units::js_round(plot.x + t.x);
        out.tick_x.push(x);
        out.ticks.push(OverlayShape::Rect {
            css: [x as f32, bottom as f32, 1.0, tick as f32],
            colour: muted,
        });
        out.runs.push(axis_run(run(
            t.label,
            [plot.x + t.x, bottom + tick + s1],
            Align::Centre,
            Baseline::Top,
            muted,
        )));
    }
}

fn state_index(s: ThresholdState) -> u8 {
    match s {
        ThresholdState::Watch => 0,
        ThresholdState::Degraded => 1,
        ThresholdState::Failing => 2,
    }
}

fn state_colours(state: u8, theme: Theme) -> (Rgba8, Rgba8) {
    match state {
        0 => (
            colour(theme, ColourRole::Watch),
            colour(theme, ColourRole::WatchText),
        ),
        1 => (
            colour(theme, ColourRole::Degraded),
            colour(theme, ColourRole::DegradedText),
        ),
        _ => (
            colour(theme, ColourRole::Failing),
            colour(theme, ColourRole::FailingText),
        ),
    }
}

/// The threshold labels (thresholdMark.ts `drawThresholds`): each on a chip in its state's text
/// colour, a leader to its line when moved or off-axis; the summary's boxes.
pub fn threshold_label_runs(
    axis: &ValueAxis,
    lines: &[ThresholdLine],
    theme: Theme,
    out: &mut LayerText,
) {
    let plot = &axis.plot;
    let ins: Vec<ThresholdIn> = lines
        .iter()
        .filter_map(|l| {
            l.value.filter(|v| v.is_finite()).map(|v| ThresholdIn {
                y: axis.y(v),
                state: state_index(l.state),
                label: l.label.clone(),
            })
        })
        .collect();
    let pad = tok(dash_tokens::space::S_1);
    let muted = colour(theme, ColourRole::TextMuted);
    for it in threshold_labels(plot, &ins) {
        let b = it.box_;
        let mid = b.y + b.height / 2.0;
        let (line_c, text_c) = it.state.map_or((muted, muted), |s| state_colours(s, theme));
        let target = it.line_y.or(it.edge);
        if let (Some(_), Some(t)) = (it.state, target)
            && (b.y != it.desired || it.line_y.is_none())
        {
            let (y0, y1) = (mid.min(t), mid.max(t));
            out.over.push(OverlayShape::Rect {
                css: [
                    (plot.x + pad - 0.5) as f32,
                    y0 as f32,
                    1.0,
                    (y1 - y0) as f32,
                ],
                colour: line_c,
            });
        }
        let mut r = run(
            it.drawn.clone(),
            [b.x + pad, mid],
            Align::Left,
            Baseline::Middle,
            text_c,
        );
        r.chip = Some(Chip {
            colour: colour(theme, ColourRole::Surface2),
            rect: [b.x as f32, b.y as f32, b.width as f32, b.height as f32],
            radius: 0.0,
        });
        out.runs.push(r);
        out.threshold_boxes.push(LabelBox {
            box_: b,
            text: it.text,
            clipped: it.clipped,
        });
    }
}

/// The event labels (eventMark.ts `drawEventLabels`) in the band above the plot; the summary's
/// boxes.
pub fn event_label_runs(
    plot: &PlotRect,
    window: Range64,
    marks: &[EventMark],
    theme: Theme,
    out: &mut LayerText,
) {
    let ins: Vec<EventIn> = marks
        .iter()
        .map(|m| EventIn {
            id: m.id.clone(),
            at_ms: m.at_ms,
            glyph: m.glyph,
            title: m.title.clone(),
        })
        .collect();
    let muted = colour(theme, ColourRole::TextMuted);
    let (_, labels) = event_labels(plot, (window.lo, window.hi), &ins);
    for l in labels {
        if let Some(d) = &l.drawn {
            out.runs.push(run(
                d.clone(),
                [l.box_.x, l.box_.y],
                Align::Left,
                Baseline::Top,
                muted,
            ));
        }
        out.event_boxes.push(EventLabelBox {
            box_: l.box_,
            x: l.x,
            ids: l.ids,
            text: l.text,
            clipped: l.clipped,
        });
    }
}

fn with_alpha(c: Rgba8, a: f32) -> Rgba8 {
    let [r, g, b, a0] = c.0;
    Rgba8([r, g, b, (f32::from(a0) * a).round().clamp(0.0, 255.0) as u8])
}

/// The x of time `t` in the plot, clamped to it.
fn x_of(plot: &PlotRect, window: Range64, t: f64) -> f64 {
    let x = plot.x + (t - window.lo) / (window.hi - window.lo) * plot.width;
    x.clamp(plot.x, plot.x + plot.width)
}

/// T27-007's threshold areas, under the series: steps by value; `above` fills each step to the
/// next (the last to the plot's top), `below` each step from the previous (the first from the
/// bottom), in the step's state colour at `opacity.threshold-area`, clipped to the plot.
pub fn threshold_areas(
    axis: &ValueAxis,
    lines: &[ThresholdLine],
    dir: ThresholdDirection,
    theme: Theme,
) -> Vec<OverlayShape> {
    let plot = &axis.plot;
    let mut steps: Vec<(f64, u8)> = lines
        .iter()
        .filter_map(|l| {
            l.value
                .filter(|v| v.is_finite())
                .map(|v| (v, state_index(l.state)))
        })
        .collect();
    steps.sort_by(|a, b| a.0.total_cmp(&b.0));
    let (top, bottom) = (plot.y, plot.y + plot.height);
    let a = dash_tokens::opacity::THRESHOLD_AREA;
    let mut out = Vec::new();
    for (i, (v, s)) in steps.iter().enumerate() {
        let (y_lo, y_hi) = match dir {
            ThresholdDirection::Above => {
                let next = steps.get(i + 1).map_or(top, |n| axis.y(n.0));
                (next, axis.y(*v))
            }
            ThresholdDirection::Below => {
                let prev = if i == 0 {
                    bottom
                } else {
                    axis.y(steps[i - 1].0)
                };
                (axis.y(*v), prev)
            }
        };
        let (y0, y1) = (y_lo.clamp(top, bottom), y_hi.clamp(top, bottom));
        if y1 > y0 {
            out.push(OverlayShape::Rect {
                css: [
                    plot.x as f32,
                    y0 as f32,
                    plot.width as f32,
                    (y1 - y0) as f32,
                ],
                colour: with_alpha(state_colours(*s, theme).0, a),
            });
        }
    }
    out
}

/// Time regions and ranged events (T27-007), under the series: a band over the interval, the
/// plot's full height; regions in the `region` token, ranged events in `text-muted` at
/// `opacity.threshold-area`. Each band's x extent is returned with its shape (the 3D slabs).
pub fn bands(
    plot: &PlotRect,
    window: Range64,
    regions: &[RegionBand],
    marks: &[EventMark],
    theme: Theme,
) -> Vec<OverlayShape> {
    let mut out = Vec::new();
    let mut band = |from: f64, to: f64, c: Rgba8| {
        if !(from.is_finite() && to.is_finite()) || to <= window.lo || from >= window.hi {
            return;
        }
        let (x0, x1) = (x_of(plot, window, from), x_of(plot, window, to));
        if x1 > x0 {
            out.push(OverlayShape::Rect {
                css: [
                    x0 as f32,
                    plot.y as f32,
                    (x1 - x0) as f32,
                    plot.height as f32,
                ],
                colour: c,
            });
        }
    };
    for r in regions {
        band(r.from_ms, r.to_ms, colour(theme, ColourRole::Region));
    }
    let ranged = with_alpha(
        colour(theme, ColourRole::TextMuted),
        dash_tokens::opacity::THRESHOLD_AREA,
    );
    for m in marks {
        if let Some(end) = m.end_ms {
            band(m.at_ms, end, ranged);
        }
    }
    out
}

/// An axis's label (T27-006, #408): level above its tick labels in the title band, left-aligned at
/// the frame's left edge for the left axis, right-aligned at the plot's right edge for the right
/// one (clear of the frame's corner controls); `y` is the band's middle (`axes::title_y`).
pub fn axis_title(
    text: &str,
    plot: &PlotRect,
    right: bool,
    y: f64,
    colour: Rgba8,
    out: &mut LayerText,
) {
    let (x, align) = if right {
        (plot.x + plot.width, Align::Right)
    } else {
        (tok(dash_tokens::space::S_2), Align::Left)
    };
    out.runs.push(axis_run(run(
        text.to_owned(),
        [x, y],
        align,
        Baseline::Middle,
        colour,
    )));
}

/// The right axis's labels (T27-006, §4.6): left-aligned right of the plot, in the axis colour (its
/// first series'), on the right wall in 3D.
pub fn right_labels(axis: &ValueAxis, colour: Rgba8, lane: f32, out: &mut LayerText) {
    let plot = &axis.plot;
    let x = plot.x + plot.width + tok(dash_tokens::size::CHART_TICK) + tok(dash_tokens::space::S_1);
    for l in &axis.labels {
        if l.text.is_empty() {
            continue;
        }
        let mut r = run(
            l.text.clone(),
            [x, l.y_css],
            Align::Left,
            Baseline::Middle,
            colour,
        );
        r.anchor = TextAnchor::Wall;
        r.lane = lane;
        out.runs.push(r);
    }
}

/// One run of the firing tint (#526 part B §3.2): CSS px, `x` absolute.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct TintRect {
    pub x: f64,
    pub width: f64,
    pub state: ThresholdState,
}

/// Which alert shape a rect under the series is.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum UnderKind {
    /// A range rule's area (`opacity.alert-band`).
    Area,
    /// A run of the firing tint (`opacity.alert-span`).
    Tint,
}

/// An alert rect under the series (TS `UnderRect`): CSS px, its state colour at `alpha`.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct UnderRect {
    pub kind: UnderKind,
    pub x: f64,
    pub y: f64,
    pub width: f64,
    pub height: f64,
    pub state: ThresholdState,
    pub alpha: f64,
}

/// The firing tint rasterised per pixel column (TS `tintRects`, #526 part B §3.2): column `i` of
/// `0 … ceil(width) − 1` is plot-relative `[i, i + 1)`; an interval `[x0, x1)` (plot-relative,
/// clamped; an open end the right edge) touches column `i` when `x0 < i + 1` and `x1 > i`, a
/// zero-width one `floor(x0)`; an interval wholly outside the window touches none. Each column
/// takes the worst state touching it (failing, degraded, watch); runs of one state are one rect,
/// the last column clipped to the plot. At most `ceil(width)` rects; no visible interval dropped.
pub fn tint_rects(plot: &PlotRect, window: Range64, tint: &[crate::AlertTint]) -> Vec<TintRect> {
    let span = window.hi - window.lo;
    let width = plot.width;
    if !(span > 0.0 && width > 0.0) {
        return Vec::new();
    }
    let n = width.ceil() as usize;
    // Per column: 0 none, else 1 + the state's rank.
    let mut col = vec![0u8; n];
    let x_of = |t: f64| ((t - window.lo) / span * width).clamp(0.0, width);
    let last = (n - 1) as f64;
    for t in tint {
        let from = t.from_ms;
        let to = t.to_ms.unwrap_or(window.hi);
        if !(from.is_finite() && to.is_finite()) || to < from {
            continue;
        }
        let outside = if from < to {
            to <= window.lo || from >= window.hi
        } else {
            from < window.lo || from > window.hi
        };
        if outside {
            continue;
        }
        let (x0, x1) = (x_of(from), x_of(to));
        let (i0, i1) = if x1 > x0 {
            (x0.floor().min(last), (x1.ceil() - 1.0).clamp(0.0, last))
        } else {
            let i = x0.floor().min(last);
            (i, i)
        };
        let rank = 1 + state_index(t.state);
        for c in &mut col[i0 as usize..=i1 as usize] {
            *c = (*c).max(rank);
        }
    }
    let state = |r: u8| match r {
        1 => ThresholdState::Watch,
        2 => ThresholdState::Degraded,
        _ => ThresholdState::Failing,
    };
    let mut out = Vec::new();
    let mut i = 0;
    while i < n {
        let r = col[i];
        let start = i;
        while i < n && col[i] == r {
            i += 1;
        }
        if r == 0 {
            continue;
        }
        let end = if i == n { width } else { i as f64 };
        out.push(TintRect {
            x: plot.x + start as f64,
            width: end - start as f64,
            state: state(r),
        });
    }
    out
}

/// The rects a line draws behind its series for a board panel's alerts (TS `alertUnderRects`,
/// #526 part B §3.2, T27-013 (b), (c)): each range area on the value axis (`y`: a value's y as the
/// axis draws it; None = the plot's edge), clamped to the plot, full plot width, at
/// `opacity.alert-band`; then the tint's runs ([`tint_rects`]), full plot height, at
/// `opacity.alert-span`.
pub fn alert_under_rects(
    plot: &PlotRect,
    window: Range64,
    y: &dyn Fn(f64) -> f64,
    paint: &crate::AlertPaint,
) -> Vec<UnderRect> {
    let (top, bottom) = (plot.y, plot.y + plot.height);
    let mut out = Vec::new();
    for a in &paint.areas {
        let y_hi = a.hi.map_or(top, y);
        let y_lo = a.lo.map_or(bottom, y);
        let (y0, y1) = (
            y_hi.min(y_lo).clamp(top, bottom),
            y_hi.max(y_lo).clamp(top, bottom),
        );
        if y1 > y0 {
            out.push(UnderRect {
                kind: UnderKind::Area,
                x: plot.x,
                y: y0,
                width: plot.width,
                height: y1 - y0,
                state: a.state,
                alpha: f64::from(dash_tokens::opacity::ALERT_BAND),
            });
        }
    }
    for r in tint_rects(plot, window, &paint.tint) {
        out.push(UnderRect {
            kind: UnderKind::Tint,
            x: r.x,
            y: plot.y,
            width: r.width,
            height: plot.height,
            state: r.state,
            alpha: f64::from(dash_tokens::opacity::ALERT_SPAN),
        });
    }
    out
}

/// [`alert_under_rects`] as overlay shapes in their state colours (2D only).
pub fn alert_under(
    plot: &PlotRect,
    window: Range64,
    y: &dyn Fn(f64) -> f64,
    paint: &crate::AlertPaint,
    theme: Theme,
) -> Vec<OverlayShape> {
    alert_under_rects(plot, window, y, paint)
        .into_iter()
        .map(|r| OverlayShape::Rect {
            css: [r.x as f32, r.y as f32, r.width as f32, r.height as f32],
            colour: with_alpha(state_colours(state_index(r.state), theme).0, r.alpha as f32),
        })
        .collect()
}
