//! The shared selection on a line frame (plan #68 C2c2 §3.2; ADR-0025, T25-006): its keys matched
//! against the frame's shown series (relevance) and its interval band. Ports of the Canvas 2D
//! `selection.ts` `matchedKeys` and `drawSelectionBand`.

use dash_axes::PlotRect;
use dash_marks::desc::HOVER_DIMMED;
use dash_marks::{DrawList, Emphasis, EmphasisMode, MarkItem, OverlayShape};
use dash_scales::Range64;
use dash_tokens::{ColourRole, Theme, colour, opacity};
use dash_wire::Chunk;

/// The page selection as the worker holds it (`FrameSelection`): only keys that are exactly 16
/// lower-case hex digits are kept (any other string matches no series key, as the TS string
/// compare); `from_ms`/`to_ms` the interval (None = none).
#[derive(Clone, Debug, Default, PartialEq)]
pub struct SelectionIn {
    pub keys: Vec<u64>,
    pub from_ms: Option<f64>,
    pub to_ms: Option<f64>,
}

impl SelectionIn {
    /// From the TS selection: each key kept as its `u64` only when it is exactly 16 lower-case hex
    /// digits (C1's `key_hash` rule), so `00000000000000A1` matches nothing, as in TS.
    pub fn new<'a>(
        keys: impl IntoIterator<Item = &'a str>,
        from_ms: Option<f64>,
        to_ms: Option<f64>,
    ) -> Self {
        let keys = keys
            .into_iter()
            .filter(|k| {
                k.len() == 16
                    && k.bytes()
                        .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
            })
            .filter_map(|k| u64::from_str_radix(k, 16).ok())
            .collect();
        Self {
            keys,
            from_ms,
            to_ms,
        }
    }
}

/// TS `matchedKeys` over the shown series: one flag per shown series, None when no key is among
/// them (the frame then dims nothing).
pub fn matched(chunk: &Chunk, shown: usize, sel: &SelectionIn) -> Option<Vec<bool>> {
    if sel.keys.is_empty() {
        return None;
    }
    let flags: Vec<bool> = chunk
        .series
        .iter()
        .take(shown)
        .map(|s| sel.keys.contains(&s.key_hash))
        .collect();
    flags.iter().any(|m| *m).then_some(flags)
}

/// The Line item's emphasis of a match (plan #68 C2c2 §4.2): `opacity.dimmed`, `focus` and the
/// underlay 4 px wider than the line (T25-006).
pub fn emphasis(matched: Vec<bool>, theme: Theme) -> Emphasis {
    Emphasis {
        matched,
        dimmed: opacity::DIMMED,
        focus: colour(theme, ColourRole::Focus),
        underlay_extra_css: 4.0,
        mode: EmphasisMode::Selection,
        layer: None,
    }
}

/// The emphasis of a 2D hover on the series `matched` flags (owner request 2026-11-30, #535): the
/// others at [`HOVER_DIMMED`], the hovered one [`dash_marks::desc::HOVER_WIDTH_SCALE`] times
/// wider, no underlay.
pub fn hover_emphasis(matched: Vec<bool>, theme: Theme) -> Emphasis {
    Emphasis {
        matched,
        dimmed: HOVER_DIMMED,
        focus: colour(theme, ColourRole::Focus),
        underlay_extra_css: 0.0,
        mode: EmphasisMode::Hover,
        layer: None,
    }
}

/// A 2D hover's emphasis of the series with key `key` on `list` (#535), the draw list of a 2D
/// line frame: each Line item drawing that series and carrying no emphasis of its own gets
/// [`hover_emphasis`]. Nothing changes when a selection dims any item (an active selection wins
/// over the hover) or no item draws the series. The items of a panel with own styles (#565) are
/// dimmed together, axis by axis (T27-014: `hover_layer`), their points after the lit line. Only the passes change: the item's data and its
/// decimation are the same, so nothing is uploaded again.
pub fn emphasise_2d(list: &mut DrawList, key: u64, theme: Theme) {
    let selected = list.items.iter().any(|it| {
        matches!(it, MarkItem::Line { emphasis: Some(e), .. } if e.mode == EmphasisMode::Selection)
    });
    if selected {
        return;
    }
    // The problem pass (T27-009 (c), #526 part B §3.2): its Line item's chunk is a drawn one,
    // earlier in the list, tagged by `PROBLEM_TAG`, and its marks are flagged `problem`; it is
    // drawn only without an emphasis, so a hover that applies takes all of it away.
    let tag = crate::build::PROBLEM_TAG << 52;
    let mut seen: Vec<u64> = Vec::new();
    let flags: Vec<bool> = list
        .items
        .iter()
        .map(|it| match it {
            MarkItem::Line { chunk, .. } => {
                let p = seen.contains(&(chunk.id.0 ^ tag));
                seen.push(chunk.id.0);
                p
            }
            MarkItem::Marks { problem, .. } => *problem,
            _ => false,
        })
        .collect();
    let applies = list.items.iter().zip(&flags).any(|(it, p)| match it {
        MarkItem::Line {
            chunk,
            series,
            emphasis: None,
            ..
        } => {
            !p && (series.start..series.end).any(|s| {
                chunk
                    .series
                    .get(s as usize)
                    .is_some_and(|m| m.key_hash == key)
            })
        }
        _ => false,
    });
    if !applies {
        return;
    }
    let mut keep = flags.iter().map(|d| !d);
    list.items.retain(|_| keep.next().unwrap_or(true));
    if let Some(id) = hover_layer_of(list, key) {
        emphasise_layer(list, key, id, theme);
        return;
    }
    for it in &mut list.items {
        if let MarkItem::Line {
            chunk,
            series,
            emphasis,
            ..
        } = it
        {
            if emphasis.is_some() {
                continue;
            }
            let matched: Vec<bool> = (series.start..series.end)
                .map(|s| {
                    chunk
                        .series
                        .get(s as usize)
                        .is_some_and(|m| m.key_hash == key)
                })
                .collect();
            if matched.iter().any(|m| *m) {
                *emphasis = Some(hover_emphasis(matched, theme));
            }
        }
    }
}

/// A 2D list under a pointer in two parts: what stays as the pointer moves, for the renderer to keep
/// as a picture (`Renderer::render_kept`), and what is drawn over it in each frame.
#[derive(Clone, Debug)]
pub struct Kept {
    /// Which picture of the layer `under` is: 0 as it stands, else with every line of a dim layer dimmed.
    pub variant: u32,
    pub under: DrawList,
    pub over: DrawList,
}

/// What lies over every line whatever its place in the list (`Renderer`): drawn in each frame.
fn on_top(it: &MarkItem) -> bool {
    matches!(
        it,
        MarkItem::Overlay { .. } | MarkItem::Text { .. } | MarkItem::Planes { .. }
    )
}

/// `list` (2D, without a hover) in two parts, the series `key` emphasised as [`emphasise_2d`] does:
/// dimming all lines of its layer and drawing that one alone over them, whichever it is, gives one
/// picture to keep for all of them. None for a list that can't be parted so.
pub fn keep_2d(list: &DrawList, key: Option<u64>, theme: Theme) -> Option<Kept> {
    let mut under = list.clone();
    if let Some(key) = key {
        emphasise_2d(&mut under, key, theme);
    }
    let hovered = |it: &MarkItem| match it {
        MarkItem::Line {
            emphasis: Some(e), ..
        } if e.mode == EmphasisMode::Hover => Some(e.layer),
        _ => None,
    };
    let at: Vec<usize> = (0..under.items.len())
        .filter(|k| hovered(&under.items[*k]).is_some())
        .collect();
    let (mut variant, mut lit, mut split) = (0, Vec::new(), under.items.len());
    if let (Some(first), Some(last)) = (at.first(), at.last()) {
        let sweep = |k: &usize| matches!(under.items[*k], MarkItem::Sweep);
        split = match hovered(&under.items[*first]).flatten() {
            // Lit where its own layer ends.
            Some(_) => (last + 1..split).find(sweep).unwrap_or(split),
            None if at.len() == 1 && !(0..split).any(|k| sweep(&k)) => last + 1,
            None => return None,
        };
        variant = 1 + u32::try_from(*first).ok()?;
        for k in &at {
            lit.extend(part_lit(&mut under.items[*k]));
        }
    }
    let rest = under.items.split_off(split);
    let (top, lines): (Vec<_>, Vec<_>) = under.items.drain(..).partition(on_top);
    under.items = lines;
    let over = DrawList {
        items: lit.into_iter().chain(rest).chain(top).collect(),
        ..under.clone()
    };
    Some(Kept {
        variant,
        under,
        over,
    })
}

/// The matched series of a hovered Line item as items of their own, wider; `it` then dims them all.
fn part_lit(it: &mut MarkItem) -> Vec<MarkItem> {
    let whole = it.clone();
    let MarkItem::Line {
        emphasis: Some(e), ..
    } = it
    else {
        return Vec::new();
    };
    let lit = (0..e.matched.len())
        .filter(|s| e.matched[*s])
        .collect::<Vec<_>>();
    e.matched.fill(false);
    lit.into_iter()
        .filter_map(|s| {
            let mut one = whole.clone();
            if let MarkItem::Line {
                series,
                colour_slots,
                lanes,
                width_css,
                emphasis,
                area,
                dash_start,
                hover_layer,
                ..
            } = &mut one
            {
                let k = series.start + u32::try_from(s).ok()?;
                *series = k..k + 1;
                *colour_slots = colour_slots.get(s).copied().into_iter().collect();
                *lanes = None;
                *width_css *= dash_marks::desc::HOVER_WIDTH_SCALE;
                *emphasis = None;
                *area = None;
                *dash_start = dash_start
                    .as_ref()
                    .and_then(|d| d.get(s))
                    .map(|d| std::sync::Arc::from([*d]));
                *hover_layer = None;
            }
            Some(one)
        })
        .collect()
}

/// Per series of a Line item, whether it is the series `key`.
fn is_key(chunk: &Chunk, series: &std::ops::Range<u32>, key: u64) -> Vec<bool> {
    (series.start..series.end)
        .map(|s| {
            let m = chunk.series.get(s as usize);
            m.is_some_and(|m| m.key_hash == key)
        })
        .collect()
}

/// The hover layer of the item drawing the series `key`.
fn hover_layer_of(list: &DrawList, key: u64) -> Option<u8> {
    list.items.iter().find_map(|it| match it {
        MarkItem::Line {
            chunk,
            series,
            hover_layer,
            ..
        } if is_key(chunk, series, key).contains(&true) => *hover_layer,
        _ => None,
    })
}

/// The emphasis of the series `key` over every other line of the hover layer `id`.
fn emphasise_layer(list: &mut DrawList, key: u64, id: u8, theme: Theme) {
    let (mut items, mut points) = (Vec::new(), Vec::new());
    let mut of_layer = false;
    for mut it in list.items.drain(..) {
        match &mut it {
            MarkItem::Line {
                chunk,
                series,
                emphasis,
                hover_layer,
                ..
            } => {
                of_layer = *hover_layer == Some(id);
                if of_layer {
                    let mut e = hover_emphasis(is_key(chunk, series, key), theme);
                    e.layer = Some(id);
                    *emphasis = Some(e);
                }
            }
            // The points of the item before them.
            MarkItem::Marks { series: 0, .. } if of_layer => {
                points.push(it);
                continue;
            }
            _ => of_layer = false,
        }
        items.push(it);
    }
    if !points.is_empty() {
        items.push(MarkItem::Sweep);
        items.append(&mut points);
    }
    list.items = items;
}

/// TS `drawSelectionBand`: `[x(from), max(x(to ?? from) − x(from), 1 device px)]` over the
/// plot's height, cut to the plot (at least 1 device px wide), in `selection`; None without an
/// interval (`from_ms` None), with an empty view, or wholly outside the plot. Drawn whatever the
/// keys: relevance applies to dimming only.
pub fn selection_band(
    plot: &PlotRect,
    view: Range64,
    sel: &SelectionIn,
    dpr: f32,
    theme: Theme,
) -> Option<OverlayShape> {
    let from = sel.from_ms?;
    let span = view.hi - view.lo;
    // As TS `!(span > 0)`: NaN spans too.
    let positive = span > 0.0;
    if !positive {
        return None;
    }
    let x = |t: f64| plot.x + (t - view.lo) / span * plot.width;
    let x0 = x(from);
    let x1 = x(sel.to_ms.unwrap_or(from));
    let min = 1.0 / if dpr > 0.0 { f64::from(dpr) } else { 1.0 };
    let right0 = x0 + (x1 - x0).max(min);
    // As TS `!(right0 >= plot.x) || !(x0 <= right)`: a NaN end draws nothing.
    let inside = right0 >= plot.x && x0 <= plot.x + plot.width;
    if !inside {
        return None;
    }
    let left = x0.max(plot.x);
    let right = right0.min(plot.x + plot.width);
    Some(OverlayShape::Rect {
        css: [
            left as f32,
            plot.y as f32,
            (right - left).max(min) as f32,
            plot.height as f32,
        ],
        colour: colour(theme, ColourRole::Selection),
    })
}
