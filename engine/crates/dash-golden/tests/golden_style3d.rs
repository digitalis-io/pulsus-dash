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
//! - #410 r2: a dash across a window with no sample in it, a comparison layer's fill at its
//!   crossfade's start from behind, no upload on a dashed lane's view frames, the dash's phases
//!   whatever its batches, the value guides under an opaque fill at the front pose;
//! - #410 r3: a piece after a gap starts its own pattern; a dotted piece ends with its dot; the
//!   comparison crossfade keeps the main fill from behind at every progress;
//! - #410 r4: a dot before a gap keeps the next run's phase; a zero-opacity comparison fill fades
//!   in over nothing;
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
            let mut vs = vertices.to_vec();
            for v in &mut vs[start as usize..(start + n) as usize] {
                v.colour = [c[0], c[1], c[2], v.colour[3]];
            }
            *vertices = vs.into();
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

/// #410 r2 (finding 1): a window between two far samples draws the dashed and dotted segment that
/// crosses it, with open gaps at its period.
#[test]
fn golden_3d_dash_across_an_empty_window() {
    let t1 = ctx(Tier::T1);
    let y = Range64 { lo: 0.0, hi: 100.0 };
    // 45 to 55 across ±50 s around the 600 ms window: no sample inside it.
    let chunk = chunk_of(0x4108, &[(vec![-50_000.0, 50_600.0], vec![45.0, 55.0])]);
    let mut failures = Vec::new();
    for pose in [Pose::FrontOrtho, Pose::Default] {
        for (style, period) in [
            (r#"{"dash":[6,6],"width":3}"#, 12.0),
            (r#"{"dash":"dot","width":3}"#, 10.0),
        ] {
            let name = format!("{pose:?} {style}");
            let scene = ok(Scene::new(chunk.clone(), style, y, pose), &name);
            let mut list = scene.list();
            plain(&mut list, &[WHITE], 3.0, false);
            let (img, _) = render_with(&t1, &list, RendererOptions::default());
            dash_golden::style3d::dump(&img, &format!("empty-window {name}"));
            let v = |t: f64| 45.0 + 10.0 * (t + 50_000.0) / 100_600.0;
            let (Some(a), Some(b)) = (
                scene.at(&list, 60.0, v(60.0), 0.0),
                scene.at(&list, 540.0, v(540.0), 0.0),
            ) else {
                failures.push(format!("{name}: off screen"));
                continue;
            };
            let profile = profile_along(&img, a, b);
            let (gap, on) = levels(&profile);
            let p = period_of(&profile);
            if on < 100.0 || gap >= 0.75 * on || (p - period).abs() > 0.75 || p.is_nan() {
                failures.push(format!(
                    "{name}: on level {on:.0}, gap level {gap:.0}, period {p:.2} (want {period})"
                ));
            }
        }
    }
    assert!(failures.is_empty(), "{failures:#?}");
}

/// #410 r2 (finding 2): from behind, a comparison layer not faded in yet hides nothing: a pixel
/// the main fill and the layers' fills cover is the same just before the comparisons settle and
/// at the start of their crossfade.
#[test]
fn golden_3d_comparison_fill_at_its_crossfade_start() {
    let t1 = ctx(Tier::T1);
    let y = Range64 { lo: 0.0, hi: 1.0 };
    let main = samples(600, |_| 0.7);
    let chunk = chunk_of(0x4109, std::slice::from_ref(&main));
    let style = r#"{"fill":{"opacity":60,"gradient":"none"}}"#;
    let layer = |days: u32, ready: bool| dash_scene::Comparison {
        offset_days: days,
        state: if ready {
            dash_scene::ComparisonState::Ready
        } else {
            dash_scene::ComparisonState::Loading
        },
        data: ready.then(|| {
            std::sync::Arc::new(chunk_of(
                0x410a + u64::from(days),
                std::slice::from_ref(&main),
            ))
        }),
    };
    // `fade`: None loading (the ribbon), else the comparisons ready at that crossfade progress
    // (1: settled).
    let render = |fade: Option<f64>| {
        let mut scene = ok(
            Scene::new(chunk.clone(), style, y, Pose::Yaw(180.0)),
            "rear",
        );
        let ready = fade.is_some();
        scene.viewport.view.comparison = std::sync::Arc::from([layer(1, ready), layer(7, ready)]);
        scene.viewport.view.compare_fade = fade;
        let list = scene.list();
        let (img, _) = render_with(&t1, &list, RendererOptions::default());
        (img, scene, list)
    };
    let (before, scene, list) = render(None);
    let steps = [0.0, 0.1, 0.5, 1.0];
    let imgs: Vec<_> = steps.iter().map(|k| render(Some(*k)).0).collect();
    for t in [150.0, 300.0, 450.0] {
        let Some(p) = scene.at(&list, t, 0.3, 1.0) else {
            panic!("off screen")
        };
        let at: Vec<[u8; 3]> = imgs.iter().map(|i| rgb(i, p)).collect();
        let b = rgb(&before, p);
        // At the crossfade's start the picture is the loading one.
        assert!(
            b.iter().zip(&at[0]).all(|(x, y)| x.abs_diff(*y) <= 3),
            "t {t}: before {b:?}, at 0 {:?}",
            at[0]
        );
        // Through the handoff the pixel moves by at most its share of the whole change: no frame
        // drops the main fill (r3: a faint comparison fill excluded it through depth).
        let whole: u32 = (0..3)
            .map(|c| u32::from(at[0][c].abs_diff(at[3][c])))
            .max()
            .unwrap_or(0);
        for w in 0..3 {
            let step = (0..3)
                .map(|c| u32::from(at[w][c].abs_diff(at[w + 1][c])))
                .max()
                .unwrap_or(0);
            let share = (steps[w + 1] - steps[w]) * f64::from(whole.max(20)) * 1.6 + 6.0;
            assert!(
                f64::from(step) <= share,
                "t {t}: {:?} → {:?} between {} and {} (whole change {whole})",
                at[w],
                at[w + 1],
                steps[w],
                steps[w + 1]
            );
        }
    }
}

/// #410 r2 (finding 3): a dashed lane's geometry stays resident: after its first frame, a hover,
/// a morph's frames and a new pose upload no instance, phase or value bytes (the presenter's
/// path: one built list, a new view each frame).
#[test]
fn golden_3d_dashed_frames_upload_nothing() {
    let t1 = ctx(Tier::T1);
    let y = Range64 { lo: 0.0, hi: 100.0 };
    let chunk = chunk_of(
        0x410c,
        &[
            samples(120, |k| 50.0 + 30.0 * (k as f64 / 9.0).sin()),
            samples(120, |k| 40.0 + 20.0 * (k as f64 / 7.0).cos()),
        ],
    );
    // An explicit fill and the value guides (r3: the guides drawn before the fill's under pass
    // stay resident too).
    let style = r#"{"dash":[6,3],"width":2,"interpolation":"stepAfter","fill":{"opacity":30,"gradient":"none"}}"#;
    let scene = ok(Scene::new(chunk, style, y, Pose::Floor), "floor");
    let built = dash_scene::build_frame(&scene.viewport);
    assert!(
        built
            .list
            .items
            .iter()
            .any(|i| matches!(i, MarkItem::Guides { lines, .. } if !lines.is_empty())),
        "visible guides"
    );
    assert!(
        built
            .list
            .items
            .iter()
            .any(|i| matches!(i, MarkItem::Fill { lanes: Some(_), .. })),
        "an explicit fill"
    );
    let Some(info) = built.view3d else {
        panic!("no 3D info")
    };
    let mut r = dash_marks::line::Renderer::new(
        &t1,
        wgpu::TextureFormat::Rgba8Unorm,
        RendererOptions::default(),
    );
    let _ = dash_golden::render_list(&t1, &mut r, &built.list);
    let first = r.debug_counters();
    assert!(first.dash_bytes > 0, "the dashed geometry is uploaded once");
    let dash_scene::Camera::Orbit3D(to) = scene.viewport.camera else {
        panic!("not an orbit")
    };
    let plot_cam = to.plot;
    let mut cams = Vec::new();
    for t in [0.2, 0.5, 0.8] {
        cams.push(dash_scene::Camera::Morph(dash_scene::MorphCamera {
            from: plot_cam,
            to,
            t,
        }));
    }
    let mut orbit = to;
    orbit.yaw += 0.3;
    cams.push(dash_scene::Camera::Orbit3D(orbit));
    for (k, cam) in cams.iter().enumerate() {
        let mut list = built.list.clone();
        dash_scene::forms::apply_view(&mut list, cam, 1.0, dash_golden::style3d::CSS, &info);
        if k == 1 {
            list.view.hover = Some((1, 1.0));
        }
        let _ = dash_golden::render_list(&t1, &mut r, &list);
        let c = r.debug_counters();
        assert_eq!(
            (
                c.dash_bytes,
                c.instance_bytes,
                c.value_encodes,
                c.value_slices_submitted
            ),
            (
                first.dash_bytes,
                first.instance_bytes,
                first.value_encodes,
                first.value_slices_submitted
            ),
            "view {k} uploaded"
        );
    }
}

/// #410 r2 (finding 5): a dashed lane's phases do not depend on how its instances are batched:
/// drawn in batches of 7 (splitting runs from their joins), it is the single batch's picture.
#[test]
fn golden_3d_dash_across_batches() {
    let t1 = ctx(Tier::T1);
    let y = Range64 { lo: 0.0, hi: 100.0 };
    let chunk = chunk_of(
        0x410d,
        &[samples(90, |k| 50.0 + 35.0 * (k as f64 / 5.0).sin())],
    );
    let style = r#"{"dash":[5,4],"width":2,"interpolation":"stepAfter"}"#;
    // (The waterfall's veil, drawn per batch, dims a batch's neighbours' fringes in its own
    // way; the front pose and the perspective floor show the pattern alone.)
    for pose in [Pose::FrontOrtho, Pose::Floor] {
        let scene = ok(Scene::new(chunk.clone(), style, y, pose), "batches");
        let list = scene.list();
        let (whole, _) = render_with(&t1, &list, RendererOptions::default());
        let small = RendererOptions {
            max_instances: Some(7),
            ..RendererOptions::default()
        };
        let (split, _) = render_with(&t1, &list, small);
        // The batches' passes blend a joint's anti-aliased fringes and halo in another order (a
        // few luma levels); a phase that depended on them would move whole dashes (a hundred).
        let mut worst = 0.0f64;
        for yy in 0..whole.h {
            for xx in 0..whole.w {
                let p = [f64::from(xx), f64::from(yy)];
                worst = worst.max((luma(&whole, p) - luma(&split, p)).abs());
            }
        }
        assert!(
            worst <= 24.0,
            "{pose:?}: the batched dash differs by {worst} levels"
        );
    }
}

/// #410 r2 (finding 7): the value guides lie under an opaque fill at the front pose, as in 2D.
#[test]
fn golden_3d_guides_under_an_opaque_fill() {
    let t1 = ctx(Tier::T1);
    let y = Range64 { lo: 0.0, hi: 100.0 };
    let chunk = chunk_of(0x410e, &[samples(600, |_| 90.0), samples(600, |_| 5.0)]);
    let style = r#"{"fill":{"opacity":100,"gradient":"none"}}"#;
    let flat = ok(Scene::new(chunk.clone(), style, y, Pose::Flat), "flat");
    let front = ok(Scene::new(chunk, style, y, Pose::FrontOrtho), "front");
    let (lf, lr) = (flat.list(), front.list());
    let (a, _) = render_with(&t1, &lf, RendererOptions::default());
    let (b, _) = render_with(&t1, &lr, RendererOptions::default());
    // Every guide row inside the fill (the 20, 40 and 60 ticks), at the plot's middle.
    for v in [20.0, 40.0, 60.0] {
        let Some(p) = flat.at(&lf, 300.0, v, 0.0) else {
            panic!("off screen")
        };
        let p = [p[0], p[1].round()];
        for dy in [-1.0, 0.0, 1.0] {
            let q = [p[0], p[1] + dy];
            let (x, z) = (rgb(&a, q), rgb(&b, q));
            assert!(
                x.iter().zip(&z).all(|(m, n)| m.abs_diff(*n) <= 3),
                "row {v}{dy:+}: 2D {x:?}, front pose {z:?}"
            );
        }
    }
}

/// One sample per drawn column of `scene`'s plot, at `v(column)` (NaN: a gap).
fn per_column(id: u64, columns: u32, v: impl Fn(u32) -> f64) -> dash_wire::Chunk {
    let ts: Vec<f64> = (0..columns)
        .map(|c| (f64::from(c) + 0.5) / f64::from(columns) * 600.0)
        .collect();
    let vs: Vec<f64> = (0..columns).map(v).collect();
    chunk_of(id, &[(ts, vs)])
}

/// The plot's drawn columns of a scene on `y` at `pose`.
fn columns_of(y: Range64) -> u32 {
    let probe = ok(
        Scene::new(
            chunk_of(0x4110, &[samples(10, |_| 50.0)]),
            "{}",
            y,
            Pose::FrontOrtho,
        ),
        "probe",
    );
    probe.plot.width.floor() as u32
}

/// #410 r3 (finding 1): a piece after a gap starts its own pattern: two horizontal pieces of one
/// sample per column, the first ending inside an off interval (dash) or between dots, the second
/// starting with a dash or a dot at its first column.
#[test]
fn golden_3d_a_piece_after_a_gap_starts_its_pattern() {
    let t1 = ctx(Tier::T1);
    let y = Range64 { lo: 0.0, hi: 100.0 };
    let n = columns_of(y);
    // Columns 100–108 (8 px: inside the dash's off 6–12), a gap, then 120–200.
    let chunk = per_column(0x4111, n, |c| {
        if (100..=108).contains(&c) || (120..=200).contains(&c) {
            50.0
        } else {
            f64::NAN
        }
    });
    let t = |c: u32| (f64::from(c) + 0.5) / f64::from(n) * 600.0;
    for (style, dx) in [
        (r#"{"dash":[6,6],"width":3}"#, 2.0),
        (r#"{"dash":"dot","width":3}"#, 0.0),
    ] {
        for pose in [Pose::FrontOrtho, Pose::Default] {
            let scene = ok(Scene::new(chunk.clone(), style, y, pose), style);
            let mut list = scene.list();
            plain(&mut list, &[WHITE], 3.0, false);
            let (img, _) = render_with(&t1, &list, RendererOptions::default());
            let (Some(a), Some(b)) = (
                scene.at(&list, t(120), 50.0, 0.0),
                scene.at(&list, t(121), 50.0, 0.0),
            ) else {
                panic!("off screen")
            };
            // `dx` CSS px into the piece along it (the screen's own scale in the waterfall).
            let step = ((b[0] - a[0]).powi(2) + (b[1] - a[1]).powi(2)).sqrt();
            let p = [
                a[0] + (b[0] - a[0]) / step * dx,
                a[1] + (b[1] - a[1]) / step * dx,
            ];
            assert!(
                luma(&img, p) > 120.0,
                "{style} {pose:?}: the second piece starts off its pattern ({:?})",
                rgb(&img, p)
            );
        }
    }
}

/// #410 r3 (finding 5): a dotted piece whose length is a whole number of periods ends with a dot,
/// as 2D's `dot_centres` draws it.
#[test]
fn golden_3d_a_dotted_piece_ends_with_its_dot() {
    let t1 = ctx(Tier::T1);
    let y = Range64 { lo: 0.0, hi: 100.0 };
    let n = columns_of(y);
    // Columns 100–150: 50 px, five periods of 10 (width 3).
    let chunk = per_column(0x4112, n, |c| {
        if (100..=150).contains(&c) {
            50.0
        } else {
            f64::NAN
        }
    });
    let t = |c: u32| (f64::from(c) + 0.5) / f64::from(n) * 600.0;
    let style = r#"{"dash":"dot","width":3}"#;
    for pose in [Pose::Flat, Pose::FrontOrtho] {
        let scene = ok(Scene::new(chunk.clone(), style, y, pose), style);
        let mut list = scene.list();
        if pose != Pose::Flat {
            plain(&mut list, &[WHITE], 3.0, false);
        }
        let (img, _) = render_with(&t1, &list, RendererOptions::default());
        let Some(end) = scene.at(&list, t(150), 50.0, 0.0) else {
            panic!("off screen")
        };
        let (Some(mid), Some(gap)) = (
            scene.at(&list, t(145), 50.0, 0.0),
            scene.at(&list, t(140), 50.0, 0.0),
        ) else {
            panic!("off screen")
        };
        let bg = luma(&img, mid);
        assert!(
            luma(&img, end) > bg + 40.0 && luma(&img, gap) > bg + 40.0,
            "{pose:?}: the last dot {:?} (a dot {:?}, between {:?})",
            rgb(&img, end),
            rgb(&img, gap),
            rgb(&img, mid)
        );
    }
}

/// #410 r4 (finding 1): a column holding an isolated sample, a gap and then a run that continues
/// into the next column: the run's piece goes on along the segment out of the column, its phase
/// there the run's screen length (the dot before the gap closes nothing after it).
#[test]
fn golden_3d_a_dot_before_a_gap_keeps_the_next_runs_phase() {
    let t1 = ctx(Tier::T1);
    let y = Range64 { lo: 0.0, hi: 100.0 };
    let n = columns_of(y);
    let probe = ok(
        Scene::new(
            chunk_of(0x4113, &[samples(10, |_| 50.0)]),
            "{}",
            y,
            Pose::FrontOrtho,
        ),
        "probe",
    );
    // A 6 px vertical run (B to C) in column 100, after an isolated sample A and a gap.
    let dv = 6.0 / probe.plot.height * 100.0;
    let t = |c: f64| c / f64::from(n) * 600.0;
    let mut ts = vec![t(100.1), t(100.3), t(100.5), t(100.7)];
    let mut vs = vec![20.0, f64::NAN, 50.0, 50.0 + dv];
    for c in 101..=160 {
        ts.push(t(f64::from(c) + 0.5));
        vs.push(50.0 + dv);
    }
    let chunk = chunk_of(0x4114, &[(ts, vs)]);
    let style = r#"{"dash":[6,6],"width":2}"#;
    let scene = ok(Scene::new(chunk, style, y, Pose::FrontOrtho), "front");
    let mut list = scene.list();
    plain(&mut list, &[WHITE], 2.0, false);
    let (img, _) = render_with(&t1, &list, RendererOptions::default());
    dash_golden::style3d::dump(&img, "dot-before-gap");
    let Some(c0) = scene.at(&list, t(100.5), 50.0 + dv, 0.0) else {
        panic!("off screen")
    };
    // Along the segment out of the column: the phase is 6 + d (off for d = 2, on for d = 8);
    // restarted at the segment it would be the other way round.
    let at = |d: f64| [c0[0] + d, c0[1]];
    let (off, on) = (luma(&img, at(2.0)), luma(&img, at(8.0)));
    assert!(
        off < 80.0 && on > 150.0,
        "the segment's phase: at 2 px {:?}, at 8 px {:?}",
        rgb(&img, at(2.0)),
        rgb(&img, at(8.0))
    );
}

/// #410 r4 (finding 3): a zero-opacity comparison fill shows and hides nothing while it fades in:
/// a guide behind it keeps its pixels at progress 0, 0.5, 0.99 and 1, in the perspective look,
/// from the rear and from the floor's pose.
#[test]
fn golden_3d_a_zero_opacity_fill_fades_in_over_nothing() {
    let t1 = ctx(Tier::T1);
    let y = Range64 { lo: 0.0, hi: 1.0 };
    let main = samples(600, |_| 0.9);
    let chunk = chunk_of(0x4115, std::slice::from_ref(&main));
    let style = r#"{"fill":{"opacity":0,"gradient":"none"}}"#;
    let layer = |days: u32| dash_scene::Comparison {
        offset_days: days,
        state: dash_scene::ComparisonState::Ready,
        data: Some(std::sync::Arc::new(chunk_of(
            0x4116 + u64::from(days),
            std::slice::from_ref(&main),
        ))),
    };
    // In the perspective look (no occlusion; the waterfall's soft occlusion does come in with the
    // fade): from the rear and from the floor's pose.
    for pose in [Pose::Yaw(180.0), Pose::Yaw(150.0), Pose::Floor] {
        let render = |k: f64| {
            let mut scene = ok(Scene::new(chunk.clone(), style, y, pose), "fade");
            scene.viewport.view.comparison = std::sync::Arc::from([layer(1), layer(7)]);
            scene.viewport.view.compare_fade = Some(k);
            let list = scene.list();
            let (img, _) = render_with(&t1, &list, RendererOptions::default());
            (img, scene, list)
        };
        let (base, scene, list) = render(1.0);
        let guide_rows = list.items.iter().find_map(|i| match i {
            MarkItem::Guides { lines, .. } => Some(lines.clone()),
            _ => None,
        });
        let rows = guide_rows.unwrap_or_default();
        assert!(!rows.is_empty(), "{pose:?}: no guides");
        for k in [0.0, 0.5, 0.99] {
            let (img, _, _) = render(k);
            // Every pixel inside the comparison lanes' fill bands (below their lines) matches the
            // settled picture: the guides crossing them and the backdrop alike.
            let mut worst = 0u8;
            for t in (60..540).step_by(40) {
                for v in [0.1, 0.3, 0.5, 0.7] {
                    for lane in [1.0, 2.0] {
                        if let Some(p) = scene.at(&list, f64::from(t), v, lane) {
                            for d in [-1.0, 0.0, 1.0] {
                                let q = [p[0], p[1] + d];
                                let (a, b) = (rgb(&img, q), rgb(&base, q));
                                worst = worst.max(
                                    a.iter()
                                        .zip(&b)
                                        .map(|(x, y)| x.abs_diff(*y))
                                        .max()
                                        .unwrap_or(0),
                                );
                            }
                        }
                    }
                }
            }
            assert!(worst <= 3, "{pose:?} at {k}: the band moved by {worst}");
        }
    }
}

/// #410 r5 (finding 1): a run that rises 6 px and returns inside one column, then a horizontal
/// segment: the segment out of the column carries the run's whole length (12 px), as 2D does: at
/// +2 px and +8 px it is on or off exactly where the 2D dash is.
#[test]
fn golden_3d_a_reversing_run_keeps_its_length() {
    let t1 = ctx(Tier::T1);
    let y = Range64 { lo: 0.0, hi: 100.0 };
    let n = columns_of(y);
    let probe = ok(
        Scene::new(
            chunk_of(0x4121, &[samples(10, |_| 50.0)]),
            "{}",
            y,
            Pose::FrontOrtho,
        ),
        "probe",
    );
    let dv = 6.0 / probe.plot.height * 100.0;
    let t = |c: f64| c / f64::from(n) * 600.0;
    let mut ts = vec![t(100.3), t(100.5), t(100.7)];
    let mut vs = vec![50.0, 50.0 + dv, 50.0];
    for c in 101..=160 {
        ts.push(t(f64::from(c) + 0.5));
        vs.push(50.0);
    }
    let chunk = chunk_of(0x4122, &[(ts, vs)]);
    let style = r#"{"dash":[6,6],"width":2}"#;
    let render = |pose: Pose| {
        let scene = ok(Scene::new(chunk.clone(), style, y, pose), "reversing");
        let mut list = scene.list();
        // (2D draws the dash as marks: its list as built.)
        if pose != Pose::Flat {
            plain(&mut list, &[WHITE], 2.0, false);
        }
        let (img, _) = render_with(&t1, &list, RendererOptions::default());
        (img, scene, list)
    };
    let (flat, _, _) = render(Pose::Flat);
    let (front, scene, list) = render(Pose::FrontOrtho);
    let Some(c0) = scene.at(&list, t(100.5), 50.0, 0.0) else {
        panic!("off screen")
    };
    // On: well above the plot's background just above the segment.
    let on = |img: &dash_golden::Image, d: f64| {
        luma(img, [c0[0] + d, c0[1]]) > luma(img, [c0[0] + d, c0[1] - 12.0]) + 40.0
    };
    for d in [2.0, 8.0] {
        assert_eq!(
            on(&front, d),
            on(&flat, d),
            "+{d} px: 3D {:?}, 2D {:?}",
            rgb(&front, [c0[0] + d, c0[1]]),
            rgb(&flat, [c0[0] + d, c0[1]])
        );
    }
    // 2D: the segment starts at phase 12, on at +2 and off at +8.
    assert!(on(&flat, 2.0) && !on(&flat, 8.0), "the 2D reference");
}
