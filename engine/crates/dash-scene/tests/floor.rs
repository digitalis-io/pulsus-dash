//! unit:floor-pose (owner decision 2026-11-30, superseding the oblique waterfall; T27 §4.3,
//! VIZ-085): the default 3D pose of a line is a perspective scene on a level floor. The camera
//! sits above the floor and looks down 20–25° with a slight yaw; every lane stands on the same
//! floor (no rise toward the back), the floor recedes, the scene fills the plot, the lane spacing
//! scales with the lane count, and the morph from 2D starts bit-equal to the 2D view.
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

fn floor(depth: f64) -> OrbitCamera {
    OrbitCamera::floor_pose(plot_cam(), A, depth)
}

fn at(cam: &Camera, p: DVec3) -> DVec2 {
    world_to_css(cam, CSS, &PLOT, p).unwrap_or_else(|| panic!("{p:?} behind the eye"))
}

#[test]
fn the_floor_pose_is_a_level_perspective_floor() {
    let o = floor(box_depth(4));
    assert!(matches!(o.projection, Projection::Upright { .. }), "{o:?}");
    let pitch = o.pitch.to_degrees();
    assert!((20.0..=25.0).contains(&pitch), "looks down 20–25°: {pitch}");
    let yaw = o.yaw.to_degrees().abs();
    assert!((5.0..=25.0).contains(&yaw), "a slight yaw: {yaw}");
    // The eye is above the floor (y = 0).
    let f = o.rotation() * DVec3::Z;
    let eye = o.target - f * o.distance;
    assert!(eye.y > 0.0, "the eye above the floor: {eye:?}");
    let d = o.depth;
    let cam = Camera::Orbit3D(o);
    // The floor recedes: the back edge is higher on screen and narrower than the front edge, and
    // the depth edges converge (no parallel cabinet offset).
    let (f0, f1) = (
        at(&cam, DVec3::new(0.0, 0.0, 0.0)),
        at(&cam, DVec3::new(A, 0.0, 0.0)),
    );
    let (b0, b1) = (
        at(&cam, DVec3::new(0.0, 0.0, d)),
        at(&cam, DVec3::new(A, 0.0, d)),
    );
    assert!(
        b0.y < f0.y && b1.y < f1.y,
        "the back edge above the front edge"
    );
    assert!(
        (b1 - b0).length() < (f1 - f0).length() - 1.0,
        "the back edge narrower"
    );
    // A lane stands on the floor at every depth: its baseline is the floor's line at its z, and
    // a vertical of one plot height shrinks with distance (one projection, no shear by depth).
    let tall = |z: f64| {
        (at(&cam, DVec3::new(A / 2.0, 1.0, z)) - at(&cam, DVec3::new(A / 2.0, 0.0, z))).length()
    };
    assert!(tall(d) < tall(0.0), "back lanes are farther away");
    // The value axis (the front lane's left edge) stays exactly vertical (the lens shift).
    let (l0, l1) = (
        at(&cam, DVec3::new(0.0, 0.0, 0.0)),
        at(&cam, DVec3::new(0.0, 1.0, 0.0)),
    );
    let lean = ((l1.x - l0.x) / (l0.y - l1.y)).atan().to_degrees().abs();
    assert!(lean < 1e-6, "the value axis vertical: {lean}°");
}

#[test]
fn the_scene_fills_the_plot() {
    for lanes in [2u32, 4, 30, 200, 2_000] {
        let d = box_depth(lanes);
        let cam = Camera::Orbit3D(floor(d));
        let mut lo = DVec2::splat(f64::INFINITY);
        let mut hi = DVec2::splat(f64::NEG_INFINITY);
        for x in [0.0, A] {
            for y in [0.0, 1.0] {
                for z in [0.0, d] {
                    let q = at(&cam, DVec3::new(x, y, z));
                    lo = lo.min(q);
                    hi = hi.max(q);
                }
            }
        }
        let (px, py) = (PLOT.x, PLOT.y);
        assert!(
            lo.x >= px - 0.5 && hi.x <= px + PLOT.width + 0.5,
            "{lanes}: inside the plot in x: {lo:?} {hi:?}"
        );
        assert!(
            lo.y >= py - 0.5 && hi.y <= py + PLOT.height + 0.5,
            "{lanes}: inside the plot in y: {lo:?} {hi:?}"
        );
        let fills_x = hi.x - lo.x >= 0.98 * PLOT.width;
        let fills_y = hi.y - lo.y >= 0.98 * PLOT.height;
        assert!(fills_x || fills_y, "{lanes}: fills the plot: {lo:?} {hi:?}");
        let front = at(&cam, DVec3::new(A, 0.0, 0.0)).x - at(&cam, DVec3::new(0.0, 0.0, 0.0)).x;
        assert!(
            front >= 0.55 * PLOT.width,
            "{lanes}: the front lane keeps most of the width: {front}"
        );
    }
}

#[test]
fn the_lane_spacing_scales_with_the_lane_count() {
    // Adjacent baselines' screen distance at the front, and the stack's depth on screen.
    let spread = |lanes: u32| {
        let d = box_depth(lanes);
        let cam = Camera::Orbit3D(floor(d));
        let step = d / f64::from(lanes - 1);
        let p = |z: f64| at(&cam, DVec3::new(A / 2.0, 0.0, z));
        ((p(step) - p(0.0)).length(), (p(d) - p(0.0)).length())
    };
    let (step4, stack4) = spread(4);
    // Owner decision 2026-11-30: a few lanes squeezed into a compact block, still apart.
    assert!(
        (0.025 * PLOT.height..=0.06 * PLOT.height).contains(&step4),
        "4 lanes are a compact block: {step4}"
    );
    let (_, stack30) = spread(30);
    let (step200, stack200) = spread(200);
    assert!(
        stack30 > stack4 && stack200 > stack30,
        "{stack4} {stack30} {stack200}"
    );
    assert!(
        stack200 >= 0.3 * PLOT.height,
        "200 lanes do not collapse: {stack200}"
    );
    assert!(step200 >= 0.5, "200 lanes stay apart: {step200}");
}

#[test]
fn the_morph_starts_bit_equal_to_2d_and_ends_on_the_floor_pose() {
    let o = floor(box_depth(4));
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
        flat.to_cols_array(),
        "t = 0 is the 2D view"
    );
    assert_eq!(m(0.0).floor(), 0.0, "no lane styling at t = 0");
    let end = Camera::Orbit3D(o);
    assert_eq!(
        m(1.0).view_proj_in(CSS, &PLOT).to_cols_array(),
        end.view_proj_in(CSS, &PLOT).to_cols_array(),
        "t = 1 is the floor pose"
    );
    assert_eq!(end.floor(), 1.0, "the depth fade at the floor pose");
    assert_eq!(end.waterfall(), 0.0, "not the waterfall's palette");
    assert!((m(0.4).floor() - 0.4).abs() < 1e-12);
    // The front lane's points move steadily.
    let p = DVec3::new(0.5, 0.5, 0.0);
    let mut last = at(&Camera::Plot2D(plot_cam()), p);
    for k in 1..=100 {
        let q = at(&m(f64::from(k) / 100.0), p);
        assert!((q - last).length() < 0.1 * PLOT.height, "step {k}");
        last = q;
    }
    // A front pose (orthographic, no rotation) has no lane styling: it is the 2D picture.
    let mut front = o;
    front.projection = Projection::Orthographic { half_height: 0.5 };
    front.yaw = 0.0;
    front.pitch = 0.0;
    assert_eq!(Camera::Orbit3D(front).waterfall(), 0.0);
    assert_eq!(Camera::Orbit3D(front).floor(), 0.0);
}
