//! The waterfall's front on a two-axis chart (#69 Part 1, owner direction; VIZ-085): the selected
//! series, left or right axis, is drawn in front of the others where their lines coincide, at a
//! front-facing pose, on T1 and T2; and a click there picks it.
mod common;

use std::sync::Arc;

use common::*;
use dash_golden::render_list;
use dash_gpu::Tier;
use dash_marks::MarkItem;
use dash_marks::line::{Renderer, RendererOptions};
use dash_scene::camera::world_to_css;
use dash_scene::hover::{HoverItem, pick_item_3d};
use dash_scene::{
    Band, Camera, OrbitCamera, PlotCamera, Projection, Range64, SelectionIn, Size64, Theme,
    ViewInputs, Viewport, VisSpec, build_frame,
};
use dash_wire::{ChunkBuilder, ChunkId, SeriesMeta};

const T0: f64 = 1_795_089_600_000.0;
const CSSZ: Size64 = Size64 { w: 800.0, h: 300.0 };
const COLOURS: [[u8; 4]; 4] = [
    [255, 0, 0, 255],
    [0, 255, 0, 255],
    [0, 0, 255, 255],
    [255, 255, 255, 255],
];

fn viewport(keys: &[&str]) -> Viewport {
    let mut b = ChunkBuilder::explicit(ChunkId(0xf0));
    let ts: Vec<f64> = (0..31).map(|k| T0 + 120_000.0 * f64::from(k)).collect();
    for s in 0..4u64 {
        let meta = SeriesMeta {
            key_hash: 0x6900_0000_0000_0000 + s,
            labels: vec![("pod".into(), format!("p{s}"))].into(),
        };
        ok(b.push_series(meta, Some(&ts), &[50.0; 31]), "series");
    }
    let json = r#"{"kind":"line","title":"T","unit":{"kind":"none"},"axes":[{"side":"left"},{"side":"right"}],"seriesStyle":{"6900000000000003":{"axis":"right"}}}"#;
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
        selection: Arc::new(SelectionIn::new(keys.iter().copied(), None, None)),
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

/// The colour drawn at series `key`'s line, the presented pick there, for selection `keys`.
fn at_front(tier: Tier, keys: &[&str], key: u64) -> ([u8; 3], Option<String>) {
    let v = viewport(keys);
    let b = build_frame(&v);
    let mut list = b.list;
    // One plain colour per series (its colour slot), so the pixel names the series.
    for i in &mut list.items {
        if let MarkItem::Line {
            chunk,
            colour_slots,
            width_css,
            ..
        } = i
        {
            *width_css = 4.0;
            for (s, slot) in colour_slots.iter_mut().enumerate() {
                let k = (chunk.series[s].key_hash & 0xff) as usize;
                *slot = k as u8;
                list.palette[k] = dash_tokens::Rgba8(COLOURS[k]);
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
    let px = [img.rgba[i], img.rgba[i + 1], img.rgba[i + 2]];
    let picked = match pick_item_3d(
        &snap,
        &v.camera,
        &dash_scene::hover::PickView::at(v.view.p),
        CSSZ,
        p.x,
        p.y,
    ) {
        Some(HoverItem::Point { key, .. }) => Some(key),
        _ => None,
    };
    (px, picked)
}

#[test]
fn golden_front_occlusion_on_either_axis() {
    for tier in [Tier::T1, Tier::T2] {
        for (sel, s) in [
            ("6900000000000003", 3usize),
            ("6900000000000002", 2),
            ("6900000000000000", 0),
        ] {
            let key = 0x6900_0000_0000_0000 + s as u64;
            let (px, picked) = at_front(tier, &[sel], key);
            let want = COLOURS[s];
            let close = (0..3).all(|c| px[c].abs_diff(want[c]) <= 40);
            assert!(
                close,
                "{tier:?}: selected {sel}: drawn {px:?}, its colour {want:?}"
            );
            assert_eq!(picked.as_deref(), Some(sel), "{tier:?}: picked");
        }
    }
}
