//! unit:scene-3d (owner decision 2026-11-30; T27 §4.3): the 3D view stands in a scene. Its
//! backdrop is a vertical navy gradient with a vignette, absent at strength 0 (the 2D picture);
//! each lane has a soft halo in its own hue, the selected lane's stronger, none when the halo is
//! off (forced colours). Owner decision 2026-12-01 (#544): every lane is drawn in its own series
//! colour, the legend's, in both looks; depth changes only the alpha (and the glow), never the hue,
//! and the perspective lanes are no longer lifted toward the scene's lift colour.
mod common;

use std::sync::Arc;

use common::*;
use dash_gpu::Tier;
use dash_marks::desc::{GlowBlend, Scene3d};
use dash_marks::line::{Renderer, RendererOptions, Sync};
use dash_marks::{DepthMode, DrawList, MarkItem, View3d};
use dash_scales::Range64;
use dash_scene::camera::{Camera, OrbitCamera, PlotCamera, YRange};
use dash_scene::{PlotRect, Size64};
use dash_tokens::{ColourRole, Rgba8, Theme, colour};
use dash_wire::{Chunk, ChunkBuilder, ChunkId, SeriesMeta};

const CSS: (f64, f64) = (600.0, 400.0);
const PLOT: [f64; 4] = [0.0, 0.0, 600.0, 400.0];

/// `values.len()` flat series across the window, one per value.
fn flat(values: &[f64]) -> Arc<Chunk> {
    let mut b = ChunkBuilder::explicit(ChunkId(0x5ce4e));
    let n = 600u32;
    let ts: Vec<f64> = (0..n).map(|c| f64::from(c) + 0.5).collect();
    for (s, v) in values.iter().enumerate() {
        let meta = SeriesMeta {
            key_hash: s as u64,
            labels: Vec::new().into(),
        };
        ok(
            b.push_series(meta, Some(&ts), &vec![*v; n as usize]),
            "series",
        );
    }
    Arc::new(b.finish())
}

fn plot_cam() -> PlotCamera {
    PlotCamera {
        x: Range64 { lo: 0.0, hi: 600.0 },
        y: YRange::Manual(Range64 { lo: 0.0, hi: 1.0 }),
    }
}

/// The waterfall pose over `lanes` lanes `spacing` apart.
fn oblique(lanes: u32, spacing: f32) -> Camera {
    Camera::Orbit3D(OrbitCamera::oblique_pose(
        plot_cam(),
        1.5,
        f64::from(spacing) * f64::from(lanes - 1),
    ))
}

/// The perspective pose over `lanes` lanes `spacing` apart.
fn floor(lanes: u32, spacing: f32) -> Camera {
    Camera::Orbit3D(OrbitCamera::floor_pose(
        plot_cam(),
        1.5,
        f64::from(spacing) * f64::from(lanes - 1),
    ))
}

/// One lane per series of `chunk` at `camera`, `width_css` wide, lane 0 selected, in `theme`'s
/// series colours over `surface-1`, with the scene at `strength`.
fn list(chunk: Arc<Chunk>, camera: Camera, spacing: f32, theme: Theme, strength: f32) -> DrawList {
    let n = chunk.series.len() as u32;
    let mut l = line_list(
        chunk,
        CSS,
        1.0,
        PLOT,
        (0.0, 600.0),
        Range64 { lo: 0.0, hi: 1.0 },
        false,
    );
    l.clear = colour(theme, ColourRole::Surface1);
    l.palette[..8].copy_from_slice(&dash_tokens::series_palette(theme));
    for i in &mut l.items {
        if let MarkItem::Line {
            lanes,
            width_css,
            colour_slots,
            depth,
            ..
        } = i
        {
            *lanes = Some((0..n as u16).collect());
            *width_css = 2.0;
            *colour_slots = (0..n as u8).collect();
            depth.front_lane = 0;
            depth.selected = true;
        }
    }
    let plot = PlotRect {
        x: PLOT[0],
        y: PLOT[1],
        width: PLOT[2],
        height: PLOT[3],
    };
    let css = Size64 { w: CSS.0, h: CSS.1 };
    l.view_proj = reduce(camera.view_proj_in(css, &plot));
    let cue = camera.depth_cue(css, &plot);
    l.view = View3d {
        lane_spacing: spacing,
        morph_t: 1.0,
        p: 1.0,
        plot_h: 400.0,
        plot_x: PLOT[0] as f32,
        billboards: true,
        back_lane: (n - 1) as f32,
        cue: cue.map(|c| c as f32),
        waterfall: camera.waterfall() as f32,
        floor: camera.floor() as f32,
        wf_lane: dash_marks::desc::waterfall_lanes(theme),
        wf_compare: colour(theme, ColourRole::WaterfallCompare),
        wf_front: colour(theme, ColourRole::WaterfallSelected),
        scene: Scene3d {
            strength,
            ..Scene3d::of(theme, true)
        },
        hover: None,
    };
    l.depth = DepthMode::Test;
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

fn px(img: &[u8], x: usize, y: usize) -> [i32; 3] {
    let i = (y * CSS.0 as usize + x) * 4;
    [img[i], img[i + 1], img[i + 2]].map(i32::from)
}

fn sum(p: [i32; 3]) -> i32 {
    p[0] + p[1] + p[2]
}

/// The rows of the lane cores down column `x`, top to bottom: the centre row of each run of
/// pixels differing from `bg` (the same render without lines) by more than 60.
fn cores(img: &[u8], bg: &[u8], x: usize) -> Vec<usize> {
    let mut out = Vec::new();
    let mut run: Option<(usize, usize)> = None;
    for y in 0..CSS.1 as usize {
        let d = px(img, x, y)
            .iter()
            .zip(px(bg, x, y))
            .map(|(a, b)| (a - b).abs())
            .sum::<i32>();
        if d > 60 {
            let r = run.get_or_insert((y, y));
            r.1 = y;
        } else if let Some((a, b)) = run.take() {
            out.push((a + b) / 2);
        }
    }
    out.extend(run.map(|(a, b)| (a + b) / 2));
    out
}

#[test]
fn the_backdrop_is_a_navy_gradient_with_a_vignette_and_absent_at_strength_0() {
    // The lanes sit low and close (two lanes, value 0.2): the top and the corners are backdrop.
    let cam = oblique(2, 0.01);
    for tier in [Tier::T1, Tier::T2] {
        let surface = colour(Theme::Dark, ColourRole::Surface1).0;
        let none = draw(tier, &list(flat(&[0.2, 0.2]), cam, 0.01, Theme::Dark, 0.0));
        let clear = [surface[0], surface[1], surface[2]].map(i32::from);
        assert_eq!(
            px(&none, 300, 4),
            clear,
            "{tier:?}: strength 0 is the clear"
        );
        assert_eq!(px(&none, 2, 2), clear, "{tier:?}: strength 0 is the clear");
        let img = draw(tier, &list(flat(&[0.2, 0.2]), cam, 0.01, Theme::Dark, 1.0));
        let (top, low, corner) = (px(&img, 300, 4), px(&img, 300, 395), px(&img, 2, 2));
        assert!(top[2] > top[0] + 15, "{tier:?}: a navy top: {top:?}");
        assert!(top != clear, "{tier:?}: the backdrop drawn: {top:?}");
        assert!(
            sum(low) > sum(top) + 15,
            "{tier:?}: lighter at the floor: {top:?} {low:?}"
        );
        assert!(
            sum(corner) + 6 < sum(top),
            "{tier:?}: a vignette: {corner:?} {top:?}"
        );
        let light = draw(tier, &list(flat(&[0.2, 0.2]), cam, 0.01, Theme::Light, 1.0));
        let lt = px(&light, 300, 4);
        assert!(
            lt[2] > lt[0] + 6 && lt[0] > 200,
            "{tier:?}: a pale cool wash: {lt:?}"
        );
    }
}

#[test]
fn each_lane_glows_in_its_hue_the_selected_lane_more_and_none_when_off() {
    // Two lanes well apart: lane 0 (selected) at 0.25, lane 1 at 0.75. The halo is read 4 px
    // above each core (the veil lies below a line), against the same render with no halo.
    let cam = oblique(2, 0.01);
    for tier in [Tier::T1, Tier::T2] {
        let chunk = flat(&[0.25, 0.75]);
        let on = list(chunk.clone(), cam, 0.01, Theme::Dark, 1.0);
        let mut off = on.clone();
        off.view.scene.glow = None;
        let mut bare = on.clone();
        bare.items.clear();
        let (on_img, off_img, bg) = (draw(tier, &on), draw(tier, &off), draw(tier, &bare));
        let x = 150;
        let rows = cores(&off_img, &bg, x);
        assert_eq!(rows.len(), 2, "{tier:?}: two cores: {rows:?}");
        // Top to bottom: the back lane (0.75), then the selected one (0.25).
        let halo = |y: usize| sum(px(&on_img, x, y - 4)) - sum(px(&off_img, x, y - 4));
        let (back, selected) = (halo(rows[0]), halo(rows[1]));
        assert!(back >= 4, "{tier:?}: the back lane glows: {back}");
        assert!(
            selected > back + 8,
            "{tier:?}: the selected glows more: {selected} {back}"
        );
        // Off: no halo, the backdrop alone 4 px above each core.
        for &y in &rows {
            let d = sum(px(&off_img, x, y - 4)) - sum(px(&bg, x, y - 4));
            assert!(d.abs() <= 3, "{tier:?}: no halo when off: {d}");
        }
        // The halo keeps the lane's hue (no depth palette since #544): what it adds over the rows
        // above each lane's core points the way of the lane's series colour.
        for (y, k) in [(rows[0], 1usize), (rows[1], 0)] {
            let mut added = [0i32; 3];
            for r in y - 8..=y - 3 {
                let (a, b) = (px(&on_img, x, r), px(&off_img, x, r));
                for i in 0..3 {
                    added[i] += a[i] - b[i];
                }
            }
            let c = series(Theme::Dark, k);
            let cos = hue_cos(added, [0; 3], c);
            assert!(
                cos > 0.9,
                "{tier:?}: lane {k}'s halo in its hue: {added:?} {c:?}"
            );
        }
    }
}

/// The RGB of series colour slot `k` in `theme`.
fn series(theme: Theme, k: usize) -> [i32; 3] {
    let c = dash_tokens::series_palette(theme)[k].0;
    [c[0], c[1], c[2]].map(i32::from)
}

/// The cosine between what a lane adds to the backdrop (`p − bg`) and its series colour against
/// the backdrop (`c − bg`): 1 for the series hue at any alpha.
fn hue_cos(p: [i32; 3], bg: [i32; 3], c: [i32; 3]) -> f64 {
    let d = [0, 1, 2].map(|i| f64::from(p[i] - bg[i]));
    let e = [0, 1, 2].map(|i| f64::from(c[i] - bg[i]));
    let dot: f64 = (0..3).map(|i| d[i] * e[i]).sum();
    let n = |v: [f64; 3]| v.iter().map(|x| x * x).sum::<f64>().sqrt();
    dot / (n(d) * n(e)).max(1e-9)
}

/// How much of its series colour a lane shows at its core over the backdrop (its alpha, roughly).
fn coverage(p: [i32; 3], bg: [i32; 3], c: [i32; 3]) -> f64 {
    let d: i32 = (0..3).map(|i| (p[i] - bg[i]).abs()).sum();
    let e: i32 = (0..3).map(|i| (c[i] - bg[i]).abs()).sum();
    f64::from(d) / f64::from(e.max(1))
}

#[test]
fn the_waterfall_lanes_keep_their_series_colours_at_every_depth() {
    // Six lanes, each in its own series colour (slots 0–5), lane 0 selected at the front: every
    // lane's core is in its series hue (no depth palette), the back lanes at the waterfall's lane
    // opacity, none more opaque than the selected front lane.
    let spacing = 0.3f32;
    let cam = oblique(6, spacing);
    for tier in [Tier::T1, Tier::T2] {
        let chunk = flat(&[0.1, 0.1, 0.1, 0.1, 0.1, 0.1]);
        let mut l = list(chunk, cam, spacing, Theme::Dark, 1.0);
        l.view.scene.glow = None;
        let img = draw(tier, &l);
        let mut bare = l.clone();
        bare.items.clear();
        let bg = draw(tier, &bare);
        let x = 300;
        let rows = cores(&img, &bg, x);
        assert_eq!(rows.len(), 6, "{tier:?}: six cores: {rows:?}");
        // Top to bottom: lane 5 (deepest) … lane 0 (selected).
        let mut seen = Vec::new();
        for (k, y) in rows.iter().rev().enumerate() {
            let (p, b, c) = (px(&img, x, *y), px(&bg, x, *y), series(Theme::Dark, k));
            let cos = hue_cos(p, b, c);
            assert!(
                cos > 0.9,
                "{tier:?}: lane {k} in its series hue: {cos} {p:?} {c:?}"
            );
            seen.push(coverage(p, b, c));
        }
        let front = seen[0];
        for (k, a) in seen.iter().enumerate().skip(1) {
            assert!(
                *a <= front + 0.05,
                "{tier:?}: lane {k} no more opaque than the front: {seen:?}"
            );
        }
    }
}

#[test]
fn the_perspective_lanes_keep_their_series_colours_and_fade_with_depth() {
    // Two wide lanes: each in its series hue, unchanged by the scene's lift colour (no lift since
    // #544), and the back lane fainter than the front one (depth changes only the alpha).
    let spacing = 0.3f32;
    let cam = floor(2, spacing);
    for tier in [Tier::T1, Tier::T2] {
        let chunk = flat(&[0.3, 0.6]);
        let mut lifted = list(chunk, cam, spacing, Theme::Dark, 1.0);
        lifted.view.scene.glow = None;
        for i in &mut lifted.items {
            if let MarkItem::Line { width_css, .. } = i {
                *width_css = 6.0;
            }
        }
        let mut plain = lifted.clone();
        plain.view.scene.lift = Rgba8([255, 255, 255, 0]);
        let mut bare = lifted.clone();
        bare.items.clear();
        let (a, b, bg) = (draw(tier, &lifted), draw(tier, &plain), draw(tier, &bare));
        assert_eq!(a, b, "{tier:?}: the lift colour changes nothing");
        let x = 300;
        let rows = cores(&b, &bg, x);
        assert_eq!(rows.len(), 2, "{tier:?}: cores: {rows:?}");
        // Top to bottom: lane 1 (back, 0.6), lane 0 (front, selected, 0.3).
        let mut seen = Vec::new();
        for (k, y) in rows.iter().rev().enumerate() {
            let (p, q, c) = (px(&a, x, *y), px(&bg, x, *y), series(Theme::Dark, k));
            let cos = hue_cos(p, q, c);
            assert!(
                cos > 0.9,
                "{tier:?}: lane {k} in its series hue: {cos} {p:?} {c:?}"
            );
            seen.push(coverage(p, q, c));
        }
        assert!(
            seen[1] < seen[0],
            "{tier:?}: the back lane fainter: {seen:?}"
        );
    }
}

#[test]
fn the_glow_blend_is_additive_on_dark_and_over_on_light() {
    assert_eq!(Scene3d::of(Theme::Dark, true).glow, Some(GlowBlend::Add));
    assert_eq!(Scene3d::of(Theme::Light, true).glow, Some(GlowBlend::Over));
    assert_eq!(Scene3d::of(Theme::Dark, false).glow, None);
}

/// The ink of the lane whose core is at row `y` down column `x`: the summed difference from `bg`
/// over the 12 rows around it.
fn ink(img: &[u8], bg: &[u8], x: usize, y: usize) -> i32 {
    (y.saturating_sub(6)..y + 6)
        .map(|r| {
            px(img, x, r)
                .iter()
                .zip(px(bg, x, r))
                .map(|(a, b)| (a - b).abs())
                .sum::<i32>()
        })
        .sum()
}

#[test]
fn with_nothing_selected_no_lane_is_white() {
    // Owner decision 2026-11-30: the front lane is no emphasis of its own.
    let cam = oblique(2, 0.01);
    for tier in [Tier::T1, Tier::T2] {
        let mut l = list(flat(&[0.25, 0.75]), cam, 0.01, Theme::Dark, 1.0);
        for i in &mut l.items {
            if let MarkItem::Line { depth, .. } = i {
                depth.selected = false;
            }
        }
        let img = draw(tier, &l);
        let white = img
            .as_chunks::<4>()
            .0
            .iter()
            .filter(|p| p[0] >= 230 && p[1] >= 230 && p[2] >= 230)
            .count();
        assert_eq!(white, 0, "{tier:?}: no white lane");
    }
}

#[test]
fn the_hovered_lane_is_emphasised_and_the_others_dim() {
    let cam = oblique(2, 0.01);
    for tier in [Tier::T1, Tier::T2] {
        let mut rest = list(flat(&[0.25, 0.75]), cam, 0.01, Theme::Dark, 1.0);
        for i in &mut rest.items {
            if let MarkItem::Line { depth, .. } = i {
                depth.selected = false;
            }
        }
        let mut hovered = rest.clone();
        // Lane 1 (0.75, the upper core) hovered, its emphasis whole.
        hovered.view.hover = Some((1, 1.0));
        let mut bare = rest.clone();
        bare.items.clear();
        let (a, b, bg) = (draw(tier, &rest), draw(tier, &hovered), draw(tier, &bare));
        let x = 150;
        let rows = cores(&a, &bg, x);
        assert_eq!(rows.len(), 2, "{tier:?}: {rows:?}");
        let (up, low) = (rows[0], rows[1]);
        assert!(
            ink(&b, &bg, x, up) > ink(&a, &bg, x, up) * 13 / 10,
            "{tier:?}: the hovered lane brighter and thicker"
        );
        assert!(
            ink(&b, &bg, x, low) < ink(&a, &bg, x, low) * 9 / 10,
            "{tier:?}: the other lane dims"
        );
    }
}
