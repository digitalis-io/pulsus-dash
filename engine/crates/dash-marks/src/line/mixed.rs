//! A list of several styles (#565, ADR-0090): one Line item per axis and style, drawn in passes
//! over all of them.
//!
//! A [`MarkItem::Sweep`] draws the under passes of the items after it before any of their strokes:
//! the areas in 2D, the depth prepass and the ribbons in 3D, whose veils follow the last item. A
//! dim layer (`Emphasis::layer`) holds the unmatched series of several items: composited once at
//! the first of them, their matched series after the last item. Each phase draws a part of an
//! item's passes (`passes.rs`) from the same decimation; a list with neither draws every item whole.

use dash_gpu::GpuContext;
use dash_scales::decimate::LineInstance;

use super::fill3d::FillPass;
use super::gpu::{Frame, LineRef, Paint, Renderer};
use super::passes::{Pass, PassKind, effective};
use crate::desc::{DrawList, LaneFill, MarkItem};

/// The part of a Line item's passes being drawn.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub(super) enum Phase {
    /// All of them.
    #[default]
    Whole,
    /// The sweep: the area (2D), the prepass and the ribbon (3D).
    Under,
    /// What the sweep left: the strokes.
    Strokes,
    /// The waterfall's hidden-line veil, after every item (3D).
    Veil,
    /// The unmatched series into the shared dim layer.
    Dim,
    /// The layer onto the frame.
    Composite,
    /// The matched series.
    Lit,
}

impl Phase {
    /// Whether the phase draws the pass `kind` (`depth`: of a depth-tested list, whose one pass is
    /// split by [`Self::parts`]).
    pub(super) fn draws(self, kind: PassKind, depth: bool) -> bool {
        use PassKind as K;
        match self {
            Self::Whole => true,
            Self::Under => (kind == K::Area) != depth,
            Self::Strokes | Self::Veil => kind != K::Area,
            Self::Dim => kind == K::A2,
            Self::Composite => kind == K::A3,
            Self::Lit => matches!(kind, K::B(_) | K::C(_)),
        }
    }

    /// A depth-tested pass's parts: (prepass and ribbon, halo and strokes, veil).
    pub(super) fn parts(self) -> (bool, bool, bool) {
        match self {
            Self::Under => (true, false, false),
            Self::Strokes => (false, true, false),
            Self::Veil => (false, false, true),
            _ => (true, true, true),
        }
    }
}

/// The shared dim layers of a frame: those begun, and the items whose matched series wait.
#[derive(Default)]
pub(super) struct Layers<'a> {
    begun: Vec<u8>,
    pub(super) lit: Vec<&'a MarkItem>,
}

impl Layers<'_> {
    /// Whether `id` is met for the first time.
    pub(super) fn start(&mut self, id: u8) -> bool {
        let new = !self.begun.contains(&id);
        if new {
            self.begun.push(id);
        }
        new
    }
}

/// The dim layer `line` shares with other items.
pub(super) fn layer_of(line: &LineRef) -> Option<u8> {
    line.emphasis.filter(|e| effective(e)).and_then(|e| e.layer)
}

/// The `k`-th Line item of `list`.
pub(super) fn line_at(list: &DrawList, k: u32) -> Option<&MarkItem> {
    list.items
        .iter()
        .filter(|i| matches!(i, MarkItem::Line { .. }))
        .nth(k as usize)
}

impl Frame<'_> {
    /// The 3D form of the Line item being drawn.
    pub(super) fn set_line(&mut self, line: &LineRef) {
        self.dash_geom = None;
        self.line3d = line.depth;
        self.ribbon = if self.depth.is_none() {
            0
        } else if line.depth.ribbon {
            1
        } else if line.area.is_some() {
            2
        } else if line.depth.front_lane != u32::MAX {
            // The waterfall's hidden-line fill (owner decision 2026-11-30).
            3
        } else {
            0
        };
        self.fill_area = line.area.map_or([0.0; 2], |a| [a.alpha_top, a.floor_css]);
    }
}

impl Renderer {
    /// The waiting guides now, from their resident buffer: what follows is drawn over them.
    pub(super) fn flush_guides(
        &mut self,
        ctx: &GpuContext,
        f: &mut Frame,
        guides: &mut Vec<LineInstance>,
        plot: [f32; 4],
    ) {
        let g = std::mem::take(guides);
        if !g.is_empty() {
            self.write_view(ctx, f, plot, (0.0, 0.0), &Pass::all(0.0), Paint::NONE);
            self.draw_guides_resident(ctx, f, &g);
        }
    }

    /// The under pass of a lanes' fill under its Line item's view.
    pub(super) fn fill3d_under(
        &mut self,
        ctx: &GpuContext,
        f: &mut Frame,
        owner: &MarkItem,
        geom: usize,
        lanes: &LaneFill,
    ) {
        let Some(line) = LineRef::of(owner) else {
            return;
        };
        let runs: Vec<usize> = (0..lanes.runs.len()).collect();
        let keep = (f.line3d, f.ribbon, f.fill_area);
        self.fill3d_view(ctx, f, &line, lanes.follow_item);
        self.fill3d_pass(ctx, f, geom, &runs, FillPass::Under);
        (f.line3d, f.ribbon, f.fill_area) = keep;
    }

    /// `items`' passes of `phase`, in order; true when each was drawn completely.
    pub(super) fn draw_each(
        &mut self,
        ctx: &GpuContext,
        f: &mut Frame,
        items: &[&MarkItem],
        phase: Phase,
    ) -> bool {
        let mut complete = true;
        for item in items {
            let Some(line) = LineRef::of(item) else {
                continue;
            };
            f.set_line(&line);
            let nothing = match phase {
                Phase::Under if f.depth.is_none() => line.area.is_none(),
                Phase::Veil => f.ribbon != 3,
                _ => false,
            };
            if nothing || line.chunk.finite.is_none() {
                continue;
            }
            f.phase = phase;
            complete &= self.draw_line(ctx, f, &line, &[]);
        }
        f.phase = Phase::Whole;
        f.dash_geom = None;
        complete
    }

    /// The under passes of the Line items after the list's item `at`, up to the next sweep.
    pub(super) fn sweep(&mut self, ctx: &GpuContext, f: &mut Frame, at: usize) -> bool {
        let list = f.list;
        let items: Vec<&MarkItem> = list.items[at + 1..]
            .iter()
            .take_while(|i| !matches!(i, MarkItem::Sweep))
            .filter(|i| matches!(i, MarkItem::Line { .. }))
            .collect();
        self.draw_each(ctx, f, &items, Phase::Under)
    }

    /// The veils of the swept items (3D), after every stroke.
    pub(super) fn veils(&mut self, ctx: &GpuContext, f: &mut Frame) -> bool {
        let list = f.list;
        let items: Vec<&MarkItem> = list
            .items
            .iter()
            .skip_while(|i| !matches!(i, MarkItem::Sweep))
            .filter(|i| matches!(i, MarkItem::Line { .. }))
            .collect();
        self.draw_each(ctx, f, &items, Phase::Veil)
    }

    /// The shared dim layer `id`: the areas of its items unless they are `swept`, every item's
    /// unmatched series into the cleared layer, and the layer once onto the frame.
    pub(super) fn dim_together(
        &mut self,
        ctx: &GpuContext,
        f: &mut Frame,
        id: u8,
        swept: bool,
    ) -> bool {
        let list = f.list;
        let items: Vec<&MarkItem> = list
            .items
            .iter()
            .filter(|i| LineRef::of(i).is_some_and(|l| layer_of(&l) == Some(id)))
            .collect();
        let mut complete = swept || self.draw_each(ctx, f, &items, Phase::Under);
        f.dim_first = true;
        complete &= self.draw_each(ctx, f, &items, Phase::Dim);
        // Nothing dimmed: the layer may hold another's.
        if !f.dim_first {
            complete &= self.draw_each(ctx, f, &items[..1], Phase::Composite);
        }
        complete
    }
}
