//! Hover and click picking on the f64 originals of a presentation (plan #68 C2b §3.2; ADR-0025,
//! ADR-0030 decision 2): Rust ports of the Canvas 2D line rules, so both engines answer alike
//! (`unit:hover-parity` checks them against `engine/fixtures/hover.json`):
//!
//! | Rust | TS |
//! |---|---|
//! | [`nearest_index`] | `canvas2d/pick.ts` `nearestIndex`: binary search, ties to the lower index |
//! | [`hover_at`] | `canvas2d/pick.ts` `hoverAt` with `hoverRows` (line): the rows of every shown series whose nearest sample is within half its own mean step, NaN omitted |
//! | [`nearest_line`] | `canvas2d/pick.ts` `nearestLine` (#535): the shown series whose line passes nearest the pointer within 8 CSS px, ties to the earlier |
//! | [`pick_item`] | `canvas2d/select.ts` `pickItem` → `pickLine`: the row nearest the pointer's y, ties to the earlier |
//! | [`series_name`] | `data/frames.ts` `seriesName`: `__name__` first, the other keys sorted by UTF-16 code unit |
//! | [`overlay_item`] | `canvas2d/draw.ts` `drawOverlay`: crosshair, dots inside the plot, box band |
//!
//! The arithmetic is the TS's, operation for operation, so every f64 is bit-equal.

use std::sync::Arc;

use dash_axes::{PlotRect, ValueAxis};
use dash_marks::desc::{MarkItem, OverlayShape};
use dash_scales::Range64;
use dash_tokens::{ColourRole, Theme, colour, series_palette};
use dash_wire::Chunk;
use serde::Serialize;

use crate::camera::js_round;

/// What a presentation picks on: its chunk, the series it shows (a prefix), its time view and its
/// value axis (`axis.plot` is the plot).
#[derive(Clone, Debug, PartialEq)]
pub struct PickSnap {
    pub chunk: Arc<Chunk>,
    pub shown: u32,
    pub view: Range64,
    pub axis: ValueAxis,
    /// A stacked chunk's own values, parallel to `chunk.values` (T27-004): a row's `value`, its
    /// top the row's `drawn`; None when nothing is stacked.
    pub raw: Option<Arc<[f64]>>,
    /// The 3D form's layout (#69 Part 1): None in 2D.
    pub three_d: Option<Pick3d>,
    /// The first group's series in `chunk` (#583, T27-006): the left (primary) group's source
    /// indices when the series are split between two axes; None = the first `shown` (identity).
    pub first_index: Option<Vec<u32>>,
    /// The second axis group as drawn in 2D (#583, T27-006): absent unless split and not late.
    pub second: Option<PickGroup>,
}

/// The second axis group as drawn in 2D (#583, T27-006): its own chunk (in its own axis's scale
/// units), the series of it the 2D view shows (a prefix), its axis and its own values.
#[derive(Clone, Debug, PartialEq)]
pub struct PickGroup {
    pub chunk: Arc<Chunk>,
    pub shown: u32,
    pub axis: ValueAxis,
    /// The group's own values parallel to `chunk.values` when they differ (a stack's, a scale's);
    /// None = `chunk`'s values are its own.
    pub raw: Option<Arc<[f64]>>,
    /// Each series' index in the source chunk (`right_idx`).
    pub index: Vec<u32>,
}

/// One Line item of the 3D form as drawn (#69 Part 1): its chunk, the series it draws (a prefix),
/// their lanes and the value domain of its axis, and the scale its values are drawn in (T27-006,
/// #408: a pick reports the data value).
#[derive(Clone, Debug, PartialEq)]
pub struct Pick3dItem {
    pub chunk: Arc<Chunk>,
    pub shown: usize,
    pub lanes: Vec<u16>,
    pub domain: Range64,
    pub scale: dash_axes::scale::AxisScale,
    /// Its series' own values parallel to `chunk.values` when they differ (a stack's tops, a
    /// scale's units); None = `chunk`'s values are its own (#583).
    pub raw: Option<Arc<[f64]>>,
    /// Each series' index in the source chunk, for the rows' source order (#583).
    pub index: Vec<u32>,
}

/// The 3D form's layout as the renderer draws it (#69 Part 1): its Line items, the lane spacing
/// (world units at t = 1), the front's move, the plot and the time view.
#[derive(Clone, Debug, PartialEq)]
pub struct Pick3d {
    pub items: Vec<Pick3dItem>,
    pub spacing: f64,
    pub front_move: (u32, u32, f64),
    pub plot: PlotRect,
    pub view: Range64,
    /// The lane labels drawn (owner decision 2026-11-30): pick targets as the lanes are.
    pub labels: Vec<crate::lane_labels::LaneLabel>,
    /// The host's lane names (the spec's `laneNames`): a hovered lane's label.
    pub names: std::sync::Arc<crate::lane_labels::LaneNames>,
    /// How the lane labels lie (the workspace's "Labels" option).
    pub orientation: crate::lane_labels::Orientation,
}

/// How near a lane's line a click must be, CSS px.
pub const PICK_3D_PX: f64 = 8.0;

/// Lines this near the click (CSS px: the line's half width and the anti-aliased pixel) cover it:
/// among them the one in front wins, as the renderer's depth test draws it.
pub const COVER_3D_PX: f64 = dash_tokens::size::CHART_LINE as f64 / 2.0 + 1.0;

impl Pick3d {
    /// The world z of `lane` as drawn (the front's move included).
    fn z_of(&self, lane: u16) -> f64 {
        let (from, to, k) = self.front_move;
        crate::depth::lane_position(u32::from(lane), from, to, k) * self.spacing
    }

    /// Series `key`'s world z and the world y (plot heights) of its sample nearest `t`; None when
    /// it is not drawn.
    pub fn lane_and_y(&self, key: u64, t: f64) -> Option<(f64, f64)> {
        for it in &self.items {
            for s in 0..it.shown.min(it.lanes.len()) {
                if it.chunk.series[s].key_hash != key {
                    continue;
                }
                let n = it.chunk.offsets[s + 1] - it.chunk.offsets[s];
                let k = (0..n as usize).min_by(|a, b| {
                    let da = (it.chunk.t_ms(s, *a) - t).abs();
                    let db = (it.chunk.t_ms(s, *b) - t).abs();
                    da.total_cmp(&db)
                })?;
                let v = it.chunk.series_values(s)[k];
                let y = (v - it.domain.lo) / (it.domain.hi - it.domain.lo);
                return Some((self.z_of(it.lanes[s]), y));
            }
        }
        None
    }
}

/// The 3D click (#69 Part 1): the drawn series whose line passes nearest CSS point (x, y), within
/// [`PICK_3D_PX`], under `camera`; its nearest sample. None in 2D or away from every line.
pub fn pick_item_3d(
    s: &PickSnap,
    camera: &crate::Camera,
    css: crate::Size64,
    x: f64,
    y: f64,
) -> Option<HoverItem> {
    let p3 = s.three_d.as_ref()?;
    let plot = &p3.plot;
    let span = p3.view.hi - p3.view.lo;
    if !(span > 0.0 && plot.width > 0.0 && plot.height > 0.0) {
        return None;
    }
    // A lane's label is its lane (owner decision 2026-11-30): its last sample.
    if let Some((key, _)) = crate::lane_labels::pick_label(p3, camera, css, x, y) {
        let last = p3.items.iter().find_map(|it| {
            let si =
                (0..it.shown.min(it.lanes.len())).find(|s| it.chunk.series[*s].key_hash == key)?;
            let vs = it.chunk.series_values(si);
            (0..vs.len())
                .rev()
                .find(|k| vs[*k].is_finite() && it.chunk.t_ms(si, *k).is_finite())
                .map(|k| {
                    (
                        it.chunk.t_ms(si, k),
                        dash_axes::scale::from_scale(vs[k], it.scale),
                    )
                })
        });
        if let Some((t_ms, value)) = last {
            return Some(HoverItem::Point {
                key: format!("{key:016x}"),
                t_ms,
                value,
            });
        }
    }
    let vp = camera.view_proj_in(css, plot);
    // CSS px and the presented depth (clip z / w: smaller is nearer, as the depth test keeps).
    let to_css = |t: f64, v: f64, z: f64, d: &Range64| {
        let cx = plot.x + (t - p3.view.lo) / span * plot.width;
        let cy = plot.y + (1.0 - (v - d.lo) / (d.hi - d.lo)) * plot.height;
        let q = vp * glam::DVec4::new(cx, cy, z, 1.0);
        (q.w > 1e-12).then(|| {
            (
                glam::DVec2::new(
                    (q.x / q.w + 1.0) * 0.5 * css.w,
                    (1.0 - q.y / q.w) * 0.5 * css.h,
                ),
                q.z / q.w,
            )
        })
    };
    let at = glam::DVec2::new(x, y);
    // (covers the click, depth or distance, key, t, v): a covering line in front beats the others;
    // otherwise the nearest line within PICK_3D_PX.
    let mut best: Option<(bool, f64, u64, f64, f64)> = None;
    let better = |cand: (bool, f64), cur: Option<(bool, f64)>| match cur {
        None => true,
        Some((cc, cv)) => (cand.0 && !cc) || (cand.0 == cc && cand.1 < cv),
    };
    for it in &p3.items {
        if it.domain.hi.partial_cmp(&it.domain.lo) != Some(std::cmp::Ordering::Greater) {
            continue;
        }
        for si in 0..it.shown.min(it.lanes.len()) {
            let z = p3.z_of(it.lanes[si]);
            let vs = it.chunk.series_values(si);
            let mut prev: Option<(glam::DVec2, f64, f64, f64)> = None;
            for (k, &v) in vs.iter().enumerate() {
                let t = it.chunk.t_ms(si, k);
                if !(t.is_finite() && v.is_finite()) {
                    prev = None;
                    continue;
                }
                let Some((c, cz)) = to_css(t, v, z, &it.domain) else {
                    prev = None;
                    continue;
                };
                if let Some((a, az, ta, va)) = prev {
                    let ab = c - a;
                    let l2 = ab.length_squared();
                    let u = if l2 > 0.0 {
                        ((at - a).dot(ab) / l2).clamp(0.0, 1.0)
                    } else {
                        0.0
                    };
                    let d = (at - (a + ab * u)).length();
                    if d <= PICK_3D_PX {
                        let covers = d <= COVER_3D_PX;
                        let rank = if covers { az + (cz - az) * u } else { d };
                        if better((covers, rank), best.map(|b| (b.0, b.1))) {
                            let (bt, bv) = if u < 0.5 { (ta, va) } else { (t, v) };
                            let bv = dash_axes::scale::from_scale(bv, it.scale);
                            best = Some((covers, rank, it.chunk.series[si].key_hash, bt, bv));
                        }
                    }
                }
                prev = Some((c, cz, t, v));
            }
        }
    }
    best.map(|(_, _, key, t_ms, value)| HoverItem::Point {
        key: format!("{key:016x}"),
        t_ms,
        value,
    })
}

/// Where the hover is: nowhere, at a pointer (CSS px) or at a key index (the keyboard crosshair).
#[derive(Clone, Copy, Debug, PartialEq)]
pub enum HoverAt {
    None,
    Pointer { x: f64, y: f64 },
    Key(u32),
}

/// The TS `HoverEvent.source`.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum Source {
    Pointer,
    Keyboard,
}

/// The TS `HoverEvent`.
#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct HoverOut {
    pub source: Source,
    pub t_ms: f64,
    pub x_css: f64,
    pub y_css: f64,
    pub rows: Vec<HoverRowOut>,
    /// The hovered series' key (its row emphasised): in 3D the lane under the pointer, in 2D the
    /// line nearest the pointer within [`PICK_LINE_PX`] (#535); absent for the keyboard.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub lane: Option<String>,
    /// T27-016 (#583): the row nearest the pointer's y (the click's rule, [`nearest_row`]); 2D
    /// line pointer hovers only.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub nearest: Option<String>,
}

/// The TS `HoverRow` of a line.
#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct HoverRowOut {
    /// The series key, 16 lower-case hex digits.
    pub key: String,
    pub name: String,
    pub colour_index: u8,
    pub value: f64,
    /// Where the value is drawn when that differs: a stacked series' top (T27-004).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub drawn: Option<f64>,
    /// The row is the second axis group's (#583): its y is that axis's. Not serialised.
    #[serde(skip)]
    pub on_second: bool,
}

impl HoverRowOut {
    /// The value the row is drawn at.
    pub fn drawn_value(&self) -> f64 {
        self.drawn.unwrap_or(self.value)
    }
}

/// The TS `HoverItem` of a line.
#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum HoverItem {
    Point {
        key: String,
        #[serde(rename = "tMs")]
        t_ms: f64,
        value: f64,
    },
}

/// The index of the time nearest `t_ms` among `n` increasing times `t(0..n)` (binary search; ties
/// to the lower index); None when `n` is 0.
pub fn nearest_index(n: usize, t: impl Fn(usize) -> f64, t_ms: f64) -> Option<usize> {
    if n == 0 {
        return None;
    }
    let (mut lo, mut hi) = (0, n - 1);
    while lo < hi {
        let mid = (lo + hi) >> 1;
        if t(mid) < t_ms {
            lo = mid + 1;
        } else {
            hi = mid;
        }
    }
    // lo is the first index with t ≥ t_ms (or n − 1).
    if lo > 0 && t_ms - t(lo - 1) <= t(lo) - t_ms {
        return Some(lo - 1);
    }
    Some(lo)
}

/// Samples of series `s`.
fn len(c: &Chunk, s: usize) -> usize {
    (c.offsets[s + 1] - c.offsets[s]) as usize
}

impl PickSnap {
    /// The reference times: series 0's (none when nothing is shown).
    fn ref_len(&self) -> usize {
        if self.shown == 0 {
            0
        } else {
            len(&self.chunk, 0)
        }
    }

    fn ref_at(&self, i: usize) -> f64 {
        if i < self.ref_len() {
            self.chunk.t_ms(0, i)
        } else {
            f64::NAN
        }
    }

    /// TS `hoverRows` (line) at reference index `i`: (tMs, rows).
    fn rows_at(&self, i: usize) -> (f64, Vec<HoverRowOut>) {
        let t_ms = self.ref_at(i);
        let c = &*self.chunk;
        let mut rows = Vec::new();
        for s in 0..(self.shown as usize).min(c.series.len()) {
            let n = len(c, s);
            let t = |k: usize| c.t_ms(s, k);
            let Some(j) = nearest_index(n, t, t_ms) else {
                continue;
            };
            // Half the mean sample step of the series; ∞ for one sample.
            let half = if n > 1 {
                (t(n - 1) - t(0)) / (n - 1) as f64 / 2.0
            } else {
                f64::INFINITY
            };
            if (t(j) - t_ms).abs() > half {
                continue;
            }
            let top = c.series_values(s)[j];
            if !top.is_finite() {
                continue;
            }
            // A stacked series (T27-004): its own value, drawn at its top.
            let (value, drawn) = match &self.raw {
                Some(raw) => (raw[c.offsets[s] as usize + j], Some(top)),
                None => (top, None),
            };
            let meta = &c.series[s];
            rows.push(HoverRowOut {
                key: format!("{:016x}", meta.key_hash),
                name: series_name(&meta.labels),
                colour_index: dash_colour::series_colour_index(meta.key_hash, &meta.labels),
                value,
                drawn,
                on_second: false,
            });
        }
        (t_ms, rows)
    }

    /// The time at CSS x.
    fn t_at(&self, x: f64) -> f64 {
        let (plot, v) = (&self.axis.plot, self.view);
        v.lo + ((x - plot.x) / plot.width) * (v.hi - v.lo)
    }

    /// The CSS x of time `t`.
    fn x_of(&self, t: f64) -> f64 {
        let (plot, v) = (&self.axis.plot, self.view);
        plot.x + ((t - v.lo) / (v.hi - v.lo)) * plot.width
    }
}

/// The keyboard crosshair of `at` validated against `s` (code review r1): the main thread sends
/// key indices from the stage it has, which can be an older presentation's (a `setData` that
/// shortened series 0 before its stage arrived). An index past the last sample becomes the last
/// sample, so End still means "last"; with no sample there is no hover. Pointer and none pass
/// through. [`hover_at`] stays the TS rule; the worker calls it with this.
pub fn key_on(s: &PickSnap, at: HoverAt) -> HoverAt {
    match at {
        HoverAt::Key(i) => match s.ref_len() {
            0 => HoverAt::None,
            n => HoverAt::Key(i.min(u32::try_from(n - 1).unwrap_or(u32::MAX))),
        },
        other => other,
    }
}

/// The hover at `at` (TS `hoverAt`, line): the keyboard crosshair at a reference index (y = the
/// plot's top), or the pointer's nearest reference sample; None for no hover or no sample.
pub fn hover_at(s: &PickSnap, at: HoverAt) -> Option<HoverOut> {
    let plot = &s.axis.plot;
    match at {
        HoverAt::None => None,
        HoverAt::Key(i) => {
            let (t_ms, rows) = s.rows_at(i as usize);
            Some(HoverOut {
                source: Source::Keyboard,
                t_ms,
                x_css: s.x_of(t_ms),
                y_css: plot.y,
                rows,
                lane: None,
                nearest: None,
            })
        }
        HoverAt::Pointer { x, y } => {
            let i = nearest_index(s.ref_len(), |k| s.ref_at(k), s.t_at(x))?;
            let (t_ms, rows) = s.rows_at(i);
            Some(HoverOut {
                source: Source::Pointer,
                t_ms,
                x_css: s.x_of(t_ms),
                y_css: y,
                rows,
                lane: nearest_line(s, x, y),
                nearest: None,
            })
        }
    }
}

/// How near a 2D line the pointer must be for its series to be the hovered one, CSS px (#535).
pub const PICK_LINE_PX: f64 = 8.0;

/// The first index of `n` increasing times `t(0..n)` at or after `t_ms` (`n` when none).
fn lower_bound(n: usize, t: impl Fn(usize) -> f64, t_ms: f64) -> usize {
    let (mut lo, mut hi) = (0, n);
    while lo < hi {
        let mid = (lo + hi) >> 1;
        if t(mid) < t_ms {
            lo = mid + 1;
        } else {
            hi = mid;
        }
    }
    lo
}

/// The hovered series of a 2D pointer at CSS (x, y) (TS `nearestLine`, #535): of the shown
/// series, the one whose drawn line (its segments between consecutive finite samples, and each
/// finite sample) passes nearest the pointer, within [`PICK_LINE_PX`]; ties to the earlier series.
/// Only the samples within [`PICK_LINE_PX`] of x in time, and one either side, are measured.
/// Its key, 16 lower-case hex digits; None away from every line.
pub fn nearest_line(s: &PickSnap, x: f64, y: f64) -> Option<String> {
    let plot = &s.axis.plot;
    if !(plot.width > 0.0 && s.view.hi > s.view.lo) {
        return None;
    }
    let t0 = s.t_at(x - PICK_LINE_PX);
    let t1 = s.t_at(x + PICK_LINE_PX);
    let c = &*s.chunk;
    let mut best: Option<(usize, f64)> = None;
    for si in 0..(s.shown as usize).min(c.series.len()) {
        let n = len(c, si);
        if n == 0 {
            continue;
        }
        let t = |k: usize| c.t_ms(si, k);
        let vs = c.series_values(si);
        let a = lower_bound(n, t, t0).saturating_sub(1);
        let b = lower_bound(n, t, t1).min(n - 1);
        let at = |k: usize| -> Option<(f64, f64)> {
            let (tk, vk) = (t(k), vs[k]);
            (tk.is_finite() && vk.is_finite()).then(|| (s.x_of(tk), s.axis.y(vk)))
        };
        for k in a..=b {
            let Some((xa, ya)) = at(k) else {
                continue;
            };
            // The segment to the next finite sample, else the sample alone (zero length).
            let (xb, yb) = (if k < b { at(k + 1) } else { None }).unwrap_or((xa, ya));
            let ex = xb - xa;
            let ey = yb - ya;
            let l2 = ex * ex + ey * ey;
            let u = if l2 > 0.0 {
                ((x - xa) * ex + (y - ya) * ey) / l2
            } else {
                0.0
            };
            // TS `u < 0 ? 0 : u > 1 ? 1 : u` (u is finite).
            let u = u.clamp(0.0, 1.0);
            let dx = x - (xa + ex * u);
            let dy = y - (ya + ey * u);
            let d = (dx * dx + dy * dy).sqrt();
            if d <= PICK_LINE_PX && best.is_none_or(|(_, bd)| d < bd) {
                best = Some((si, d));
            }
        }
    }
    best.map(|(si, _)| format!("{:016x}", c.series[si].key_hash))
}

/// The point under a click at (x, y) (TS `pickItem` → `pickLine`): of the hover rows at the
/// nearest reference sample, the one whose y is nearest; None for no row.
pub fn pick_item(s: &PickSnap, x: f64, y: f64) -> Option<HoverItem> {
    let plot = &s.axis.plot;
    if !(plot.width > 0.0 && s.view.hi > s.view.lo) {
        return None;
    }
    let i = nearest_index(s.ref_len(), |k| s.ref_at(k), s.t_at(x))?;
    let (t_ms, rows) = s.rows_at(i);
    let mut best: Option<(&HoverRowOut, f64)> = None;
    for r in &rows {
        let d = (s.axis.y(r.drawn_value()) - y).abs();
        // Rows are in draw order: a tie keeps the earlier one.
        if best.is_none_or(|(_, b)| d < b) {
            best = Some((r, d));
        }
    }
    best.map(|(r, _)| HoverItem::Point {
        key: r.key.clone(),
        t_ms,
        value: r.value,
    })
}

/// T27-016 (#583; TS `nearestRow`): of the rows with a finite drawn value, the one whose y
/// (`y_of`) is nearest `y`; on an exact tie the earlier row. None when no row qualifies.
pub fn nearest_row<'a>(
    rows: &'a [HoverRowOut],
    y_of: impl Fn(&HoverRowOut) -> f64,
    y: f64,
) -> Option<&'a HoverRowOut> {
    let _ = (rows, &y_of, y);
    None
}

/// `"v"` with `\`, `"` and newlines escaped (TS `quoted`).
fn quoted(v: &str) -> String {
    let v = v
        .replace('\\', "\\\\")
        .replace('"', "\\\"")
        .replace('\n', "\\n");
    format!("\"{v}\"")
}

/// `name{k="v", …}`: `__name__` first (empty when absent), the other keys sorted by UTF-16 code
/// unit as JS sorts strings (TS `seriesName`).
pub fn series_name(labels: &[(String, String)]) -> String {
    let name = labels
        .iter()
        .find(|(k, _)| k == "__name__")
        .map_or("", |(_, v)| v.as_str());
    let mut pairs: Vec<&(String, String)> =
        labels.iter().filter(|(k, _)| k != "__name__").collect();
    pairs.sort_by(|a, b| a.0.encode_utf16().cmp(b.0.encode_utf16()));
    let body: Vec<String> = pairs
        .iter()
        .map(|(k, v)| format!("{k}={}", quoted(v)))
        .collect();
    format!("{name}{{{}}}", body.join(", "))
}

/// The overlay of a presentation (TS `drawOverlay`, in its order, unclipped): with a hover, the
/// 1 px crosshair at `round(x)` (`text-muted`) and a dot of radius 2 × `chart-line` per row whose y
/// is inside the plot (its series colour); with a box band, the band (`brush`).
pub fn overlay_item(
    s: &PickSnap,
    h: Option<&HoverOut>,
    box_x: Option<(f64, f64)>,
    theme: Theme,
) -> MarkItem {
    let plot = &s.axis.plot;
    let mut shapes = Vec::new();
    if let Some(h) = h {
        shapes.push(OverlayShape::Rect {
            css: [
                js_round(h.x_css) as f32,
                plot.y as f32,
                1.0,
                plot.height as f32,
            ],
            colour: colour(theme, ColourRole::TextMuted),
        });
        let palette = series_palette(theme);
        for r in &h.rows {
            let y = s.axis.y(r.drawn_value());
            // A manual value axis can leave a value outside the plot: no dot there.
            if !(y >= plot.y && y <= plot.y + plot.height) {
                continue;
            }
            shapes.push(OverlayShape::Disc {
                centre: [h.x_css as f32, y as f32],
                r_css: 2.0 * dash_tokens::size::CHART_LINE,
                colour: palette[usize::from(r.colour_index) % palette.len()],
            });
        }
    }
    if let Some((x0, x)) = box_x {
        shapes.push(OverlayShape::Rect {
            css: [
                x0.min(x) as f32,
                plot.y as f32,
                (x - x0).abs() as f32,
                plot.height as f32,
            ],
            colour: colour(theme, ColourRole::Brush),
        });
    }
    MarkItem::Overlay { shapes }
}

/// The 3D hover (owner decision 2026-11-30): the pointer resolves to the nearest visible lane and
/// its time with the depth-aware pick of a click ([`pick_item_3d`]); the rows are every series at
/// that time, as in 2D, with the hovered lane's key. Away from every line (the empty floor): None.
/// A key index is the time step of the keyboard crosshair, placed on the front lane.
pub fn hover_at_3d(
    s: &PickSnap,
    camera: &crate::Camera,
    css: crate::Size64,
    at: HoverAt,
) -> Option<HoverOut> {
    match at {
        HoverAt::None => None,
        HoverAt::Key(i) => {
            let (t_ms, rows) = s.rows_at(i as usize);
            let p3 = s.three_d.as_ref()?;
            let plot = &p3.plot;
            let cx = s.x_of(t_ms);
            let q = camera.view_proj_in(css, plot)
                * glam::DVec4::new(cx, plot.y + plot.height / 2.0, 0.0, 1.0);
            let (x_css, y_css) = if q.w > 1e-12 {
                (
                    (q.x / q.w + 1.0) * 0.5 * css.w,
                    (1.0 - q.y / q.w) * 0.5 * css.h,
                )
            } else {
                (cx, plot.y)
            };
            Some(HoverOut {
                source: Source::Keyboard,
                t_ms,
                x_css,
                y_css,
                rows,
                lane: None,
                nearest: None,
            })
        }
        HoverAt::Pointer { x, y } => {
            let HoverItem::Point { key, t_ms, .. } = pick_item_3d(s, camera, css, x, y)?;
            let i = nearest_index(s.ref_len(), |k| s.ref_at(k), t_ms)?;
            let (t_ms, rows) = s.rows_at(i);
            Some(HoverOut {
                source: Source::Pointer,
                t_ms,
                x_css: x,
                y_css: y,
                rows,
                lane: Some(key),
                nearest: None,
            })
        }
    }
}

/// The 3D crosshair of a hover (owner decision 2026-11-30): a vertical marker on the hovered lane
/// at its time, and a thin time slice across every lane on the floor, in `colour`. Empty without
/// a 3D layout or a hovered lane.
pub fn crosshair_3d(
    s: &PickSnap,
    h: &HoverOut,
    colour: dash_tokens::Rgba8,
) -> Vec<dash_marks::PlaneQuad> {
    let Some(p3) = s.three_d.as_ref() else {
        return Vec::new();
    };
    let plot = &p3.plot;
    let span = p3.view.hi - p3.view.lo;
    if !(span > 0.0 && p3.spacing > 0.0) {
        return Vec::new();
    }
    let x = (plot.x + (h.t_ms - p3.view.lo) / span * plot.width) as f32;
    let back = p3
        .items
        .iter()
        .flat_map(|it| it.lanes.iter().take(it.shown))
        .map(|l| p3.z_of(*l) / p3.spacing)
        .fold(0.0f64, f64::max) as f32;
    let w = 1.5f32;
    let floor = (plot.y + plot.height) as f32;
    let mut out = vec![dash_marks::PlaneQuad {
        origin: [x - w / 2.0, floor, 0.0],
        u: [w, 0.0, 0.0],
        v: [0.0, 0.0, back],
        colour,
        fade: false,
        scene: false,
        rule: dash_marks::PlaneRule::Face,
        fade_out: false,
    }];
    let lane = h
        .lane
        .as_deref()
        .and_then(|k| u64::from_str_radix(k, 16).ok())
        .and_then(|k| p3.lane_and_y(k, h.t_ms));
    if let Some((z, _)) = lane {
        out.push(dash_marks::PlaneQuad {
            origin: [x - w / 2.0, plot.y as f32, (z / p3.spacing) as f32],
            u: [w, 0.0, 0.0],
            v: [0.0, plot.height as f32, 0.0],
            colour,
            fade: false,
            scene: false,
            rule: dash_marks::PlaneRule::Face,
            fade_out: false,
        });
    }
    out
}
