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

/// `list`'s marks with lanes, the `i`-th such item in `colours[i]` (every run of it).
fn paint_items(list: &mut DrawList, colours: &[[u8; 4]]) {
    let base = list.clone();
    let mut i = 0;
    let mut out = Vec::with_capacity(list.items.len());
    for item in &base.items {
        if matches!(item, MarkItem::Marks { lanes: Some(_), .. }) {
            let mut one = DrawList {
                items: vec![item.clone()],
                ..base.clone()
            };
            paint_marks(&mut one, &[colours[i % colours.len()]]);
            out.extend(one.items);
            i += 1;
        } else if matches!(item, MarkItem::Line { .. }) {
            out.push(item.clone());
        }
    }
    list.items = out;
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
        // Review p2 r1 finding 9: and every other geometry transfer (values, instances, guides).
        let transfers = |r: &dash_marks::line::Renderer| {
            let c = r.debug_counters();
            (
                c.value_encodes,
                c.value_slices_submitted,
                c.instance_bytes,
                c.dash_bytes,
                c.fill_bytes,
            )
        };
        let before = transfers(&r);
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
            assert_eq!(
                transfers(&r),
                before,
                "{style}: view {k} transferred geometry"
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
        // 299 marks a buffer (30 a lane): hundreds of buffers, runs split across them.
        let small = RendererOptions {
            max_marks_buffer: Some(299 * 48),
            ..RendererOptions::default()
        };
        let (split, r) = render_with(&t1, &list, small);
        assert!(
            r.debug_marks_runs().contains(&2),
            "{style}: a lane spans two buffers"
        );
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
        // Review p2 r1 finding 3: the click there picks the series drawn there.
        let built = dash_scene::build_frame(&scene.viewport);
        let hit = built.pick.and_then(|s| {
            dash_scene::hover::pick_item_3d(
                &s,
                &scene.viewport.camera,
                &dash_scene::hover::PickView::at(scene.viewport.view.p),
                scene.viewport.css,
                p[0],
                p[1],
            )
        });
        let key = format!("{:016x}", u64::from(want == GREEN));
        match hit {
            Some(dash_scene::hover::HoverItem::Point { key: k, .. }) if k == key => {}
            h => failures.push(format!("{what}: the pick {h:?}, want {key}")),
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

/// Review p2 r1 finding 7: a comparison layer's bars fading in behind a translucent bar of today's
/// move linearly to their settled look (farthest first throughout, the fading ones not written):
/// the pixel at 0.5 is midway, at 0.99 the settled one.
#[test]
fn golden_3d_comparison_marks_fade_in_behind_a_translucent_bar() {
    let t1 = ctx(Tier::T1);
    let y = Range64 { lo: 0.0, hi: 100.0 };
    let style = r#"{"draw":"bars","fill":{"opacity":50,"gradient":"none"},"stack":null,"bar":{"width":1,"align":"centre"}}"#;
    let wall = |id: u64, v: f64| std::sync::Arc::new(chunk_of(id, &[samples(30, move |_| v)]));
    let half = f64::from(dash_marks::MARK_BOX_DEPTH) / 2.0;
    let mut px = Vec::new();
    for k in [0.0, 0.5, 0.99, 1.0] {
        let mut scene = ok(
            Scene::new(
                chunk_of(0x4205, &[samples(30, |_| 80.0)]),
                style,
                y,
                Pose::Default,
            ),
            "single",
        );
        scene.viewport.view.comparison = std::sync::Arc::from([
            dash_scene::Comparison {
                offset_days: 1,
                state: dash_scene::ComparisonState::Ready,
                data: Some(wall(0x4206, 80.0)),
            },
            dash_scene::Comparison {
                offset_days: 7,
                state: dash_scene::ComparisonState::Ready,
                data: Some(wall(0x4207, 10.0)),
            },
        ]);
        scene.viewport.view.compare_fade = Some(k);
        let mut list = scene.list();
        paint_items(&mut list, &[RED, GREEN, GREEN]);
        let (img, _) = render_with(&t1, &list, RendererOptions::default());
        dash_golden::style3d::dump(&img, &format!("compare-fade {k}"));
        let Some(p) = scene.at(&list, 300.0, 40.0, -half) else {
            panic!("off screen")
        };
        px.push(rgb(&img, p).map(f64::from));
    }
    let (p0, p5, p99, p1) = (px[0], px[1], px[2], px[3]);
    assert!(
        (0..3).any(|i| (p1[i] - p0[i]).abs() > 20.0),
        "the layer shows through today's bar: {p0:?} → {p1:?}"
    );
    for i in 0..3 {
        assert!(
            (p99[i] - p1[i]).abs() <= 4.0,
            "no pop at the end of the fade: {p99:?} vs {p1:?}"
        );
        assert!(
            (p5[i] - (p0[i] + p1[i]) / 2.0).abs() <= 6.0,
            "midway at 0.5: {p5:?} between {p0:?} and {p1:?}"
        );
    }
}

/// Review p2 r1 finding 8: a bar past a hard limit (max 100) is clipped to the plot's top as in 2D
/// at the flat view, the front pose and the waterfall, never dropped.
#[test]
fn golden_3d_a_bar_past_a_hard_limit_is_clipped_not_dropped() {
    let t1 = ctx(Tier::T1);
    let y = Range64 { lo: 0.0, hi: 100.0 };
    let chunk = chunk_of(
        0x4208,
        &[samples(30, |k| if k == 15 { 120.0 } else { 40.0 })],
    );
    let style = r#"{"draw":"bars","fill":null,"stack":null,"bar":{"width":0.8,"align":"centre"}}"#;
    let t = (15.0 + 0.5) * 600.0 / 30.0;
    let mut failures = Vec::new();
    for (pose, lane) in [
        (Pose::Flat, 0.0),
        (Pose::FrontOrtho, 0.0),
        (Pose::Default, -f64::from(dash_marks::MARK_BOX_DEPTH) / 2.0),
    ] {
        let scene = ok(
            Scene::with(chunk.clone(), style, y, pose, |s| {
                let mut a = dash_scene::AxisSpec::new(dash_scene::AxisSide::Left);
                a.min = Some(0.0);
                a.max = Some(100.0);
                s.axes = vec![a];
            }),
            "hard limit",
        );
        let list = scene.list();
        let (img, _) = render_with(&t1, &list, RendererOptions::default());
        dash_golden::style3d::dump(&img, &format!("hard-limit {pose:?}"));
        // The bar near the plot's top, against the gap after it at the same height.
        let (Some(p), Some(g)) = (
            scene.at(&list, t, 95.0, lane),
            scene.at(&list, t + 10.0, 95.0, lane),
        ) else {
            failures.push(format!("{pose:?}: off screen"));
            continue;
        };
        let (a, b) = (rgb(&img, p), rgb(&img, g));
        let d: u32 = (0..3).map(|i| u32::from(a[i].abs_diff(b[i]))).sum();
        if d < 60 {
            failures.push(format!(
                "{pose:?}: bar {a:?} vs gap {b:?}: no bar at the limit"
            ));
        }
    }
    assert!(failures.is_empty(), "{failures:#?}");
}

/// Review p2 r1 finding 9: 2 000 lanes of bars over 2 000 plot columns draw on T1 within its
/// limits (the strokeless lanes are not decimated: no value or instance upload, no storage buffer
/// for them), and repeated view frames transfer no geometry.
#[test]
fn golden_3d_two_thousand_bar_lanes_over_two_thousand_columns() {
    let t1 = ctx(Tier::T1);
    let y = Range64 { lo: 0.0, hi: 100.0 };
    let series: Vec<_> = (0..2000)
        .map(|s| samples(3, move |k| 30.0 + ((k + s) % 5) as f64 * 10.0))
        .collect();
    let chunk = chunk_of(0x4209, &series);
    let style = r#"{"draw":"bars","fill":null,"stack":null}"#;
    let css = dash_scene::Size64 {
        w: 2200.0,
        h: 400.0,
    };
    let scene = ok(
        Scene::sized(chunk.clone(), style, y, Pose::Default, css, |_| {}),
        "2000 x 2000",
    );
    assert!(scene.plot.width >= 2000.0, "{} columns", scene.plot.width);
    let mut r = dash_marks::line::Renderer::new(
        &t1,
        wgpu::TextureFormat::Rgba8Unorm,
        RendererOptions::default(),
    );
    let storage = r.debug_counters().storage_buffers;
    let img = dash_golden::render_list(&t1, &mut r, &scene.list());
    assert!(r.last_error().is_none(), "{:?}", r.last_error());
    let c = r.debug_counters();
    assert_eq!(c.value_encodes, 0, "no lane decimated");
    assert_eq!(
        c.storage_buffers, storage,
        "no storage buffer for strokeless lanes"
    );
    assert!(c.marks_bytes > 0);
    assert!(
        img.rgba
            .chunks(4)
            .any(|p| p[0] > 60 || p[1] > 60 || p[2] > 90),
        "drawn"
    );
    let before = r.debug_counters();
    let floor = ok(
        Scene::sized(chunk, style, y, Pose::Floor, css, |_| {}),
        "floor",
    );
    let mut hovered = scene.list();
    hovered.view.hover = Some((3, 1.0));
    for (k, l) in [floor.list(), hovered, scene.list()].iter().enumerate() {
        let _ = dash_golden::render_list(&t1, &mut r, l);
        let c = r.debug_counters();
        assert_eq!(
            (
                c.marks_bytes,
                c.instance_bytes,
                c.value_encodes,
                c.value_slices_submitted
            ),
            (
                before.marks_bytes,
                before.instance_bytes,
                before.value_encodes,
                before.value_slices_submitted
            ),
            "view {k} transferred geometry"
        );
    }
}

/// Review p2 r2 new finding 2: before the morph's middle (the scene at 0.4) both passes show: the
/// 2D rect in its lane's plane and the box over it. A point on the box's side face outside the rect
/// is drawn, and a click there picks the bar.
#[test]
fn golden_3d_an_exposed_side_face_before_the_midpoint_is_drawn_and_picked() {
    let t1 = ctx(Tier::T1);
    let y = Range64 { lo: 0.0, hi: 100.0 };
    let nan = f64::NAN;
    let chunk = chunk_of(
        0x420a,
        &[
            samples(30, |k| if k == 15 { 80.0 } else { nan }),
            samples(30, |k| if k == 3 { 20.0 } else { nan }),
        ],
    );
    let style = r#"{"draw":"bars","fill":null,"stack":null,"bar":{"width":0.8,"align":"centre"}}"#;
    let mut scene = ok(Scene::new(chunk, style, y, Pose::Default), "side face");
    if let dash_scene::Camera::Orbit3D(o) = scene.viewport.camera {
        scene.viewport.camera = dash_scene::Camera::Morph(dash_scene::camera::MorphCamera {
            from: o.plot,
            to: o,
            t: 0.4,
        });
        scene.viewport.view.p = 0.4;
    }
    let mut list = scene.list();
    assert!(
        (list.view.scene.strength - 0.4).abs() < 1e-6,
        "the scene at 0.4"
    );
    paint_marks(&mut list, &[RED, GREEN]);
    list.clear = Rgba8([0, 0, 0, 255]);
    let (img, _) = render_with(&t1, &list, RendererOptions::default());
    dash_golden::style3d::dump(&img, "side-face 0.4");
    // The bar of sample 15 (t 310 ms, 16 ms wide): its right face halfway back, and the rect's
    // right edge in its lane's plane, at the same height.
    let half = f64::from(dash_marks::MARK_BOX_DEPTH) / 2.0;
    let (Some(face), Some(edge)) = (
        scene.at(&list, 318.0, 40.0, half * 0.5),
        scene.at(&list, 318.0, 40.0, 0.0),
    ) else {
        panic!("off screen")
    };
    assert!(
        face[0] > edge[0] + 1.0,
        "the face {face:?} lies outside the rect {edge:?}"
    );
    let got = rgb(&img, face);
    assert!(
        got[0] > 40 && got[0] > got[1] + 20,
        "the side face is drawn: {got:?} at {face:?}"
    );
    let built = dash_scene::build_frame(&scene.viewport);
    let hit = built.pick.and_then(|s| {
        dash_scene::hover::pick_item_3d(
            &s,
            &scene.viewport.camera,
            &dash_scene::hover::PickView::at(scene.viewport.view.p),
            scene.viewport.css,
            face[0],
            face[1],
        )
    });
    match hit {
        Some(dash_scene::hover::HoverItem::Point { key, value, .. }) => {
            assert_eq!(key, format!("{:016x}", 0));
            assert_eq!(value, 80.0);
        }
        None => panic!("the side face is not picked"),
    }
}

/// The side-face fixture of the test above at scene 0.4, its bars at `opacity` % (a style's fill
/// opacity): (the pick at a point on the box's side face outside the 2D rect, that point).
fn side_face_pick(
    opacity: f64,
    hover: Option<(u32, f32)>,
) -> (Option<dash_scene::hover::HoverItem>, [f64; 2]) {
    let y = Range64 { lo: 0.0, hi: 100.0 };
    let nan = f64::NAN;
    let chunk = chunk_of(
        0x420b,
        &[
            samples(30, |k| if k == 15 { 80.0 } else { nan }),
            samples(30, |k| if k == 3 { 20.0 } else { nan }),
        ],
    );
    let style = format!(
        r#"{{"draw":"bars","fill":{{"opacity":{opacity},"gradient":"none"}},"stack":null,"bar":{{"width":0.8,"align":"centre"}}}}"#
    );
    let mut scene = ok(Scene::new(chunk, &style, y, Pose::Default), "side face");
    if let dash_scene::Camera::Orbit3D(o) = scene.viewport.camera {
        scene.viewport.camera = dash_scene::Camera::Morph(dash_scene::camera::MorphCamera {
            from: o.plot,
            to: o,
            t: 0.4,
        });
        scene.viewport.view.p = 0.4;
    }
    let list = scene.list();
    let half = f64::from(dash_marks::MARK_BOX_DEPTH) / 2.0;
    let (Some(face), Some(edge)) = (
        scene.at(&list, 318.0, 40.0, half * 0.5),
        scene.at(&list, 318.0, 40.0, 0.0),
    ) else {
        panic!("off screen")
    };
    assert!(face[0] > edge[0] + 1.0, "{face:?} {edge:?}");
    let built = dash_scene::build_frame(&scene.viewport);
    let view = dash_scene::hover::PickView {
        hover,
        ..dash_scene::hover::PickView::at(scene.viewport.view.p)
    };
    let hit = built.pick.and_then(|s| {
        dash_scene::hover::pick_item_3d(
            &s,
            &scene.viewport.camera,
            &view,
            scene.viewport.css,
            face[0],
            face[1],
        )
    });
    (hit, face)
}

/// Review p2 r3 finding R1-3: a box's face is picked only where the box pass draws it: its alpha
/// (the bar's, its lane's style and fades, the scene's 0.4) above the shaders' 1/512. At 0.5 %
/// opacity the face is discarded and not picked; at 2 % it is drawn and picked.
#[test]
fn golden_3d_a_face_below_the_alpha_cutoff_is_not_picked() {
    let (hidden, _) = side_face_pick(0.5, None);
    assert!(hidden.is_none(), "a discarded face is picked: {hidden:?}");
    let (shown, _) = side_face_pick(2.0, None);
    match shown {
        Some(dash_scene::hover::HoverItem::Point { key, .. }) => {
            assert_eq!(key, format!("{:016x}", 0))
        }
        None => panic!("the drawn face is not picked"),
    }
}

/// Review p2 r3 finding R2 New 2: on a split chart at the front pose the right axis's line,
/// drawn after the left axis's bars, shows over them; at every pixel the pick names the series
/// that shows there.
#[test]
fn golden_3d_a_split_charts_line_over_its_bars_is_picked_as_drawn() {
    let t1 = ctx(Tier::T1);
    let y = Range64 { lo: 0.0, hi: 100.0 };
    let chunk = chunk_of(
        0x420c,
        &[
            samples(12, |_| 80.0),
            samples(60, |k| 10.0 + 1.5 * k as f64),
        ],
    );
    let style = r#"{"draw":"bars","fill":null,"stack":null,"bar":{"width":0.9,"align":"centre"}}"#;
    let scene = ok(
        Scene::with(chunk, style, y, Pose::FrontOrtho, |s| {
            s.axes = vec![
                dash_scene::AxisSpec::new(dash_scene::AxisSide::Left),
                dash_scene::AxisSpec::new(dash_scene::AxisSide::Right),
            ];
            let right = dash_scene::style::LineStyle {
                axis: Some(dash_scene::AxisPlacement::Right),
                ..dash_scene::style::LineStyle::default()
            };
            s.series_style.insert(format!("{:016x}", 1), right);
        }),
        "split",
    );
    let mut list = scene.list();
    paint_marks(&mut list, &[RED]);
    for k in 0..8 {
        list.palette[k] = Rgba8(GREEN);
    }
    list.clear = Rgba8([0, 0, 0, 255]);
    let (img, _) = render_with(&t1, &list, RendererOptions::default());
    dash_golden::style3d::dump(&img, "split-crossing front");
    let snap = dash_scene::build_frame(&scene.viewport).pick;
    let Some(snap) = snap else { panic!("no pick") };
    let pick = |x: f64, y: f64| {
        dash_scene::hover::pick_item_3d(
            &snap,
            &scene.viewport.camera,
            &dash_scene::hover::PickView::at(scene.viewport.view.p),
            scene.viewport.css,
            x,
            y,
        )
        .map(|dash_scene::hover::HoverItem::Point { key, .. }| key)
    };
    let (mut greens, mut reds, mut failures) = (0, 0, Vec::new());
    for py in (0..img.h).step_by(3) {
        for px in (0..img.w).step_by(3) {
            let c = rgb(&img, [f64::from(px), f64::from(py)]);
            // A bar's pixel away from the line's (the line's edge lies within a pixel or so of
            // the data's path, by its columns: no claim there).
            let green = |x: i64, y: i64| {
                let c = rgb(&img, [x as f64, y as f64]);
                c[1] > 100 && c[1] > c[0]
            };
            let by_line =
                (-3..=3).any(|dy| (-3..=3).any(|dx| green(i64::from(px) + dx, i64::from(py) + dy)));
            let want = if c[1] > 150 && c[0] < 90 {
                greens += 1;
                1u64
            } else if c[0] > 150 && c[1] < 90 && !by_line {
                reds += 1;
                0
            } else {
                continue;
            };
            let got = pick(f64::from(px), f64::from(py));
            if got != Some(format!("{want:016x}")) {
                failures.push(format!("({px}, {py}) {c:?}: picked {got:?}"));
            }
        }
    }
    assert!(
        greens > 20 && reds > 200,
        "{greens} line, {reds} bar pixels"
    );
    assert!(
        failures.len() <= greens / 10,
        "{} of {}: {:#?}",
        failures.len(),
        greens + reds,
        &failures[..failures.len().min(12)]
    );
}

/// Review p2 r4 finding R1-3: the hover's emphasis of another lane dims this lane's box pass to
/// 60 % (`mark_colour`): a face at 0.8 % opacity (alpha 2/255) at scene 0.4 is drawn and picked
/// with no emphasis, discarded and not picked while the other lane is fully emphasised.
#[test]
fn golden_3d_another_lanes_emphasis_dims_a_face_below_the_cutoff() {
    let (plain, _) = side_face_pick(0.8, None);
    assert!(plain.is_some(), "no emphasis: drawn and picked");
    let (dimmed, _) = side_face_pick(0.8, Some((1, 1.0)));
    assert!(dimmed.is_none(), "another lane emphasised: {dimmed:?}");
    let (own, _) = side_face_pick(0.8, Some((0, 1.0)));
    assert!(own.is_some(), "its own lane emphasised: not dimmed");
}

/// A split chart (a bars wall on the left, two right-axis lines at 50 and 100) at `pose`, its
/// strokes `width` px: (the scene, its list with the bars red and the lines green, its image).
fn split_lines(pose: Pose, width: f64) -> (Scene, DrawList, dash_golden::Image) {
    let t1 = ctx(Tier::T1);
    let y = Range64 { lo: 0.0, hi: 100.0 };
    let chunk = chunk_of(
        0x420d,
        &[
            samples(12, |_| 100.0),
            samples(60, |_| 50.0),
            samples(60, |_| 100.0),
        ],
    );
    let style = format!(
        r#"{{"draw":"bars","width":{width},"fill":null,"stack":null,"bar":{{"width":1,"align":"centre"}}}}"#
    );
    let scene = ok(
        Scene::with(chunk, &style, y, pose, |s| {
            s.axes = vec![
                dash_scene::AxisSpec::new(dash_scene::AxisSide::Left),
                dash_scene::AxisSpec::new(dash_scene::AxisSide::Right),
            ];
            for k in [1u64, 2] {
                let right = dash_scene::style::LineStyle {
                    axis: Some(dash_scene::AxisPlacement::Right),
                    ..dash_scene::style::LineStyle::default()
                };
                s.series_style.insert(format!("{k:016x}"), right);
            }
        }),
        "split lines",
    );
    let mut list = scene.list();
    paint_marks(&mut list, &[RED]);
    for k in 0..8 {
        list.palette[k] = Rgba8(GREEN);
    }
    list.clear = Rgba8([0, 0, 0, 255]);
    let (img, _) = render_with(&t1, &list, RendererOptions::default());
    (scene, list, img)
}

fn pick_key(scene: &Scene, p: [f64; 2]) -> Option<String> {
    let snap = dash_scene::build_frame(&scene.viewport).pick?;
    dash_scene::hover::pick_item_3d(
        &snap,
        &scene.viewport.camera,
        &dash_scene::hover::PickView::at(scene.viewport.view.p),
        scene.viewport.css,
        p[0],
        p[1],
    )
    .map(|dash_scene::hover::HoverItem::Point { key, .. }| key)
}

/// Review p2 r4 finding R2 New 2: a stroke covers a mark where it is drawn, by its own width: at
/// the front pose a 10 px right-axis line over the left axis's bars is drawn and picked 4 px off
/// its centre (the bar 7 px off); from behind, a thin line in front of the bars' wall neither
/// shows nor picks 1.6 px off its centre, where the wall shows and is picked.
#[test]
fn golden_3d_a_stroke_covers_a_mark_by_its_presented_width() {
    let (scene, list, img) = split_lines(Pose::FrontOrtho, 10.0);
    dash_golden::style3d::dump(&img, "split-wide front");
    let Some(c) = scene.at(&list, 300.0, 50.0, 2.0) else {
        panic!("off screen")
    };
    let line = [c[0], c[1] + 4.0];
    let bar = [c[0], c[1] + 7.0];
    let (gl, gb) = (rgb(&img, line), rgb(&img, bar));
    assert!(
        gl[1] > 150 && gl[0] < 90,
        "the line 4 px off its centre: {gl:?}"
    );
    assert!(gb[0] > 150 && gb[1] < 90, "the bar 7 px off: {gb:?}");
    assert_eq!(pick_key(&scene, line), Some(format!("{:016x}", 1)));
    assert_eq!(pick_key(&scene, bar), Some(format!("{:016x}", 0)));
    // From behind, the 1.5 px line in front of the wall.
    let (scene, list, img) = split_lines(Pose::Yaw(180.0), 1.5);
    dash_golden::style3d::dump(&img, "split-thin behind");
    let (Some(a), Some(b)) = (
        scene.at(&list, 280.0, 50.0, 2.0),
        scene.at(&list, 320.0, 50.0, 2.0),
    ) else {
        panic!("off screen")
    };
    // 1.6 px off the line, across it.
    let d = [b[0] - a[0], b[1] - a[1]];
    let l = (d[0] * d[0] + d[1] * d[1]).sqrt();
    let n = [-d[1] / l, d[0] / l];
    let mid = [(a[0] + b[0]) / 2.0, (a[1] + b[1]) / 2.0];
    let off = [mid[0] + n[0] * 1.6, mid[1] + n[1] * 1.6];
    let g = rgb(&img, off);
    assert!(g[0] > g[1], "the wall shows 1.6 px off the line: {g:?}");
    assert_eq!(
        pick_key(&scene, off),
        Some(format!("{:016x}", 0)),
        "the wall is picked there"
    );
    assert_eq!(
        pick_key(&scene, mid),
        Some(format!("{:016x}", 1)),
        "the line on it"
    );
}

/// Code review p2 r5 (R5-3): a right-axis series' lone sample between gaps is drawn as a dot of
/// the stroke's full width; from behind, in front of the left axis's bars, it shows and is picked
/// at its centre (no point sprites: the line's own dot).
#[test]
fn golden_3d_a_lone_stroke_sample_over_a_rear_mark_is_picked_as_its_dot() {
    let t1 = ctx(Tier::T1);
    let y = Range64 { lo: 0.0, hi: 100.0 };
    let nan = f64::NAN;
    let chunk = chunk_of(
        0x420e,
        &[
            samples(12, |_| 100.0),
            samples(60, |k| if k == 30 { 50.0 } else { nan }),
            samples(60, |_| 100.0),
        ],
    );
    let style =
        r#"{"draw":"bars","width":4,"fill":null,"stack":null,"bar":{"width":1,"align":"centre"}}"#;
    let scene = ok(
        Scene::with(chunk, style, y, Pose::Yaw(180.0), |s| {
            s.axes = vec![
                dash_scene::AxisSpec::new(dash_scene::AxisSide::Left),
                dash_scene::AxisSpec::new(dash_scene::AxisSide::Right),
            ];
            for k in [1u64, 2] {
                let right = dash_scene::style::LineStyle {
                    axis: Some(dash_scene::AxisPlacement::Right),
                    ..dash_scene::style::LineStyle::default()
                };
                s.series_style.insert(format!("{k:016x}"), right);
            }
        }),
        "lone sample",
    );
    let mut list = scene.list();
    paint_marks(&mut list, &[RED]);
    for k in 0..8 {
        list.palette[k] = Rgba8(GREEN);
    }
    list.clear = Rgba8([0, 0, 0, 255]);
    let (img, _) = render_with(&t1, &list, RendererOptions::default());
    dash_golden::style3d::dump(&img, "lone-sample behind");
    let t = (30.0 + 0.5) * 600.0 / 60.0;
    let Some(c) = scene.at(&list, t, 50.0, 2.0) else {
        panic!("off screen")
    };
    let g = rgb(&img, c);
    assert!(g[1] > g[0], "the dot shows over the wall: {g:?} at {c:?}");
    assert_eq!(pick_key(&scene, c), Some(format!("{:016x}", 1)));
}
