//! unit:instance-depth (#69 Part 1, plan §3.3, §5; VIZ-086): each instance carries its lane; with
//! `DepthMode::Off` a list draws exactly today's pixels whatever its lanes; with `Test` the lanes
//! are depth-tested world geometry: four thick overlapping lines in lanes 0..3 (red, green, blue,
//! white, drawn in that order) show lane 0 where they overlap at C2, and lane 3 once the camera has
//! orbited to yaw +150°, so the order on screen is depth, not draw order. The light (VL-023)
//! changes luminance only, so the checks read the hue.
mod common;

use std::sync::Arc;

use common::*;
use dash_gpu::Tier;
use dash_marks::line::{Renderer, RendererOptions, Sync};
use dash_marks::{DepthMode, DrawList, MarkItem, View3d};
use dash_scales::Range64;
use dash_scene::camera::{Camera, OrbitCamera, PlotCamera, YRange};
use dash_scene::{PlotRect, Size64};
use dash_tokens::Rgba8;
use dash_wire::{Chunk, ChunkBuilder, ChunkId, SeriesMeta};

const CSS: (f64, f64) = (600.0, 400.0);
const PLOT: [f64; 4] = [0.0, 0.0, 600.0, 400.0];
const SPACING: f32 = 0.01;

fn flat4() -> Arc<Chunk> {
    flat4_n(600)
}

/// Four flat series of `n` points across the window.
fn flat4_n(n: u32) -> Arc<Chunk> {
    let mut b = ChunkBuilder::explicit(ChunkId(0xde97));
    let ts: Vec<f64> = (0..n)
        .map(|c| (f64::from(c) + 0.5) * 600.0 / f64::from(n))
        .collect();
    for s in 0..4u64 {
        let vs = vec![0.5; n as usize];
        let meta = SeriesMeta {
            key_hash: s,
            labels: Vec::new().into(),
        };
        ok(b.push_series(meta, Some(&ts), &vs), "series");
    }
    Arc::new(b.finish())
}

fn plot_cam() -> PlotCamera {
    PlotCamera {
        x: Range64 { lo: 0.0, hi: 600.0 },
        y: YRange::Manual(Range64 { lo: 0.0, hi: 1.0 }),
    }
}

/// The four lanes, thick, at `camera` (None: 2D), `depth` as given.
fn list(camera: Option<Camera>, depth: DepthMode, lanes: bool) -> DrawList {
    list_of(flat4(), camera, depth, lanes)
}

fn list_of(chunk: Arc<Chunk>, camera: Option<Camera>, depth: DepthMode, lanes: bool) -> DrawList {
    let mut l = line_list(
        chunk,
        CSS,
        1.0,
        PLOT,
        (0.0, 600.0),
        Range64 { lo: 0.0, hi: 1.0 },
        false,
    );
    l.palette[0] = Rgba8([255, 0, 0, 255]);
    l.palette[1] = Rgba8([0, 255, 0, 255]);
    l.palette[2] = Rgba8([0, 0, 255, 255]);
    l.palette[3] = WHITE;
    for i in &mut l.items {
        if let MarkItem::Line {
            lanes: ln,
            width_css,
            colour_slots,
            ..
        } = i
        {
            *ln = lanes.then(|| vec![0, 1, 2, 3]);
            *width_css = 24.0;
            *colour_slots = vec![0, 1, 2, 3];
        }
    }
    if let Some(c) = camera {
        let plot = PlotRect {
            x: PLOT[0],
            y: PLOT[1],
            width: PLOT[2],
            height: PLOT[3],
        };
        let css = Size64 { w: CSS.0, h: CSS.1 };
        l.view_proj = reduce(c.view_proj_in(css, &plot));
        let cue = c.depth_cue(css, &plot);
        l.view = View3d {
            lane_spacing: SPACING,
            morph_t: 1.0,
            p: 1.0,
            plot_h: 400.0,
            billboards: true,
            back_lane: 3.0,
            cue: cue.map(|c| c as f32),
            waterfall: c.waterfall() as f32,
            floor: c.floor() as f32,
            ..View3d::default()
        };
    }
    l.depth = depth;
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

fn orbit(yaw: f64) -> Camera {
    let mut o = OrbitCamera::default_pose(plot_cam(), 1.5, f64::from(SPACING) * 3.0);
    o.yaw = yaw.to_radians();
    Camera::Orbit3D(o)
}

/// The colour at the pixel nearest the lanes' common centre (the plot centre).
fn centre(img: &[u8]) -> [u8; 3] {
    let (w, h) = (CSS.0 as usize, CSS.1 as usize);
    let i = ((h / 2) * w + w / 2) * 4;
    [img[i], img[i + 1], img[i + 2]]
}

/// The hue of a lit pixel (VL-023 changes luminance only): red, or a grey (white).
fn hue(px: [u8; 3]) -> &'static str {
    let [r, g, b] = px.map(i32::from);
    if r > 60 && g < 8 && b < 8 {
        "red"
    } else if r > 60 && (r - g).abs() <= 2 && (r - b).abs() <= 2 {
        "white"
    } else {
        "other"
    }
}

#[test]
fn off_is_todays_pipeline() {
    for tier in [Tier::T1, Tier::T2] {
        let plain = draw(tier, &list(None, DepthMode::Off, false));
        let laned = draw(tier, &list(None, DepthMode::Off, true));
        assert!(plain == laned, "{tier:?}: lanes changed a flat draw");
        // Painter's order in 2D: the last series (white) is on top.
        assert_eq!(centre(&plain), [255, 255, 255], "{tier:?}");
    }
}

#[test]
fn depth_decides_what_is_in_front() {
    for tier in [Tier::T1, Tier::T2] {
        let front = draw(tier, &list(Some(orbit(-30.0)), DepthMode::Test, true));
        assert_eq!(
            hue(centre(&front)),
            "red",
            "{tier:?}: lane 0 in front at C2"
        );
        let behind = draw(tier, &list(Some(orbit(150.0)), DepthMode::Test, true));
        assert_eq!(
            hue(centre(&behind)),
            "white",
            "{tier:?}: lane 3 in front at +150°"
        );
    }
}

/// The ink runs down the centre column (top to bottom): each run's rows and brightest channel.
fn column_runs(img: &[u8]) -> Vec<(usize, u8)> {
    let (w, h) = (CSS.0 as usize, CSS.1 as usize);
    let x = w / 2;
    let mut out = Vec::new();
    let mut run: Option<(usize, u8)> = None;
    for y in 0..h {
        let i = (y * w + x) * 4;
        let m = img[i].max(img[i + 1]).max(img[i + 2]);
        if m > 24 {
            let r = run.get_or_insert((0, 0));
            r.0 += 1;
            r.1 = r.1.max(m);
        } else if let Some(r) = run.take() {
            out.push(r);
        }
    }
    out.extend(run);
    out
}

/// The floor pose (owner decision 2026-11-30) over four lanes `spacing` apart.
fn floor_cam(spacing: f32) -> Camera {
    Camera::Orbit3D(OrbitCamera::floor_pose(
        plot_cam(),
        1.5,
        f64::from(spacing) * 3.0,
    ))
}

/// The brightest value of series `s`'s colour (0 red, 1 green, 2 blue, 3 white) in `img`: its
/// dominant channel, over pixels of its hue only (another hue or a grey does not count).
fn brightest(img: &[u8], s: usize) -> u8 {
    img.as_chunks::<4>()
        .0
        .iter()
        .filter_map(|p| {
            let [r, g, b] = [p[0], p[1], p[2]].map(i32::from);
            let (main, o1, o2) = match s {
                0 => (r, g, b),
                1 => (g, r, b),
                2 => (b, r, g),
                _ => {
                    let lo = r.min(g).min(b);
                    return ((r.max(g).max(b) - lo) <= 3).then_some(lo as u8);
                }
            };
            (main > 24 && o1 * 8 <= main && o2 * 8 <= main).then_some(main as u8)
        })
        .max()
        .unwrap_or(0)
}

#[test]
fn every_lane_keeps_its_colour_and_the_front_lane_is_widest() {
    // The floor pose (owner decision 2026-11-30): lanes well apart, lane 1 in front. The back
    // lanes keep their own hue at most slightly lower opacity, never mixed toward the background.
    let spacing = 0.3f32;
    for tier in [Tier::T1, Tier::T2] {
        let mut l = list(Some(floor_cam(spacing)), DepthMode::Test, true);
        l.view.lane_spacing = spacing;
        for i in &mut l.items {
            if let MarkItem::Line {
                width_css, depth, ..
            } = i
            {
                *width_css = 6.0;
                depth.front_lane = 1;
                depth.selected = true;
            }
        }
        let img = draw(tier, &l);
        for s in 0..4 {
            let b = brightest(&img, s);
            let want = if s == 1 { 240 } else { 160 };
            assert!(
                b >= want,
                "{tier:?}: series {s} keeps its colour: brightest {b}"
            );
        }
        let runs = column_runs(&img);
        assert_eq!(
            runs.len(),
            4,
            "{tier:?}: four lanes down the column: {runs:?}"
        );
        // Lane 3 is highest on screen (farthest), lane 0 lowest: lane 1 is runs[2].
        let front = runs[2];
        for (k, r) in runs.iter().enumerate().filter(|(k, _)| *k != 2) {
            assert!(r.0 < front.0, "{tier:?}: lane run {k} thinner: {runs:?}");
        }
    }
}

#[test]
fn a_translucent_back_lane_is_even_along_its_length() {
    // Twelve joins across the plot: with the back lanes' lower opacity the overlapping caps at the
    // joins must not draw twice (no beads).
    let spacing = 0.3f32;
    for tier in [Tier::T1, Tier::T2] {
        let cam = Camera::Orbit3D(OrbitCamera::oblique_pose(
            plot_cam(),
            1.5,
            f64::from(spacing) * 3.0,
        ));
        let mut l = list_of(flat4_n(12), Some(cam), DepthMode::Test, true);
        l.view.lane_spacing = spacing;
        // One hue at every depth (the depth palette has its own test, unit:scene-3d): the
        // brightest blue per column is then lane 0's wherever the lanes end.
        l.view.wf_lane = [l.view.wf_lane[0]; 3];
        for i in &mut l.items {
            if let MarkItem::Line {
                width_css, depth, ..
            } = i
            {
                *width_css = 6.0;
                depth.front_lane = 3;
                depth.selected = true;
            }
        }
        let img = draw(tier, &l);
        // Lane 0 (a back lane, in the waterfall's cool hue at its opacity): the brightest blue
        // per column over the middle columns.
        let (w, h) = (CSS.0 as usize, CSS.1 as usize);
        let cols: Vec<u8> = (w / 5..w * 4 / 5)
            .map(|x| {
                (0..h)
                    .map(|y| {
                        let i = (y * w + x) * 4;
                        let [r, _g, b] = [img[i], img[i + 1], img[i + 2]];
                        if u16::from(b) > u16::from(r) + 40 && b > 60 {
                            b
                        } else {
                            0
                        }
                    })
                    .max()
                    .unwrap_or(0)
            })
            .collect();
        let (lo, hi) = (
            cols.iter().copied().min().unwrap_or(0),
            cols.iter().copied().max().unwrap_or(0),
        );
        assert!(lo > 80, "{tier:?}: the lane is drawn across: {lo}");
        assert!(
            u16::from(hi) <= u16::from(lo) + 6,
            "{tier:?}: even, no beads at the joins: {lo}..{hi} {cols:?}"
        );
    }
}

#[test]
fn the_moved_front_lane_occludes_the_others_and_moves_over_the_animation() {
    // Four thick overlapping lines at C2; series 3 (white) moved to the front: lanes [1, 2, 3, 0].
    for tier in [Tier::T1, Tier::T2] {
        let mut l = list(Some(orbit(-30.0)), DepthMode::Test, true);
        for i in &mut l.items {
            if let MarkItem::Line { lanes, depth, .. } = i {
                *lanes = Some(vec![1, 2, 3, 0]);
                depth.front_move = (0, 3, 1.0);
            }
        }
        assert_eq!(
            hue(centre(&draw(tier, &l))),
            "white",
            "{tier:?}: the front series in front"
        );
        // At the start of the move every series is still where it was: red (series 0) in front.
        for i in &mut l.items {
            if let MarkItem::Line { depth, .. } = i {
                depth.front_move = (0, 3, 0.0);
            }
        }
        assert_eq!(
            hue(centre(&draw(tier, &l))),
            "red",
            "{tier:?}: the old order at k = 0"
        );
    }
}

/// Whether any pixel of `img` is series `s`'s colour (0 red, 1 green, 2 blue, 3 white).
fn shows(img: &[u8], s: usize) -> bool {
    img.as_chunks::<4>().0.iter().any(|p| {
        let [r, g, b] = [p[0], p[1], p[2]].map(i32::from);
        match s {
            0 => r > 60 && g < 8 && b < 8,
            1 => g > 60 && r < 8 && b < 8,
            2 => b > 60 && r < 8 && g < 8,
            _ => r > 60 && (r - g).abs() <= 2 && (r - b).abs() <= 2,
        }
    })
}

#[test]
fn the_morph_fade_follows_the_2d_series_not_the_lane_order() {
    // r4 finding 2: in the morph's first half the series the 2D view does not draw are hidden,
    // whatever lane the front reorder or an axis split gives them.
    for tier in [Tier::T1, Tier::T2] {
        // Series 3 (beyond a cap of 3) moved to the front, lane 0: hidden; the others drawn.
        let mut l = list(Some(orbit(-30.0)), DepthMode::Test, true);
        l.view.p = 0.25;
        for i in &mut l.items {
            if let MarkItem::Line { lanes, depth, .. } = i {
                *lanes = Some(vec![1, 2, 3, 0]);
                depth.front_move = (3, 3, 1.0);
                depth.fade_from = 3;
            }
        }
        let img = draw(tier, &l);
        assert!(
            !shows(&img, 3),
            "{tier:?}: the front series beyond the cap is hidden"
        );
        for s in 0..3 {
            assert!(shows(&img, s), "{tier:?}: series {s} (in 2D) drawn");
        }
        // Two axes: natural lanes 0 (left, in 2D), 1 (left, beyond), 3 (right, in 2D) and 4
        // (right, beyond), the gap at 2.
        let mut l = list(Some(orbit(-30.0)), DepthMode::Test, true);
        l.view.p = 0.25;
        for i in &mut l.items {
            if let MarkItem::Line { lanes, depth, .. } = i {
                *lanes = Some(vec![0, 1, 3, 4]);
                depth.front_move = (0, 0, 1.0);
                depth.fade_from = 1;
                depth.fade_right = (3, 1);
            }
        }
        let img = draw(tier, &l);
        for (s, drawn) in [(0, true), (1, false), (2, true), (3, false)] {
            assert_eq!(shows(&img, s), drawn, "{tier:?}: series {s}");
        }
    }
}

#[test]
fn the_waterfall_draws_lanes_in_their_series_colours_the_front_thicker_and_the_comparison_warm() {
    // The oblique waterfall (owner decision 2026-12-01, #544, superseding the cool depth palette
    // and the white front): every lane in its own series colour, the legend's; the selected lane
    // thicker; the comparison lane (not a legend series) warm. Lane 0 red and lane 1 green
    // (selected, the front) keep their hues; lane 2 (blue) is the comparison; lane 3 white.
    let spacing = 0.3f32;
    let cam = Camera::Orbit3D(OrbitCamera::oblique_pose(
        plot_cam(),
        1.5,
        f64::from(spacing) * 3.0,
    ));
    for tier in [Tier::T1, Tier::T2] {
        let mut l = list(Some(cam), DepthMode::Test, true);
        l.view.lane_spacing = spacing;
        for i in &mut l.items {
            if let MarkItem::Line {
                width_css, depth, ..
            } = i
            {
                *width_css = 4.0;
                depth.front_lane = 1;
                depth.selected = true;
                depth.compare_lane = 2;
            }
        }
        let img = draw(tier, &l);
        let (mut red, mut green, mut cool, mut warm) = (0, 0, 0, 0);
        for p in img.as_chunks::<4>().0 {
            let [r, g, b] = [p[0], p[1], p[2]].map(i32::from);
            if r >= 60 && g < 20 && b < 20 {
                red += 1;
            } else if g >= 120 && r < 40 && b < 40 {
                green += 1;
            } else if b >= 150 && b > r + 40 {
                cool += 1;
            } else if r >= 180 && r > g && g > b && r - b >= 80 {
                warm += 1;
            }
        }
        assert!(
            green > 200,
            "{tier:?}: the front lane in its series green: {green}"
        );
        assert!(red > 200, "{tier:?}: a back lane in its series red: {red}");
        assert!(warm > 200, "{tier:?}: the comparison warm: {warm}");
        assert_eq!(cool, 0, "{tier:?}: no depth palette (no cool lanes)");
        // The front lane is the thickest run down the centre column (lane 1: runs[2]).
        let runs = column_runs(&img);
        assert_eq!(runs.len(), 4, "{tier:?}: {runs:?}");
        for (k, r) in runs.iter().enumerate().filter(|(k, _)| *k != 2) {
            assert!(r.0 < runs[2].0, "{tier:?}: run {k} thinner: {runs:?}");
        }
    }
}

/// #888 (T27-003): the fill ribbon of a segment that crosses the area's floor has a lobe on each side
/// of it, and nothing else.
#[test]
fn a_ribbon_through_its_floor_has_two_lobes() {
    let mut b = ChunkBuilder::explicit(ChunkId(0xf100));
    for s in 0..4u64 {
        let meta = SeriesMeta {
            key_hash: s,
            labels: Vec::new().into(),
        };
        ok(
            b.push_series(meta, Some(&[0.5, 599.5]), &[0.9, 0.1]),
            "series",
        );
    }
    let mut front = OrbitCamera::default_pose(plot_cam(), 1.5, f64::from(SPACING) * 3.0);
    (front.yaw, front.pitch) = (0.0, 0.0);
    let camera = Some(Camera::Orbit3D(front));
    let mut l = list_of(Arc::new(b.finish()), camera, DepthMode::Test, true);
    for i in &mut l.items {
        if let MarkItem::Line {
            area, width_css, ..
        } = i
        {
            *area = Some(dash_marks::Area {
                alpha_top: 1.0,
                floor_css: 200.0,
            });
            *width_css = 0.5;
        }
    }
    for tier in [Tier::T1, Tier::T2] {
        let img = draw(tier, &l);
        let lit = |x: usize, y: usize| img[(y * CSS.0 as usize + x) * 4] > 20;
        for (x, y, want) in [
            (180, 170, true),
            (180, 240, false),
            (420, 230, true),
            (420, 160, false),
            (340, 185, false),
            (260, 215, false),
        ] {
            assert_eq!(lit(x, y), want, "{tier:?} at {x}, {y}");
        }
    }
}
