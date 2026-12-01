//! unit:lane-label-orientation (owner decision 2026-11-30; T27 §4.3): along the lanes, a lane's
//! label lies in its lane's plane and runs parallel to the lane on screen under the camera, reading
//! left to right and upright (turned half round when the camera looks from behind); in the
//! perspective view it lies flat on the floor; it is hidden when it would be too small (never turned
//! to face the camera, owner decision 2026-12-01). Facing,
//! the labels are billboards.
mod common;

use std::sync::Arc;

use common::T0;
use dash_marks::{MarkItem, TextAnchor};
use dash_scene::lane_labels::{Orientation, lane_frame};
use dash_scene::{
    Band, Camera, LineSpec, OrbitCamera, PlotCamera, PlotRect, Range64, Size64, Theme, ViewInputs,
    Viewport, VisSpec, build_frame,
};
use dash_units::Unit;
use dash_wire::{ChunkBuilder, ChunkId, SeriesMeta};
use glam::{DVec2, DVec3};

const CSS: Size64 = Size64 {
    w: 1000.0,
    h: 600.0,
};
const PLOT: PlotRect = PlotRect {
    x: 60.0,
    y: 10.0,
    width: 900.0,
    height: 540.0,
};
const A: f64 = 900.0 / 540.0;

fn plot_cam() -> PlotCamera {
    PlotCamera::idle(
        Range64 {
            lo: T0,
            hi: T0 + 3_600_000.0,
        },
        &VisSpec::Line(LineSpec::new(Unit::None)),
    )
}

fn css_of(cam: &Camera, p: DVec3) -> DVec2 {
    let q = cam.view_proj_in(CSS, &PLOT) * p.extend(1.0);
    assert!(q.w > 0.0, "behind the eye");
    DVec2::new(
        (q.x / q.w + 1.0) * 0.5 * CSS.w,
        (1.0 - q.y / q.w) * 0.5 * CSS.h,
    )
}

/// The label's baseline on screen is parallel to its lane's and reads left to right, upright.
fn follows_its_lane(cam: &Camera, spacing: f64, lane: f64) -> (DVec3, DVec3) {
    let (base, ex, ey) =
        lane_frame(cam, CSS, &PLOT, spacing, lane).unwrap_or_else(|| panic!("lane {lane} hidden"));
    let floor = PLOT.y + PLOT.height;
    let z = lane * spacing;
    let lane_dir = css_of(cam, DVec3::new(PLOT.x + PLOT.width, floor, z))
        - css_of(cam, DVec3::new(PLOT.x, floor, z));
    let text_dir = css_of(cam, base + ex * 80.0) - css_of(cam, base);
    let (l, t) = (lane_dir.normalize(), text_dir.normalize());
    assert!(
        l.perp_dot(t).abs() < 0.02,
        "lane {lane}: the text runs along its lane: {l:?} {t:?}"
    );
    assert!(t.x > 0.0, "lane {lane}: reads left to right: {t:?}");
    let up = css_of(cam, base - ey * 11.0) - css_of(cam, base);
    assert!(up.y < 0.0, "lane {lane}: upright: {up:?}");
    (ex, ey)
}

#[test]
fn along_the_waterfall_a_label_runs_with_its_lane_upright_in_its_plane() {
    let depth = 0.72;
    let cam = Camera::Orbit3D(OrbitCamera::oblique_pose(plot_cam(), A, depth));
    for lane in [0.0, 1.0, 3.0] {
        let (_, ey) = follows_its_lane(&cam, depth / 3.0, lane);
        assert_eq!(ey.z, 0.0, "in the lane's plane");
    }
}

#[test]
fn along_the_perspective_floor_a_label_lies_flat_and_follows_its_lane() {
    let depth = 0.72;
    let o = OrbitCamera::floor_pose(plot_cam(), A, depth);
    let cam = Camera::Orbit3D(o);
    for lane in [0.0, 2.0] {
        let (_, ey) = follows_its_lane(&cam, depth / 3.0, lane);
        assert!(ey.y.abs() < 1e-9 && ey.z < 0.0, "flat on the floor: {ey:?}");
    }
    // Seen from behind: turned half round, still parallel, left to right and upright.
    let mut behind = o;
    behind.yaw += std::f64::consts::PI;
    let cam = Camera::Orbit3D(behind);
    let (ex, _) = follows_its_lane(&cam, depth / 3.0, 1.0);
    assert!(ex.x < 0.0, "turned: {ex:?}");
}

#[test]
fn a_label_too_small_in_its_plane_is_hidden_never_turned_to_the_camera() {
    // Owner decision 2026-12-01: along the lanes a label never faces the camera; too small in its
    // plane it is hidden (the hover tooltip still names its lane).
    let mut o = OrbitCamera::floor_pose(plot_cam(), A, 0.72);
    o.distance *= 40.0;
    let cam = Camera::Orbit3D(o);
    assert!(
        lane_frame(&cam, CSS, &PLOT, 0.24, 1.0).is_none(),
        "not in its plane"
    );
    let b =
        dash_scene::lane_labels::screen_box(&cam, CSS, &PLOT, 0.24, Orientation::Along, 1.0, 80.0);
    assert_eq!(b, None, "hidden, not facing the camera");
}

fn chunk() -> Arc<dash_wire::Chunk> {
    let mut b = ChunkBuilder::explicit(ChunkId(0x0e1));
    let ts: Vec<f64> = (0..30).map(|k| T0 + 120_000.0 * f64::from(k)).collect();
    for s in 0..4u64 {
        let vs: Vec<f64> = (0..30).map(|k| f64::from(k % 5) + s as f64).collect();
        let meta = SeriesMeta {
            key_hash: 0x0e10 + s,
            labels: vec![("pod".into(), format!("p{s}"))].into(),
        };
        if let Err(e) = b.push_series(meta, Some(&ts), &vs) {
            panic!("{e}");
        }
    }
    Arc::new(b.finish())
}

fn anchors(orientation: Orientation) -> Vec<TextAnchor> {
    let mut spec = LineSpec::new(Unit::None);
    spec.lane_labels = orientation;
    let spec = VisSpec::Line(spec);
    let v = Viewport {
        id: 1,
        frame_id: None,
        css: CSS,
        dpr: 1.0,
        theme: Theme::Dark,
        camera: Camera::Orbit3D(OrbitCamera::oblique_pose(plot_cam(), 2.0, 0.72)),
        spec,
        data: Some(chunk()),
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
    build_frame(&v)
        .list
        .items
        .into_iter()
        .filter_map(|i| match i {
            MarkItem::Text { runs, .. } => Some(runs),
            _ => None,
        })
        .flatten()
        .filter(|r| r.fade && r.scene)
        .map(|r| r.anchor)
        .collect()
}

#[test]
fn the_labels_option_lays_them_along_the_lanes_or_facing_the_camera() {
    let along = anchors(Orientation::Along);
    assert!(!along.is_empty() && along.iter().all(|a| *a == TextAnchor::Lane));
    let facing = anchors(Orientation::Facing);
    assert!(!facing.is_empty() && facing.iter().all(|a| *a == TextAnchor::Billboard));
}

#[test]
fn the_spec_reads_the_labels_option() {
    let j =
        |extra: &str| format!(r#"{{"kind":"line","title":"t","unit":{{"kind":"none"}}{extra}}}"#);
    for (extra, want) in [
        ("", Orientation::Along),
        (r#","laneLabels":"facing""#, Orientation::Facing),
        (r#","laneLabels":"along""#, Orientation::Along),
    ] {
        match VisSpec::from_json(&j(extra)) {
            Ok(VisSpec::Line(l)) => assert_eq!(l.lane_labels, want, "{extra}"),
            other => panic!("{other:?}"),
        }
    }
}
