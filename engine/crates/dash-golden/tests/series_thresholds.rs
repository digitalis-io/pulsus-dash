//! Series + thresholds in 3D (owner decision 2026-12-01; T30-001, T30-004): a line below the first
//! threshold (the base band) is drawn in its own series colour, the legend's; a line above it in
//! the threshold's state colour, on T1 and T2.
mod common;

use std::sync::Arc;

use common::*;
use dash_golden::render_list;
use dash_gpu::Tier;
use dash_marks::MarkItem;
use dash_marks::line::{Renderer, RendererOptions};
use dash_scene::camera::world_to_css;
use dash_scene::{
    Band, Camera, OrbitCamera, PlotCamera, Projection, Range64, SelectionIn, Size64, Theme,
    ViewInputs, Viewport, VisSpec, build_frame,
};
use dash_tokens::{ColourRole, Rgba8, colour};
use dash_wire::{ChunkBuilder, ChunkId, SeriesMeta};

const T0: f64 = 1_795_089_600_000.0;
const CSSZ: Size64 = Size64 { w: 800.0, h: 300.0 };
const RED: [u8; 4] = [255, 0, 0, 255];
const BLUE: [u8; 4] = [0, 0, 255, 255];
/// Series 0 below the threshold (50), series 1 above it.
const VALUES: [f64; 2] = [30.0, 70.0];

fn viewport() -> Viewport {
    let mut b = ChunkBuilder::explicit(ChunkId(0x5e7));
    let ts: Vec<f64> = (0..31).map(|k| T0 + 120_000.0 * f64::from(k)).collect();
    for (s, v) in VALUES.iter().enumerate() {
        let meta = SeriesMeta {
            key_hash: 0x5e00_0000_0000_0000 + s as u64,
            labels: vec![("pod".into(), format!("p{s}"))].into(),
        };
        ok(b.push_series(meta, Some(&ts), &[*v; 31]), "series");
    }
    let json = r#"{"kind":"line","title":"T","unit":{"kind":"none"},
        "valueRange":{"min":0,"max":100},
        "thresholds":[{"value":50,"state":"watch","label":"Busy"}],
        "colourBy":{"d2":"series","d3":"seriesThresholds","axis":"left"}}"#;
    let spec = ok(VisSpec::from_json(json), "spec");
    let window = Range64 {
        lo: T0,
        hi: T0 + 3_600_000.0,
    };
    let plot = PlotCamera::idle(window, &spec);
    let mut v = Viewport {
        id: 1,
        frame_id: None,
        css: CSSZ,
        dpr: 1.0,
        theme: Theme::Dark,
        camera: Camera::Plot2D(plot),
        spec,
        data: Some(Arc::new(b.finish())),
        band: Band::Measure,
        events: Arc::from([]),
        selection: Arc::new(SelectionIn::default()),
        fit: None,
        fade: None,
        stacked: None,
        view: ViewInputs {
            p: 1.0,
            ..ViewInputs::default()
        },
    };
    let stage = build_frame(&v).stage.unwrap_or_else(|| panic!("no stage"));
    let a = stage.plot.width / stage.plot.height;
    let mut o = OrbitCamera::oblique_pose(plot, a, stage.box_depth);
    o.projection = Projection::Orthographic { half_height: 0.5 };
    o.target = glam::DVec3::new(0.5 * a, 0.5, 0.0);
    v.camera = Camera::Orbit3D(o);
    v
}

/// The colour drawn at the middle of series `s`'s line on `tier`, the series in plain red (0) and
/// blue (1).
fn drawn(tier: Tier, s: usize) -> [u8; 3] {
    let v = viewport();
    let b = build_frame(&v);
    let mut list = b.list;
    for i in &mut list.items {
        if let MarkItem::Line {
            chunk,
            colour_slots,
            width_css,
            colour_morph,
            ..
        } = i
        {
            let Some(m) = colour_morph else {
                panic!("no colour morph in 3D")
            };
            assert_eq!(m.d3, dash_marks::ColourMode::SeriesBands);
            *width_css = 4.0;
            for (k, slot) in colour_slots.iter_mut().enumerate() {
                let j = (chunk.series[k].key_hash & 0xff) as usize;
                *slot = j as u8;
                list.palette[j] = Rgba8(if j == 0 { RED } else { BLUE });
            }
        }
    }
    list.items.retain(|i| matches!(i, MarkItem::Line { .. }));
    let snap = b.pick.unwrap_or_else(|| panic!("no pick"));
    let p3 = snap
        .three_d
        .as_ref()
        .unwrap_or_else(|| panic!("no 3D pick"));
    let plot = p3.plot;
    let key = 0x5e00_0000_0000_0000 + s as u64;
    let (z, y) = p3
        .lane_and_y(key, T0 + 1_800_000.0)
        .unwrap_or_else(|| panic!("not drawn"));
    let p = world_to_css(
        &v.camera,
        CSSZ,
        &plot,
        glam::DVec3::new(0.5 * plot.width / plot.height, y, z),
    )
    .unwrap_or_else(|| panic!("behind"));
    let ctx = ctx(tier);
    let mut r = Renderer::new(
        &ctx,
        wgpu::TextureFormat::Rgba8Unorm,
        RendererOptions::default(),
    );
    let img = render_list(&ctx, &mut r, &list);
    let (x, yy) = (p.x.round() as u32, p.y.round() as u32);
    let i = ((yy * img.w + x) * 4) as usize;
    [img.rgba[i], img.rgba[i + 1], img.rgba[i + 2]]
}

fn near(a: [u8; 3], b: [u8; 4]) -> bool {
    a.iter()
        .zip(b.iter())
        .all(|(x, y)| (i16::from(*x) - i16::from(*y)).abs() <= 40)
}

#[test]
fn golden_series_thresholds_base_band_in_series_colour_above_in_state_colour() {
    let watch = colour(Theme::Dark, ColourRole::Watch).0;
    for tier in [Tier::T1, Tier::T2] {
        let below = drawn(tier, 0);
        assert!(
            near(below, RED),
            "{tier:?}: the base band's line in its series colour, got {below:?}"
        );
        let above = drawn(tier, 1);
        assert!(
            near(above, watch),
            "{tier:?}: the line above the threshold in its state colour {watch:?}, got {above:?}"
        );
        assert!(!near(above, BLUE), "{tier:?}: not the series colour");
    }
}
