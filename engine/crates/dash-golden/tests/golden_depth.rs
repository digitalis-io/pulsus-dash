//! golden:3d-forms, golden:3d-occlusion, golden:text-fallback and the `axes-3l1r` page of
//! golden:gallery (#69 Part 1, plan §5; T27-011, VIZ-086, VIZ-147, VIZ-013, T02 §9), on the pinned
//! lavapipe:
//!
//! - every `PAGES_3D` page at the front orthographic pose equals its 2D picture within the
//!   `golden:tier-parity` threshold (mean ꟻLIP 0.005), and at the default pose (C2) its reviewed
//!   golden `3d-<page>-<theme>.png`; T1 and T2 agree within mean ꟻLIP 0.001;
//! - four overlapping lanes: lane 0 (front) covers lane 3 at C2, and lane 3 covers lane 0 once the
//!   camera has orbited to yaw +150°;
//! - `axes-3l1r` equals `axes-3l1r.png`, T1 = T2;
//! - the fallback label equals `text-fallback.png`.
//!
//! `GOLDEN_UPDATE=1` writes the baselines instead.
mod common;

use common::*;
use dash_golden::depth::{
    COLOUR_PAGES_3D, LABEL_PAGES, PAGES_3D, Pose, STYLE_LOOKS_3D, STYLE_PAGES_3D, render_3d,
    render_axes_page, render_fill_occlusion, render_labels, render_occlusion, render_text_fallback,
};
use dash_golden::{Image, flip_mean, goldens_dir, pinned_driver};
use dash_gpu::Tier;
use dash_scene::Theme;

fn update() -> bool {
    std::env::var("GOLDEN_UPDATE").is_ok_and(|v| v == "1")
}

fn theme_name(t: Theme) -> &'static str {
    match t {
        Theme::Dark => "dark",
        Theme::Light => "light",
    }
}

/// Compares `img` with the baseline `name`.png (or writes it), mean ꟻLIP ≤ `max`.
fn baseline(name: &str, img: &Image, max: f32, failures: &mut Vec<String>) {
    let path = goldens_dir().join(format!("{name}.png"));
    if update() {
        let w = img.write_png(&path);
        assert!(w.is_ok(), "{name}: {w:?}");
        return;
    }
    match Image::read_png(&path) {
        Ok(golden) => {
            let mean = flip_mean(&golden, img, &[]);
            if mean.is_nan() || mean > max {
                failures.push(format!("{name}: mean FLIP {mean}"));
            }
        }
        Err(e) => failures.push(format!("{name}: no baseline ({e})")),
    }
}

#[test]
fn golden_3d_forms() {
    let (t1, t2) = (ctx(Tier::T1), ctx(Tier::T2));
    let pinned = pinned_driver(&t1);
    assert!(pinned.is_ok(), "{pinned:?}");
    let mut failures = Vec::new();
    for id in PAGES_3D {
        for theme in [Theme::Dark, Theme::Light] {
            let name = format!("3d-{id}-{}", theme_name(theme));
            let flat = ok(render_3d(&t1, id, theme, Pose::Flat), &name);
            let front = ok(render_3d(&t1, id, theme, Pose::FrontOrtho), &name);
            let front_mean = flip_mean(&flat, &front, &[]);
            if front_mean.is_nan() || front_mean > 0.005 {
                failures.push(format!("{name}: front pose vs 2D, mean FLIP {front_mean}"));
            }
            let a = ok(render_3d(&t1, id, theme, Pose::Default), &name);
            let b = ok(render_3d(&t2, id, theme, Pose::Default), &name);
            let tiers = flip_mean(&a, &b, &[]);
            if tiers.is_nan() || tiers > 0.001 {
                failures.push(format!("{name}: T1 vs T2, mean FLIP {tiers}"));
            }
            baseline(&name, &a, 0.005, &mut failures);
        }
    }
    assert!(failures.is_empty(), "{failures:#?}");
}

/// `golden:3d-style-forms` (#410; T27 §4.3, T27-011): the line style's forms per lane (smooth and
/// step joins, dashes, a gradient fill, a stack's layers), each at the front pose equal to its 2D
/// picture (the morph's 2D end: no jump), in the waterfall and the perspective look against
/// `3d-<page>-<look>-<theme>.png`, T1 = T2.
#[test]
fn golden_3d_style_forms() {
    let (t1, t2) = (ctx(Tier::T1), ctx(Tier::T2));
    let mut failures = Vec::new();
    for id in STYLE_PAGES_3D {
        for theme in [Theme::Dark, Theme::Light] {
            let name = format!("3d-{id}-{}", theme_name(theme));
            let flat = ok(render_3d(&t1, id, theme, Pose::Flat), &name);
            let front = ok(render_3d(&t1, id, theme, Pose::FrontOrtho), &name);
            let front_mean = flip_mean(&flat, &front, &[]);
            // A lane's dash ends lie on its drawn columns' centres (the line's decimation), so
            // each moves by up to half a column against the 2D dash: sub-pixel, but many.
            let max = if id == "style-dash" { 0.008 } else { 0.005 };
            if front_mean.is_nan() || front_mean > max {
                failures.push(format!("{name}: front pose vs 2D, mean FLIP {front_mean}"));
            }
            for (look, pose) in STYLE_LOOKS_3D {
                let name = format!("3d-{id}-{look}-{}", theme_name(theme));
                let a = ok(render_3d(&t1, id, theme, pose), &name);
                let b = ok(render_3d(&t2, id, theme, pose), &name);
                let tiers = flip_mean(&a, &b, &[]);
                if tiers.is_nan() || tiers > 0.001 {
                    failures.push(format!("{name}: T1 vs T2, mean FLIP {tiers}"));
                }
                baseline(&name, &a, 0.005, &mut failures);
            }
        }
    }
    assert!(failures.is_empty(), "{failures:#?}");
}

/// `golden:engine-colour-by` in 3D (#485; T30-004): the value ramp in the waterfall, the
/// threshold bands in the perspective view and (owner decision 2026-12-01) the series colours with
/// the thresholds above them, each at its look against `3d-<page>-<theme>.png`, the front pose
/// equal to the 2D page where both views take the same source (the morph's endpoint rule; at
/// p = 1 a front pose takes the 3D view's source), T1 = T2.
#[test]
fn golden_3d_colour_by() {
    let (t1, t2) = (ctx(Tier::T1), ctx(Tier::T2));
    let mut failures = Vec::new();
    for (id, look) in COLOUR_PAGES_3D {
        for theme in [Theme::Dark, Theme::Light] {
            let name = format!("3d-{id}-{}", theme_name(theme));
            let flat = ok(render_3d(&t1, id, theme, Pose::Flat), &name);
            let front = ok(render_3d(&t1, id, theme, Pose::FrontOrtho), &name);
            let front_mean = flip_mean(&flat, &front, &[]);
            let same_source = id != "colour-series-thresholds-perspective";
            if same_source && (front_mean.is_nan() || front_mean > 0.005) {
                failures.push(format!("{name}: front pose vs 2D, mean FLIP {front_mean}"));
            }
            let a = ok(render_3d(&t1, id, theme, look), &name);
            let b = ok(render_3d(&t2, id, theme, look), &name);
            let tiers = flip_mean(&a, &b, &[]);
            if tiers.is_nan() || tiers > 0.001 {
                failures.push(format!("{name}: T1 vs T2, mean FLIP {tiers}"));
            }
            baseline(&name, &a, 0.005, &mut failures);
        }
    }
    assert!(failures.is_empty(), "{failures:#?}");
}

#[test]
fn golden_3d_lane_labels() {
    // Owner decision 2026-11-30: the labels along the lanes (waterfall upright, floor flat) or
    // facing the camera, both looks and themes.
    let (t1, t2) = (ctx(Tier::T1), ctx(Tier::T2));
    let mut failures = Vec::new();
    for (name, pose, labels) in LABEL_PAGES {
        for theme in [Theme::Dark, Theme::Light] {
            let n = format!("3d-labels-{name}-{}", theme_name(theme));
            let a = ok(render_labels(&t1, theme, pose, labels), &n);
            let b = ok(render_labels(&t2, theme, pose, labels), &n);
            let tiers = flip_mean(&a, &b, &[]);
            if tiers.is_nan() || tiers > 0.001 {
                failures.push(format!("{n}: T1 vs T2, mean FLIP {tiers}"));
            }
            baseline(&n, &a, 0.005, &mut failures);
        }
    }
    assert!(failures.is_empty(), "{failures:#?}");
}

#[test]
fn golden_3d_occlusion() {
    let t1 = ctx(Tier::T1);
    // The light (VL-023) changes luminance only: the checks read the hue.
    let hue = |img: &Image, (x, y): (u32, u32)| {
        let i = ((y * img.w + x) * 4) as usize;
        let [r, g, b] = [img.rgba[i], img.rgba[i + 1], img.rgba[i + 2]].map(i32::from);
        if r > 60 && g < 8 && b < 8 {
            "red"
        } else if r > 60 && (r - g).abs() <= 2 && (r - b).abs() <= 2 {
            "white"
        } else {
            "other"
        }
    };
    let rgb = |img: &Image, (x, y): (u32, u32)| {
        let i = ((y * img.w + x) * 4) as usize;
        [img.rgba[i], img.rgba[i + 1], img.rgba[i + 2]]
    };
    let (front, at) = ok(render_occlusion(&t1, Pose::Default), "C2");
    assert_eq!(
        hue(&front, at),
        "red",
        "lane 0 (red) in front at C2: {:?}",
        rgb(&front, at)
    );
    let (behind, at) = ok(render_occlusion(&t1, Pose::Yaw(150.0)), "yaw +150°");
    assert_eq!(
        hue(&behind, at),
        "white",
        "lane 3 (white) in front from behind"
    );
    // #410 (T27 §4.3): in the waterfall a lane's fill hides the lanes behind it, and never its
    // own stroke. The back (white) line behind the front lane's fill keeps at most 40 % of its
    // contrast (the fill hides it softly); the front (red) line stays red over its own fill.
    let luma = |img: &Image, at: (u32, u32)| {
        let [r, g, b] = rgb(img, at).map(f64::from);
        0.2126 * r + 0.7152 * g + 0.0722 * b
    };
    let (bare, back_at, _) = ok(render_fill_occlusion(&t1, false), "no fill");
    let (filled, back_at2, front_at) = ok(render_fill_occlusion(&t1, true), "fill");
    assert_eq!(back_at, back_at2);
    // Beside the back line, inside the front fill.
    let beside = (back_at.0, back_at.1 - 8);
    let seen = luma(&bare, back_at) - luma(&bare, beside);
    let through = luma(&filled, back_at) - luma(&filled, beside);
    assert!(
        seen > 90.0 && through < 0.4 * seen,
        "the back lane behind the front fill: contrast {seen} bare, {through} filled"
    );
    let [r, g, b] = rgb(&filled, front_at);
    assert!(
        r > 150 && g < 90 && b < 90,
        "the front line over its own fill: {:?}",
        [r, g, b]
    );
}

#[test]
fn golden_axes_page() {
    let (t1, t2) = (ctx(Tier::T1), ctx(Tier::T2));
    let mut failures = Vec::new();
    for theme in [Theme::Dark, Theme::Light] {
        let a = ok(render_axes_page(&t1, theme), "axes-3l1r");
        let b = ok(render_axes_page(&t2, theme), "axes-3l1r");
        assert!(a == b, "axes-3l1r: T1 and T2 differ");
        baseline(
            &format!("axes-3l1r-{}", theme_name(theme)),
            &a,
            0.005,
            &mut failures,
        );
    }
    assert!(failures.is_empty(), "{failures:#?}");
}

#[test]
fn golden_text_fallback() {
    let t1 = ctx(Tier::T1);
    let mut failures = Vec::new();
    let img = ok(render_text_fallback(&t1, Theme::Dark), "text-fallback");
    baseline("text-fallback", &img, 0.005, &mut failures);
    assert!(failures.is_empty(), "{failures:#?}");
}

/// Not a gate: writes every page's renders to `$DUMP_DIR` to look at (`--ignored`).
#[test]
#[ignore = "a preview, not a gate"]
fn dump_previews() {
    let Ok(dir) = std::env::var("DUMP_DIR") else {
        return;
    };
    let dir = std::path::PathBuf::from(dir);
    let t1 = ctx(Tier::T1);
    for id in PAGES_3D {
        let mut imgs = Vec::new();
        for (pose, name) in [
            (Pose::Flat, "flat"),
            (Pose::FrontOrtho, "front"),
            (Pose::Default, "c2"),
        ] {
            let img = ok(render_3d(&t1, id, Theme::Dark, pose), id);
            let w = img.write_png(&dir.join(format!("{id}-{name}.png")));
            assert!(w.is_ok(), "{w:?}");
            imgs.push(img);
        }
        eprintln!(
            "{id}: front vs flat mean FLIP {}",
            flip_mean(&imgs[0], &imgs[1], &[])
        );
    }
    for id in STYLE_PAGES_3D {
        for theme in [Theme::Dark, Theme::Light] {
            for (look, pose) in [("flat", Pose::Flat), ("front", Pose::FrontOrtho)]
                .into_iter()
                .chain(STYLE_LOOKS_3D)
            {
                let img = ok(render_3d(&t1, id, theme, pose), id);
                let name = format!("{id}-{look}-{}.png", theme_name(theme));
                assert!(img.write_png(&dir.join(name)).is_ok());
            }
        }
    }
    for fill in [false, true] {
        let (img, back, front) = ok(render_fill_occlusion(&t1, fill), "fill occlusion");
        eprintln!("fill occlusion {fill}: back {back:?} front {front:?}");
        assert!(
            img.write_png(&dir.join(format!("fill-occlusion-{fill}.png")))
                .is_ok()
        );
    }
    let a = ok(render_axes_page(&t1, Theme::Dark), "axes");
    assert!(a.write_png(&dir.join("axes-3l1r.png")).is_ok());
    let f = ok(render_text_fallback(&t1, Theme::Dark), "fallback");
    assert!(f.write_png(&dir.join("text-fallback.png")).is_ok());
}
