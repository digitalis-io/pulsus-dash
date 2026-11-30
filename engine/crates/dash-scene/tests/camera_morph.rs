//! unit:camera-morph-ends, unit:camera-morph-path (#69 Part 1, plan §3.2, §5): the morph between
//! the 2D plot and an orbit is bit-equal to both endpoints at t = 0 and t = 1, continuous next to
//! them, and moves every corner of the world box steadily along its path.
//!
//! The frame is 1 000 × 600 CSS px at DPR 1 with the plot filling it, so a = 1.6667 and the box is
//! x ∈ [0, a], y ∈ [0, 1], z ∈ [0, 1]. C1 frames the z = 0 plane exactly as the 2D view does
//! (distance · tan 22.5° = ½); C2 is the default pose; C3 is close inside the box; C4 orthographic;
//! C5 looks almost straight down.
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
    x: 0.0,
    y: 0.0,
    width: 1000.0,
    height: 600.0,
};
const A: f64 = 1000.0 / 600.0;

fn plot_cam() -> PlotCamera {
    PlotCamera {
        x: Range64 {
            lo: 0.0,
            hi: 3_600_000.0,
        },
        y: YRange::Auto,
    }
}

fn orbit(
    yaw: f64,
    pitch: f64,
    distance: f64,
    target: DVec3,
    projection: Projection,
) -> OrbitCamera {
    OrbitCamera {
        plot: plot_cam(),
        yaw: yaw.to_radians(),
        pitch: pitch.to_radians(),
        distance,
        target,
        projection,
        depth: 1.0,
    }
}

fn cases() -> Vec<(&'static str, OrbitCamera)> {
    let persp = Projection::Perspective {
        fov_y: 45f64.to_radians(),
    };
    let centre = DVec3::new(A / 2.0, 0.5, 0.5);
    vec![
        (
            "C1",
            orbit(0.0, 0.0, 1.2071, DVec3::new(A / 2.0, 0.5, 0.0), persp),
        ),
        ("C2", orbit(-30.0, 20.0, 2.0, centre, persp)),
        (
            "C3",
            orbit(-30.0, 20.0, 0.25, DVec3::new(0.4, 0.7, 0.5), persp),
        ),
        (
            "C4",
            orbit(
                -60.0,
                40.0,
                2.0,
                centre,
                Projection::Orthographic { half_height: 1.0 },
            ),
        ),
        ("C5", orbit(0.0, 89.0, 2.5, centre, persp)),
    ]
}

fn corners() -> Vec<DVec3> {
    let mut out = Vec::new();
    for x in [0.0, A] {
        for y in [0.0, 1.0] {
            for z in [0.0, 1.0] {
                out.push(DVec3::new(x, y, z));
            }
        }
    }
    out
}

fn morph(to: OrbitCamera, t: f64) -> Camera {
    Camera::Morph(MorphCamera {
        from: plot_cam(),
        to,
        t,
    })
}

fn bits(c: &Camera) -> Vec<u64> {
    c.view_proj_in(CSS, &PLOT)
        .to_cols_array()
        .iter()
        .map(|v| v.to_bits())
        .collect()
}

/// Each corner's CSS px where it is on the canvas, else None: behind the eye, or off the canvas (a
/// corner next to the eye plane of C3, inside the box, maps arbitrarily far and fast).
fn px(c: &Camera) -> Vec<Option<glam::DVec2>> {
    corners()
        .into_iter()
        .map(|p| {
            world_to_css(c, CSS, &PLOT, p)
                .filter(|q| (0.0..=CSS.w).contains(&q.x) && (0.0..=CSS.h).contains(&q.y))
        })
        .collect()
}

/// The largest corner move between two cameras, over the corners in front of both.
fn moved(a: &Camera, b: &Camera) -> f64 {
    px(a)
        .into_iter()
        .zip(px(b))
        .filter_map(|(p, q)| Some(p?.distance(q?)))
        .fold(0.0, f64::max)
}

#[test]
fn morph_ends_are_bit_equal() {
    for (name, to) in cases() {
        let flat = Camera::Plot2D(plot_cam());
        let flat_bits: Vec<u64> = flat
            .view_proj(CSS)
            .to_cols_array()
            .iter()
            .map(|v| v.to_bits())
            .collect();
        assert_eq!(bits(&morph(to, 0.0)), flat_bits, "{name}: t = 0");
        assert_eq!(
            bits(&morph(to, 1.0)),
            bits(&Camera::Orbit3D(to)),
            "{name}: t = 1"
        );
        // Every corner of the box is on the canvas of the 2D view.
        assert!(px(&flat).iter().all(Option::is_some), "{name}: 2D corners");
    }
}

#[test]
fn morph_is_continuous_next_to_its_ends() {
    for (name, to) in cases() {
        let d0 = moved(&morph(to, 0.0), &morph(to, 1e-4));
        assert!(d0 <= 0.5, "{name}: {d0} px between t = 0 and 1e-4");
        let d1 = moved(&morph(to, 1.0 - 1e-4), &morph(to, 1.0));
        assert!(d1 <= 0.5, "{name}: {d1} px between t = 1 − 1e-4 and 1");
    }
}

#[test]
fn morph_path_is_steady() {
    const STEPS: usize = 1000;
    for (name, to) in cases() {
        let frames: Vec<Vec<Option<glam::DVec2>>> = (0..=STEPS)
            .map(|k| px(&morph(to, k as f64 / STEPS as f64)))
            .collect();
        for c in 0..corners().len() {
            let steps: Vec<f64> = frames
                .windows(2)
                .filter_map(|w| Some(w[0][c]?.distance(w[1][c]?)))
                .collect();
            let path: f64 = steps.iter().sum();
            let limit = 3.0 * path / STEPS as f64 + 0.5;
            let worst = steps.iter().copied().fold(0.0, f64::max);
            let at = steps.iter().position(|s| *s == worst);
            assert!(
                worst <= limit,
                "{name}: corner {c} moves {worst} px in one step {at:?} (limit {limit}, path {path})"
            );
        }
    }
}

#[test]
fn default_pose_fits_the_box() {
    let o = OrbitCamera::default_pose(plot_cam(), A, 1.0);
    assert!(
        (o.yaw - (-30f64).to_radians()).abs() < 1e-12,
        "yaw {}",
        o.yaw
    );
    assert!(
        (o.pitch - 20f64.to_radians()).abs() < 1e-12,
        "pitch {}",
        o.pitch
    );
    assert_eq!(o.target, DVec3::new(A / 2.0, 0.5, 0.5));
    assert!(
        matches!(o.projection, Projection::Perspective { fov_y } if (fov_y - 45f64.to_radians()).abs() < 1e-12)
    );
    for p in px(&Camera::Orbit3D(o)) {
        let p = p.unwrap_or(glam::DVec2::splat(f64::NAN));
        assert!(
            (0.0..=CSS.w).contains(&p.x) && (0.0..=CSS.h).contains(&p.y),
            "corner at {p} is outside the plot"
        );
    }
}
