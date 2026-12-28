//! The range morph's reveal clip on the GPU (`line.wgsl`, `area.wgsl`), native on lavapipe, T1 and
//! T2, white on black: a Line item with a reveal draws its strokes and its area only left of the
//! sweep; no reveal draws all of it.
//!
//! - `reveal_clip`: a flat line across a 400-column plot with the reveal at x = 150: covered left
//!   of it, nothing right of it (the guides are not clipped); T1 = T2.
//! - `reveal_head`: with the head on, the strokes just behind the sweep are brighter than further
//!   back; without it they are not.
mod common;

use std::sync::Arc;

use common::*;
use dash_gpu::Tier;
use dash_marks::line::{Renderer, RendererOptions, Sync};
use dash_marks::{Area, DrawList, MarkItem, Reveal};
use dash_scales::Range64;
use dash_wire::{Chunk, ChunkBuilder, ChunkId, SeriesMeta};

const W: u32 = 400;
const PLOT: [f64; 4] = [0.0, 100.0, 400.0, 200.0];

fn flat() -> Arc<Chunk> {
    let mut b = ChunkBuilder::explicit(ChunkId(0x5ee9));
    let ts: Vec<f64> = (0..400).map(|c| f64::from(c) + 0.5).collect();
    let vs = vec![0.5; 400];
    let meta = SeriesMeta {
        key_hash: 1,
        labels: Vec::new().into(),
    };
    ok(b.push_series(meta, Some(&ts), &vs), "series");
    Arc::new(b.finish())
}

fn list(reveal: Option<Reveal>, area: bool) -> DrawList {
    let mut l = line_list(
        flat(),
        (400.0, 400.0),
        1.0,
        PLOT,
        (0.0, 400.0),
        Range64 { lo: 0.0, hi: 1.0 },
        false,
    );
    for i in &mut l.items {
        if let MarkItem::Line {
            reveal: r, area: a, ..
        } = i
        {
            *r = reveal;
            *a = area.then_some(Area {
                alpha_top: 1.0,
                floor_css: 1e6,
            });
        }
    }
    l
}

fn draw(tier: Tier, l: &DrawList) -> Vec<u8> {
    let ctx = ctx(tier);
    let mut r = Renderer::new(
        &ctx,
        wgpu::TextureFormat::Rgba8Unorm,
        RendererOptions {
            max_fill_buffer: None,
            max_marks_buffer: None,
            max_instances: None,
            sync: Sync::Block,
        },
    );
    render(&ctx, &mut r, l).0
}

/// The brightest red channel in column x over the line's rows.
fn column_max(img: &[u8], x: u32) -> u8 {
    (190..210)
        .map(|y| img[((y * W + x) * 4) as usize])
        .max()
        .unwrap_or(0)
}

#[test]
fn reveal_clip() {
    for area in [false, true] {
        let l = list(
            Some(Reveal {
                x_css: 150.0,
                head: false,
            }),
            area,
        );
        let a = draw(Tier::T1, &l);
        let b = draw(Tier::T2, &l);
        assert!(a == b, "T1 and T2 differ (area {area})");
        for x in [10, 100, 140] {
            assert!(
                column_max(&a, x) > 0,
                "column {x} left of the sweep is drawn"
            );
        }
        for x in [160, 250, 390] {
            assert_eq!(
                column_max(&a, x),
                0,
                "column {x} right of the sweep is not drawn"
            );
            if area {
                // The area's rows below the line are empty too.
                assert!(!covered(&a, W, x, 250), "area at column {x}");
            }
        }
        // No reveal: the whole line.
        let all = draw(Tier::T1, &list(None, area));
        for x in [10, 160, 390] {
            assert!(column_max(&all, x) > 0, "column {x} without a reveal");
        }
    }
}

#[test]
fn reveal_head() {
    let at = |head: bool| draw(Tier::T2, &list(Some(Reveal { x_css: 300.0, head }), false));
    let lit = at(true);
    let plain = at(false);
    // White strokes cannot brighten; the head widens them: more covered rows near the head.
    let rows = |img: &[u8], x: u32| (190..210).filter(|y| covered(img, W, x, *y)).count();
    assert!(
        rows(&lit, 295) > rows(&plain, 295),
        "the head widens the trail"
    );
    assert_eq!(
        rows(&lit, 200),
        rows(&plain, 200),
        "far behind the head: unchanged"
    );
}
