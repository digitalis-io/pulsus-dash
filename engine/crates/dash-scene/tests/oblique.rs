//! unit:oblique-pose (owner decision 2026-11-30, the waterfall restyled; T27 §4.3, VIZ-085): the
//! default 3D pose of a line is the oblique waterfall. x and y stay parallel to the screen and
//! every lane is offset up and to the right by the same step; the stack fills the plot, the front
//! lane at the bottom left and the deepest lane at the top right, and the offset grows with the
//! lane count. The morph from 2D starts bit-equal to the 2D view.
use dash_scene::camera::{
    Camera, MorphCamera, OrbitCamera, PlotCamera, Projection, YRange, world_to_css,
};
use dash_scene::depth::box_depth;
use dash_scene::{PlotRect, Range64, Size64};
use glam::{DVec2, DVec3};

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

fn plot_cam() -> PlotCamera {
    PlotCamera {
        x: Range64 {
            lo: 0.0,
            hi: 3_600_000.0,
        },
        y: YRange::Auto,
    }
}

fn at(cam: &Camera, p: DVec3) -> DVec2 {
    world_to_css(cam, CSS, &PLOT, p).unwrap_or_else(|| panic!("{p:?} behind"))
}

#[test]
fn the_stack_fills_the_plot_with_equal_lane_offsets() {
    for lanes in [2u32, 4, 30, 200, 2_000] {
        let d = box_depth(lanes);
        let o = OrbitCamera::oblique_pose(plot_cam(), A, d);
        assert!(matches!(o.projection, Projection::Oblique { .. }));
        assert_eq!((o.yaw, o.pitch), (0.0, 0.0));
        let cam = Camera::Orbit3D(o);
        let near = |p: DVec2, q: DVec2| (p - q).length() < 1e-6;
        // The front lane's bottom left and the deepest lane's top right are the plot's corners.
        assert!(
            near(
                at(&cam, DVec3::new(0.0, 0.0, 0.0)),
                DVec2::new(PLOT.x, PLOT.y + PLOT.height)
            ),
            "{lanes}: the front lane at the bottom left"
        );
        assert!(
            near(
                at(&cam, DVec3::new(A, 1.0, d)),
                DVec2::new(PLOT.x + PLOT.width, PLOT.y)
            ),
            "{lanes}: the deepest lane at the top right"
        );
        // x and y parallel to the screen; equal offsets per lane.
        let step = d / f64::from(lanes - 1);
        let p = |k: u32| at(&cam, DVec3::new(0.7, 0.4, step * f64::from(k)));
        let off = p(1) - p(0);
        assert!(off.x > 0.0 && off.y < 0.0, "{lanes}: up and right: {off:?}");
        assert!(((p(lanes - 1) - p(lanes - 2)) - off).length() < 1e-6);
        let (a0, a1) = (
            at(&cam, DVec3::new(0.2, 0.3, d)),
            at(&cam, DVec3::new(1.4, 0.3, d)),
        );
        assert!((a0.y - a1.y).abs() < 1e-9, "{lanes}: x stays horizontal");
    }
    // The stack's offset grows with the lane count; the front lane keeps most of the plot.
    let rise = |lanes: u32| {
        let d = box_depth(lanes);
        let cam = Camera::Orbit3D(OrbitCamera::oblique_pose(plot_cam(), A, d));
        let front = at(&cam, DVec3::new(A, 0.0, 0.0)).x - PLOT.x;
        (
            at(&cam, DVec3::new(0.0, 0.0, 0.0)).y - at(&cam, DVec3::new(0.0, 0.0, d)).y,
            front,
        )
    };
    let (r4, f4) = rise(4);
    let (r30, _) = rise(30);
    let (r200, f200) = rise(200);
    assert!(r4 < r30 && r30 < r200, "{r4} {r30} {r200}");
    // The lanes get shorter with more of them (owner decision 2026-11-30: lane height plus the
    // rise fits the plot).
    let height = |lanes: u32| {
        let cam = Camera::Orbit3D(OrbitCamera::oblique_pose(plot_cam(), A, box_depth(lanes)));
        at(&cam, DVec3::new(0.0, 0.0, 0.0)).y - at(&cam, DVec3::new(0.0, 1.0, 0.0)).y
    };
    let (h4, h40, h1808) = (height(4), height(40), height(1_808));
    assert!(h4 > h40 && h40 > h1808, "{h4} {h40} {h1808}");
    assert!(
        h1808 >= 0.25 * PLOT.height,
        "a lane stays readable: {h1808}"
    );
    assert!(
        f4 >= 0.78 * PLOT.width,
        "4 lanes: the front lane wide: {f4}"
    );
    assert!(
        f200 >= 0.6 * PLOT.width,
        "200 lanes: the front lane wide: {f200}"
    );
}

#[test]
fn the_morph_starts_bit_equal_to_2d_and_ends_on_the_oblique_pose() {
    let o = OrbitCamera::oblique_pose(plot_cam(), A, box_depth(4));
    let flat = Camera::Plot2D(plot_cam()).view_proj_in(CSS, &PLOT);
    let m = |t: f64| {
        Camera::Morph(MorphCamera {
            from: plot_cam(),
            to: o,
            t,
        })
    };
    assert_eq!(
        m(0.0).view_proj_in(CSS, &PLOT).to_cols_array(),
        flat.to_cols_array()
    );
    assert_eq!(
        m(1.0).view_proj_in(CSS, &PLOT).to_cols_array(),
        Camera::Orbit3D(o).view_proj_in(CSS, &PLOT).to_cols_array()
    );
    assert_eq!(m(0.0).waterfall(), 0.0);
    assert_eq!(Camera::Orbit3D(o).waterfall(), 1.0);
}

#[test]
fn the_lanes_are_squeezed_together_and_a_fleet_keeps_its_spacing() {
    // Owner decision 2026-11-30: the waterfall's step about 28 % of the earlier one for a few
    // lanes, the perspective floor a third as deep; a fleet of 200 or more keeps the earlier
    // spacing, so it never collapses into a wall.
    use dash_scene::camera::{floor_z_scale, oblique_rise, oblique_rise_y};
    let earlier_x = |d: f64| (0.15 + 0.12 * d).clamp(0.2, 0.6);
    let earlier_y = |d: f64| (0.25 + 0.5 * d).clamp(0.3, 3.0);
    for lanes in [2u32, 4, 9] {
        let d = box_depth(lanes);
        let (kx, ky) = (
            oblique_rise(d) / earlier_x(d),
            oblique_rise_y(d) / earlier_y(d),
        );
        assert!(
            (0.25..=0.30).contains(&kx) && (0.25..=0.30).contains(&ky),
            "{lanes}: {kx} {ky}"
        );
        assert!((floor_z_scale(d) - 1.0 / 3.0).abs() < 1e-12, "{lanes}");
    }
    for lanes in [200u32, 1_808] {
        let d = box_depth(lanes);
        assert!((oblique_rise_y(d) - earlier_y(d)).abs() < 1e-6, "{lanes}");
        assert!((floor_z_scale(d) - 1.0).abs() < 1e-6, "{lanes}");
    }
    // Between, it eases off.
    let d45 = box_depth(45);
    assert!(floor_z_scale(d45) > 1.0 / 3.0 && floor_z_scale(d45) < 1.0);
}
