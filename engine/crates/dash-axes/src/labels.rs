//! Axis, threshold and event labels (#69 Part 1, plan §4.1; T02-011, ADR-0022, ADR-0023): ports of
//! Canvas 2D's `heldLabels`, `placeThresholdLabels` and `layoutEventLabels`, measured in the axis
//! face (JetBrains Mono, `font.advance.mono` per code point, as the TS fixtures measure it).

use dash_units::{Unit, format_compact, format_value};

use crate::{PlotRect, label_height, tok};

/// One value label as drawn (TS `HeldLabel`): `text` empty = omitted (its gridline stays).
#[derive(Clone, Debug, PartialEq)]
pub struct ValueLabel {
    pub text: String,
    /// Drawn whole inside the plot on a chip.
    pub chip: bool,
}

/// The width of `s` in the axis face, CSS px (unrounded: `measureText`).
pub fn measure(s: &str) -> f64 {
    let advance = tok(dash_tokens::font::advance::MONO);
    let size = tok(dash_tokens::font::size::XS);
    s.chars().count() as f64 * advance * size
}

/// TS `heldLabels`: per tick, the full label within `band`, else the compact one, else a chip in
/// the plot (`room` wide) with the full label, else the compact one, else omitted (T02-011).
pub fn held_labels(ticks: &[f64], unit: &Unit, band: f64, room: f64) -> Vec<ValueLabel> {
    ticks
        .iter()
        .map(|t| {
            let full = format_value(*t, unit);
            let full_w = measure(&full);
            if full_w <= band {
                return ValueLabel {
                    text: full,
                    chip: false,
                };
            }
            let compact = format_compact(*t, unit);
            let compact_w = measure(&compact);
            if compact_w <= band {
                return ValueLabel {
                    text: compact,
                    chip: false,
                };
            }
            if full_w <= room {
                return ValueLabel {
                    text: full,
                    chip: true,
                };
            }
            if compact_w <= room {
                return ValueLabel {
                    text: compact,
                    chip: true,
                };
            }
            ValueLabel {
                text: String::new(),
                chip: false,
            }
        })
        .collect()
}

/// TS `fitText`: the longest prefix (at least 2 code points, shorter than the text) that fits `room`
/// with `…`; None when none does.
pub fn fit_text(text: &str, room: f64) -> Option<String> {
    let cps: Vec<char> = text.chars().collect();
    let (mut lo, mut hi) = (2i64, cps.len() as i64 - 1);
    let mut best = None;
    while lo <= hi {
        let n = (lo + hi) / 2;
        let candidate: String = cps[..n as usize].iter().collect::<String>() + "…";
        if measure(&candidate) <= room {
            best = Some(candidate);
            lo = n + 1;
        } else {
            hi = n - 1;
        }
    }
    best
}

/// TS `truncated`: `fit_text`, or the first code point.
pub fn truncated(text: &str, room: f64) -> String {
    fit_text(text, room)
        .unwrap_or_else(|| text.chars().next().map(String::from).unwrap_or_default())
}

/// A threshold's state glyph (TS `StateEncoding[state].glyph`).
pub fn state_glyph(state: u8) -> char {
    match state {
        0 => '◐',
        1 => '◉',
        _ => '■',
    }
}

/// A laid-out threshold label (TS `LaidOutLabel`): its box, full text, drawn text, whether it was
/// clipped, its state (None for the `+N` chip), its line's y in the plot and its leader's edge.
#[derive(Clone, Debug, PartialEq)]
pub struct ThresholdLabel {
    pub box_: PlotRect,
    pub text: String,
    pub drawn: String,
    pub clipped: bool,
    /// 0 watch, 1 degraded, 2 failing; None the overflow chip.
    pub state: Option<u8>,
    pub line_y: Option<f64>,
    pub edge: Option<f64>,
    pub desired: f64,
}

/// One threshold to label: its value's y, state and label text (`label` as given).
#[derive(Clone, Debug, PartialEq)]
pub struct ThresholdIn {
    pub y: f64,
    pub state: u8,
    pub label: String,
}

fn stack(items: &mut [ThresholdLabel], plot: &PlotRect) {
    let h = label_height();
    let g = tok(dash_tokens::space::S_1);
    for k in 0..items.len() {
        let top = if k == 0 {
            items[k].desired.max(plot.y)
        } else {
            items[k].desired.max(items[k - 1].box_.y + h + g)
        };
        items[k].box_.y = top;
    }
    let bottom = plot.y + plot.height;
    let Some(last) = items.last_mut() else {
        return;
    };
    if last.box_.y + h <= bottom {
        return;
    }
    last.box_.y = bottom - h;
    for k in (0..items.len().saturating_sub(1)).rev() {
        let top = items[k].box_.y.min(items[k + 1].box_.y - g - h);
        if top == items[k].box_.y {
            break;
        }
        items[k].box_.y = top;
    }
}

/// TS `layoutThresholdLabels` (ADR-0022): one box per finite line, stacked without overlap,
/// shifted up whole at the bottom, the ones that cannot fit gathered into one `+N` chip; in stack
/// order.
pub fn threshold_labels(plot: &PlotRect, lines: &[ThresholdIn]) -> Vec<ThresholdLabel> {
    let h = label_height();
    let g = tok(dash_tokens::space::S_1);
    let pad = tok(dash_tokens::space::S_1);
    let s2 = tok(dash_tokens::space::S_2);
    let bottom = plot.y + plot.height;
    let max_w = (plot.width - 2.0 * s2)
        .min(dash_units::js_round(plot.width / 2.0))
        .max(0.0);
    let mut items: Vec<ThresholdLabel> = Vec::new();
    for l in lines.iter().filter(|l| l.y.is_finite()) {
        let text = format!("{} {}", state_glyph(l.state), l.label);
        let (desired, line_y, edge) = if l.y < plot.y {
            (plot.y, None, Some(plot.y))
        } else if l.y > bottom {
            (bottom - h, None, Some(bottom))
        } else {
            let d = if l.y - g - h < plot.y {
                l.y + g
            } else {
                l.y - g - h
            };
            (d, Some(l.y), None)
        };
        let room = max_w - 2.0 * pad;
        let fits = measure(&text) <= room;
        let drawn = if fits {
            text.clone()
        } else {
            truncated(&text, room)
        };
        let width = measure(&drawn) + 2.0 * pad;
        items.push(ThresholdLabel {
            box_: PlotRect {
                x: plot.x + s2,
                y: 0.0,
                width,
                height: h,
            },
            text,
            drawn,
            clipped: !fits,
            state: Some(l.state),
            line_y,
            edge,
            desired,
        });
    }
    items.sort_by(|a, b| a.desired.total_cmp(&b.desired));
    stack(&mut items, plot);
    if items.first().is_some_and(|f| f.box_.y < plot.y) {
        let n = ((plot.height + g) / (h + g)).floor() as i64;
        let keep = (n - 1).max(0) as usize;
        let hidden: Vec<ThresholdLabel> = items.split_off(keep.min(items.len()));
        if n <= 0 || hidden.is_empty() {
            return Vec::new();
        }
        let chip_text = format!("+{}", hidden.len());
        let chip = ThresholdLabel {
            box_: PlotRect {
                x: plot.x + s2,
                y: 0.0,
                width: measure(&chip_text) + 2.0 * pad,
                height: h,
            },
            text: hidden
                .iter()
                .map(|x| x.text.as_str())
                .collect::<Vec<_>>()
                .join("; "),
            drawn: chip_text,
            clipped: true,
            state: None,
            line_y: None,
            edge: None,
            desired: hidden[0].desired,
        };
        items.push(chip);
        items.sort_by(|a, b| a.desired.total_cmp(&b.desired));
        stack(&mut items, plot);
    }
    items
}

/// One event to label (TS `EventMarker` in view): id, time, end, glyph of its kind and title.
#[derive(Clone, Debug, PartialEq)]
pub struct EventIn {
    pub id: String,
    pub at_ms: f64,
    pub glyph: Option<char>,
    pub title: String,
}

/// A laid-out event label (TS `LaidOutEvent`).
#[derive(Clone, Debug, PartialEq)]
pub struct EventLabel {
    pub box_: PlotRect,
    /// The first member's line, CSS px.
    pub x: f64,
    pub ids: Vec<String>,
    pub text: String,
    pub clipped: bool,
    /// The text drawn at the box's left edge; None when no form fits.
    pub drawn: Option<String>,
}

#[derive(Clone, Debug)]
struct Member {
    id: String,
    x: f64,
    full: String,
    short: String,
}

/// TS `eventLabel`: `${glyph} ${title}` or the title.
pub fn event_label(glyph: Option<char>, title: &str) -> String {
    match glyph {
        Some(g) => format!("{g} {title}"),
        None => title.to_owned(),
    }
}

fn place(members: &[Member], anchor: f64, limit: f64, lo: f64) -> Option<EventLabel> {
    let one = members.first()?;
    let single = members.len() == 1;
    let n = members.len();
    let chip = if n <= 99 {
        format!("+{n}")
    } else {
        "99+".to_owned()
    };
    let top = tok(dash_tokens::space::S_2);
    let out = |drawn: String, x: f64| EventLabel {
        box_: PlotRect {
            x,
            y: top,
            width: measure(&drawn),
            height: label_height(),
        },
        x: one.x,
        ids: members.iter().map(|m| m.id.clone()).collect(),
        text: members
            .iter()
            .map(|m| m.full.as_str())
            .collect::<Vec<_>>()
            .join("; "),
        clipped: !(single && drawn == one.full),
        drawn: Some(drawn),
    };
    let room_a = limit - anchor;
    let forms_a: Vec<Option<String>> = if single {
        vec![Some(one.full.clone()), fit_text(&one.full, room_a)]
    } else {
        vec![Some(chip.clone())]
    };
    for f in forms_a.into_iter().flatten() {
        if measure(&f) <= room_a {
            return Some(out(f, anchor));
        }
    }
    let room_b = limit - lo;
    let forms_b: Vec<Option<String>> = if single {
        vec![
            Some(one.full.clone()),
            fit_text(&one.full, room_b),
            Some(one.short.clone()),
        ]
    } else {
        vec![Some(chip)]
    };
    for f in forms_b.into_iter().flatten() {
        if measure(&f) <= room_b {
            let w = measure(&f);
            return Some(out(f, limit - w));
        }
    }
    None
}

/// TS `layoutEventLabels` (ADR-0023): the event lines' x (at `round(x) + 0.5`) and the labels in
/// the band above the plot, grouped, placed, merged or gathered into one chip.
pub fn event_labels(
    plot: &PlotRect,
    window: (f64, f64),
    events: &[EventIn],
) -> (Vec<f64>, Vec<EventLabel>) {
    let span = window.1 - window.0;
    let mut inview: Vec<&EventIn> = events
        .iter()
        .filter(|e| e.at_ms.is_finite() && e.at_ms >= window.0 && e.at_ms <= window.1)
        .collect();
    inview.sort_by(|a, b| a.at_ms.total_cmp(&b.at_ms).then_with(|| a.id.cmp(&b.id)));
    let members: Vec<Member> = inview
        .iter()
        .map(|e| {
            let first = e.title.chars().next().map(String::from).unwrap_or_default();
            Member {
                id: e.id.clone(),
                x: dash_units::js_round(plot.x + (e.at_ms - window.0) / span * plot.width) + 0.5,
                full: event_label(e.glyph, &e.title),
                short: e
                    .glyph
                    .map_or_else(|| format!("{first}…"), |g| g.to_string()),
            }
        })
        .collect();
    if members.is_empty() {
        return (Vec::new(), Vec::new());
    }
    let g = tok(dash_tokens::space::S_1);
    let target = tok(dash_tokens::size::TARGET_MIN);
    let (l, r) = (plot.x, plot.x + plot.width);
    let mut groups: Vec<(f64, Vec<Member>)> = Vec::new();
    for m in &members {
        match groups.last_mut() {
            Some(cur) if m.x - cur.0 < target => cur.1.push(m.clone()),
            _ => groups.push((m.x, vec![m.clone()])),
        }
    }
    let anchors: Vec<f64> = groups.iter().map(|x| l.max(x.0 - g)).collect();
    let limit_of = |last: usize| anchors.get(last + 1).map_or(r, |next| next - g);
    // (members, anchor, last group index, label)
    let mut placed: Vec<(Vec<Member>, f64, usize, EventLabel)> = Vec::new();
    let mut k = 0;
    while k < groups.len() {
        let mut c = (groups[k].1.clone(), anchors[k], k);
        loop {
            let lo = placed.last().map_or(l, |p| p.3.box_.x + p.3.box_.width + g);
            if let Some(label) = place(&c.0, c.1, limit_of(c.2), lo) {
                placed.push((c.0, c.1, c.2, label));
                break;
            }
            if let Some(prev) = placed.pop() {
                let mut ms = prev.0;
                ms.extend(c.0);
                c = (ms, prev.1, c.2);
                continue;
            }
            let all_anchor = anchors.first().copied().unwrap_or(l);
            let one = place(&members, all_anchor, r, l);
            placed.clear();
            let label = one.unwrap_or_else(|| EventLabel {
                box_: PlotRect {
                    x: l,
                    y: tok(dash_tokens::space::S_2),
                    width: (r - l).max(0.0),
                    height: label_height(),
                },
                x: members.first().map_or(l, |m| m.x),
                ids: members.iter().map(|m| m.id.clone()).collect(),
                text: members
                    .iter()
                    .map(|m| m.full.as_str())
                    .collect::<Vec<_>>()
                    .join("; "),
                clipped: true,
                drawn: None,
            });
            placed.push((members.clone(), all_anchor, groups.len() - 1, label));
            k = groups.len();
            break;
        }
        k += 1;
    }
    (
        members.iter().map(|m| m.x).collect(),
        placed.into_iter().map(|p| p.3).collect(),
    )
}
