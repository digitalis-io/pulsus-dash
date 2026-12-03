//! #410 (T27 §4.3, T27-001), rendered on lavapipe, the line style's 3D forms where a picture
//! alone would not show a defect:
//!
//! - `golden_3d_dash_on_screen`: a dash keeps its butt ends however short against the width (an on
//!   pixel and a gap pixel at width 10), and its period is CSS px on screen along a horizontal and
//!   a steep segment, at the front pose, in the waterfall and at two perspective distances; dots
//!   keep their period too;
//! - `golden_3d_fill_order`: from behind the lanes and while the front moves, only the nearest
//!   fill shows at a pixel two fills cover (recolouring the farther one changes nothing), and the
//!   nearest lane's stroke stays over its own fill;
//! - `golden_3d_fill_batches`: 2 000 filled lanes under a tiny buffer limit draw exactly as with
//!   one buffer;
//! - `golden_3d_fill_no_upload`: a view change (another look, a hover, a pan) uploads no fill
//!   geometry;
//! - `golden_3d_occlusion_negative_stack`: a negative stack's band (above its line) hides the lane
//!   behind it in the waterfall;
//! - `golden_3d_fill_colour_source`: under Series + thresholds in 3D a `hue` fill takes the
//!   series' own colour below the threshold and the state colour above it, as a flat fill does
//!   (T30-004: the gradient's hue is the series view's only).
mod common;

use common::*;
use dash_golden::depth::Pose;
use dash_golden::style3d::{
    Scene, chunk_of, levels, luma, period_of, plain, profile_along, render_with, rgb, samples,
};
use dash_gpu::Tier;
use dash_marks::MarkItem;
use dash_marks::line::RendererOptions;
use dash_scales::Range64;

const WHITE: [u8; 4] = [255, 255, 255, 255];

#[test]
fn golden_3d_dash_on_screen() {
    let t1 = ctx(Tier::T1);
    let y = Range64 { lo: 0.0, hi: 100.0 };
    let flat = chunk_of(0x4101, &[samples(600, |_| 50.0)]);
    // One steep segment: 0 to 100 over 20 ms of the 600 ms window.
    let steep = chunk_of(0x4102, &[(vec![280.0, 300.0], vec![0.0, 100.0])]);
    let mut failures = Vec::new();
    for pose in [
        Pose::FrontOrtho,
        Pose::Default,
        Pose::Floor,
        Pose::FloorNear,
    ] {
        // (what, chunk, style, width, from, to, (on, off)); a short dash at width 10 at the
        // front and in the waterfall (the perspective floor's wide strokes have their own
        // speckle, unrelated to the pattern), the period at width 3 in every look.
        let wide = matches!(pose, Pose::FrontOrtho | Pose::Default);
        for (what, chunk, style, width, a, b, want) in [
            (
                "dash 4/4 at width 10, horizontal",
                &flat,
                r#"{"dash":[4,4],"width":10}"#,
                10.0,
                (60.0, 50.0),
                (540.0, 50.0),
                (4.0, 4.0),
            ),
            (
                "dash 6/6, horizontal",
                &flat,
                r#"{"dash":[6,6],"width":3}"#,
                3.0,
                (60.0, 50.0),
                (540.0, 50.0),
                (6.0, 6.0),
            ),
            (
                "dash 6/6, steep",
                &steep,
                r#"{"dash":[6,6],"width":3}"#,
                3.0,
                (282.0, 10.0),
                (298.0, 90.0),
                (6.0, 6.0),
            ),
            (
                "dots, horizontal",
                &flat,
                r#"{"dash":"dot","width":3}"#,
                3.0,
                (60.0, 50.0),
                (540.0, 50.0),
                // Discs of 3 px every 10 px: on about 3, off about 7.
                (3.0, 7.0),
            ),
        ] {
            if width > 5.0 && !wide {
                continue;
            }
            let name = format!("{pose:?} {what}");
            let scene = ok(Scene::new(chunk.clone(), style, y, pose), &name);
            let mut list = scene.list();
            plain(&mut list, &[WHITE], width, false);
            let (img, _) = render_with(&t1, &list, RendererOptions::default());
            dash_golden::style3d::dump(&img, &name.replace([' ', ','], "_"));
            let (Some(pa), Some(pb)) = (
                scene.at(&list, a.0, a.1, 0.0),
                scene.at(&list, b.0, b.1, 0.0),
            ) else {
                failures.push(format!("{name}: off screen"));
                continue;
            };
            let profile = profile_along(&img, pa, pb);
            let period = period_of(&profile);
            let (gap, on) = levels(&profile);
            // The period is the pattern's on screen, whatever the look's scale; the gaps stay
            // open (butt ends), however wide the stroke against them.
            let period_ok = (period - (want.0 + want.1)).abs() <= 0.75;
            let gaps_open = gap < 0.75 * on;
            if !period_ok || !gaps_open {
                failures.push(format!(
                    "{name}: period {period:.2} (want {}), gap level {gap:.0}, on level {on:.0}",
                    want.0 + want.1
                ));
            }
        }
    }
    assert!(failures.is_empty(), "{failures:#?}");
}

/// The Fill item's vertices of run `k` recoloured `c`.
fn recolour(list: &mut dash_marks::DrawList, k: usize, c: [f32; 4]) {
    for i in &mut list.items {
        if let MarkItem::Fill {
            vertices,
            lanes: Some(l),
            ..
        } = i
        {
            let start: u32 = l.runs.iter().take(k).map(|r| r.1).sum();
            let n = l.runs[k].1;
            for v in &mut vertices[start as usize..(start + n) as usize] {
                v.colour = [c[0], c[1], c[2], v.colour[3]];
            }
            l.id ^= 0x9e37_79b9 * (k as u64 + 1);
        }
    }
}

#[test]
fn golden_3d_fill_order() {
    let t1 = ctx(Tier::T1);
    let y = Range64 { lo: 0.0, hi: 1.0 };
    let chunk = chunk_of(0x4103, &[samples(600, |_| 0.8), samples(600, |_| 0.6)]);
    let style = r#"{"fill":{"opacity":40,"gradient":"none"}}"#;
    let mut failures = Vec::new();
    // (pose, the front's move: (series in front before, after, progress)).
    for (pose, front_move) in [
        (Pose::Yaw(180.0), None),
        (Pose::Yaw(160.0), None),
        (Pose::Default, Some((1u32, 0u32, 0.3f32))),
        (Pose::Floor, Some((1, 0, 0.3))),
    ] {
        let name = format!("{pose:?} {front_move:?}");
        let scene = ok(Scene::new(chunk.clone(), style, y, pose), &name);
        let mut base = scene.list();
        plain(&mut base, &[WHITE, WHITE], 4.0, true);
        let fm = front_move.unwrap_or((0, 0, 1.0));
        for i in &mut base.items {
            if let MarkItem::Line { depth, .. } = i {
                depth.front_move = fm;
            }
        }
        let pos = |lane: u32| dash_scene::depth::lane_position(lane, fm.0, fm.1, f64::from(fm.2));
        let (z0, z1) = (pos(0), pos(1));
        let Some(overlap) = scene.at(&base, 300.0, 0.3, (z0 + z1) / 2.0) else {
            failures.push(format!("{name}: off screen"));
            continue;
        };
        let (plain_img, _) = render_with(&t1, &base, RendererOptions::default());
        let mut changed = Vec::new();
        for k in 0..2 {
            let mut l = base.clone();
            recolour(&mut l, k, [1.0, 0.0, 0.0, 1.0]);
            let (img, _) = render_with(&t1, &l, RendererOptions::default());
            dash_golden::style3d::dump(
                &img,
                &format!("order-{k}-{name}").replace([' ', ',', '(', ')'], "_"),
            );
            let (a, b) = (rgb(&plain_img, overlap), rgb(&img, overlap));
            changed.push(a.iter().zip(&b).any(|(x, y)| x.abs_diff(*y) > 3));
            // The lane's own stroke, hovered (opaque), stays over its own fill whatever its colour.
            let Some(s) = scene.at(&l, 300.0, if k == 0 { 0.8 } else { 0.6 }, [z0, z1][k]) else {
                continue;
            };
            let mut hovered = base.clone();
            hovered.view.hover = Some((k as u32, 1.0));
            let (h0, _) = render_with(&t1, &hovered, RendererOptions::default());
            recolour(&mut hovered, k, [1.0, 0.0, 0.0, 1.0]);
            let (h1, _) = render_with(&t1, &hovered, RendererOptions::default());
            if rgb(&h0, s)
                .iter()
                .zip(&rgb(&h1, s))
                .any(|(x, y)| x.abs_diff(*y) > 3)
            {
                failures.push(format!(
                    "{name}: lane {k}'s stroke under its own fill: {:?} → {:?}",
                    rgb(&h0, s),
                    rgb(&h1, s)
                ));
            }
        }
        if changed.iter().filter(|c| **c).count() != 1 {
            failures.push(format!(
                "{name}: recolouring each fill changed the overlap {changed:?} (only the nearest may)"
            ));
        }
    }
    assert!(failures.is_empty(), "{failures:#?}");
}

#[test]
fn golden_3d_fill_batches() {
    let t1 = ctx(Tier::T1);
    let y = Range64 { lo: 0.0, hi: 100.0 };
    let series: Vec<_> = (0..2000)
        .map(|s| samples(30, move |k| 30.0 + 20.0 * ((k + s) as f64 / 4.0).sin()))
        .collect();
    let chunk = chunk_of(0x4104, &series);
    let style = r#"{"fill":{"opacity":30,"gradient":"opacity"}}"#;
    let scene = ok(Scene::new(chunk, style, y, Pose::Default), "2000 lanes");
    let list = scene.list();
    let (whole, _) = render_with(&t1, &list, RendererOptions::default());
    // 300 vertices a buffer: hundreds of buffers, runs split across them.
    let small = RendererOptions {
        max_fill_buffer: Some(300 * 36),
        ..RendererOptions::default()
    };
    let (split, r) = render_with(&t1, &list, small);
    assert!(r.debug_counters().fill_bytes > 0);
    assert!(whole.rgba == split.rgba, "the batched fill differs");
}

#[test]
fn golden_3d_fill_no_upload() {
    let t1 = ctx(Tier::T1);
    let y = Range64 { lo: 0.0, hi: 100.0 };
    let series: Vec<_> = (0..4)
        .map(|s| samples(60, move |k| 40.0 + 25.0 * ((k + 7 * s) as f64 / 6.0).sin()))
        .collect();
    let chunk = chunk_of(0x4105, &series);
    let style = r#"{"fill":{"opacity":35,"gradient":"opacity"},"interpolation":"smooth"}"#;
    let mut r = dash_marks::line::Renderer::new(
        &t1,
        wgpu::TextureFormat::Rgba8Unorm,
        RendererOptions::default(),
    );
    let first = ok(
        Scene::new(chunk.clone(), style, y, Pose::Default),
        "waterfall",
    )
    .list();
    let _ = dash_golden::render_list(&t1, &mut r, &first);
    let uploaded = r.debug_counters().fill_bytes;
    assert!(uploaded > 0, "the fill is uploaded once");
    // Another look, a pan of it, a hover: the same geometry, no upload.
    let floor = ok(Scene::new(chunk.clone(), style, y, Pose::Floor), "floor");
    let mut views = vec![floor.list()];
    let mut panned = floor.viewport.clone();
    if let dash_scene::Camera::Orbit3D(o) = &mut panned.camera {
        o.target.x += 0.2;
    }
    views.push(dash_scene::build_frame(&panned).list);
    let mut hovered = first.clone();
    hovered.view.hover = Some((1, 1.0));
    views.push(hovered);
    views.push(ok(Scene::new(chunk, style, y, Pose::Yaw(40.0)), "orbit").list());
    for (k, l) in views.iter().enumerate() {
        let _ = dash_golden::render_list(&t1, &mut r, l);
        assert_eq!(
            r.debug_counters().fill_bytes,
            uploaded,
            "view {k} uploaded fill geometry"
        );
    }
}

#[test]
fn golden_3d_occlusion_negative_stack() {
    let t1 = ctx(Tier::T1);
    let y = Range64 { lo: -70.0, hi: 0.0 };
    // A negative stack: lane 0's band runs from 0 down to its line at −60, lane 1's line at −65,
    // seen through lane 0's band in the waterfall.
    let chunk = chunk_of(0x4106, &[samples(600, |_| -60.0), samples(600, |_| -5.0)]);
    let stack = r#""stack":{"mode":"normal","group":"A"}"#;
    let filled = format!(r#"{{"fill":{{"opacity":30,"gradient":"none"}},{stack}}}"#);
    let bare = format!(r#"{{"fill":null,{stack}}}"#);
    let render = |style: &str| {
        let scene = ok(Scene::new(chunk.clone(), style, y, Pose::Default), style);
        let mut list = scene.list();
        plain(&mut list, &[WHITE, WHITE], 4.0, true);
        let (img, _) = render_with(&t1, &list, RendererOptions::default());
        (img, scene, list)
    };
    let (img_bare, scene, list) = render(&bare);
    let (img_fill, _, _) = render(&filled);
    let Some(back) = scene.at(&list, 300.0, -65.0, 1.0) else {
        panic!("off screen")
    };
    // Lane 0's band on screen at that x: between its line and its base.
    let (Some(top), Some(line)) = (
        scene.at(&list, 300.0, 0.0, 0.0),
        scene.at(&list, 300.0, -60.0, 0.0),
    ) else {
        panic!("off screen")
    };
    assert!(
        back[1] > top[1] + 8.0 && back[1] < line[1] - 8.0,
        "the back line {back:?} is not behind the front band {top:?}..{line:?}"
    );
    let beside = [back[0], back[1] - 6.0];
    let seen = luma(&img_bare, back) - luma(&img_bare, beside);
    let through = luma(&img_fill, back) - luma(&img_fill, beside);
    assert!(
        seen > 60.0 && through < 0.5 * seen,
        "the back lane behind the negative band: contrast {seen} bare, {through} filled"
    );
}

#[test]
fn golden_3d_fill_colour_source() {
    let t1 = ctx(Tier::T1);
    let y = Range64 { lo: 0.0, hi: 1.0 };
    let chunk = chunk_of(0x4107, &[samples(600, |_| 0.8), samples(600, |_| 0.05)]);
    let render = |gradient: &str| {
        let style = format!(r#"{{"fill":{{"opacity":100,"gradient":"{gradient}"}}}}"#);
        let scene = ok(
            Scene::with(chunk.clone(), &style, y, Pose::Floor, |s| {
                s.thresholds = vec![dash_scene::ThresholdLine {
                    value: Some(0.5),
                    state: dash_scene::ThresholdState::Watch,
                    label: "w".to_owned(),
                }];
                s.colour_by = Some(dash_scene::ColourBy {
                    d2: dash_scene::ColourSource::Series,
                    d3: dash_scene::ColourSource::SeriesThresholds,
                    axis: dash_scene::AxisSide::Left,
                });
            }),
            gradient,
        );
        let mut list = scene.list();
        list.items
            .retain(|i| matches!(i, MarkItem::Line { .. } | MarkItem::Fill { .. }));
        let (img, _) = render_with(&t1, &list, RendererOptions::default());
        let below = scene.at(&list, 300.0, 0.25, 0.0);
        let above = scene.at(&list, 300.0, 0.65, 0.0);
        (img, below, above)
    };
    let (hue, below, above) = render("hue");
    let (flat, _, _) = render("none");
    let (Some(below), Some(above)) = (below, above) else {
        panic!("off screen")
    };
    for (what, p) in [("below the threshold", below), ("above it", above)] {
        let (a, b) = (rgb(&hue, p), rgb(&flat, p));
        assert!(
            a.iter().zip(&b).all(|(x, y)| x.abs_diff(*y) <= 3),
            "{what}: hue {a:?} vs flat {b:?}"
        );
    }
}
