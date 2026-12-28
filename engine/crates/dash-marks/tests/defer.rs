//! unit:renderer-defer (plan #68 C1 §3.1, §5; T02-029, T03-003, T03-025, ADR-0019): the
//! browser's non-blocking mode. A T1 frame whose total is not known yet draws within the current
//! capacity and reads the status header back without waiting; `poll` then reports `Complete`,
//! `Rerun` (the frame was under-sized) or, after three failed read-backs in a row, `Failed`.
mod common;

use std::sync::Arc;

use common::*;
use dash_gpu::{GpuContext, HeadlessTarget, Tier};
use dash_marks::DrawList;
use dash_marks::line::{Pending, Renderer, RendererOptions, Sync};
use dash_marks::{DrawnEvent, MarkItem};
use dash_scene::{Band, Camera, PlotCamera, Range64, Size64, Theme, Viewport, VisSpec, build};
use pulsus_synth::{GALLERY_WINDOW, GalleryLine, gallery_line};

fn list(line: GalleryLine) -> DrawList {
    let (chunk, spec) = gallery_line(line, GALLERY_WINDOW);
    let spec = VisSpec::Line(spec);
    let v = Viewport {
        id: 0,
        frame_id: None,
        css: Size64 {
            w: 1118.0,
            h: 240.0,
        },
        dpr: 1.0,
        theme: Theme::Dark,
        camera: Camera::Plot2D(PlotCamera::idle(Range64::from(GALLERY_WINDOW), &spec)),
        spec,
        data: Some(Arc::new(chunk)),
        band: Band::Measure,
        events: std::sync::Arc::from([]),
        selection: Default::default(),
        fit: None,
        fade: None,
        stacked: None,
        view: Default::default(),
    };
    build(&v).0
}

fn renderer(ctx: &GpuContext, sync: Sync, max_instances: Option<u64>) -> Renderer {
    Renderer::new(
        ctx,
        wgpu::TextureFormat::Rgba8Unorm,
        RendererOptions {
            max_fill_buffer: None,
            max_marks_buffer: None,
            max_instances,
            sync,
        },
    )
}

fn target(ctx: &GpuContext, list: &DrawList) -> HeadlessTarget {
    let (w, h) = device_size(list.css, list.dpr);
    HeadlessTarget::new(ctx, w, h)
}

/// Lets the device run the submitted work and fire map callbacks, without `GpuContext::wait`
/// (which the tests make fail).
fn settle(ctx: &GpuContext) {
    assert!(ctx.device.poll(wgpu::PollType::wait_indefinitely()).is_ok());
}

const DRAWN: DrawnEvent = DrawnEvent {
    css_width: 1118.0,
    css_height: 240.0,
    dpr: 1.0,
};

#[test]
fn defer_complete_matches_block() {
    let ctx = ctx(Tier::T1);
    let l = list(GalleryLine::Line50);
    let mut block = renderer(&ctx, Sync::Block, None);
    let (want, ev) = render(&ctx, &mut block, &l);
    assert_eq!(ev, Some(DRAWN));
    assert_eq!(block.poll(), Pending::Idle);
    let total = block.last_total();
    assert!(total.is_some_and(|t| t > 0), "{total:?}");

    let mut r = renderer(&ctx, Sync::Defer, None);
    let mut t = target(&ctx, &l);
    assert_eq!(
        r.render(&ctx, &l, &mut t),
        None,
        "the total is not known yet"
    );
    settle(&ctx);
    assert_eq!(r.poll(), Pending::Complete(DRAWN));
    assert_eq!(r.poll(), Pending::Idle);
    assert_eq!(r.last_total(), total);
    assert!(
        t.read(&ctx) == want,
        "the deferred frame differs from the blocking one"
    );
    // The total is known now: the next render of the same item is complete at once.
    let mut t2 = target(&ctx, &l);
    assert_eq!(r.render(&ctx, &l, &mut t2), Some(DRAWN));
    assert_eq!(r.poll(), Pending::Idle);
}

#[test]
fn defer_rerun_over_capacity() {
    let max = Some(4096);
    let l = list(GalleryLine::Line600);
    // T1: under-sized first, then batched past `max_instances` with no wait.
    let ctx1 = ctx(Tier::T1);
    let mut block = renderer(&ctx1, Sync::Block, max);
    let (want, _) = render(&ctx1, &mut block, &l);
    let total = block.last_total();
    assert!(total.is_some_and(|t| t > 4096), "{total:?}");
    let mut r = renderer(&ctx1, Sync::Defer, max);
    let mut t = target(&ctx1, &l);
    ctx1.fail_waits_after(0);
    assert_eq!(r.render(&ctx1, &l, &mut t), None);
    settle(&ctx1);
    assert_eq!(r.poll(), Pending::Rerun);
    assert_eq!(r.last_total(), total);
    assert_eq!(r.render(&ctx1, &l, &mut t), Some(DRAWN));
    assert!(r.last_error().is_none(), "{:?}", r.last_error());
    assert!(r.last_draws() > 1, "batched: {}", r.last_draws());
    ctx1.fail_waits_after(u64::MAX);
    assert!(
        t.read(&ctx1) == want,
        "T1: the rerun frame differs from the blocking one"
    );

    // T2: the CPU path is complete at once, batches included.
    let ctx2 = ctx(Tier::T2);
    let mut block = renderer(&ctx2, Sync::Block, max);
    let (want, _) = render(&ctx2, &mut block, &l);
    let mut r = renderer(&ctx2, Sync::Defer, max);
    let mut t = target(&ctx2, &l);
    ctx2.fail_waits_after(0);
    assert_eq!(r.render(&ctx2, &l, &mut t), Some(DRAWN));
    assert!(r.last_error().is_none(), "{:?}", r.last_error());
    assert_eq!(r.poll(), Pending::Idle);
    ctx2.fail_waits_after(u64::MAX);
    assert!(
        t.read(&ctx2) == want,
        "T2: the deferred frame differs from the blocking one"
    );
}

#[test]
fn defer_readback_failure_bounded() {
    let ctx = ctx(Tier::T1);
    let l = list(GalleryLine::Line50);
    let mut r = renderer(&ctx, Sync::Defer, None);
    ctx.fail_maps_after(0);
    let mut seen = Vec::new();
    for _ in 0..3 {
        let mut t = target(&ctx, &l);
        assert_eq!(r.render(&ctx, &l, &mut t), None);
        settle(&ctx);
        seen.push(r.poll());
    }
    seen.push(r.poll());
    assert_eq!(
        seen,
        [
            Pending::Rerun,
            Pending::Rerun,
            Pending::Failed,
            Pending::Idle
        ]
    );
}

/// `list` with its Line item drawn as two: every series, then series 0 alone.
fn two_items(line: GalleryLine) -> DrawList {
    let mut l = list(line);
    let Some(at) = l
        .items
        .iter()
        .position(|i| matches!(i, MarkItem::Line { .. }))
    else {
        panic!("no line")
    };
    let mut small = l.items[at].clone();
    if let MarkItem::Line {
        series,
        colour_slots,
        ..
    } = &mut small
    {
        *series = 0..1;
        colour_slots.truncate(1);
    }
    l.items.insert(at + 1, small);
    l
}

/// #565 part B, review r3 row 1: the total and the read-back are per Line item. A large item
/// before a small one is cut at the capacity; only its own total tells.
#[test]
fn defer_checks_every_item() {
    let max = Some(4096);
    let ctx = ctx(Tier::T1);
    for small_first in [false, true] {
        let mut l = two_items(GalleryLine::Line600);
        if small_first {
            let at = l.items.len() - 2;
            l.items.swap(at, at + 1);
        }
        let mut block = renderer(&ctx, Sync::Block, max);
        let (want, ev) = render(&ctx, &mut block, &l);
        assert_eq!(ev, Some(DRAWN));
        let mut r = renderer(&ctx, Sync::Defer, max);
        let mut t = target(&ctx, &l);
        assert_eq!(r.render(&ctx, &l, &mut t), None);
        settle(&ctx);
        assert_eq!(r.poll(), Pending::Rerun, "small first: {small_first}");
        assert_eq!(r.poll(), Pending::Idle);
        assert_eq!(r.render(&ctx, &l, &mut t), Some(DRAWN));
        assert!(
            t.read(&ctx) == want,
            "small first {small_first}: the rerun frame differs from the blocking one"
        );
        // Both totals are kept: a further frame of the same items reads nothing back.
        assert_eq!(r.render(&ctx, &l, &mut t), Some(DRAWN));
        assert_eq!(r.poll(), Pending::Idle);
    }
}

/// Two items whose totals both fit are complete after one read-back each.
#[test]
fn defer_two_items_complete() {
    let ctx = ctx(Tier::T1);
    let l = two_items(GalleryLine::Line50);
    let mut block = renderer(&ctx, Sync::Block, None);
    let (want, _) = render(&ctx, &mut block, &l);
    let mut r = renderer(&ctx, Sync::Defer, None);
    let mut t = target(&ctx, &l);
    assert_eq!(r.render(&ctx, &l, &mut t), None);
    settle(&ctx);
    assert_eq!(r.poll(), Pending::Complete(DRAWN));
    assert!(t.read(&ctx) == want);
    assert_eq!(r.render(&ctx, &l, &mut t), Some(DRAWN));
    assert_eq!(r.poll(), Pending::Idle);
}

/// The same with a sweep (#565, review r3 row 1): the items' areas first, then their strokes, each
/// item drawn twice in a frame. The first `poll` asks for a rerun; the next frame is the blocking
/// one, with nothing more to read.
#[test]
fn defer_checks_every_swept_item() {
    let max = Some(4096);
    let ctx = ctx(Tier::T1);
    let mut l = two_items(GalleryLine::Line600);
    for i in &mut l.items {
        if let MarkItem::Line { area, .. } = i {
            *area = Some(dash_marks::desc::Area {
                alpha_top: 0.1,
                floor_css: 1e6,
            });
        }
    }
    let Some(at) = l
        .items
        .iter()
        .position(|i| matches!(i, MarkItem::Line { .. }))
    else {
        panic!("no line")
    };
    l.items.insert(at, MarkItem::Sweep);
    let mut block = renderer(&ctx, Sync::Block, max);
    let (want, ev) = render(&ctx, &mut block, &l);
    assert_eq!(ev, Some(DRAWN));
    let mut r = renderer(&ctx, Sync::Defer, max);
    let mut t = target(&ctx, &l);
    assert_eq!(r.render(&ctx, &l, &mut t), None);
    settle(&ctx);
    assert_eq!(r.poll(), Pending::Rerun);
    assert_eq!(r.render(&ctx, &l, &mut t), Some(DRAWN));
    assert!(t.read(&ctx) == want, "the rerun frame differs");
    assert_eq!(r.poll(), Pending::Idle);
}
