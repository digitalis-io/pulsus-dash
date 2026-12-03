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
        stacked: None,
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
    dash_scene::hover::pick_item_3d(
        &snap,
        &v.camera,
        &dash_scene::hover::PickView::at(v.view.p),
        CSS,
        x,
        y,
    )
}

fn key_of(h: Option<HoverItem>) -> Option<String> {
    match h {
        Some(HoverItem::Point { key, .. }) => Some(key),
        _ => None,
    }
}

use dash_scene::hover::{HoverAt, crosshair_3d, hover_at_3d};

fn hover(v: &Viewport, at: HoverAt) -> Option<dash_scene::hover::HoverOut> {
    let b = build_frame(v);
    let snap = b.pick.unwrap_or_else(|| panic!("no pick"));
    hover_at_3d(
        &snap,
        &v.camera,
        &dash_scene::hover::PickView::at(v.view.p),
        CSS,
        at,
    )
}

#[test]
fn hover_in_3d_finds_the_front_lane_a_visible_back_lane_and_not_the_empty_floor() {
    // Four flat series well apart; series 0 in front (owner decision 2026-11-30: 3D hover).
    let v = viewport(
        VisSpec::Line(LineSpec::new(Unit::None)),
        chunk(4, |s| 10.0 + 20.0 * s as f64),
        &[],
    );
    for s in [0u64, 2, 3] {
        let key = 0x6900_0000_0000_0000 + s;
        let (x, y) = point_of(&v, key);
        let h = hover(&v, HoverAt::Pointer { x, y }).unwrap_or_else(|| panic!("lane {s}: none"));
        assert_eq!(h.lane, Some(format!("{key:016x}")), "lane {s}");
        assert_eq!(h.rows.len(), 4, "every series at that time");
        assert!(
            (h.t_ms - (T0 + 1_800_000.0)).abs() <= 120_000.0,
            "the time under the pointer"
        );
        // The crosshair: the slice on the floor and the lane's marker.
        let b = build_frame(&v);
        let snap = b.pick.unwrap_or_else(|| panic!("no pick"));
        let quads = crosshair_3d(&snap, &h, dash_tokens::Rgba8([255, 255, 255, 255]));
        assert_eq!(quads.len(), 2, "lane {s}: slice and marker");
        assert!(quads[0].v[2] > 0.0, "the slice runs across the lanes");
    }
    // The empty floor below every line: no hover.
    let b = build_frame(&v);
    let plot = b.stage.unwrap_or_else(|| panic!("no stage")).plot;
    let floor = world_to_css(
        &v.camera,
        CSS,
        &plot,
        glam::DVec3::new(0.5 * plot.width / plot.height, 0.0, 0.0),
    )
    .unwrap_or_else(|| panic!("behind"));
    assert!(
        hover(
            &v,
            HoverAt::Pointer {
                x: floor.x,
                y: floor.y + 2.0
            }
        )
        .is_none()
    );
    // The keyboard: a time step, every row, no lane (the tooltip's selected row is the lane).
    let k = hover(&v, HoverAt::Key(15)).unwrap_or_else(|| panic!("no key hover"));
    assert_eq!(k.rows.len(), 4);
    assert_eq!(k.lane, None);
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

/// A two-axis fixture: series 3 on the right axis; every series flat at the same height on its axis.
fn two_axes(keys: &[&str]) -> Viewport {
    let json = r#"{"kind":"line","title":"T","unit":{"kind":"none"},"axes":[{"side":"left"},{"side":"right"}],"seriesStyle":{"6900000000000003":{"axis":"right"}}}"#;
    let spec = VisSpec::from_json(json).unwrap_or_else(|e| panic!("{e}"));
    viewport(
        spec,
        chunk(4, |s| if s == 3 { 5_000.0 } else { 50.0 }),
        keys,
    )
}

/// The z of every drawn series, by key.
fn zs(v: &Viewport) -> Vec<(u64, f64)> {
    let b = build_frame(v);
    let snap = b.pick.unwrap_or_else(|| panic!("no pick"));
    let p3 = snap
        .three_d
        .as_ref()
        .unwrap_or_else(|| panic!("no 3D pick"));
    (0..4u64)
        .map(|s| {
            let key = 0x6900_0000_0000_0000 + s;
            (key, p3.lane_and_y(key, T0).map(|l| l.0).unwrap_or(f64::NAN))
        })
        .collect()
}

#[test]
fn selecting_a_right_axis_series_moves_it_to_the_front_on_its_own_axis() {
    let v = two_axes(&["6900000000000003"]);
    let z = zs(&v);
    assert_eq!(z[3].1, 0.0, "the right series at the front: {z:?}");
    assert!(
        z[..3].iter().all(|(_, z)| *z > 0.0),
        "the left series behind it: {z:?}"
    );
    // The left series keep their order.
    assert!(z[0].1 < z[1].1 && z[1].1 < z[2].1, "{z:?}");
    // It keeps its axis: picked at its own (right-axis) height.
    let (x, y) = point_of(&v, 0x6900_0000_0000_0003);
    assert_eq!(key_of(pick(&v, x, y)), Some("6900000000000003".to_owned()));
}

/// The front-facing orthographic pose: every lane projects onto the same picture.
fn front_facing(mut v: Viewport) -> Viewport {
    let stage = build_frame(&v).stage.unwrap_or_else(|| panic!("no stage"));
    if let Camera::Orbit3D(o) = &mut v.camera {
        o.projection = dash_scene::Projection::Orthographic { half_height: 0.5 };
        o.yaw = 0.0;
        o.pitch = 0.0;
        o.target = glam::DVec3::new(0.5 * stage.plot.width / stage.plot.height, 0.5, 0.0);
    }
    v
}

#[test]
fn overlapping_lanes_pick_the_one_in_front() {
    // Series 0–2 flat at the same height on the left axis: at the front-facing pose their lines
    // coincide; the selected (front) series is the one drawn on top, so it is the one picked.
    for sel in ["6900000000000002", "6900000000000001"] {
        let v = front_facing(two_axes(&[sel]));
        let (x, y) = point_of(&v, u64::from_str_radix(sel, 16).unwrap_or_default());
        assert_eq!(
            key_of(pick(&v, x, y)),
            Some(sel.to_owned()),
            "selected {sel}"
        );
    }
    // The right series selected: it is in front where it overlaps the left ones.
    let v = front_facing(two_axes(&["6900000000000003"]));
    let (x, y) = point_of(&v, 0x6900_0000_0000_0003);
    assert_eq!(key_of(pick(&v, x, y)), Some("6900000000000003".to_owned()));
    // No selection: the first series is in front.
    let v = front_facing(two_axes(&[]));
    let (x, y) = point_of(&v, 0x6900_0000_0000_0000);
    assert_eq!(key_of(pick(&v, x, y)), Some("6900000000000000".to_owned()));
}

#[test]
fn overlapping_lanes_in_the_oblique_pose_pick_the_front_after_a_later_selection() {
    // The oblique pose with the lanes 0.0 apart in depth on screen is the same as front-facing for
    // coincident lines; here the selected later series sits in front and wins where lines cross.
    let v = two_axes(&["6900000000000002"]);
    let (x, y) = point_of(&v, 0x6900_0000_0000_0002);
    assert_eq!(key_of(pick(&v, x, y)), Some("6900000000000002".to_owned()));
}

#[test]
fn the_right_walls_labels_follow_the_right_series_to_the_front() {
    let lanes = |v: &Viewport| -> Vec<f32> {
        build_frame(v)
            .list
            .items
            .iter()
            .filter_map(|i| match i {
                dash_marks::MarkItem::Text { runs, .. } => Some(
                    runs.iter()
                        .filter(|r| r.anchor == dash_marks::TextAnchor::Wall)
                        .map(|r| r.lane)
                        .collect::<Vec<_>>(),
                ),
                _ => None,
            })
            .flatten()
            .collect()
    };
    let behind = lanes(&two_axes(&[]));
    assert!(
        !behind.is_empty() && behind.iter().all(|l| *l > 0.0),
        "behind the gap: {behind:?}"
    );
    let front = lanes(&two_axes(&["6900000000000003"]));
    assert!(
        !front.is_empty() && front.iter().all(|l| *l == 0.0),
        "at the front: {front:?}"
    );
}
