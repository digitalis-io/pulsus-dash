//! unit:camera-pan (owner request 2026-12-01; T27 §4.3): the 3D pan is a target offset. Under the
//! engine's view matrix a pan of (dx, dy) CSS px moves every point at the target's depth by exactly
//! (dx, dy) on the canvas, in each projection the 3D view uses, and leaves the camera's angles,
//! distance and projection unchanged (the main thread's `panPose` is the same arithmetic).
use dash_scene::camera::{
    Camera, OrbitCamera, PlotCamera, Projection, YRange, floor_z_scale, world_to_css,
};
use dash_scene::{PlotRect, Range64, Size64};
use glam::{DQuat, DVec2, DVec3};

const CSS: Size64 = Size64 {
    w: 1000.0,
    h: 600.0,
};
const PLOT: PlotRect = PlotRect {
    x: 60.0,
    y: 10.0,
    width: 920.0,
    height: 560.0,
};
const A: f64 = 920.0 / 560.0;
const DEPTH: f64 = 1.6;

fn plot_cam() -> PlotCamera {
    PlotCamera {
        x: Range64 {
            lo: 0.0,
            hi: 3_600_000.0,
        },
        y: YRange::Auto,
    }
}

fn at(o: &OrbitCamera, p: DVec3) -> DVec2 {
    world_to_css(&Camera::Orbit3D(*o), CSS, &PLOT, p)
        .unwrap_or_else(|| panic!("{p:?} behind the eye"))
}

/// World points at the target's depth, in the view plane the pan moves (the upright view's image
/// plane is level: its pitch is a lens shift), mapped back out of the floor's depth squeeze.
fn plane_points(o: &OrbitCamera) -> Vec<DVec3> {
    let (q, zs) = match o.projection {
        Projection::Upright { .. } => (DQuat::from_rotation_y(o.yaw), floor_z_scale(o.depth)),
        _ => (o.rotation(), 1.0),
    };
    let mut out = Vec::new();
    for (a, b) in [(0.0, 0.0), (0.3, -0.2), (-0.5, 0.25), (0.1, 0.4)] {
        let p = o.target + q * DVec3::X * a + q * DVec3::Y * b;
        out.push(DVec3::new(p.x, p.y, p.z / zs));
    }
    out
}

fn poses() -> Vec<(&'static str, OrbitCamera)> {
    let default = OrbitCamera::default_pose(plot_cam(), A, DEPTH);
    vec![
        ("perspective", default),
        ("upright", OrbitCamera::floor_pose(plot_cam(), A, DEPTH)),
        (
            "orthographic",
            OrbitCamera {
                projection: Projection::Orthographic { half_height: 0.8 },
                ..default
            },
        ),
    ]
}

#[test]
fn a_pan_moves_the_target_plane_one_to_one() {
    for (name, o) in poses() {
        for (dx, dy) in [(37.0, -21.0), (-140.0, 85.0), (0.25, 3.5)] {
            let next = o.pan(dx, dy, PLOT.height);
            for w in plane_points(&o) {
                let (b, a) = (at(&o, w), at(&next, w));
                let moved = a - b;
                assert!(
                    (moved - DVec2::new(dx, dy)).length() < 1e-6,
                    "{name}: ({dx}, {dy}) moved {w:?} by {moved:?}"
                );
            }
        }
    }
}

#[test]
fn a_pan_keeps_the_angles_distance_and_projection() {
    for (name, o) in poses() {
        let next = o.pan(120.0, -45.0, PLOT.height);
        assert_eq!(next.yaw, o.yaw, "{name}");
        assert_eq!(next.pitch, o.pitch, "{name}");
        assert_eq!(next.distance, o.distance, "{name}");
        assert_eq!(next.projection, o.projection, "{name}");
        assert_eq!(next.depth, o.depth, "{name}");
        assert_ne!(next.target, o.target, "{name}: the target moved");
    }
}
