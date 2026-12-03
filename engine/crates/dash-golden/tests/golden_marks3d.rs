//! #410 part 2 (T27 §4.3 rows "bars" and "points"), rendered on lavapipe, the draw style's marks
//! in 3D where a picture alone would not show a defect:
//!
//! - `golden_3d_marks_no_upload`: bars' boxes and points' sprites are uploaded once; another look,
//!   a pan, an orbit, a hover or a morph's frame uploads nothing;
//! - `golden_3d_marks_batches`: 2 000 lanes of bars under a tiny buffer limit draw exactly as with
//!   one buffer;
//! - `golden_3d_a_front_box_hides_the_box_behind`: at the waterfall's pose the front lane's box
//!   covers the one behind it, from behind the back one covers it, and at the front orthographic
//!   pose the later series is on top, as in 2D;
//! - `golden_3d_sprites_keep_their_size_on_screen`: a point's sprite is its diameter in CSS px on
//!   screen on the nearest and the farthest lane of the perspective floor.
mod common;

use common::*;
use dash_golden::depth::Pose;
use dash_golden::style3d::{Scene, chunk_of, luma, render_with, rgb, samples};
use dash_gpu::Tier;
use dash_marks::line::RendererOptions;
use dash_marks::{DrawList, MarkItem, OverlayShape};
use dash_scales::Range64;
use dash_tokens::Rgba8;

const RED: [u8; 4] = [230, 30, 30, 255];
const GREEN: [u8; 4] = [30, 220, 60, 255];

/// `list`'s marks with lanes in `colours` by run (the shapes and the runs' series colours), no
/// scene backdrop or other item but the Line items they are drawn with.
fn paint_marks(list: &mut DrawList, colours: &[[u8; 4]]) {
    list.items
        .retain(|i| matches!(i, MarkItem::Line { .. } | MarkItem::Marks { .. }));
    for i in &mut list.items {
        if let MarkItem::Marks {
            shapes,
            lanes: Some(l),
            ..
        } = i
        {
            let mut out: Vec<OverlayShape> = Vec::with_capacity(shapes.len());
            let mut k = 0usize;
            for (r, (_, n)) in l.runs.iter().enumerate() {
                let c = colours[r % colours.len()];
                for s in &shapes[k..k + *n as usize] {
                    let mut s = *s;
                    let (OverlayShape::Rect { colour, .. }
                    | OverlayShape::Disc { colour, .. }
                    | OverlayShape::Segment { colour, .. }) = &mut s;
                    *colour = Rgba8([c[0], c[1], c[2], colour.0[3]]);
                    out.push(s);
                }
                l.series[r] = [c[0], c[1], c[2], l.series[r][3]];
                k += *n as usize;
            }
            *shapes = out.into();
            l.id ^= 0x5a5a;
        }
    }
}

fn marks_of(list: &DrawList) -> usize {
    list.items
        .iter()
        .filter(|i| matches!(i, MarkItem::Marks { lanes: Some(_), .. }))
        .count()
}

#[test]
fn golden_3d_marks_no_upload() {
    let t1 = ctx(Tier::T1);
    let y = Range64 { lo: 0.0, hi: 100.0 };
    let series: Vec<_> = (0..4)
        .map(|s| samples(40, move |k| 40.0 + 25.0 * ((k + 7 * s) as f64 / 6.0).sin()))
        .collect();
    let chunk = chunk_of(0x4201, &series);
    for style in [
        r#"{"draw":"bars","fill":null,"stack":null}"#,
        r#"{"draw":"points","pointSize":6,"fill":null,"stack":null}"#,
    ] {
        let mut r = dash_marks::line::Renderer::new(
            &t1,
            wgpu::TextureFormat::Rgba8Unorm,
            RendererOptions::default(),
        );
        let first = ok(Scene::new(chunk.clone(), style, y, Pose::Default), style).list();
        assert_eq!(marks_of(&first), 1, "{style}: the marks in 3D");
        let _ = dash_golden::render_list(&t1, &mut r, &first);
        let uploaded = r.debug_counters().marks_bytes;
        assert!(uploaded > 0, "{style}: the marks are uploaded once");
        let floor = ok(Scene::new(chunk.clone(), style, y, Pose::Floor), style);
        let mut views = vec![floor.list()];
        let mut panned = floor.viewport.clone();
        if let dash_scene::Camera::Orbit3D(o) = &mut panned.camera {
            o.target.x += 0.2;
        }
        views.push(dash_scene::build_frame(&panned).list);
        let mut hovered = first.clone();
        hovered.view.hover = Some((1, 1.0));
        views.push(hovered);
        views.push(ok(Scene::new(chunk.clone(), style, y, Pose::Yaw(40.0)), style).list());
        // A morph's frame on the way into the waterfall.
        let mut morph = ok(Scene::new(chunk.clone(), style, y, Pose::Default), style);
        if let dash_scene::Camera::Orbit3D(o) = morph.viewport.camera {
            morph.viewport.camera = dash_scene::Camera::Morph(dash_scene::camera::MorphCamera {
                from: o.plot,
                to: o,
                t: 0.4,
            });
            morph.viewport.view.p = 0.4;
        }
        views.push(morph.list());
        for (k, l) in views.iter().enumerate() {
            let _ = dash_golden::render_list(&t1, &mut r, l);
            assert_eq!(
                r.debug_counters().marks_bytes,
                uploaded,
                "{style}: view {k} uploaded marks geometry"
            );
        }
    }
}

#[test]
fn golden_3d_marks_batches() {
    let t1 = ctx(Tier::T1);
    let y = Range64 { lo: 0.0, hi: 100.0 };
    let series: Vec<_> = (0..2000)
        .map(|s| samples(30, move |k| 30.0 + 20.0 * ((k + s) as f64 / 4.0).sin()))
        .collect();
    let chunk = chunk_of(0x4202, &series);
    for style in [
        r#"{"draw":"bars","fill":null,"stack":null}"#,
        r#"{"draw":"points","fill":null,"stack":null}"#,
    ] {
        let scene = ok(Scene::new(chunk.clone(), style, y, Pose::Default), style);
        let list = scene.list();
        assert_eq!(marks_of(&list), 1, "{style}");
        let (whole, w) = render_with(&t1, &list, RendererOptions::default());
        // 300 marks a buffer: hundreds of buffers, runs split across them.
        let small = RendererOptions {
            max_marks_buffer: Some(300 * 48),
            ..RendererOptions::default()
        };
        let (split, r) = render_with(&t1, &list, small);
        assert!(r.debug_counters().marks_bytes > 0, "{style}");
        assert_eq!(
            r.debug_counters().marks_bytes,
            w.debug_counters().marks_bytes,
            "{style}"
        );
        assert!(
            whole.rgba == split.rgba,
            "{style}: the batched marks differ"
        );
    }
}

#[test]
fn golden_3d_a_front_box_hides_the_box_behind() {
    let t1 = ctx(Tier::T1);
    let y = Range64 { lo: 0.0, hi: 100.0 };
    // Two lanes of walls of touching bars, 80 high.
    let chunk = chunk_of(0x4203, &[samples(30, |_| 80.0), samples(30, |_| 80.0)]);
    let style = r#"{"draw":"bars","fill":null,"stack":null,"bar":{"width":1,"align":"centre"}}"#;
    let half = f64::from(dash_marks::MARK_BOX_DEPTH) / 2.0;
    let mut failures = Vec::new();
    // (pose, the probe's lane offset, the colour that must show there).
    for (pose, lane, want, what) in [
        (Pose::Default, -half, RED, "the front box in the waterfall"),
        (Pose::Floor, -half, RED, "the front box on the floor"),
        (
            Pose::Yaw(180.0),
            1.0 + half,
            GREEN,
            "the back box from behind",
        ),
        (
            Pose::FrontOrtho,
            0.0,
            GREEN,
            "the later series at the front pose (2D)",
        ),
    ] {
        let scene = ok(Scene::new(chunk.clone(), style, y, pose), what);
        let mut list = scene.list();
        paint_marks(&mut list, &[RED, GREEN]);
        list.view.scene.strength = list.view.scene.strength.min(1.0);
        let (img, _) = render_with(&t1, &list, RendererOptions::default());
        dash_golden::style3d::dump(&img, &format!("box-occlusion {what}"));
        let Some(p) = scene.at(&list, 300.0, 40.0, lane) else {
            failures.push(format!("{what}: off screen"));
            continue;
        };
        let got = rgb(&img, p);
        let near = |c: [u8; 4]| (0..3).all(|i| got[i].abs_diff(c[i]) <= 70);
        let other = if want == RED { GREEN } else { RED };
        if !near(want) || near(other) {
            failures.push(format!("{what}: {got:?} at {p:?}, want ≈{want:?}"));
        }
    }
    assert!(failures.is_empty(), "{failures:#?}");
}

#[test]
fn golden_3d_sprites_keep_their_size_on_screen() {
    let t1 = ctx(Tier::T1);
    let y = Range64 { lo: 0.0, hi: 100.0 };
    let chunk = chunk_of(
        0x4204,
        &[
            samples(6, |_| 50.0),
            samples(6, |_| 50.0),
            samples(6, |_| 50.0),
            samples(6, |_| 50.0),
        ],
    );
    let style = r#"{"draw":"points","pointSize":12,"fill":null,"stack":null}"#;
    let scene = ok(Scene::new(chunk, style, y, Pose::Floor), "floor");
    let mut list = scene.list();
    paint_marks(&mut list, &[[255, 255, 255, 255]]);
    list.view.scene.strength = 1.0;
    list.clear = Rgba8([0, 0, 0, 255]);
    let (img, _) = render_with(&t1, &list, RendererOptions::default());
    dash_golden::style3d::dump(&img, "sprite-size");
    let mut failures = Vec::new();
    for lane in [0.0, 3.0] {
        // The fourth sample's sprite (t = 350 ms of 600).
        let Some(c) = scene.at(&list, 350.0, 50.0, lane) else {
            failures.push(format!("lane {lane}: off screen"));
            continue;
        };
        let lit = |dx: f64| luma(&img, [c[0] + dx, c[1]]) > 128.0;
        let right = (0..30).map(f64::from).take_while(|d| lit(*d)).count();
        let left = (1..30).map(f64::from).take_while(|d| lit(-*d)).count();
        let width = (left + right) as f64;
        if (width - 12.0).abs() > 1.5 {
            failures.push(format!("lane {lane}: {width} px across, want 12"));
        }
    }
    assert!(failures.is_empty(), "{failures:#?}");
}
