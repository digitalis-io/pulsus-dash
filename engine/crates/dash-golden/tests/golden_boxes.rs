//! golden:boxes (ADR-0100, VIZ-086) on the pinned lavapipe: the made-up map of calls and landscape
//! of `engine/fixtures/boxes.json` in the plan, half way up, standing and orbited, dark and light,
//! against `boxes-<scene>-<pose>-<theme>.png`; the two tiers agree. What a picture alone would not
//! show: the plan is the caller's picture to the pixel, what is picked is what is seen, ribbons go
//! behind boxes and floors don't hide, and a turn, an orbit or a hover uploads nothing.
//!
//! `GOLDEN_UPDATE=1` writes the baselines instead.
mod common;

use common::*;
use dash_golden::boxes::{BOX_CSS, BOX_SCENES, BoxPage, BoxPose, render_boxes, render_boxes_with};
use dash_golden::{Image, flip_mean, goldens_dir, pinned_driver};
use dash_gpu::Tier;
use dash_marks::boxes::{BoxDraw, BoxPipelines, BoxRenderer, NO_ID};
use dash_scene::boxes::{BoxArrays, BoxSpec, BoxView};
use dash_scene::{Size64, Theme};
use glam::DVec2;

const FORMAT: wgpu::TextureFormat = wgpu::TextureFormat::Rgba8Unorm;

fn px(i: &Image, x: u32, y: u32) -> [u8; 3] {
    let k = ((y * i.w + x) * 4) as usize;
    [i.rgba[k], i.rgba[k + 1], i.rgba[k + 2]]
}

fn near(a: [u8; 3], b: [u8; 3], by: u8) -> bool {
    a.iter().zip(b).all(|(x, y)| x.abs_diff(y) <= by)
}

/// A scene of `boxes` (x, z, w, d, y, h; its colour) and straight ribbons (from, to, colour, px).
type Straight = ([f32; 3], [f32; 3], [u8; 4], f32);

fn page(json: &str, boxes: &[([f32; 6], [u8; 4])], ribbons: &[Straight], css: Size64) -> BoxPage {
    let plan: Vec<f32> = boxes.iter().flat_map(|b| b.0).collect();
    let colour: Vec<u32> = boxes.iter().map(|b| u32::from_le_bytes(b.1)).collect();
    let id: Vec<u32> = (0..boxes.len() as u32).collect();
    let ribbon: Vec<f32> = ribbons
        .iter()
        .flat_map(|(a, b, _, _)| {
            [0.0, 1.0 / 3.0, 2.0 / 3.0, 1.0f32]
                .into_iter()
                .flat_map(move |k| (0..3).map(move |c| a[c] + (b[c] - a[c]) * k))
        })
        .collect();
    let m = ribbons.len();
    let data = ok(
        BoxArrays {
            plan: &plan,
            colour: &colour,
            id: &id,
            bright: &vec![1; boxes.len()],
            ribbon: &ribbon,
            ribbon_of: &vec![NO_ID; 2 * m],
            ribbon_px: &ribbons.iter().map(|r| r.3).collect::<Vec<_>>(),
            ribbon_colour: &ribbons
                .iter()
                .map(|r| u32::from_le_bytes(r.2))
                .collect::<Vec<_>>(),
            ribbon_speed: &vec![0.0; m],
            ..Default::default()
        }
        .read(7),
        "data",
    );
    let spec = ok(BoxSpec::from_json(json), "spec");
    match BoxPage::new(spec, data, Theme::Dark, css) {
        Some(p) => p,
        None => panic!("no size"),
    }
}

#[test]
fn golden_boxes_pages() {
    let (t1, t2) = (ctx(Tier::T1), ctx(Tier::T2));
    let pinned = pinned_driver(&t1);
    assert!(pinned.is_ok(), "{pinned:?}");
    let update = std::env::var("GOLDEN_UPDATE").is_ok_and(|v| v == "1");
    let mut failures = Vec::new();
    for id in BOX_SCENES {
        for (theme, word) in [(Theme::Dark, "dark"), (Theme::Light, "light")] {
            let page = ok(BoxPage::load(id, theme, BOX_CSS), id);
            for pose in BoxPose::ALL {
                let name = format!("boxes-{id}-{}-{word}", pose.name());
                let draw = page.draw(&pose.view(&page.spec), 1.0, 0.0, None);
                let one = render_boxes(&t1, &page.data, &draw);
                let two = render_boxes(&t2, &page.data, &draw);
                let apart = flip_mean(&one, &two, &[]);
                if apart.is_nan() || apart > 0.001 {
                    failures.push(format!("{name}: the tiers differ by {apart}"));
                }
                let path = goldens_dir().join(format!("{name}.png"));
                if update {
                    ok(one.write_png(&path), &name);
                    continue;
                }
                match Image::read_png(&path) {
                    Ok(golden) => {
                        let mean = flip_mean(&golden, &one, &[]);
                        if mean.is_nan() || mean > 0.002 {
                            failures.push(format!("{name}: mean FLIP {mean}"));
                        }
                    }
                    Err(e) => failures.push(format!("{name}: no baseline ({e})")),
                }
            }
        }
    }
    assert!(failures.is_empty(), "{failures:#?}");
}

/// The plan's boxes are where the caller's 2D picture has them: each edge within a pixel, at a
/// canvas of another shape than the span, with nothing of the third dimension left.
#[test]
fn golden_boxes_plan_is_the_flat_picture() {
    let t = ctx(Tier::T1);
    for css in [Size64 { w: 800.0, h: 300.0 }, Size64 { w: 311.0, h: 507.0 }] {
        let boxes = [
            ([1.0, 1.0, 3.0, 2.0, 0.0, 4.0], [250, 10, 10, 255]),
            ([5.0, 2.5, 1.5, 4.0, 7.0, 0.5], [10, 250, 10, 255]),
            ([7.2, 0.3, 2.1, 0.4, 0.0, 9.0], [10, 10, 250, 255]),
        ];
        let p = page(r#"{"span":[0,0,10,8]}"#, &boxes, &[], css);
        let img = render_boxes(
            &t,
            &p.data,
            &p.draw(&BoxView::home(&p.spec, 0.0), 2.0, 0.0, None),
        );
        let (kx, kz) = (f64::from(img.w) / 10.0, f64::from(img.h) / 8.0);
        for (b, c) in boxes {
            let c = [c[0], c[1], c[2]];
            let is = |x: f64, y: f64| near(px(&img, x as u32, y as u32), c, 2);
            let [x0, z0] = [f64::from(b[0]) * kx, f64::from(b[1]) * kz];
            let [x1, z1] = [f64::from(b[0] + b[2]) * kx, f64::from(b[1] + b[3]) * kz];
            let (mx, mz) = ((x0 + x1) / 2.0, (z0 + z1) / 2.0);
            // 2 device px are one CSS px.
            assert!(is(x0 + 2.0, mz) && is(x1 - 2.0, mz) && is(mx, z0 + 2.0) && is(mx, z1 - 2.0));
            assert!(
                !is(x0 - 2.0, mz) && !is(x1 + 2.0, mz),
                "{css:?} {b:?}: too wide"
            );
            assert!(
                !is(mx, z0 - 2.0) && !is(mx, z1 + 2.0),
                "{css:?} {b:?}: too high"
            );
        }
    }
}

/// What is picked is what is seen: each box in a colour of its own, light and fade off, a grid of
/// points over every pose.
#[test]
fn golden_boxes_pick_is_the_picture() {
    let t = ctx(Tier::T1);
    for id in BOX_SCENES {
        let mut p = ok(BoxPage::load(id, Theme::Dark, BOX_CSS), id);
        p.data.ribbons.clear();
        p.data.rev = 9;
        p.data.bright.fill(true);
        for (i, c) in p.data.colour.iter_mut().enumerate() {
            let i = i as u32 + 1;
            // Far apart in hue: only the hue survives the light of a side.
            *c = [
                (i % 7 * 36) as u8,
                (i / 7 % 7 * 36) as u8,
                (i / 49 % 7 * 36) as u8,
                255,
            ];
        }
        p.floors.clear();
        p.spec.corner = 0.0;
        let mut wrong = Vec::new();
        let mut seen = 0;
        let mut views: Vec<_> = BoxPose::ALL
            .iter()
            .map(|pose| (pose.name(), pose.view(&p.spec)))
            .collect();
        // As low and as far down as a hand gets: boxes from below.
        views.push((
            "below",
            BoxView {
                pitch: 0.12,
                distance: 0.6,
                target: [0.0, -0.25, 0.0],
                ..BoxView::home(&p.spec, 1.0)
            },
        ));
        for (name, view) in views {
            let cam = p.camera(&view);
            let img = render_boxes(&t, &p.data, &p.draw(&view, 1.0, 0.0, None));
            for y in (3..img.h - 3).step_by(11) {
                for x in (3..img.w - 3).step_by(7) {
                    let here = px(&img, x, y);
                    // Only the inside of a face: at an edge a pixel is a mixture.
                    let flat = (-2i32..=2).all(|k| {
                        let (a, b) = (x.saturating_add_signed(k), y.saturating_add_signed(k));
                        px(&img, a, y) == here && px(&img, x, b) == here
                    });
                    if !flat {
                        continue;
                    }
                    let at = DVec2::new(f64::from(x) + 0.5, f64::from(y) + 0.5);
                    let ground = near(here, [p.draw(&view, 1.0, 0.0, None).ground.0[0]; 3], 12);
                    let hit = cam.hit(&p.data, at);
                    // On the way up two boxes may cross with their tops in one plane.
                    if let Some((i, d)) = hit {
                        let mut rest = p.data.clone();
                        rest.id[i] = NO_ID;
                        if cam
                            .hit(&rest, at)
                            .is_some_and(|(_, e)| (e - d).abs() < 1e-6 * d)
                        {
                            continue;
                        }
                    }
                    let want = hit.map(|(i, _)| p.data.colour[i]);
                    let ok = match want {
                        // One factor of light for all three channels.
                        Some(c) => (56..=101).any(|l| {
                            near(
                                here,
                                [c[0], c[1], c[2]].map(|v| (u32::from(v) * l / 100) as u8),
                                3,
                            )
                        }),
                        None => ground,
                    };
                    seen += usize::from(want.is_some());
                    if !ok {
                        wrong.push(format!("{name} ({x}, {y}): {here:?}, picked {want:?}"));
                    }
                }
            }
        }
        assert!(seen > 1500, "{id}: only {seen} points on boxes");
        assert!(
            wrong.is_empty(),
            "{id}: {} of {seen}: {:#?}",
            wrong.len(),
            &wrong[..wrong.len().min(9)]
        );
    }
}

const RED: [u8; 4] = [255, 0, 0, 255];
const GREY: [u8; 4] = [120, 120, 120, 255];

fn reds(i: &Image) -> usize {
    i.rgba
        .as_chunks::<4>()
        .0
        .iter()
        .filter(|p| p[0] > 150 && p[1] < 90 && p[2] < 90)
        .count()
}

/// A box nearer than a ribbon hides it; a ribbon that lies on a box is whole and doesn't flicker;
/// in the plan it is over or under the boxes as the caller has it.
#[test]
fn golden_boxes_ribbons_and_boxes_hide_each_other() {
    let t = ctx(Tier::T1);
    let css = Size64 { w: 600.0, h: 400.0 };
    let span = r#""span":[0,0,10,10],"home":[0,0.3]"#;
    let wall = [([1.0, 6.0, 8.0, 1.0, 0.0, 6.0], GREY)];
    let shot = |json: &str, boxes: &[_], r: &[Straight], t_: f64| {
        let p = page(json, boxes, r, css);
        reds(&render_boxes(
            &t,
            &p.data,
            &p.draw(&BoxView::home(&p.spec, t_), 1.0, 0.0, None),
        ))
    };
    let json = format!("{{{span}}}");
    let behind: Straight = ([2.0, 1.0, 3.0], [8.0, 1.0, 3.0], RED, 6.0);
    let front: Straight = ([2.0, 1.0, 9.0], [8.0, 1.0, 9.0], RED, 6.0);
    assert_eq!(
        shot(&json, &wall, &[behind], 1.0),
        0,
        "seen through the wall"
    );
    let seen = shot(&json, &wall, &[front], 1.0);
    assert!(seen > 500, "{seen}");
    // On the top, along it: as long and thick as without the box.
    let slab = [([1.0, 1.0, 8.0, 8.0, 0.0, 1.0], GREY)];
    let on: Straight = ([1.5, 1.0, 5.0], [8.5, 1.0, 5.0], RED, 6.0);
    let far_box = [([1.0, 1.0, 8.0, 8.0, 0.0, 0.9], GREY)];
    let whole = shot(&json, &far_box, &[on], 1.0) as f64;
    let lying = shot(&json, &slab, &[on], 1.0) as f64;
    assert!(
        whole > 500.0 && (lying / whole - 1.0).abs() < 0.05,
        "{lying} of {whole}"
    );
    // In the plan.
    assert!(shot(&json, &slab, &[on], 0.0) > 500);
    assert_eq!(
        shot(&format!(r#"{{{span},"under":true}}"#), &slab, &[on], 0.0),
        0
    );
}

/// In the plan a ribbon with dashes is the caller's line, whole; they come with the turn.
#[test]
fn golden_boxes_dashes_come_with_the_turn() {
    let t = ctx(Tier::T1);
    let css = Size64 { w: 600.0, h: 400.0 };
    let r: Straight = ([0.5, 0.0, 5.0], [9.5, 0.0, 5.0], RED, 6.0);
    let far = [([0.0, 0.0, 10.0, 0.1, 0.0, 0.1], GREY)];
    let mut p = page(r#"{"span":[0,0,10,10],"moving":true}"#, &far, &[r], css);
    let reds_at = |p: &BoxPage, t_: f64| {
        let d = p.draw(&BoxView::home(&p.spec, t_), 1.0, 0.3, None);
        reds(&render_boxes(&t, &p.data, &d))
    };
    let whole = reds_at(&p, 0.0);
    p.data.ribbons[0].speed = 1.0;
    p.data.rev += 1;
    assert!(whole > 2000, "{whole}");
    assert_eq!(reds_at(&p, 0.0), whole);
    let standing = reds_at(&p, 1.0);
    assert!(standing < whole / 2, "{standing} of {whole}");
}

/// A ribbon is as wide on screen near and far, and without a gap.
#[test]
fn golden_boxes_ribbon_keeps_its_width() {
    let t = ctx(Tier::T1);
    let css = Size64 { w: 600.0, h: 400.0 };
    let r: Straight = ([5.0, 0.0, 10.0], [5.0, 0.0, 0.0], RED, 8.0);
    let far = [([0.0, 0.0, 10.0, 10.0, -1.0, 0.1], [20, 20, 20, 255])];
    let p = page(r#"{"span":[0,0,10,10],"home":[0,0.3]}"#, &far, &[r], css);
    let view = BoxView::home(&p.spec, 1.0);
    let cam = p.camera(&view);
    let img = render_boxes(&t, &p.data, &p.draw(&view, 1.0, 0.0, None));
    let y = |z: f64| {
        cam.on_screen(cam.at([5.0, 0.0, z], [5.0, 0.0, z]))
            .map_or(0.0, |p| p.y)
    };
    let (top, bottom) = (y(0.7) as u32, y(9.7) as u32);
    assert!(bottom > top + 40, "{top} {bottom}");
    for row in top..bottom {
        // What the row has beside the ribbon is no part of it.
        let base = px(&img, 250, row)[0];
        let n: f64 = (280..321)
            .map(|x| f64::from(px(&img, x, row)[0].saturating_sub(base)) / f64::from(255 - base))
            .sum();
        assert!((7.0..=9.0).contains(&n), "row {row}: {n} px wide");
    }
}

/// Floors are see-through: a box under one is seen, paler.
#[test]
fn golden_boxes_floors_are_see_through() {
    let t = ctx(Tier::T1);
    let css = Size64 { w: 600.0, h: 400.0 };
    let boxes = [
        ([0.0, 0.0, 1.0, 1.0, 4.0, 0.5], GREY),
        ([4.0, 4.0, 3.0, 3.0, 0.0, 0.5], RED),
        ([9.0, 9.0, 1.0, 1.0, 4.0, 0.5], GREY),
    ];
    let shot = |floors: &str| {
        let p = page(
            &format!(r#"{{"span":[0,0,10,10],"home":[0,0.9]{floors}}}"#),
            &boxes,
            &[],
            css,
        );
        let view = BoxView::home(&p.spec, 1.0);
        let cam = p.camera(&view);
        let at = cam
            .on_screen(cam.at([5.5, 0.5, 5.5], [5.5, 0.5, 5.5]))
            .unwrap_or_default();
        px(
            &render_boxes(&t, &p.data, &p.draw(&view, 1.0, 0.0, None)),
            at.x as u32,
            at.y as u32,
        )
    };
    let (bare, under) = (shot(""), shot(r#","floors":[{"y":4}]"#));
    assert!(near(bare, [255, 0, 0], 3), "{bare:?}");
    assert!((100..230).contains(&under[0]), "{under:?}");
}

/// Geometry crosses once: turning, orbiting, running dashes and a hover upload none; a focus only
/// who steps back.
#[test]
fn golden_boxes_no_upload() {
    let t = ctx(Tier::T1);
    let p = ok(BoxPage::load("map", Theme::Dark, BOX_CSS), "map");
    let pipes = BoxPipelines::new(&t, FORMAT);
    let mut r = BoxRenderer::new(&t, &pipes);
    let mut go = |d: &BoxDraw| {
        let _ = render_boxes_with(&t, &mut r, &p.data, d);
        r.uploaded()
    };
    let first = go(&p.draw(&BoxView::home(&p.spec, 1.0), 1.0, 0.0, None));
    assert!(first > 3000, "{first}");
    for pose in BoxPose::ALL {
        assert_eq!(
            go(&p.draw(&pose.view(&p.spec), 1.0, 2.0, Some(3))),
            first,
            "{pose:?}"
        );
    }
    let mut focused = p.draw(&BoxView::home(&p.spec, 1.0), 1.0, 0.0, None);
    focused.focus = Some(vec![0, 3]);
    let n = (p.data.id.len() + p.data.ribbons.len()) as u64;
    assert_eq!(go(&focused), first + 4 * n);
}

/// The outlined box and the ones that step back are seen as such; one that names nothing stays.
#[test]
fn golden_boxes_focus_and_outline() {
    let t = ctx(Tier::T1);
    let css = Size64 { w: 600.0, h: 400.0 };
    let boxes = [
        ([1.0, 1.0, 3.0, 8.0, 0.0, 1.0], RED),
        ([6.0, 1.0, 3.0, 8.0, 0.0, 1.0], RED),
    ];
    let p = page(r#"{"span":[0,0,10,10],"focus":[1]}"#, &boxes, &[], css);
    let img = render_boxes(
        &t,
        &p.data,
        &p.draw(&BoxView::home(&p.spec, 0.0), 1.0, 0.0, Some(1)),
    );
    let (back, kept, line) = (px(&img, 150, 200), px(&img, 450, 200), px(&img, 361, 200));
    assert!((80..160).contains(&back[0]), "{back:?}");
    assert!(kept[0] > 240, "{kept:?}");
    assert!(line[1] > 150, "no outline: {line:?}");
}
