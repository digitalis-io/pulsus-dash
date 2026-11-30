//! unit:oblique-pose (#69 Part 1, owner direction on the line's 3D look; T27 §4.3, VIZ-085): the
//! default 3D pose of a line is an oblique waterfall. x and y stay parallel to the screen and depth
//! runs up and to the right, so every lane keeps the same x scale; the morph from 2D starts
//! bit-equal to the 2D view, each lane is offset by the same step, and the reset pose is the
//! oblique one.
use dash_scene::camera::{
    Camera, MorphCamera, OrbitCamera, PlotCamera, Projection, YRange, world_to_css,
};
use dash_scene::{PlotRect, Range64, Size64};
use glam::DVec3;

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

fn plot_cam() -> PlotCamera {
    PlotCamera {
        x: Range64 {
            lo: 0.0,
            hi: 3_600_000.0,
        },
        y: YRange::Auto,
    }
}

fn oblique(depth: f64) -> OrbitCamera {
    OrbitCamera::oblique_pose(plot_cam(), PLOT.width / PLOT.height, depth)
}

#[test]
fn the_oblique_pose_keeps_x_and_y_parallel_to_the_screen() {
    let o = oblique(1.0);
    assert!(matches!(o.projection, Projection::Oblique { .. }));
    assert_eq!((o.yaw, o.pitch), (0.0, 0.0));
    let cam = Camera::Orbit3D(o);
    let at = |p: DVec3| world_to_css(&cam, CSS, &PLOT, p).unwrap_or_else(|| panic!("behind"));
    // Along x at a fixed lane: a horizontal line; along y: a vertical one (same x scale per lane).
    for z in [0.0, 0.5, 1.0] {
        let (a, b) = (at(DVec3::new(0.2, 0.3, z)), at(DVec3::new(1.4, 0.3, z)));
        assert!((a.y - b.y).abs() < 1e-9, "z = {z}: x stays horizontal");
        let c = at(DVec3::new(0.2, 0.9, z));
        assert!((a.x - c.x).abs() < 1e-9, "z = {z}: y stays vertical");
        let w = b.x - a.x;
        let w0 = at(DVec3::new(1.4, 0.3, 0.0)).x - at(DVec3::new(0.2, 0.3, 0.0)).x;
        assert!(
            (w - w0).abs() < 1e-9,
            "z = {z}: every lane has the same x scale"
        );
    }
    // The whole box is on the canvas.
    for x in [0.0, PLOT.width / PLOT.height] {
        for y in [0.0, 1.0] {
            for z in [0.0, 1.0] {
                let p = at(DVec3::new(x, y, z));
                assert!(
                    p.x >= 0.0 && p.x <= CSS.w && p.y >= 0.0 && p.y <= CSS.h,
                    "{p:?}"
                );
            }
        }
    }
}

#[test]
fn lanes_step_up_and_right_by_the_same_offset() {
    let o = oblique(1.0);
    let cam = Camera::Orbit3D(o);
    let at = |z: f64| world_to_css(&cam, CSS, &PLOT, DVec3::new(0.7, 0.4, z)).unwrap_or_default();
    let lanes: Vec<_> = (0..4).map(|k| at(f64::from(k) / 3.0)).collect();
    let step = lanes[1] - lanes[0];
    assert!(
        step.x > 0.0 && step.y < 0.0,
        "up and to the right: {step:?}"
    );
    for w in lanes.windows(2) {
        let d = w[1] - w[0];
        assert!(
            (d - step).length() < 1e-9,
            "equal lane offsets: {d:?} vs {step:?}"
        );
    }
}

#[test]
fn the_morph_starts_bit_equal_to_2d_and_ends_on_the_oblique_pose() {
    let o = oblique(1.0);
    let flat = Camera::Plot2D(plot_cam()).view_proj_in(CSS, &PLOT);
    let m = |t: f64| {
        Camera::Morph(MorphCamera {
            from: plot_cam(),
            to: o,
            t,
        })
        .view_proj_in(CSS, &PLOT)
    };
    assert_eq!(
        m(0.0).to_cols_array(),
        flat.to_cols_array(),
        "t = 0 is the 2D view"
    );
    let end = Camera::Orbit3D(o).view_proj_in(CSS, &PLOT);
    assert_eq!(
        m(1.0).to_cols_array(),
        end.to_cols_array(),
        "t = 1 is the oblique pose"
    );
    // The front lane's points move steadily: no step jumps more than a tenth of the plot.
    let p = DVec3::new(0.5, 0.5, 0.0);
    let mut last = world_to_css(&Camera::Plot2D(plot_cam()), CSS, &PLOT, p).unwrap_or_default();
    for k in 1..=100 {
        let cam = Camera::Morph(MorphCamera {
            from: plot_cam(),
            to: o,
            t: f64::from(k) / 100.0,
        });
        let q = world_to_css(&cam, CSS, &PLOT, p).unwrap_or_default();
        assert!((q - last).length() < 0.1 * PLOT.height, "step {k}");
        last = q;
    }
}

#[test]
fn the_shear_fits_any_box_depth() {
    for d in [0.25, 0.5, 1.0, 1.6] {
        let o = oblique(d);
        let cam = Camera::Orbit3D(o);
        let front = world_to_css(&cam, CSS, &PLOT, DVec3::new(0.0, 0.0, 0.0)).unwrap_or_default();
        let back = world_to_css(&cam, CSS, &PLOT, DVec3::new(0.0, 0.0, d)).unwrap_or_default();
        let off = back - front;
        // The back lane sits up and right by the same share of the plot whatever the depth.
        assert!(off.x > 0.0 && off.y < 0.0, "d = {d}: {off:?}");
        let tilt = (-off.y / off.x).atan().to_degrees();
        assert!(
            (tilt - 45.0).abs() < 1e-6,
            "d = {d}: the cabinet angle, {tilt}"
        );
    }
}
