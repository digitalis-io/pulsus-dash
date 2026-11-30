//! The 3D lane pick (#69 Part 1, owner direction; VIZ-085): a click in 3D picks on what the
//! renderer shows: the series drawn (the 3D cap), each on its lane (after the front reorder, the
//! right axis's gap), each against its own axis domain, through the presented view.
mod common;

use std::sync::Arc;

use common::T0;
use dash_scene::camera::world_to_css;
use dash_scene::hover::HoverItem;
use dash_scene::{
    Band, Camera, LineSpec, OrbitCamera, PlotCamera, Range64, SelectionIn, Size64, Theme,
    ViewInputs, Viewport, VisSpec, build_frame,
};
use dash_units::Unit;
use dash_wire::{ChunkBuilder, ChunkId, SeriesMeta};

const CSS: Size64 = Size64 {
    w: 1000.0,
    h: 400.0,
};

fn chunk(n: u64, base: impl Fn(u64) -> f64) -> Arc<dash_wire::Chunk> {
    let mut b = ChunkBuilder::explicit(ChunkId(0x91c));
    let ts: Vec<f64> = (0..31).map(|k| T0 + 120_000.0 * f64::from(k)).collect();
    for s in 0..n {
        let v = base(s);
        let vs = vec![v; 31];
        let meta = SeriesMeta {
            key_hash: 0x6900_0000_0000_0000 + s,
            labels: vec![("pod".into(), format!("p{s}"))].into(),
        };
        if let Err(e) = b.push_series(meta, Some(&ts), &vs) {
            panic!("{e}");
        }
    }
    Arc::new(b.finish())
}

fn viewport(spec: VisSpec, data: Arc<dash_wire::Chunk>, keys: &[&str]) -> Viewport {
    let window = Range64 {
        lo: T0,
        hi: T0 + 3_600_000.0,
    };
    let plot = PlotCamera::idle(window, &spec);
    let mut v = Viewport {
        id: 1,
        frame_id: None,
        css: CSS,
        dpr: 1.0,
        theme: Theme::Dark,
        camera: Camera::Plot2D(plot),
        spec,
        data: Some(data),
        band: Band::Measure,
        events: Arc::from([]),
        selection: Arc::new(SelectionIn::new(keys.iter().copied(), None, None)),
        fit: None,
        fade: None,
        view: ViewInputs {
            p: 1.0,
            ..ViewInputs::default()
        },
    };
    let stage = build_frame(&v).stage.unwrap_or_else(|| panic!("no stage"));
    let a = stage.plot.width / stage.plot.height;
    v.camera = Camera::Orbit3D(OrbitCamera::oblique_pose(plot, a, stage.box_depth));
    v
}

/// The CSS point of series `s` at the window's middle, from the built list's own layout.
fn point_of(v: &Viewport, key: u64) -> (f64, f64) {
    let b = build_frame(v);
    let snap = b.pick.unwrap_or_else(|| panic!("no pick"));
    let p3 = snap
        .three_d
        .as_ref()
        .unwrap_or_else(|| panic!("no 3D pick"));
    let (z, y) = p3
        .lane_and_y(key, T0 + 1_800_000.0)
        .unwrap_or_else(|| panic!("{key:x} not drawn"));
    let plot = b.stage.unwrap_or_else(|| panic!("no stage")).plot;
    let world = glam::DVec3::new(0.5 * plot.width / plot.height, y, z);
    let p = world_to_css(&v.camera, CSS, &plot, world).unwrap_or_else(|| panic!("behind"));
    (p.x, p.y)
}

fn pick(v: &Viewport, x: f64, y: f64) -> Option<HoverItem> {
    let b = build_frame(v);
    let snap = b.pick.unwrap_or_else(|| panic!("no pick"));
    dash_scene::hover::pick_item_3d(&snap, &v.camera, CSS, x, y)
}

fn key_of(h: Option<HoverItem>) -> Option<String> {
    match h {
        Some(HoverItem::Point { key, .. }) => Some(key),
        _ => None,
    }
}

#[test]
fn picks_each_lane_of_a_plain_chart() {
    let v = viewport(
        VisSpec::Line(LineSpec::new(Unit::None)),
        chunk(4, |s| 10.0 + 20.0 * s as f64),
        &[],
    );
    for s in 0..4u64 {
        let (x, y) = point_of(&v, 0x6900_0000_0000_0000 + s);
        assert_eq!(
            key_of(pick(&v, x, y + 2.0)),
            Some(format!("{:016x}", 0x6900_0000_0000_0000u64 + s))
        );
    }
}

#[test]
fn picks_the_selected_series_at_the_front() {
    let v = viewport(
        VisSpec::Line(LineSpec::new(Unit::None)),
        chunk(4, |s| 10.0 + 20.0 * s as f64),
        &["6900000000000002"],
    );
    let (x, y) = point_of(&v, 0x6900_0000_0000_0002);
    assert_eq!(key_of(pick(&v, x, y)), Some("6900000000000002".to_owned()));
    let (x, y) = point_of(&v, 0x6900_0000_0000_0000);
    assert_eq!(key_of(pick(&v, x, y)), Some("6900000000000000".to_owned()));
}

#[test]
fn picks_a_right_axis_series_against_its_own_domain_behind_the_gap() {
    // A fixture spec: series 3 on the right axis with values 100× the others.
    let json = r#"{"kind":"line","title":"T","unit":{"kind":"none"},"axes":[{"side":"left"},{"side":"right"}],"seriesStyle":{"6900000000000003":{"axis":"right"}}}"#;
    let spec = VisSpec::from_json(json).unwrap_or_else(|e| panic!("{e}"));
    let v = viewport(
        spec,
        chunk(4, |s| {
            if s == 3 {
                2_000.0
            } else {
                10.0 + 20.0 * s as f64
            }
        }),
        &[],
    );
    for s in 0..4u64 {
        let key = 0x6900_0000_0000_0000 + s;
        let (x, y) = point_of(&v, key);
        assert_eq!(
            key_of(pick(&v, x, y)),
            Some(format!("{key:016x}")),
            "series {s}"
        );
    }
    // The right series sits behind a one-lane gap.
    let b = build_frame(&v);
    let snap = b.pick.unwrap_or_else(|| panic!("no pick"));
    let p3 = snap
        .three_d
        .as_ref()
        .unwrap_or_else(|| panic!("no 3D pick"));
    let z2 = p3
        .lane_and_y(0x6900_0000_0000_0002, T0)
        .map(|l| l.0)
        .unwrap_or_default();
    let z3 = p3
        .lane_and_y(0x6900_0000_0000_0003, T0)
        .map(|l| l.0)
        .unwrap_or_default();
    let step = p3
        .lane_and_y(0x6900_0000_0000_0001, T0)
        .map(|l| l.0)
        .unwrap_or_default();
    assert!(
        (z3 - z2 - 2.0 * step).abs() < 1e-9,
        "a one-lane gap: {z2} {z3} {step}"
    );
}

#[test]
fn series_past_the_3d_cap_are_not_pickable() {
    let n = u64::from(dash_scene::MAX_SERIES_3D) + 3;
    let v = viewport(
        VisSpec::Line(LineSpec::new(Unit::None)),
        chunk(n, |s| s as f64),
        &[],
    );
    let b = build_frame(&v);
    let snap = b.pick.unwrap_or_else(|| panic!("no pick"));
    let p3 = snap
        .three_d
        .as_ref()
        .unwrap_or_else(|| panic!("no 3D pick"));
    assert!(p3.lane_and_y(0x6900_0000_0000_0000 + n - 1, T0).is_none());
    assert!(
        p3.lane_and_y(
            0x6900_0000_0000_0000 + u64::from(dash_scene::MAX_SERIES_3D) - 1,
            T0
        )
        .is_some()
    );
}
