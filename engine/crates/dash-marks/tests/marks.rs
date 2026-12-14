//! The draw styles' shapes on the GPU (`MarkItem::Marks`, #406; T27-001, T27-010), native on
//! lavapipe, T1 and T2, white on black: a dash segment with butt ends covers its length and its
//! width only, a round end reaches past it, a disc and a rectangle cover theirs; the item is
//! scissored to its plot and cut at its reveal; T1 = T2.
mod common;

use common::*;
use dash_gpu::Tier;
use dash_marks::line::{Renderer, RendererOptions, Sync};
use dash_marks::{DrawList, MarkItem, OverlayShape};

const W: u32 = 200;
const H: u32 = 100;

fn list(shapes: Vec<OverlayShape>, clip: [f32; 4], reveal_x_css: Option<f32>) -> DrawList {
    DrawList {
        clear: BLACK,
        css: (f64::from(W), f64::from(H)),
        dpr: 1.0,
        view_proj: reduce(glam::DMat4::IDENTITY),
        palette: [WHITE; dash_marks::PALETTE_SLOTS],
        clip: None,
        items: vec![MarkItem::Marks {
            series: 1,
            shapes: shapes.into(),
            clip,
            reveal_x_css,
            lanes: None,
            problem: false,
        }],
        depth: dash_marks::DepthMode::Off,
        view: dash_marks::View3d::default(),
    }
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

fn red(img: &[u8], x: u32, y: u32) -> u8 {
    img[((y * W + x) * 4) as usize]
}

const ALL: [f32; 4] = [0.0, 0.0, W as f32, H as f32];

#[test]
fn segment_ends_butt_and_round() {
    let seg = |round: [bool; 2]| OverlayShape::Segment {
        a: [40.0, 50.0],
        b: [120.0, 50.0],
        half_w_css: 3.0,
        round,
        colour: WHITE,
    };
    let butt = list(vec![seg([false, false])], ALL, None);
    let a = draw(Tier::T1, &butt);
    let b = draw(Tier::T2, &butt);
    assert!(a == b, "T1 and T2 differ");
    assert_eq!(red(&a, 80, 50), 255, "inside");
    assert_eq!(red(&a, 80, 46), 0, "outside its width");
    assert_eq!(red(&a, 37, 50), 0, "past a butt start");
    assert_eq!(red(&a, 123, 50), 0, "past a butt end");
    let round = draw(Tier::T1, &list(vec![seg([true, true])], ALL, None));
    assert!(red(&round, 38, 50) > 200, "a round start reaches past a");
    assert!(red(&round, 122, 50) > 200, "a round end reaches past b");
}

#[test]
fn discs_rects_clip_and_reveal() {
    let shapes = vec![
        OverlayShape::Disc {
            centre: [30.0, 30.0],
            r_css: 4.0,
            colour: WHITE,
        },
        OverlayShape::Rect {
            css: [100.0, 20.0, 40.0, 60.0],
            colour: WHITE,
        },
    ];
    let img = draw(Tier::T2, &list(shapes.clone(), ALL, None));
    assert_eq!(red(&img, 30, 30), 255);
    assert_eq!(red(&img, 30, 36), 0);
    assert_eq!(red(&img, 120, 50), 255);
    // Scissored to x < 120, and cut right of 110.
    let clipped = draw(
        Tier::T1,
        &list(shapes.clone(), [0.0, 0.0, 120.0, 100.0], None),
    );
    assert_eq!(red(&clipped, 115, 50), 255);
    assert_eq!(red(&clipped, 125, 50), 0);
    let revealed = draw(Tier::T1, &list(shapes, ALL, Some(110.0)));
    assert_eq!(red(&revealed, 105, 50), 255);
    assert_eq!(red(&revealed, 115, 50), 0);
}
