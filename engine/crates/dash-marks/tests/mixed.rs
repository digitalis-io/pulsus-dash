//! unit:mixed-items (#565, ADR-0090; T27-003, T27-011, ADR-0032): a list of several Line items, as
//! a panel of several styles draws them, on T1 and T2.
//!
//! - a sweep draws every item's area before any stroke, an item without one draws its own;
//! - a dim layer shared by two items draws the picture of one item holding both, and a second
//!   layer in the frame holds nothing of the first;
//! - in 3D a lanes' fill and marks are drawn with the Line item they name;
//! - each item's column ranges are built once while it is drawn.
mod common;

use std::sync::Arc;

use common::*;
use dash_gpu::Tier;
use dash_marks::desc::{Area, Emphasis, EmphasisMode, FillVertex, LaneFill, LaneMarks};
use dash_marks::line::{PassKind, Renderer, RendererOptions};
use dash_marks::{DepthMode, DrawList, MarkItem, OverlayShape, View3d};
use dash_scales::Range64;
use dash_tokens::Rgba8;
use dash_wire::{Chunk, ChunkBuilder, ChunkId, SeriesMeta};

const CSS: (f64, f64) = (300.0, 200.0);
const PLOT: [f64; 4] = [0.0, 0.0, 300.0, 200.0];

/// A chunk of straight lines, one per (from, to).
fn chunk(id: u64, lines: &[(f64, f64)]) -> Arc<Chunk> {
    let mut b = ChunkBuilder::explicit(ChunkId(id));
    let ts: Vec<f64> = (0..=60).map(|i| f64::from(i) * 5.0).collect();
    for (s, (a, z)) in lines.iter().enumerate() {
        let vs: Vec<f64> = ts.iter().map(|t| a + (z - a) * t / 300.0).collect();
        let meta = SeriesMeta {
            key_hash: s as u64,
            labels: Vec::new().into(),
        };
        ok(b.push_series(meta, Some(&ts), &vs), "series");
    }
    Arc::new(b.finish())
}

/// The list of `chunk`'s one Line item, its series in the colour slots from `slot`.
fn list(chunk: Arc<Chunk>, slot: u8) -> DrawList {
    let mut l = line_list(
        chunk,
        CSS,
        1.0,
        PLOT,
        (0.0, 300.0),
        Range64 { lo: 0.0, hi: 1.0 },
        false,
    );
    l.palette[0] = Rgba8([255, 0, 0, 255]);
    l.palette[1] = Rgba8([0, 255, 0, 255]);
    l.palette[2] = Rgba8([0, 0, 255, 255]);
    for i in &mut l.items {
        if let MarkItem::Line {
            colour_slots,
            width_css,
            ..
        } = i
        {
            for (k, c) in colour_slots.iter_mut().enumerate() {
                *c = slot + k as u8;
            }
            *width_css = 6.0;
        }
    }
    l
}

fn line_of(l: &DrawList) -> MarkItem {
    match l.items.iter().find(|i| matches!(i, MarkItem::Line { .. })) {
        Some(i) => i.clone(),
        None => panic!("no line"),
    }
}

fn with(l: &DrawList, items: Vec<MarkItem>) -> DrawList {
    DrawList { items, ..l.clone() }
}

fn area(mut i: MarkItem) -> MarkItem {
    if let MarkItem::Line { area, .. } = &mut i {
        *area = Some(Area {
            alpha_top: 0.5,
            floor_css: 1e6,
        });
    }
    i
}

fn dimmed(mut i: MarkItem, matched: &[bool], layer: Option<u8>) -> MarkItem {
    if let MarkItem::Line { emphasis, .. } = &mut i {
        *emphasis = Some(Emphasis {
            matched: matched.to_vec(),
            dimmed: 0.4,
            focus: WHITE,
            underlay_extra_css: 4.0,
            mode: EmphasisMode::Selection,
            layer,
        });
    }
    i
}

fn draw(tier: Tier, l: &DrawList) -> (Vec<u8>, Renderer) {
    let ctx = ctx(tier);
    let mut r = Renderer::new(
        &ctx,
        wgpu::TextureFormat::Rgba8Unorm,
        RendererOptions::default(),
    );
    let (px, ev) = render(&ctx, &mut r, l);
    assert!(ev.is_some(), "{tier:?}: drawn");
    (px, r)
}

#[test]
fn a_sweep_draws_every_area_before_any_stroke() {
    let a = list(chunk(1, &[(0.2, 0.2)]), 0);
    let b = list(chunk(2, &[(0.9, 0.9)]), 1);
    let (ia, ib) = (area(line_of(&a)), area(line_of(&b)));
    for tier in [Tier::T1, Tier::T2] {
        let (plain, r) = draw(tier, &with(&a, vec![ia.clone(), ib.clone()]));
        use PassKind as K;
        assert_eq!(r.last_passes(), [K::Area, K::All, K::Area, K::All]);
        let (swept, r) = draw(
            tier,
            &with(&a, vec![MarkItem::Sweep, ia.clone(), ib.clone()]),
        );
        assert_eq!(r.last_passes(), [K::Area, K::All], "{tier:?}");
        // The red line at 0.2 lies under the green area at 0.9 without the sweep, over it with.
        let at = ((160 * 300 + 150) * 4) as usize;
        assert!(plain[at + 1] > 0, "{tier:?}: {:?}", &plain[at..at + 4]);
        assert_eq!(swept[at..at + 3], [255, 0, 0], "{tier:?}");
        // A second sweep: the later items' areas over the earlier items' lines (a range morph).
        let (two, _) = draw(
            tier,
            &with(
                &a,
                vec![MarkItem::Sweep, ia.clone(), MarkItem::Sweep, ib.clone()],
            ),
        );
        assert!(two == plain, "{tier:?}: a sweep ends at the next one");
    }
}

#[test]
fn a_shared_dim_layer_is_one_items_picture() {
    let whole = list(chunk(1, &[(0.1, 0.9), (0.9, 0.1), (0.3, 0.6)]), 0);
    let a = list(chunk(2, &[(0.1, 0.9)]), 0);
    let b = list(chunk(3, &[(0.9, 0.1), (0.3, 0.6)]), 1);
    for tier in [Tier::T1, Tier::T2] {
        let (want, _) = draw(
            tier,
            &with(
                &whole,
                vec![dimmed(line_of(&whole), &[false, true, false], None)],
            ),
        );
        let items = |layer| {
            vec![
                dimmed(line_of(&a), &[false], layer),
                dimmed(line_of(&b), &[true, false], layer),
            ]
        };
        let (got, r) = draw(tier, &with(&whole, items(Some(0))));
        assert!(got == want, "{tier:?}: the shared layer differs");
        use PassKind as K;
        assert_eq!(r.last_passes(), [K::A2, K::A3, K::B(1), K::C(1)]);
        // A layer per item composites the crossing twice.
        let (apart, _) = draw(tier, &with(&whole, items(None)));
        assert!(apart != want, "{tier:?}: the check sees the crossing");
        // The matched series comes after the list's last item.
        let mut late = items(Some(0));
        late.push(line_of(&list(chunk(4, &[(0.1, 0.9)]), 0)));
        let (px, _) = draw(tier, &with(&whole, late));
        let mid = ((100 * 300 + 150) * 4) as usize;
        assert_eq!(px[mid..mid + 3], [0, 255, 0], "{tier:?}: over a later item");
    }
}

/// Review r3 row 2: a second layer in a frame (a crossfade's new data) is cleared of the first.
#[test]
fn a_new_dim_layer_starts_clear() {
    let a = list(chunk(1, &[(0.2, 0.2)]), 0);
    let b = list(chunk(2, &[(0.9, 0.9)]), 1);
    let at = ((160 * 300 + 150) * 4) as usize;
    for tier in [Tier::T1, Tier::T2] {
        let (one, _) = draw(tier, &with(&a, vec![dimmed(line_of(&a), &[false], None)]));
        for layers in [[None, None], [Some(0), Some(1)], [None, Some(0)]] {
            let (two, _) = draw(
                tier,
                &with(
                    &a,
                    vec![
                        dimmed(line_of(&a), &[false], layers[0]),
                        dimmed(line_of(&b), &[false], layers[1]),
                    ],
                ),
            );
            assert_eq!(
                two[at..at + 3],
                one[at..at + 3],
                "{tier:?} {layers:?}: composited twice"
            );
        }
    }
}

/// Review r3 row 7: the ranges of every drawn item are kept.
#[test]
fn each_items_ranges_are_built_once() {
    let a = list(chunk(1, &[(0.2, 0.2)]), 0);
    let b = list(chunk(2, &[(0.9, 0.9)]), 1);
    let l = with(
        &a,
        vec![MarkItem::Sweep, area(line_of(&a)), area(line_of(&b))],
    );
    for tier in [Tier::T1, Tier::T2] {
        let ctx = ctx(tier);
        let mut r = Renderer::new(
            &ctx,
            wgpu::TextureFormat::Rgba8Unorm,
            RendererOptions::default(),
        );
        for frame in 0..3 {
            let _ = render(&ctx, &mut r, &l);
            assert_eq!(r.debug_counters().ranges_builds, 2, "{tier:?} {frame}");
        }
        let buffers = r.debug_counters().storage_buffers;
        // A pan: each item's own again, in the buffers there are.
        let mut pan = l.clone();
        for i in &mut pan.items {
            if let MarkItem::Line { window, .. } = i {
                window.0 += 5.0;
            }
        }
        let _ = render(&ctx, &mut r, &pan);
        assert_eq!(r.debug_counters().ranges_builds, 4, "{tier:?}");
        assert_eq!(r.debug_counters().storage_buffers, buffers, "{tier:?}");
    }
}

/// A depth-tested list at the front pose: the plot in lanes 0 and 1, a pixel apart in depth.
fn flat_depth(mut l: DrawList) -> DrawList {
    l.depth = DepthMode::Test;
    l.view = View3d {
        lane_spacing: 0.01,
        morph_t: 1.0,
        p: 0.5,
        plot_h: 200.0,
        ..View3d::default()
    };
    l
}

fn on_lane(mut i: MarkItem, lane: u16) -> MarkItem {
    if let MarkItem::Line { lanes, .. } = &mut i {
        *lanes = Some(vec![lane]);
    }
    i
}

fn fill(lane: u16, x: f32, colour: [f32; 4], owner: Option<u32>) -> MarkItem {
    let v = |px: f32, py: f32| FillVertex {
        pos: [px, py],
        colour,
    };
    MarkItem::Fill {
        vertices: vec![v(x, 60.0), v(x + 40.0, 60.0), v(x, 140.0)].into(),
        reveal_x_css: None,
        ramp: None,
        lanes: Some(LaneFill {
            id: u64::from(lane) + 1,
            runs: vec![(lane, 3)],
            series: vec![[255, 255, 255, 255]],
            follow_item: true,
            owner,
            below_css: vec![50.0; 3].into(),
        }),
    }
}

fn mark(lane: u16, x: f32, owner: Option<u32>) -> MarkItem {
    MarkItem::Marks {
        series: 0,
        shapes: vec![OverlayShape::Rect {
            css: [x, 60.0, 30.0, 60.0],
            colour: WHITE,
        }]
        .into(),
        clip: PLOT.map(|v| v as f32),
        reveal_x_css: None,
        lanes: Some(LaneMarks {
            id: u64::from(lane) + 9,
            runs: vec![(lane, 1)],
            series: vec![[255, 255, 255, 255]],
            follow_item: true,
            owner,
        }),
        problem: false,
    }
}

/// §4.4: two fills before two Line items, and marks before their Line item, each take the alpha of
/// the item they name; without a name the second fill replaces the first.
#[test]
fn lanes_marks_pair_by_owner() {
    let a = list(chunk(1, &[(0.05, 0.05)]), 0);
    let b = list(chunk(2, &[(0.95, 0.95)]), 1);
    let fade = |mut i: MarkItem, alpha: f32| {
        if let MarkItem::Line { depth, .. } = &mut i {
            depth.alpha = alpha;
        }
        i
    };
    let la = fade(on_lane(line_of(&a), 0), 0.0);
    let lb = on_lane(line_of(&b), 1);
    let grey = [1.0, 1.0, 1.0, 0.6];
    let at = |px: &[u8], x: usize| px[(100 * 300 + x) * 4];
    for tier in [Tier::T1, Tier::T2] {
        let items = |own: bool| {
            let o = |k| own.then_some(k);
            vec![
                fill(0, 20.0, grey, o(0)),
                fill(1, 120.0, grey, o(1)),
                mark(0, 200.0, o(0)),
                mark(1, 250.0, o(1)),
                MarkItem::Sweep,
                la.clone(),
                lb.clone(),
            ]
        };
        let (px, _) = draw(tier, &flat_depth(with(&a, items(true))));
        assert_eq!(at(&px, 25), 0, "{tier:?}: a fill fades with its own item");
        assert!(at(&px, 125) > 40, "{tier:?}: the other fill is drawn");
        assert_eq!(at(&px, 215), 0, "{tier:?}: marks fade with their own item");
        assert!(at(&px, 265) > 40, "{tier:?}: marks before their Line item");
        let (px, _) = draw(tier, &flat_depth(with(&a, items(false))));
        assert_eq!(at(&px, 265), 0, "{tier:?}: no Line item before them");
    }
}
