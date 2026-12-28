//! The 3D golden pages (#69 Part 1, plan §5 `golden:3d-forms`, `golden:3d-occlusion`,
//! `golden:gallery` `axes-3l1r`, `golden:text-fallback`): seeded line pages with every T27 §4.3
//! overlay and axis row, drawn flat, at the front orthographic pose and at the default pose (C2),
//! with the engine's text (the repository's fonts and atlases, read from disk).

use std::cell::RefCell;
use std::collections::BTreeMap;
use std::rc::Rc;
use std::sync::Arc;

use dash_gpu::GpuContext;
use dash_marks::line::{Renderer, RendererOptions};
use dash_marks::text::{SharedText, TextHandle};
use dash_marks::{Align, Baseline, DrawList, FontKind, MarkItem, TextAnchor, TextRun};
use dash_scales::Range64;
use dash_scene::camera::{MorphCamera, OrbitCamera, Projection};
use dash_scene::lane_labels::Orientation;
use dash_scene::style::LineStyle;
use dash_scene::{
    AxisPlacement, AxisSide, AxisSpec, Band, Camera, ColourBy, ColourSource, Comparison,
    ComparisonState, EventMark, LineSpec, PlotCamera, RegionBand, SeriesStyle, Size64, Theme,
    ThresholdDirection, ThresholdDisplay, ThresholdLine, ThresholdState, ViewInputs, Viewport,
    VisSpec, build_frame,
};
use dash_units::Unit;
use dash_wire::{Chunk, ChunkBuilder, ChunkId, SeriesMeta};
use pulsus_synth::{GALLERY_WINDOW, synth_line_value};

use crate::{Image, render_list};

/// The pages of `golden:engine-colour-by` in 3D (#485, T30-004) and the look each is shot in.
pub const COLOUR_PAGES_3D: [(&str, Pose); 3] = [
    ("colour-value-waterfall", Pose::Default),
    ("colour-thresholds-perspective", Pose::Floor),
    ("colour-series-thresholds-perspective", Pose::Floor),
];

/// The pages of `golden:3d-forms` (line rows, then the overlay rows).
pub const PAGES_3D: [&str; 10] = [
    "line-multi",
    "line-single-ribbon",
    "line-single-compare",
    "line-area",
    "line-thresholds",
    "line-events",
    "line-regions",
    "line-threshold-areas",
    "line-ranged-events",
    "line-two-axes",
];

/// The pages of `golden:3d-style-forms` (#410; T27 §4.3, T27-011): the line style's forms per
/// lane, each in both looks; part 2 the points' sprites (alone and over a line), the bars' boxes
/// and a stack of bars with its group total.
pub const STYLE_PAGES_3D: [&str; 10] = [
    "style-smooth",
    "style-step",
    "style-dash",
    "style-fill-gradient",
    "style-stacked",
    "style-points",
    "style-line-points",
    "style-bars",
    "style-bars-stacked",
    // #565 (T27-010): a style per series: a plain line over its area, dashes, bars, a fill on the right.
    "style-mixed",
];

/// The looks of `golden:3d-style-forms`: the waterfall and the perspective floor.
pub const STYLE_LOOKS_3D: [(&str, Pose); 2] =
    [("waterfall", Pose::Default), ("perspective", Pose::Floor)];

/// The size of the 3D pages, CSS px.
pub const CSS_3D: Size64 = Size64 { w: 960.0, h: 480.0 };

/// The pose of a 3D render.
#[derive(Clone, Copy, Debug, PartialEq)]
pub enum Pose {
    /// The 2D picture: the flat pipeline.
    Flat,
    /// Orbit at yaw 0, pitch 0, orthographic, framing the plot (T27-011).
    FrontOrtho,
    /// The default pose (perspective 45°, yaw −30°, pitch 20°): C2.
    Default,
    /// The default pose orbited to this yaw, degrees (`golden:3d-occlusion`).
    Yaw(f64),
    /// The perspective look on its level floor (owner decision 2026-11-30).
    Floor,
    /// The floor dollied in and orbited, so the lanes' ends run off the canvas and the labels
    /// along them slide back along their lanes (owner decision 2026-12-01).
    FloorNear,
}

thread_local! {
    static TEXT: RefCell<Option<TextHandle>> = const { RefCell::new(None) };
}

/// The repository's fonts, loaded once per thread.
pub fn text() -> Result<TextHandle, String> {
    TEXT.with_borrow_mut(|t| {
        if let Some(h) = t {
            return Ok(h.clone());
        }
        let repo = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("../../..");
        let fonts = dash_text::native::load(&repo).map_err(|e| e.to_string())?;
        let h = Rc::new(RefCell::new(SharedText::new(fonts)));
        *t = Some(h.clone());
        Ok(h)
    })
}

/// Renders `list` with text.
pub fn render_with_text(ctx: &GpuContext, list: &DrawList) -> Result<Image, String> {
    let mut r = Renderer::new(
        ctx,
        wgpu::TextureFormat::Rgba8Unorm,
        RendererOptions::default(),
    );
    let t = text()?;
    // A new device (each test makes its own): upload every page again.
    t.borrow_mut().reset_gpu();
    r.set_text(Some(t));
    Ok(render_list(ctx, &mut r, list))
}

const KEYS: [u64; 6] = [
    0x6900_0000_0000_00a1,
    0x6900_0000_0000_00a2,
    0x6900_0000_0000_00a3,
    0x6900_0000_0000_00a4,
    0x6900_0000_0000_00a5,
    0x6900_0000_0000_00a6,
];

/// `n` seeded series over the gallery window, 240 samples each, around `base` ± `amp`.
fn series(seed: u32, n: usize, base: f64, amp: f64, shift_ms: f64) -> Chunk {
    series_of(seed, n, base, amp, shift_ms, 240)
}

/// [`series`] with `samples` samples each.
fn series_of(seed: u32, n: usize, base: f64, amp: f64, shift_ms: f64, samples: u32) -> Chunk {
    let (lo, hi) = GALLERY_WINDOW;
    let step = (hi - lo) / f64::from(samples);
    let id = (1u64 << 63) | (u64::from(seed) << 8) | ((shift_ms / 86_400_000.0) as u64);
    let mut b = ChunkBuilder::explicit(ChunkId(id));
    // Past the six fixed keys (a fleet), one more key per series.
    let keys = KEYS
        .iter()
        .copied()
        .chain((KEYS.len() as u64..).map(|j| 0x6900_0000_0001_0000 + j));
    for (j, key) in keys.enumerate().take(n) {
        let ts: Vec<f64> = (0..samples).map(|k| lo + f64::from(k) * step).collect();
        let vs: Vec<f64> = ts
            .iter()
            .map(|t| synth_line_value(seed, j as u32, t - shift_ms, base, amp))
            .collect();
        let meta = SeriesMeta {
            key_hash: key,
            labels: vec![("pod".to_owned(), format!("pod-{j}"))].into(),
        };
        let _ = b.push_series(meta, Some(&ts), &vs);
    }
    b.finish()
}

fn at(f: f64) -> f64 {
    GALLERY_WINDOW.0 + f * (GALLERY_WINDOW.1 - GALLERY_WINDOW.0)
}

fn threshold(v: f64, state: ThresholdState, label: &str) -> ThresholdLine {
    ThresholdLine {
        value: Some(v),
        state,
        label: label.to_owned(),
    }
}

fn mark(id: &str, at_ms: f64, end_ms: Option<f64>, glyph: Option<char>, title: &str) -> EventMark {
    EventMark {
        id: id.to_owned(),
        at_ms,
        end_ms,
        glyph,
        title: title.to_owned(),
    }
}

/// The spec, data, event times and view inputs of page `id`.
fn page(id: &str) -> Result<(LineSpec, Chunk, Vec<f64>, ViewInputs), String> {
    let mut spec = LineSpec::new(Unit::Suffix {
        suffix: "rps".to_owned(),
    });
    let mut events = Vec::new();
    let mut view = ViewInputs::default();
    let day = 86_400_000.0;
    let chunk = match id {
        "line-multi" => series(69, 4, 120.0, 40.0, 0.0),
        // A fleet of 300 lanes (owner bug 2026-12-03: the lane labels at every depth).
        "line-fleet" => series(73, 300, 120.0, 40.0, 0.0),
        "line-single-ribbon" => {
            view.comparison = Arc::from([
                Comparison {
                    offset_days: 1,
                    state: ComparisonState::Loading,
                    data: None,
                },
                Comparison {
                    offset_days: 7,
                    state: ComparisonState::Loading,
                    data: None,
                },
            ]);
            series(70, 1, 120.0, 40.0, 0.0)
        }
        "line-single-compare" => {
            view.comparison = Arc::from([
                Comparison {
                    offset_days: 1,
                    state: ComparisonState::Ready,
                    data: Some(Arc::new(series(71, 1, 110.0, 35.0, day))),
                },
                Comparison {
                    offset_days: 7,
                    state: ComparisonState::Ready,
                    data: Some(Arc::new(series(72, 1, 100.0, 30.0, 7.0 * day))),
                },
            ]);
            series(70, 1, 120.0, 40.0, 0.0)
        }
        "line-area" => {
            spec.area = true;
            series(73, 2, 80.0, 30.0, 0.0)
        }
        // #485 (T30-004, `golden:engine-colour-by`): the value ramp in the waterfall, the
        // threshold bands in the perspective view.
        "colour-value-waterfall" => {
            spec.colour_by = Some(ColourBy {
                d2: ColourSource::Value,
                d3: ColourSource::Value,
                axis: AxisSide::Left,
            });
            series(80, 6, 120.0, 40.0, 0.0)
        }
        "colour-thresholds-perspective" => {
            spec.thresholds = vec![
                threshold(140.0, ThresholdState::Watch, "≥ 140 rps"),
                threshold(160.0, ThresholdState::Failing, "SLO 160 rps"),
            ];
            spec.colour_by = Some(ColourBy {
                d2: ColourSource::Thresholds,
                d3: ColourSource::Thresholds,
                axis: AxisSide::Left,
            });
            series(81, 4, 130.0, 40.0, 0.0)
        }
        // Owner decision 2026-12-01: two series crossing a threshold, in their series colours
        // below it and the state colour above it.
        "colour-series-thresholds-perspective" => {
            spec.thresholds = vec![threshold(130.0, ThresholdState::Watch, "Busy")];
            spec.colour_by = Some(ColourBy {
                d2: ColourSource::Series,
                d3: ColourSource::SeriesThresholds,
                axis: AxisSide::Left,
            });
            series(82, 2, 120.0, 40.0, 0.0)
        }
        // #410: the line style's forms per lane (48 samples, so the joins show).
        "style-smooth"
        | "style-step"
        | "style-dash"
        | "style-fill-gradient"
        | "style-stacked"
        | "style-points"
        | "style-line-points"
        | "style-bars"
        | "style-bars-stacked" => {
            let style = match id {
                "style-smooth" => r#"{"interpolation":"smooth","width":2}"#,
                "style-step" => r#"{"interpolation":"stepAfter","width":1.5}"#,
                "style-dash" => r#"{"dash":[8,4],"width":1.5}"#,
                "style-fill-gradient" => {
                    r#"{"fill":{"opacity":35,"gradient":"opacity"},"interpolation":"smooth"}"#
                }
                "style-points" => r#"{"draw":"points","pointSize":7}"#,
                "style-line-points" => r#"{"points":"always","pointSize":6,"width":1.5}"#,
                "style-bars" => r#"{"draw":"bars","bar":{"width":0.7,"align":"centre"}}"#,
                "style-bars-stacked" => {
                    r#"{"draw":"bars","fill":{"opacity":85,"gradient":"none"},"stack":{"mode":"normal","group":"A"}}"#
                }
                _ => {
                    r#"{"fill":{"opacity":45,"gradient":"none"},"stack":{"mode":"normal","group":"A"}}"#
                }
            };
            spec.style = serde_json::from_str(style).map_err(|e| e.to_string())?;
            // As a board panel sets it (#410 r1): the area under the plain line, never under a
            // styled fill or a step, smooth or dashed one.
            spec.area = true;
            let base = if id.ends_with("-stacked") {
                30.0
            } else {
                120.0
            };
            series_of(90, 4, base, base / 3.0, 0.0, 48)
        }
        "style-mixed" => {
            spec.area = true;
            spec.axes = vec![
                AxisSpec::new(AxisSide::Left),
                AxisSpec::new(AxisSide::Right),
            ];
            let own = |style: &str| -> Result<Option<LineStyle>, String> {
                serde_json::from_str(style)
                    .map(Some)
                    .map_err(|e| e.to_string())
            };
            for (j, axis, style) in [
                (1, None, r#"{"dash":[8,4],"width":1.5}"#),
                (
                    2,
                    None,
                    r#"{"draw":"bars","fill":{"opacity":70,"gradient":"none"}}"#,
                ),
                (
                    3,
                    Some(AxisPlacement::Right),
                    r#"{"fill":{"opacity":35,"gradient":"opacity"},"interpolation":"smooth","width":2}"#,
                ),
            ] {
                let own = own(style)?;
                spec.series_style.insert(
                    format!("{:016x}", KEYS[j]),
                    SeriesStyle {
                        axis,
                        own,
                        colour: None,
                    },
                );
            }
            series_of(90, 4, 120.0, 40.0, 0.0, 48)
        }
        "line-thresholds" => {
            spec.thresholds = vec![
                threshold(140.0, ThresholdState::Watch, "≥ 140 rps"),
                threshold(160.0, ThresholdState::Failing, "SLO 160 rps"),
            ];
            series(74, 3, 120.0, 40.0, 0.0)
        }
        "line-events" => {
            events = vec![at(0.3), at(0.7), at(0.72)];
            view.marks = Arc::from([
                mark("e1", at(0.3), None, Some('◆'), "v2.31"),
                mark("e2", at(0.7), None, Some('⚙'), "pool size 64"),
                mark("e3", at(0.72), None, Some('⚑'), "checkout-v2"),
            ]);
            series(75, 2, 120.0, 40.0, 0.0)
        }
        "line-regions" => {
            spec.regions = vec![
                RegionBand {
                    id: "batch".into(),
                    label: "Batch".into(),
                    from_ms: at(0.15),
                    to_ms: at(0.35),
                },
                RegionBand {
                    id: "backup".into(),
                    label: "Backup".into(),
                    from_ms: at(0.6),
                    to_ms: at(0.8),
                },
            ];
            series(76, 3, 120.0, 40.0, 0.0)
        }
        "line-threshold-areas" => {
            spec.unit = Unit::None;
            spec.threshold_display = ThresholdDisplay::Areas;
            spec.threshold_direction = ThresholdDirection::Above;
            spec.thresholds = vec![
                threshold(10.0, ThresholdState::Watch, "10"),
                threshold(20.0, ThresholdState::Failing, "20"),
            ];
            series(77, 3, 14.0, 9.0, 0.0)
        }
        "line-ranged-events" => {
            events = vec![at(0.25), at(0.6)];
            view.marks = Arc::from([
                mark("m1", at(0.25), Some(at(0.4)), Some('◆'), "rollout"),
                mark("m2", at(0.6), Some(at(0.68)), None, "incident"),
            ]);
            series(78, 3, 120.0, 40.0, 0.0)
        }
        "line-two-axes" | "axes-3l1r" => {
            spec.axes = vec![
                AxisSpec::new(AxisSide::Left),
                AxisSpec::new(AxisSide::Right),
            ];
            let mut style = BTreeMap::new();
            style.insert(
                format!("{:016x}", KEYS[3]),
                SeriesStyle {
                    axis: Some(AxisPlacement::Right),
                    ..SeriesStyle::default()
                },
            );
            spec.series_style = style;
            // Three series around 120 rps, the fourth (the right axis) around 2 400.
            let mut b = ChunkBuilder::explicit(ChunkId((1 << 63) | 79));
            let (lo, hi) = GALLERY_WINDOW;
            let step = (hi - lo) / 240.0;
            for (j, key) in KEYS.iter().enumerate().take(4) {
                let ts: Vec<f64> = (0..240).map(|k| lo + f64::from(k) * step).collect();
                let (base, amp) = if j == 3 {
                    (2400.0, 600.0)
                } else {
                    (120.0, 40.0)
                };
                let vs: Vec<f64> = ts
                    .iter()
                    .map(|t| synth_line_value(79, j as u32, *t, base, amp))
                    .collect();
                let meta = SeriesMeta {
                    key_hash: *key,
                    labels: vec![("pod".to_owned(), format!("pod-{j}"))].into(),
                };
                let _ = b.push_series(meta, Some(&ts), &vs);
            }
            b.finish()
        }
        other => return Err(format!("no 3D page {other:?}")),
    };
    Ok((spec, chunk, events, view))
}

fn viewport(id: &str, theme: Theme, css: Size64, pose: Pose) -> Result<Viewport, String> {
    viewport_with(id, theme, css, pose, Orientation::Along)
}

fn viewport_with(
    id: &str,
    theme: Theme,
    css: Size64,
    pose: Pose,
    labels: Orientation,
) -> Result<Viewport, String> {
    let (mut spec, chunk, events, mut view) = page(id)?;
    spec.lane_labels = labels;
    let spec = VisSpec::Line(spec);
    let plot_cam = PlotCamera::idle(Range64::from(GALLERY_WINDOW), &spec);
    let mut v = Viewport {
        id: 0,
        frame_id: None,
        css,
        dpr: 1.0,
        theme,
        camera: Camera::Plot2D(plot_cam),
        spec,
        data: Some(Arc::new(chunk)),
        band: Band::Measure,
        events: Arc::from(events),
        selection: Default::default(),
        fit: None,
        fade: None,
        stacked: None,
        view: view.clone(),
    };
    // The 2D build gives the plot and the box the 3D camera frames.
    let stage = build_frame(&v).stage.ok_or("no stage")?;
    let a = stage.plot.width / stage.plot.height;
    let mut o = OrbitCamera::default_pose(plot_cam, a, stage.box_depth);
    v.camera = match pose {
        Pose::Flat => Camera::Plot2D(plot_cam),
        Pose::FrontOrtho => {
            o.yaw = 0.0;
            o.pitch = 0.0;
            o.target = glam::DVec3::new(a / 2.0, 0.5, 0.0);
            o.projection = Projection::Orthographic { half_height: 0.5 };
            Camera::Orbit3D(o)
        }
        // The line's default 3D pose: the oblique waterfall (owner direction, #69 Part 1).
        Pose::Default => Camera::Orbit3D(OrbitCamera::oblique_pose(plot_cam, a, stage.box_depth)),
        Pose::Yaw(deg) => {
            o.yaw = deg.to_radians();
            Camera::Orbit3D(o)
        }
        Pose::Floor => Camera::Orbit3D(OrbitCamera::floor_pose(plot_cam, a, stage.box_depth)),
        Pose::FloorNear => {
            let mut f = OrbitCamera::floor_pose(plot_cam, a, stage.box_depth);
            f.distance *= FLOOR_NEAR_DISTANCE;
            f.yaw += FLOOR_NEAR_YAW_DEG.to_radians();
            Camera::Orbit3D(f)
        }
    };
    view.p = if pose == Pose::Flat { 0.0 } else { 1.0 };
    v.view = view;
    Ok(v)
}

/// [`Pose::FloorNear`]: the share of the floor pose's distance, and the orbit, degrees.
const FLOOR_NEAR_DISTANCE: f64 = 0.7;
const FLOOR_NEAR_YAW_DEG: f64 = -12.0;

/// The lane-label pages of `golden:3d-lane-labels` (owner decisions 2026-11-30, 2026-12-01):
/// `line-multi` with its labels along the lanes or facing the camera, in the waterfall and on the
/// floor, and along the lanes on the floor seen close, where they slide back along their lanes;
/// and (owner bug 2026-12-03) the 300-lane `line-fleet` along the lanes in both looks, thinned
/// only as much as each region needs, the back lanes' labels and "+N more" drawn.
pub const LABEL_PAGES: [(&str, &str, Pose, Orientation); 7] = [
    (
        "waterfall-along",
        "line-multi",
        Pose::Default,
        Orientation::Along,
    ),
    (
        "waterfall-facing",
        "line-multi",
        Pose::Default,
        Orientation::Facing,
    ),
    ("floor-along", "line-multi", Pose::Floor, Orientation::Along),
    (
        "floor-facing",
        "line-multi",
        Pose::Floor,
        Orientation::Facing,
    ),
    (
        "floor-along-near",
        "line-multi",
        Pose::FloorNear,
        Orientation::Along,
    ),
    (
        "waterfall-along-fleet",
        "line-fleet",
        Pose::Default,
        Orientation::Along,
    ),
    (
        "floor-along-fleet",
        "line-fleet",
        Pose::Floor,
        Orientation::Along,
    ),
];

/// Renders page `id` at `pose` with its lane labels `labels`, with text.
pub fn render_labels(
    ctx: &GpuContext,
    id: &str,
    theme: Theme,
    pose: Pose,
    labels: Orientation,
) -> Result<Image, String> {
    let v = viewport_with(id, theme, CSS_3D, pose, labels)?;
    render_with_text(ctx, &build_frame(&v).list)
}

/// Renders page `id` at `pose`, with text.
pub fn render_3d(ctx: &GpuContext, id: &str, theme: Theme, pose: Pose) -> Result<Image, String> {
    let v = viewport(id, theme, CSS_3D, pose)?;
    render_with_text(ctx, &build_frame(&v).list)
}

/// The page `id` at progress `p` of its morph from the 2D picture into the waterfall (#565).
pub fn render_morph_start(
    ctx: &GpuContext,
    id: &str,
    theme: Theme,
    p: f64,
) -> Result<Image, String> {
    let mut v = viewport(id, theme, CSS_3D, Pose::Default)?;
    if let Camera::Orbit3D(to) = v.camera {
        v.camera = Camera::Morph(MorphCamera {
            from: to.plot,
            to,
            t: p,
        });
    }
    v.view.p = p;
    render_with_text(ctx, &build_frame(&v).list)
}

/// `golden:3d-occlusion`: lanes 0..3 of four overlapping thick lines, red, green, blue and white
/// front to back, at `pose`; returns the image and the pixel where the lanes overlap.
pub fn render_occlusion(ctx: &GpuContext, pose: Pose) -> Result<(Image, (u32, u32)), String> {
    let mut b = ChunkBuilder::explicit(ChunkId(0xde97));
    let ts: Vec<f64> = (0..600).map(|c| f64::from(c) + 0.5).collect();
    for s in 0..4u64 {
        let meta = SeriesMeta {
            key_hash: s,
            labels: Vec::new().into(),
        };
        b.push_series(meta, Some(&ts), &[0.5; 600])
            .map_err(|e| e.to_string())?;
    }
    let chunk = Arc::new(b.finish());
    let css = Size64 { w: 600.0, h: 400.0 };
    let spec = VisSpec::Line(LineSpec::new(Unit::None));
    let plot_cam = PlotCamera {
        x: Range64 { lo: 0.0, hi: 600.0 },
        y: dash_scene::YRange::Manual(Range64 { lo: 0.0, hi: 1.0 }),
    };
    let mut v = Viewport {
        id: 0,
        frame_id: None,
        css,
        dpr: 1.0,
        theme: Theme::Dark,
        camera: Camera::Plot2D(plot_cam),
        spec,
        data: Some(chunk),
        band: Band::Measure,
        events: Arc::from([]),
        selection: Default::default(),
        fit: None,
        fade: None,
        stacked: None,
        view: ViewInputs {
            p: 1.0,
            ..ViewInputs::default()
        },
    };
    let stage = build_frame(&v).stage.ok_or("no stage")?;
    let a = stage.plot.width / stage.plot.height;
    let mut o = OrbitCamera::default_pose(plot_cam, a, stage.box_depth);
    if let Pose::Yaw(deg) = pose {
        o.yaw = deg.to_radians();
    }
    v.camera = Camera::Orbit3D(o);
    let mut list = build_frame(&v).list;
    // The lanes close together, so the thick lines overlap.
    list.view.lane_spacing = 0.01;
    list.palette[0] = dash_tokens::Rgba8([255, 0, 0, 255]);
    list.palette[1] = dash_tokens::Rgba8([0, 255, 0, 255]);
    list.palette[2] = dash_tokens::Rgba8([0, 0, 255, 255]);
    list.palette[3] = dash_tokens::Rgba8([255, 255, 255, 255]);
    // The check reads pure hues: no scene (its backdrop shows through a translucent back lane,
    // and its lift mixes the series colours).
    list.view.scene.strength = 0.0;
    list.items.retain(|i| matches!(i, MarkItem::Line { .. }));
    for i in &mut list.items {
        if let MarkItem::Line {
            width_css,
            colour_slots,
            ..
        } = i
        {
            *width_css = 24.0;
            *colour_slots = vec![0, 1, 2, 3];
        }
    }
    // The lanes' common point: the value line's middle, halfway through the lanes.
    let world = glam::DVec3::new(a / 2.0, 0.5, 1.5 * f64::from(list.view.lane_spacing));
    let at = dash_scene::camera::world_to_css(&Camera::Orbit3D(o), css, &stage.plot, world)
        .ok_or("the centre is behind the eye")?;
    let img = render_with_text(ctx, &list)?;
    Ok((img, (at.x.round() as u32, at.y.round() as u32)))
}

/// A pixel of an image: (x, y).
pub type Px = (u32, u32);

/// `golden:3d-occlusion`'s fill check (#410; T27 §4.3): two lanes in the waterfall, the front one
/// (red) at 0.8 filled from the floor, the back one (white) at 0.3, behind the front lane's fill.
/// With `fill` the front lane's fill is drawn (else none). Returns the image, the pixel of the back
/// line behind the front fill and a pixel of the front line.
pub fn render_fill_occlusion(ctx: &GpuContext, fill: bool) -> Result<(Image, Px, Px), String> {
    let mut b = ChunkBuilder::explicit(ChunkId(0xf111));
    let ts: Vec<f64> = (0..600).map(|c| f64::from(c) + 0.5).collect();
    for (s, v) in [(0u64, 0.8), (1, 0.3)] {
        let meta = SeriesMeta {
            key_hash: s,
            labels: Vec::new().into(),
        };
        b.push_series(meta, Some(&ts), &[v; 600])
            .map_err(|e| e.to_string())?;
    }
    let css = Size64 { w: 600.0, h: 400.0 };
    let mut spec = LineSpec::new(Unit::None);
    if fill {
        spec.style = serde_json::from_str(r#"{"fill":{"opacity":30,"gradient":"none"}}"#)
            .map_err(|e| e.to_string())?;
    }
    let spec = VisSpec::Line(spec);
    let plot_cam = PlotCamera {
        x: Range64 { lo: 0.0, hi: 600.0 },
        y: dash_scene::YRange::Manual(Range64 { lo: 0.0, hi: 1.0 }),
    };
    let mut v = Viewport {
        id: 0,
        frame_id: None,
        css,
        dpr: 1.0,
        theme: Theme::Dark,
        camera: Camera::Plot2D(plot_cam),
        spec,
        data: Some(Arc::new(b.finish())),
        band: Band::Measure,
        events: Arc::from([]),
        selection: Default::default(),
        fit: None,
        fade: None,
        stacked: None,
        view: ViewInputs {
            p: 1.0,
            ..ViewInputs::default()
        },
    };
    let stage = build_frame(&v).stage.ok_or("no stage")?;
    let a = stage.plot.width / stage.plot.height;
    let cam = Camera::Orbit3D(OrbitCamera::oblique_pose(plot_cam, a, stage.box_depth));
    v.camera = cam;
    let mut list = build_frame(&v).list;
    list.palette[0] = dash_tokens::Rgba8([255, 0, 0, 255]);
    list.palette[1] = dash_tokens::Rgba8([255, 255, 255, 255]);
    list.items
        .retain(|i| matches!(i, MarkItem::Line { .. } | MarkItem::Fill { .. }));
    for i in &mut list.items {
        if let MarkItem::Line {
            width_css,
            colour_slots,
            ..
        } = i
        {
            *width_css = 6.0;
            *colour_slots = vec![0, 1];
        }
    }
    let spacing = f64::from(list.view.lane_spacing);
    let px = |world: glam::DVec3| {
        dash_scene::camera::world_to_css(&cam, css, &stage.plot, world)
            .map(|p| (p.x.round() as u32, p.y.round() as u32))
            .ok_or("behind the eye")
    };
    let behind = px(glam::DVec3::new(a / 2.0, 0.3, spacing))?;
    let front = px(glam::DVec3::new(a / 2.0, 0.8, 0.0))?;
    let img = render_with_text(ctx, &list)?;
    Ok((img, behind, front))
}

/// The `axes-3l1r` gallery page (VIZ-013): three left-axis series and one on the right axis, with
/// value and time labels, at 1118 × 240.
pub fn render_axes_page(ctx: &GpuContext, theme: Theme) -> Result<Image, String> {
    let css = Size64 {
        w: 1118.0,
        h: 240.0,
    };
    let v = viewport("axes-3l1r", theme, css, Pose::Flat)?;
    render_with_text(ctx, &build_frame(&v).list)
}

/// The fallback label of `golden:text-fallback` (plan §5).
pub const FALLBACK_LABEL: &str = "Ωмир 東京 ✓ \u{F8FF}";

/// `golden:text-fallback`: the label drawn natively, 12 px UI face, on the frame's surface.
pub fn render_text_fallback(ctx: &GpuContext, theme: Theme) -> Result<Image, String> {
    let css = Size64 { w: 240.0, h: 40.0 };
    let mut list = build_frame(&Viewport {
        id: 0,
        frame_id: None,
        css,
        dpr: 1.0,
        theme,
        camera: Camera::Plot2D(PlotCamera {
            x: Range64 { lo: 0.0, hi: 1.0 },
            y: dash_scene::YRange::Auto,
        }),
        spec: VisSpec::Line(LineSpec::new(Unit::None)),
        data: None,
        band: Band::Measure,
        events: Arc::from([]),
        selection: Default::default(),
        fit: None,
        fade: None,
        stacked: None,
        view: ViewInputs::default(),
    })
    .list;
    list.items.push(MarkItem::Text {
        runs: vec![TextRun {
            text: FALLBACK_LABEL.to_owned(),
            at: [12.0, 20.0],
            lane: 0.0,
            align: Align::Left,
            baseline: Baseline::Middle,
            font: FontKind::Ui,
            size_px: 12.0,
            colour: dash_tokens::colour(theme, dash_tokens::ColourRole::Text),
            chip: None,
            anchor: TextAnchor::Plane,
            fade: false,
            scene: false,
        }],
        shapes: Vec::new(),
    });
    render_with_text(ctx, &list)
}
