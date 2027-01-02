//! The series of several styles or axes, drawn in passes over all of them (#565, ADR-0090; T27-003,
//! T27-006, T27-011): every styled fill, then every automatic area, the bars, and the strokes and
//! points group by group, so no fill lies over another group's line. The Canvas 2D twin is
//! `canvas2d/lineMarks.ts`.
//!
//! Each [`Group`] (one axis, one style, `style_groups`) is a Line item, or its marks, of its own
//! chunk. A `MarkItem::Sweep` draws the areas of the items after it; the items a selection dims
//! share one dim layer (`Emphasis::layer`), and their points follow their matched lines. In 3D the
//! same passes stand in the lanes: fills and marks name their Line item.

use std::sync::Arc;

use dash_axes::scale::{AxisModel, AxisScale};
use dash_axes::{PlotRect, ValueAxis};
use dash_marks::desc::{
    ColourMorph, DrawList, Emphasis, LineBand, LineDepth, MarkItem, RampRows, Reveal,
};
use dash_scales::Range64;
use dash_tokens::Theme;
use dash_wire::Chunk;

use crate::axes;
use crate::build::{
    Colouring, FillCtx, MarksCtx, PROBLEM_TAG, area_of, auto_area, colour_morph_of, colouring_of,
    fill_item, group_raw, line_bands, marks_item, problem_idx, series_marks, subset_stack,
};
use crate::draw_style::{DrawStyle, Parts, PointsMode, replaces_stroke, width_of};
use crate::forms::{self, LineOf};
use crate::hover::Pick3dItem;
use crate::lane_forms::{FillLanes, LaneFrame, fill_lanes, line_dash, stroke_lanes};
use crate::lane_marks::{MarksIn, lane_marks, mark_parts, stack_total, total_style};
use crate::selection::{SelectionIn, emphasis};
use crate::spec::LineSpec;
use crate::style::{LineStyle, StackMode, Stacked, fill_floor};
use crate::style_groups::{StyleGroup, group_chunk, style_groups};

/// The dim layers of a frame's data and of the data a crossfade leaves.
const NEW_LAYER: u8 = 0;
const PREV_LAYER: u8 = 1;

const ALL: Parts = Parts {
    strokes: true,
    points: true,
};
const POINTS: Parts = Parts {
    strokes: false,
    points: true,
};

/// What every group of a frame is drawn in.
pub(crate) struct MixedIn<'a> {
    /// The frame's spec, its thresholds in the primary axis's scale units.
    pub(crate) spec: &'a LineSpec,
    pub(crate) plot: &'a PlotRect,
    pub(crate) window: Range64,
    pub(crate) theme: Theme,
    /// The primary axis, then the second one.
    pub(crate) axes: [Option<&'a ValueAxis>; 2],
    pub(crate) models: [Option<&'a AxisModel>; 2],
    pub(crate) auto_domain: Range64,
    pub(crate) three_d: bool,
    pub(crate) selection: &'a SelectionIn,
    /// How many series the 2D view shows (ADR-0036's count).
    pub(crate) shown: usize,
}

/// One axis and style: its series as a chunk, and what paints them.
pub(crate) struct Group {
    spec: LineSpec,
    second: bool,
    idx: Vec<usize>,
    chunk: Arc<Chunk>,
    stacked: Option<Stacked>,
    /// The 2D view's colour source.
    colouring: Colouring,
    bands: Vec<LineBand>,
    ramp: Option<RampRows>,
    morph: Option<ColourMorph>,
    /// Per series, whether a selection matches it; None without a match in the frame.
    matched: Option<Vec<bool>>,
}

impl Group {
    fn style(&self) -> &LineStyle {
        &self.spec.style
    }

    /// Its marks stand in place of a Line item's strokes.
    fn styled(&self) -> bool {
        replaces_stroke(self.style())
    }

    fn bars(&self) -> bool {
        self.style().draw == DrawStyle::Bars
    }
}

impl<'a> MixedIn<'a> {
    fn axis(&self, second: bool) -> Option<&'a ValueAxis> {
        self.axes[usize::from(second)]
    }

    fn scale(&self, second: bool) -> AxisScale {
        self.models[usize::from(second)].map_or(AxisScale::Linear, |m| m.scale)
    }

    /// The row the unstacked fills of `axis` end at (T27-003).
    fn floor(&self, second: bool, axis: &ValueAxis) -> f64 {
        let linear = self.scale(second) == AxisScale::Linear;
        fill_floor(self.plot, axis.domain, linear)
    }

    /// The groups of the drawn data `chunk`, in drawing order.
    pub(crate) fn groups(
        &self,
        of: Vec<StyleGroup>,
        chunk: &Arc<Chunk>,
        stacked: Option<&Stacked>,
        matched: Option<&[bool]>,
    ) -> Vec<Group> {
        of.into_iter()
            .filter_map(|g| {
                let axis = self.axis(g.second)?;
                let spec = self.spec.of_group(&g.style, g.second);
                let whole = g.series.len() == chunk.series.len();
                let scale = self.scale(g.second);
                let (plot, domain) = (self.plot, axis.domain);
                let colouring =
                    colouring_of(&spec, plot, domain, self.auto_domain, scale, self.theme);
                let bands = match &colouring {
                    _ if self.three_d => Vec::new(),
                    Colouring::Series => line_bands(&spec, plot, domain, self.theme),
                    Colouring::Ramp(..) => Vec::new(),
                    Colouring::Bands(b) => b.clone(),
                };
                let ramp = match &colouring {
                    Colouring::Ramp(r, _) if !self.three_d => Some(*r),
                    _ => None,
                };
                let morph = if self.three_d {
                    colour_morph_of(&spec, plot, domain, self.auto_domain, scale, self.theme)
                } else {
                    None
                };
                Some(Group {
                    second: g.second,
                    chunk: if whole {
                        chunk.clone()
                    } else {
                        Arc::new(group_chunk(chunk, &g.series))
                    },
                    stacked: stacked.map(|st| subset_stack(st, &g.series)),
                    matched: matched.map(|m| {
                        g.series
                            .iter()
                            .map(|s| m.get(*s).copied().unwrap_or(false))
                            .collect()
                    }),
                    idx: g.series,
                    spec,
                    colouring,
                    bands,
                    ramp,
                    morph,
                })
            })
            .collect()
    }

    /// The Line item of `g` in its own width and paint.
    fn dress(&self, mut item: MarkItem, g: &Group) -> MarkItem {
        if let MarkItem::Line {
            width_css,
            bands,
            ramp,
            colour_morph,
            dash,
            hover_layer,
            ..
        } = &mut item
        {
            *width_css = width_of(g.style()) as f32;
            bands.clone_from(&g.bands);
            *ramp = g.ramp;
            colour_morph.clone_from(&g.morph);
            *dash = if self.three_d {
                line_dash(g.style())
            } else {
                None
            };
            // A hover dims the axis's other lines with it (T27-014); of a panel without own
            // styles each item alone.
            *hover_layer = crate::style_groups::has_own(self.spec).then_some(u8::from(g.second));
        }
        item
    }

    fn marks_ctx<'g>(&'g self, g: &'g Group, axis: &ValueAxis) -> MarksCtx<'g> {
        MarksCtx {
            spec: &g.spec,
            plot: self.plot,
            window: self.window,
            domain: axis.domain,
            theme: self.theme,
            colouring: &g.colouring,
            fixed: self.axes.iter().flatten().any(|a| a.manual)
                || self.models.iter().flatten().any(|m| m.fixed),
        }
    }
}

/// How a frame's data is drawn: its opacity in a crossfade, its sweep in a range morph.
#[derive(Clone, Copy, Debug)]
pub(crate) struct Emit {
    /// The composited opacity of a crossfade; None: as it is.
    pub(crate) fade: Option<f32>,
    pub(crate) reveal: Option<Reveal>,
    pub(crate) fills: bool,
    pub(crate) areas: bool,
    /// The data before, under the new one.
    pub(crate) prev: bool,
}

impl Emit {
    /// A settled frame.
    pub(crate) const SETTLED: Emit = Emit {
        fade: None,
        reveal: None,
        fills: true,
        areas: true,
        prev: false,
    };
}

/// Adds the 2D passes of `groups` to `list` (the module's order).
pub(crate) fn emit_2d(
    list: &mut DrawList,
    m: &MixedIn<'_>,
    groups: &[Group],
    line_of: &impl LineOf,
    e: Emit,
) {
    let x = e.reveal.map(|r| r.x_css);
    let alpha = f64::from(e.fade.unwrap_or(1.0));
    if e.fills {
        for g in groups {
            // The bars take the fill opacity as their own.
            if g.bars() {
                continue;
            }
            let Some(axis) = m.axis(g.second) else {
                continue;
            };
            let ctx = FillCtx {
                spec: &g.spec,
                plot: m.plot,
                window: m.window,
                domain: axis.domain,
                floor: m.floor(g.second, axis),
                theme: m.theme,
                colouring: &g.colouring,
            };
            list.items.extend(fill_item(
                &ctx,
                &g.chunk,
                g.idx.len(),
                g.stacked.as_ref(),
                g.matched.as_deref(),
                x,
            ));
        }
    }
    // The strokes: each group's Line item, or its marks.
    let marks = |g: &Group, parts: Parts, counted: bool| -> Option<MarkItem> {
        let ctx = m.marks_ctx(g, m.axis(g.second)?);
        marks_item(
            &ctx,
            &g.chunk,
            g.stacked.as_ref(),
            alpha,
            g.matched.as_deref().filter(|_| !e.prev),
            parts,
            x,
            counted,
        )
    };
    let mut strokes = Vec::new();
    // The points of the lines a selection dims: over their matched lines, which come last.
    let mut late = Vec::new();
    for g in groups.iter().filter(|g| !g.bars()) {
        if g.styled() {
            strokes.extend(marks(g, ALL, !e.prev));
            continue;
        }
        let layered = |mut em: Emphasis| {
            // One item is dimmed on its own.
            let id = if e.prev { PREV_LAYER } else { NEW_LAYER };
            em.layer = (groups.len() > 1).then_some(id);
            em
        };
        let em = match (e.fade, &g.matched) {
            (Some(a), _) => {
                let mut em = emphasis(vec![false; g.idx.len()], m.theme);
                em.dimmed = a;
                Some(layered(em))
            }
            (None, Some(k)) if !e.prev => Some(layered(emphasis(k.clone(), m.theme))),
            _ => None,
        };
        let lit = groups.len() > 1 && em.is_some() && e.fade.is_none();
        let area = if e.areas {
            area_of(&g.spec, m.shown, m.selection, &None)
        } else {
            None
        };
        let line = m.axis(g.second).and_then(|ax| {
            let flat = LineDepth::default();
            line_of(&g.chunk, ax, em, area, e.reveal, None, flat)
        });
        strokes.extend(line.map(|l| m.dress(l, g)));
        if g.style().points != PointsMode::Never {
            let to = if lit { &mut late } else { &mut strokes };
            to.extend(marks(g, POINTS, false));
        }
    }
    let area = |i: &MarkItem| matches!(i, MarkItem::Line { area: Some(_), .. });
    if groups.len() > 1 && strokes.iter().any(area) {
        list.items.push(MarkItem::Sweep);
    }
    for g in groups.iter().filter(|g| g.bars()) {
        list.items.extend(marks(g, ALL, !e.prev));
    }
    list.items.extend(strokes);
    if !late.is_empty() {
        list.items.push(MarkItem::Sweep);
        list.items.extend(late);
    }
}

/// Adds the problem series (T27-009 (c), `keys`) again, over every other one, in their own styles.
pub(crate) fn emit_problem(
    list: &mut DrawList,
    m: &MixedIn<'_>,
    groups: &[Group],
    line_of: &impl LineOf,
    keys: &[u64],
) {
    for g in groups {
        let idx = problem_idx(&g.chunk, g.idx.len(), keys);
        let Some(axis) = m.axis(g.second).filter(|_| !idx.is_empty()) else {
            continue;
        };
        let sub = Arc::new(forms::subset(&g.chunk, &idx, PROBLEM_TAG));
        let st = g.stacked.as_ref().map(|st| subset_stack(st, &idx));
        let ctx = m.marks_ctx(g, axis);
        let parts = if g.styled() { ALL } else { POINTS };
        if !g.styled() {
            let flat = LineDepth::default();
            let line = line_of(&sub, axis, None, None, None, None, flat);
            list.items.extend(line.map(|l| m.dress(l, g)));
        }
        if !g.styled() && g.style().points == PointsMode::Never {
            continue;
        }
        let mut item = marks_item(&ctx, &sub, st.as_ref(), 1.0, None, parts, None, false);
        // Flagged: a hover's emphasis takes the pass away.
        if let Some(MarkItem::Marks { problem, .. }) = &mut item {
            *problem = true;
        }
        list.items.extend(item);
    }
}

/// The groups of a crossfade's previous data, all on the primary axis.
pub(crate) fn prev_groups(
    m: &MixedIn<'_>,
    prev: &Arc<Chunk>,
    stacked: Option<&Stacked>,
) -> Vec<Group> {
    let keys = keys_of(prev, m.spec.stack_members(prev));
    m.groups(style_groups(m.spec, &keys, |_| false), prev, stacked, None)
}

/// The keys of the first `n` series of `c`.
pub(crate) fn keys_of(c: &Chunk, n: usize) -> Vec<u64> {
    c.series.iter().take(n).map(|s| s.key_hash).collect()
}

/// What the lanes of a frame add to [`MixedIn`].
pub(crate) struct LanesIn<'a> {
    /// The lane of each series of the drawn chunk.
    pub(crate) lanes: &'a [u16],
    pub(crate) depth: LineDepth,
    /// The drawn data with a hard limit's values kept, when one drops them from the lanes.
    pub(crate) unclipped: Option<&'a Stacked>,
    pub(crate) chunk: &'a Arc<Chunk>,
    pub(crate) stacked: Option<&'a Stacked>,
}

/// The lanes' passes and what a pick reads, one item per group: the bars' first, as they are drawn
/// under the lines.
pub(crate) fn emit_3d(
    m: &MixedIn<'_>,
    l: &LanesIn<'_>,
    groups: &[Group],
    line_of: &impl LineOf,
) -> (Vec<MarkItem>, Vec<Pick3dItem>) {
    let (mut fills, mut bars, mut strokes) = (Vec::new(), Vec::new(), Vec::new());
    let (mut picks, mut bar_picks) = (Vec::new(), Vec::new());
    let mut lines = 0u32;
    for g in groups {
        let Some(axis) = m.axis(g.second) else {
            continue;
        };
        let n = g.idx.len();
        let lanes: Vec<u16> = g
            .idx
            .iter()
            .map(|s| l.lanes.get(*s).copied().unwrap_or(0))
            .collect();
        let frame = LaneFrame {
            window: m.window,
            plot: *m.plot,
            domain: axis.domain,
            floor: m.floor(g.second, axis),
        };
        let lane = stroke_lanes(&g.chunk, n, g.style(), &frame, 1);
        let (drawn, start) = match lane {
            Some((c, st)) => (Some(Arc::new(c)), Some(st)),
            None => (None, None),
        };
        let area = auto_area(&g.spec, m.shown, m.selection);
        let Some(line) = line_of(
            drawn.as_ref().unwrap_or(&g.chunk),
            axis,
            None,
            area,
            None,
            Some(lanes.clone()),
            l.depth,
        ) else {
            continue;
        };
        let mut line = m.dress(line, g);
        if let MarkItem::Line {
            dash: Some(_),
            dash_start,
            ..
        } = &mut line
        {
            *dash_start = start.map(Into::into);
        }
        let owner = Some(lines);
        lines += 1;
        let ctx = FillLanes {
            spec: &g.spec,
            frame,
            theme: m.theme,
        };
        let matched = g.matched.as_deref();
        let mut fill = fill_lanes(
            &ctx,
            &g.chunk,
            n,
            g.stacked.as_ref(),
            &lanes,
            matched,
            false,
        );
        if let Some(MarkItem::Fill {
            lanes: Some(lf), ..
        }) = &mut fill
        {
            lf.owner = owner;
        }
        fills.extend(fill);
        // Each sample's own value, parallel to the group's chunk.
        let raw = group_raw(l.chunk, l.stacked, Some(&g.idx));
        let scale = m.scale(g.second);
        let (mark_chunk, mark_stack) = match l.unclipped {
            Some(u) => (
                Arc::new(group_chunk(&u.chunk, &g.idx)),
                Some(subset_stack(u, &g.idx)),
            ),
            None => (g.chunk.clone(), g.stacked.clone()),
        };
        let own = |s: usize, k: usize| match &raw {
            Some(raw) => raw
                .get(g.chunk.offsets[s] as usize + k)
                .copied()
                .unwrap_or(f64::NAN),
            None => {
                let v = mark_chunk.series_values(s).get(k).copied();
                dash_axes::scale::from_scale(v.unwrap_or(f64::NAN), scale)
            }
        };
        let mctx = m.marks_ctx(g, axis);
        let marks = lane_marks(
            &MarksIn {
                style: g.style(),
                frame,
                colours: &m.spec.colours,
                theme: m.theme,
            },
            &mark_chunk,
            n,
            mark_stack.as_ref(),
            &lanes,
            matched,
            false,
            &|s, out| {
                series_marks(
                    &mctx,
                    &mark_chunk,
                    s,
                    mark_stack.as_ref(),
                    1.0,
                    matched,
                    mark_parts(g.style()),
                    out,
                );
            },
            &own,
        );
        let (mut marks, pick_marks) = marks.unzip();
        if let Some(MarkItem::Marks {
            lanes: Some(lm), ..
        }) = &mut marks
        {
            lm.owner = owner;
        }
        strokes.push(line);
        if g.bars() {
            bars.extend(marks);
        } else {
            strokes.extend(marks);
        }
        let pick = Pick3dItem {
            drawn,
            chunk: g.chunk.clone(),
            shown: n,
            lanes,
            domain: axis.domain,
            scale,
            raw,
            index: g.idx.iter().map(|s| *s as u32).collect(),
            marks: pick_marks.map(Arc::new),
            alpha: 1.0,
            angular: false,
            fade_from: l.depth.fade_from,
            fade_right: l.depth.fade_right,
            tag: None,
            front_lane: l.depth.front_lane,
            selected: l.depth.selected,
            compare_lane: l.depth.compare_lane,
            follow: false,
            width: width_of(g.style()),
        };
        if g.bars() {
            bar_picks.push(pick);
        } else {
            picks.push(pick);
        }
    }
    let mut items = fills;
    items.push(MarkItem::Sweep);
    items.extend(bars);
    items.extend(strokes);
    bar_picks.extend(picks);
    (items, bar_picks)
}

/// What a stack's group total reads of the frame.
pub(crate) struct TotalIn<'a> {
    /// The stack in data units.
    pub(crate) stacked: &'a Stacked,
    pub(crate) model: Option<&'a AxisModel>,
    pub(crate) axis: &'a ValueAxis,
    pub(crate) frame: LaneFrame,
    /// The panel's style: the total takes its joins.
    pub(crate) style: &'a LineStyle,
}

/// A stack's group total over `members` (T27 §4.3 "stack"; T27-004) on `lane`: a `text-muted` dashed
/// line, shown as the view leaves the front pose; summed in data units, drawn in its axis's scale.
pub(crate) fn total_item(
    t: &TotalIn<'_>,
    members: &[usize],
    lane: u16,
    front_move: (u32, u32, f32),
    line_of: &impl LineOf,
) -> Option<MarkItem> {
    let map = |x: f64| {
        t.model
            .filter(|m| axes::transforms(m, true))
            .map_or(x, |m| axes::drawn(x, m, true))
    };
    let c = stack_total(t.stacked, members, &map)?;
    let style = total_style(t.style);
    let frame = LaneFrame {
        domain: t.axis.domain,
        ..t.frame
    };
    let (chunk, start) = stroke_lanes(&c, 1, &style, &frame, 4)?;
    let depth = LineDepth {
        fade_from: u32::MAX,
        fade_right: (0, 0),
        ribbon: false,
        alpha: 1.0,
        // None at the front pose, where the picture is the 2D one (T27-011).
        angular: true,
        front_lane: u32::MAX,
        selected: false,
        front_move,
        compare_lane: u32::MAX,
    };
    let chunk = Arc::new(chunk);
    let mut item = line_of(&chunk, t.axis, None, None, None, Some(vec![lane]), depth)?;
    if let MarkItem::Line {
        colour_slots,
        dash,
        dash_start,
        width_css,
        colour_morph,
        bands,
        ramp,
        ..
    } = &mut item
    {
        *colour_slots = vec![dash_marks::MUTED_SLOT];
        *dash = line_dash(&style);
        *dash_start = Some(start.into());
        *width_css = width_of(&style) as f32;
        *colour_morph = None;
        bands.clear();
        *ramp = None;
    }
    Some(item)
}

/// The members of each stack of `groups` (T27-004: per axis, mode and group), by the axis's place
/// and in legend order.
pub(crate) fn stacks_of(groups: &[Group]) -> Vec<(bool, Vec<usize>)> {
    let mut out: Vec<(bool, &crate::style::StackStyle, Vec<usize>)> = Vec::new();
    for g in groups {
        // A band's sides add up to nothing.
        let Some(st) = (g.style().stack.as_ref()).filter(|st| st.mode != StackMode::Band) else {
            continue;
        };
        match out.iter_mut().find(|(a, k, _)| *a == g.second && *k == st) {
            Some((.., members)) => members.extend(&g.idx),
            None => out.push((g.second, st, g.idx.clone())),
        }
    }
    out.into_iter()
        .map(|(a, _, mut members)| {
            members.sort_unstable();
            (a, members)
        })
        .collect()
}
