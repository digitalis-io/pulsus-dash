//! Cameras (D-CAM) and the camera primitives, bit-equal to #93's `camera.ts` (plan #68 A.10).
//! No gesture policy lives here (D-GESTURE).

use dash_scales::Range64;

use crate::Size64;
use crate::spec::VisSpec;
use crate::summary::TimeWindow;

/// The view of one viewport (#69 Part 1, plan §3.2): the 2D plot, the 3D orbit, or the morph
/// between them.
#[derive(Clone, Copy, Debug, PartialEq)]
pub enum Camera {
    Plot2D(PlotCamera),
    Orbit3D(OrbitCamera),
    Morph(MorphCamera),
}

/// The 3D camera (T27-012): an orbit about `target` in the world box x ∈ [0, a], y ∈ [0, 1],
/// z ∈ [0, depth] (a = plot width / height), with the 2D camera it views.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct OrbitCamera {
    pub plot: PlotCamera,
    /// Radians about +y; 0 looks along +z (into the lanes).
    pub yaw: f64,
    /// Radians; positive looks down.
    pub pitch: f64,
    pub distance: f64,
    pub target: glam::DVec3,
    pub projection: Projection,
    /// The world box's depth.
    pub depth: f64,
}

#[derive(Clone, Copy, Debug, PartialEq)]
pub enum Projection {
    Perspective {
        fov_y: f64,
    },
    Orthographic {
        half_height: f64,
    },
    /// The line's default (owner direction, #69 Part 1; VIZ-085): orthographic, with depth
    /// sheared up and to the right ([`oblique_shear`]) so x and y stay parallel to the screen.
    Oblique {
        half_height: f64,
    },
    /// The line's perspective view (owner decision 2026-11-30): perspective with the pitch taken
    /// by a vertical lens shift instead of tilting the image plane, so vertical lines (the value
    /// axis) stay vertical while the view looks down on the floor.
    Upright {
        fov_y: f64,
    },
}

/// The morph between the 2D plot (`from`) and an orbit (`to`); `t` is the eased progress.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct MorphCamera {
    pub from: PlotCamera,
    pub to: OrbitCamera,
    pub t: f64,
}

impl OrbitCamera {
    /// The default pose (T27-012): perspective 45°, yaw −30°, pitch 20°, the box centre, and the
    /// distance that fits the box's eight corners inside 92 % of the plot.
    pub fn default_pose(plot: PlotCamera, aspect: f64, depth: f64) -> Self {
        let mut o = Self {
            plot,
            yaw: (-30f64).to_radians(),
            pitch: 20f64.to_radians(),
            distance: 1.0,
            target: glam::DVec3::new(aspect / 2.0, 0.5, depth / 2.0),
            projection: Projection::Perspective {
                fov_y: 45f64.to_radians(),
            },
            depth,
        };
        o.distance = fit_distance(&o, aspect, 0.92);
        o
    }

    /// The line's perspective view (owner decision 2026-11-30; T27 §4.3): a level floor that
    /// recedes in depth, seen from slightly above ([`FLOOR_PITCH_DEG`] down, [`FLOOR_YAW_DEG`]
    /// round) through a [`FLOOR_FOV_DEG`] lens, the box centred and fitted to fill the plot.
    pub fn floor_pose(plot: PlotCamera, aspect: f64, depth: f64) -> Self {
        let mut o = Self {
            plot,
            yaw: FLOOR_YAW_DEG.to_radians(),
            pitch: FLOOR_PITCH_DEG.to_radians(),
            distance: 1.0,
            target: glam::DVec3::new(aspect / 2.0, 0.5, depth * floor_z_scale(depth) / 2.0),
            projection: Projection::Upright {
                fov_y: FLOOR_FOV_DEG.to_radians(),
            },
            depth,
        };
        // Fit, then centre the box's projection on the plot, a few times over (the projection's
        // centre is not the box's under perspective); a last fit fills the plot.
        for _ in 0..8 {
            o.distance = fit_distance(&o, aspect, 1.0);
            let m = pose_matrix(&Pose::of(&o), aspect, depth);
            let (mut lo, mut hi) = (
                glam::DVec2::splat(f64::INFINITY),
                glam::DVec2::splat(-f64::INFINITY),
            );
            for k in box_corners(aspect, depth) {
                let q = m * k.extend(1.0);
                let n = glam::DVec2::new(q.x / q.w, q.y / q.w);
                lo = lo.min(n);
                hi = hi.max(n);
            }
            let c = (lo + hi) / 2.0;
            let s = o.scale();
            let q = o.rotation();
            o.target += q * glam::DVec3::X * (c.x * s * aspect) + q * glam::DVec3::Y * (c.y * s);
        }
        o.distance = fit_distance(&o, aspect, 1.0);
        o
    }

    /// The default pose of a line (owner decision 2026-11-30, the waterfall restyled; T27 §4.3,
    /// VIZ-085): an oblique waterfall. No rotation; the box sheared by [`oblique_shear`] fills the
    /// plot, the front lane's bottom left at the plot's bottom left and the deepest lane's top
    /// right at its top right, so every lane keeps the same x and value scales.
    pub fn oblique_pose(plot: PlotCamera, aspect: f64, depth: f64) -> Self {
        let (rx, ry) = (oblique_rise(depth), oblique_rise_y(depth));
        let (w, h) = (aspect * (1.0 + rx), 1.0 + ry);
        let half = (1.0 + rx) / 2.0;
        Self {
            plot,
            yaw: 0.0,
            pitch: 0.0,
            distance: 1.0,
            target: glam::DVec3::new(w / 2.0, h / 2.0, 0.0),
            projection: Projection::Oblique { half_height: half },
            depth,
        }
    }

    /// The pose's half-height s at the target: `distance · tan(fov/2)` or `half_height`.
    pub fn scale(&self) -> f64 {
        match self.projection {
            Projection::Perspective { fov_y } | Projection::Upright { fov_y } => {
                self.distance * (fov_y / 2.0).tan()
            }
            Projection::Orthographic { half_height } | Projection::Oblique { half_height } => {
                half_height
            }
        }
    }

    /// The pose panned by (dx, dy) CSS px of a plot `plot_height` px tall (owner decision
    /// 2026-12-01, T27 §4.3): the camera and its target move together, parallel to the view plane,
    /// so every point at the target's depth moves by exactly (dx, dy) on the canvas; the angles,
    /// distance and projection are unchanged. The upright view's image plane is level (its pitch
    /// is a lens shift): it pans along its level right and world up. The main thread's `panPose`
    /// is the same arithmetic; a pan reaches the engine as the View record's target.
    pub fn pan(&self, dx: f64, dy: f64, plot_height: f64) -> Self {
        if plot_height.is_nan() || plot_height <= 0.0 {
            return *self;
        }
        let (q, k, stretch) = match self.projection {
            Projection::Upright { fov_y } => (
                glam::DQuat::from_rotation_y(self.yaw),
                2.0 * self.distance * self.pitch.cos() * (fov_y / 2.0).tan() / plot_height,
                1.0,
            ),
            Projection::Oblique { .. } => (
                self.rotation(),
                2.0 * self.scale() / plot_height,
                oblique_stretch(self.depth),
            ),
            Projection::Perspective { .. } | Projection::Orthographic { .. } => {
                (self.rotation(), 2.0 * self.scale() / plot_height, 1.0)
            }
        };
        let mut o = *self;
        o.target += q * glam::DVec3::Y * (dy * k / stretch) - q * glam::DVec3::X * (dx * k);
        o
    }

    /// The rotation of the pose: yaw about +y, then pitch about the camera's x.
    pub fn rotation(&self) -> glam::DQuat {
        glam::DQuat::from_rotation_y(self.yaw) * glam::DQuat::from_rotation_x(self.pitch)
    }
}

/// The perspective view's camera (owner decision 2026-11-30): looking down this far, turned this
/// far (depth recedes to the right), through this vertical field of view.
pub const FLOOR_PITCH_DEG: f64 = 20.0;
pub const FLOOR_YAW_DEG: f64 = 10.0;
pub const FLOOR_FOV_DEG: f64 = 24.0;

/// How far the deepest lane sits up and to the right of the front lane in the oblique pose, as a
/// share of the front lane's height (and width): more for a deeper box (more lanes), so a few
/// lanes keep a wide front lane and a fleet still spreads (owner decision 2026-11-30).
pub fn oblique_rise(depth: f64) -> f64 {
    (0.15 + 0.12 * depth).clamp(0.2, 0.6) * squeeze(depth, WATERFALL_SQUEEZE)
}

/// The share of the earlier lane step the waterfall keeps for a few lanes (owner decision
/// 2026-11-30: the lanes squeezed together, a lane's peaks over the lanes behind it).
pub const WATERFALL_SQUEEZE: f64 = 0.28;

/// The share of the earlier floor depth the perspective view keeps for a few lanes (owner decision
/// 2026-11-30: a compact block, not a long runway).
pub const FLOOR_SQUEEZE: f64 = 1.0 / 3.0;

/// The box depth from which a fleet keeps the earlier spacing (`box_depth(200)`): the squeeze
/// eases off between nine lanes and two hundred, so a fleet never collapses into a wall.
const FLEET_DEPTH: f64 = 2.840_437_1;

/// `few` for up to nine lanes (a box depth of 1.6), rising to 1 at two hundred lanes.
pub fn squeeze(depth: f64, few: f64) -> f64 {
    let t = ((depth - 1.6) / (FLEET_DEPTH - 1.6)).clamp(0.0, 1.0);
    few + (1.0 - few) * t
}

/// The perspective view's depth scale of the world box (owner decision 2026-11-30).
pub fn floor_z_scale(depth: f64) -> f64 {
    squeeze(depth, FLOOR_SQUEEZE)
}

/// The oblique pose's shear per unit of depth, in plot widths (x) and plot heights (y): the
/// deepest lane [`oblique_rise`] up and as far right, whatever the box's depth. World x is
/// `shear.x · aspect` per unit of depth.
pub fn oblique_shear(depth: f64) -> glam::DVec2 {
    let d = depth.max(1e-6);
    glam::DVec2::new(oblique_rise(depth) / d, oblique_rise_y(depth) / d)
}

/// How far the deepest lane sits above the front lane in the oblique pose, as a share of a lane's
/// height (owner decision 2026-11-30): more for more lanes, so the lanes get shorter and the stack
/// stays readable (a spectral waterfall); the front lane's height is `1 / (1 + rise_y)` of the plot.
pub fn oblique_rise_y(depth: f64) -> f64 {
    (0.25 + 0.5 * depth).clamp(0.3, 3.0) * squeeze(depth, WATERFALL_SQUEEZE)
}

/// The oblique pose's vertical scale against its horizontal one: the lanes' amplitude.
fn oblique_stretch(depth: f64) -> f64 {
    (1.0 + oblique_rise(depth)) / (1.0 + oblique_rise_y(depth))
}

/// The smallest distance at which every box corner is inside `margin` of NDC (bisection).
fn fit_distance(o: &OrbitCamera, aspect: f64, margin: f64) -> f64 {
    let fits = |d: f64| {
        let mut c = *o;
        c.distance = d;
        let pose = Pose::of(&c);
        let m = pose_matrix(&pose, aspect, o.depth);
        box_corners(aspect, o.depth).iter().all(|p| {
            let q = m * p.extend(1.0);
            q.w > 1e-9 && (q.x / q.w).abs() <= margin && (q.y / q.w).abs() <= margin
        })
    };
    let (mut lo, mut hi) = (0.01, 1000.0);
    if !fits(hi) {
        return hi;
    }
    for _ in 0..64 {
        let mid = 0.5 * (lo + hi);
        if fits(mid) {
            hi = mid;
        } else {
            lo = mid;
        }
    }
    hi
}

/// The eight corners of the world box.
fn box_corners(a: f64, depth: f64) -> [glam::DVec3; 8] {
    let mut out = [glam::DVec3::ZERO; 8];
    for (i, c) in out.iter_mut().enumerate() {
        *c = glam::DVec3::new(
            if i & 1 == 0 { 0.0 } else { a },
            if i & 2 == 0 { 0.0 } else { 1.0 },
            if i & 4 == 0 { 0.0 } else { depth },
        );
    }
    out
}

/// How far before the front lane and past the back lane, of the box's depth, the depth range
/// reaches (#410 part 2): a bar's M11 box is `MARK_BOX_DEPTH` lanes deep centred on its lane, and a
/// lane is at most the box's depth from the next, so no box is cut by the near or far plane.
const MARKS_REACH: f64 = 0.3;

/// The box's corners with the marks' reach in depth ([`MARKS_REACH`]): the depth range's.
fn reach_corners(a: f64, depth: f64) -> [glam::DVec3; 8] {
    box_corners(a, depth).map(|mut c| {
        c.z = if c.z > 0.0 {
            depth * (1.0 + MARKS_REACH)
        } else {
            -depth * MARKS_REACH
        };
        c
    })
}

/// A camera pose (plan §3.2): rotation, centre, half-height at the centre, projection.
#[derive(Clone, Copy, Debug, PartialEq)]
struct Pose {
    q: glam::DQuat,
    c: glam::DVec3,
    s: f64,
    /// None: orthographic; Some(fov): perspective.
    fov: Option<f64>,
    /// The oblique shear (world x, y per unit of z); zero for the other projections.
    shear: glam::DVec2,
    /// The upright view's vertical lens shift, NDC (0 for the other projections).
    shift: f64,
    /// The vertical scale against the horizontal (the oblique waterfall's lane amplitude; 1 else).
    stretch: f64,
    /// The world box's depth scale (the perspective view's squeeze; 1 else).
    zscale: f64,
}

/// Below this field of view the perspective morph uses its orthographic limit (≤ 0.25 px apart at
/// 1 000 px for a box one plot height deep).
const ORTHO_LIMIT: f64 = 1e-3;

impl Pose {
    fn of(o: &OrbitCamera) -> Self {
        if let Projection::Upright { fov_y } = o.projection {
            // The pitched camera's eye, looking level (yaw only) at the point ahead of it as far as
            // the target is along the level; the pitch becomes the lens shift.
            let f = o.rotation() * glam::DVec3::Z;
            let eye = o.target - f * o.distance;
            let q = glam::DQuat::from_rotation_y(o.yaw);
            let level = o.distance * o.pitch.cos();
            let tan = (fov_y / 2.0).tan();
            return Self {
                q,
                c: eye + q * glam::DVec3::Z * level,
                s: level * tan,
                fov: Some(fov_y),
                shear: glam::DVec2::ZERO,
                shift: o.pitch.tan() / tan,
                stretch: 1.0,
                zscale: floor_z_scale(o.depth),
            };
        }
        Self {
            q: o.rotation(),
            c: o.target,
            s: o.scale(),
            fov: match o.projection {
                Projection::Perspective { fov_y } | Projection::Upright { fov_y } => Some(fov_y),
                Projection::Orthographic { .. } | Projection::Oblique { .. } => None,
            },
            shear: match o.projection {
                Projection::Oblique { .. } => oblique_shear(o.depth),
                _ => glam::DVec2::ZERO,
            },
            shift: 0.0,
            stretch: match o.projection {
                Projection::Oblique { .. } => oblique_stretch(o.depth),
                _ => 1.0,
            },
            zscale: 1.0,
        }
    }

    /// The 2D endpoint: identity, the plot's centre at z = 0, half-height ½, orthographic.
    fn flat(a: f64) -> Self {
        Self {
            q: glam::DQuat::IDENTITY,
            c: glam::DVec3::new(a / 2.0, 0.5, 0.0),
            s: 0.5,
            fov: None,
            shear: glam::DVec2::ZERO,
            shift: 0.0,
            stretch: 1.0,
            zscale: 1.0,
        }
    }

    /// The morph's pose at eased progress t.
    fn morph(a: f64, to: &OrbitCamera, t: f64) -> Self {
        let from = Self::flat(a);
        let end = Self::of(to);
        let fov = end.fov.map(|f| t * f).filter(|f| *f >= ORTHO_LIMIT);
        Self {
            q: from.q.slerp(end.q, t),
            c: from.c.lerp(end.c, t),
            s: from.s.powf(1.0 - t) * end.s.powf(t),
            fov,
            shear: end.shear * t,
            shift: end.shift * t,
            stretch: 1.0 + (end.stretch - 1.0) * t,
            zscale: 1.0 + (end.zscale - 1.0) * t,
        }
    }
}

/// World → NDC of the plot's viewport (x, y ∈ [−1, 1], z ∈ [0, 1]) for `pose`; the near and far
/// planes bound the box.
fn pose_matrix(p: &Pose, a: f64, depth: f64) -> glam::DMat4 {
    // The oblique shear first (world z moves x and y); identity for the other projections.
    // And the perspective view's depth squeeze (world z scaled).
    let shear = glam::DMat4::from_cols(
        glam::DVec4::X,
        glam::DVec4::Y,
        glam::DVec4::new(p.shear.x * a, p.shear.y, p.zscale, 0.0),
        glam::DVec4::W,
    );
    let sheared = p.shear != glam::DVec2::ZERO || p.zscale != 1.0;
    let m = pose_matrix_unsheared(
        p,
        a,
        reach_corners(a, depth).map(|k| shear.transform_point3(k)),
    );
    if sheared { m * shear } else { m }
}

fn pose_matrix_unsheared(p: &Pose, a: f64, corners: [glam::DVec3; 8]) -> glam::DMat4 {
    let r = p.q * glam::DVec3::X;
    let u = p.q * glam::DVec3::Y;
    let f = p.q * glam::DVec3::Z;
    match p.fov {
        None => {
            // View axes (right, up, forward) about the centre.
            let view = glam::DMat4::from_cols(
                glam::DVec4::new(r.x, u.x, f.x, 0.0),
                glam::DVec4::new(r.y, u.y, f.y, 0.0),
                glam::DVec4::new(r.z, u.z, f.z, 0.0),
                glam::DVec4::new(-r.dot(p.c), -u.dot(p.c), -f.dot(p.c), 1.0),
            );
            let (mut zn, mut zf) = (f64::INFINITY, f64::NEG_INFINITY);
            for k in &corners {
                let z = (*k - p.c).dot(f);
                zn = zn.min(z);
                zf = zf.max(z);
            }
            let pad = 0.05 * (zf - zn).max(1e-6);
            let (zn, zf) = (zn - pad, zf + pad);
            let proj = glam::DMat4::from_cols(
                glam::DVec4::new(1.0 / (p.s * a), 0.0, 0.0, 0.0),
                glam::DVec4::new(0.0, p.stretch / p.s, 0.0, 0.0),
                glam::DVec4::new(0.0, 0.0, 1.0 / (zf - zn), 0.0),
                glam::DVec4::new(0.0, 0.0, -zn / (zf - zn), 1.0),
            );
            proj * view
        }
        Some(fov) => {
            let tan = (fov / 2.0).tan();
            let eye = p.c - f * (p.s / tan);
            let view = glam::DMat4::from_cols(
                glam::DVec4::new(r.x, u.x, f.x, 0.0),
                glam::DVec4::new(r.y, u.y, f.y, 0.0),
                glam::DVec4::new(r.z, u.z, f.z, 0.0),
                glam::DVec4::new(-r.dot(eye), -u.dot(eye), -f.dot(eye), 1.0),
            );
            let mut zf = 0.0f64;
            for k in &corners {
                zf = zf.max((*k - eye).dot(f));
            }
            let zf = zf * 1.05 + 1e-6;
            // The near plane at half the nearest corner's distance (the depth precision of the
            // lanes), else a ten-thousandth of the far one (the eye inside the box).
            let zmin = corners
                .iter()
                .map(|k| (*k - eye).dot(f))
                .fold(f64::INFINITY, f64::min);
            let zn = if zmin > 1e-6 {
                (0.5 * zmin).max(zf * 1e-4)
            } else {
                (zf * 1e-4).max(1e-6)
            };
            let proj = glam::DMat4::from_cols(
                glam::DVec4::new(1.0 / (tan * a), 0.0, 0.0, 0.0),
                glam::DVec4::new(0.0, 1.0 / tan, 0.0, 0.0),
                glam::DVec4::new(0.0, p.shift, zf / (zf - zn), 1.0),
                glam::DVec4::new(0.0, 0.0, -zn * zf / (zf - zn), 0.0),
            );
            proj * view
        }
    }
}

/// (CSS x, CSS y, lane z) → world: x and y in plot heights from the plot's bottom-left, z as is.
fn css_to_world(plot: &dash_axes::PlotRect) -> glam::DMat4 {
    let h = plot.height;
    glam::DMat4::from_cols(
        glam::DVec4::new(1.0 / h, 0.0, 0.0, 0.0),
        glam::DVec4::new(0.0, -1.0 / h, 0.0, 0.0),
        glam::DVec4::new(0.0, 0.0, 1.0, 0.0),
        glam::DVec4::new(-plot.x / h, 1.0 + plot.y / h, 0.0, 1.0),
    )
}

/// The plot viewport's NDC → the canvas's clip space.
fn place(css: Size64, plot: &dash_axes::PlotRect) -> glam::DMat4 {
    let kx = plot.width / css.w;
    let bx = (2.0 * plot.x + plot.width) / css.w - 1.0;
    let ky = plot.height / css.h;
    let by = 1.0 - (2.0 * plot.y + plot.height) / css.h;
    glam::DMat4::from_cols(
        glam::DVec4::new(kx, 0.0, 0.0, 0.0),
        glam::DVec4::new(0.0, ky, 0.0, 0.0),
        glam::DVec4::new(0.0, 0.0, 1.0, 0.0),
        glam::DVec4::new(bx, by, 0.0, 1.0),
    )
}

/// (CSS x, CSS y, lane z) → clip space of the canvas for `pose`.
fn pose_view_proj(p: &Pose, css: Size64, plot: &dash_axes::PlotRect, depth: f64) -> glam::DMat4 {
    let a = plot.width / plot.height;
    place(css, plot) * pose_matrix(p, a, depth) * css_to_world(plot)
}

/// CSS px of world point `p` under `cam` (None behind the eye).
pub fn world_to_css(
    cam: &Camera,
    css: Size64,
    plot: &dash_axes::PlotRect,
    p: glam::DVec3,
) -> Option<glam::DVec2> {
    let css_pt = glam::DVec3::new(
        plot.x + p.x * plot.height,
        plot.y + (1.0 - p.y) * plot.height,
        p.z,
    );
    let q = cam.view_proj_in(css, plot) * css_pt.extend(1.0);
    if q.w <= 1e-12 {
        return None;
    }
    let (nx, ny) = (q.x / q.w, q.y / q.w);
    Some(glam::DVec2::new(
        (nx + 1.0) * 0.5 * css.w,
        (1.0 - ny) * 0.5 * css.h,
    ))
}

/// The ray through CSS point (x, y) under `cam`: its origin and unit direction, in world.
pub fn css_ray(
    cam: &Camera,
    css: Size64,
    plot: &dash_axes::PlotRect,
    x: f64,
    y: f64,
) -> Option<(glam::DVec3, glam::DVec3)> {
    let inv = (cam.view_proj_in(css, plot)).inverse();
    let nx = 2.0 * x / css.w - 1.0;
    let ny = 1.0 - 2.0 * y / css.h;
    let at = |z: f64| {
        let q = inv * glam::DVec4::new(nx, ny, z, 1.0);
        (q.w.abs() > 1e-12).then(|| q.truncate() / q.w)
    };
    let (a, b) = (at(0.0)?, at(1.0)?);
    // CSS (x, y, z) → world.
    let w = |c: glam::DVec3| {
        glam::DVec3::new(
            (c.x - plot.x) / plot.height,
            1.0 - (c.y - plot.y) / plot.height,
            c.z,
        )
    };
    let (a, b) = (w(a), w(b));
    let d = (b - a).normalize_or_zero();
    (d != glam::DVec3::ZERO).then_some((a, d))
}

/// x: the time range in ms (unrounded); y: the value range.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct PlotCamera {
    pub x: Range64,
    pub y: YRange,
}

#[derive(Clone, Copy, Debug, PartialEq)]
pub enum YRange {
    Auto,
    Manual(Range64),
}

impl PlotCamera {
    /// The idle camera (#93 §3.4 "Idle" column): x = window, y = the spec's `valueRange` when it
    /// is valid, else Auto.
    pub fn idle(window: Range64, spec: &VisSpec) -> Self {
        let y = match spec {
            VisSpec::Line(l) => l
                .value_range
                .and_then(|r| r.validated())
                .map_or(YRange::Auto, YRange::Manual),
            VisSpec::Unsupported(_) => YRange::Auto,
        };
        Self { x: window, y }
    }
}

impl Camera {
    /// The 2D camera this view shows.
    pub fn plot(&self) -> &PlotCamera {
        match self {
            Camera::Plot2D(p) => p,
            Camera::Orbit3D(o) => &o.plot,
            Camera::Morph(m) => &m.from,
        }
    }

    /// The morph's eased progress: 0 in 2D, 1 in orbit.
    pub fn morph_t(&self) -> f64 {
        match self {
            Camera::Plot2D(_) => 0.0,
            Camera::Orbit3D(_) => 1.0,
            Camera::Morph(m) => m.t,
        }
    }

    /// How much of the perspective view's look applies (owner decision 2026-11-30): 1 at a
    /// perspective pose, the morph's t on the way to one, else 0.
    pub fn floor(&self) -> f64 {
        let persp = |o: &OrbitCamera| {
            matches!(
                o.projection,
                Projection::Perspective { .. } | Projection::Upright { .. }
            )
        };
        match self {
            Camera::Plot2D(_) => 0.0,
            Camera::Orbit3D(o) => f64::from(u8::from(persp(o))),
            Camera::Morph(m) => {
                if persp(&m.to) {
                    m.t.clamp(0.0, 1.0)
                } else {
                    0.0
                }
            }
        }
    }

    /// How much of the oblique waterfall's look applies (#69 Part 1): 1 at an oblique pose, the
    /// morph's t on the way to one, else 0 (2D, any other pose).
    pub fn waterfall(&self) -> f64 {
        let oblique = |o: &OrbitCamera| matches!(o.projection, Projection::Oblique { .. });
        match self {
            Camera::Plot2D(_) => 0.0,
            Camera::Orbit3D(o) => f64::from(u8::from(oblique(o))),
            Camera::Morph(m) => {
                if oblique(&m.to) {
                    m.t.clamp(0.0, 1.0)
                } else {
                    0.0
                }
            }
        }
    }

    /// How much of the 3D scene applies (owner decision 2026-11-30): its backdrop, the lines' glow
    /// and the palette come in with the look, the waterfall's or the perspective view's; 0 in 2D
    /// and at a front pose, where the picture is the 2D one (T27-011).
    pub fn scene(&self) -> f64 {
        self.waterfall().max(self.floor())
    }

    /// `view_proj` with the plot rect the 3D world box maps to (x ∈ [0, a] over the plot's width,
    /// y ∈ [0, 1] over its height, z in lanes). `Plot2D` and `Morph` at t = 0 are bit-equal to
    /// [`Camera::view_proj`]; `Morph` at t = 1 is bit-equal to its `Orbit3D` (plan §3.2).
    pub fn view_proj_in(&self, css: Size64, plot: &dash_axes::PlotRect) -> glam::DMat4 {
        if !(plot.width > 0.0 && plot.height > 0.0) {
            return Self::flat(css);
        }
        match self {
            Camera::Plot2D(_) => Self::flat(css),
            Camera::Orbit3D(o) => pose_view_proj(&Pose::of(o), css, plot, o.depth),
            Camera::Morph(m) if m.t <= 0.0 => Self::flat(css),
            Camera::Morph(m) if m.t >= 1.0 => {
                pose_view_proj(&Pose::of(&m.to), css, plot, m.to.depth)
            }
            Camera::Morph(m) => {
                let a = plot.width / plot.height;
                pose_view_proj(&Pose::morph(a, &m.to, m.t), css, plot, m.to.depth)
            }
        }
    }

    /// The depth cue of VL-023's light (#69 Part 1): (k_w, k_z, k_0, strength) such that
    /// `k_w·clip.w + k_z·clip.z/clip.w + k_0` is 0 at the box's nearest corner and 1 at its farthest,
    /// and the strength grows as the view leaves the front, by rotation or by the waterfall's
    /// shear (none at the front pose, where the lanes lie on each other and the picture is the 2D
    /// one, T27-011).
    pub fn depth_cue(&self, css: Size64, plot: &dash_axes::PlotRect) -> [f64; 4] {
        let vp = self.view_proj_in(css, plot);
        let depth = match self {
            Camera::Orbit3D(o) => o.depth,
            Camera::Morph(m) => m.to.depth,
            Camera::Plot2D(_) => return [0.0; 4],
        };
        let q = match self {
            Camera::Orbit3D(o) => o.rotation(),
            Camera::Morph(m) => glam::DQuat::IDENTITY.slerp(m.to.rotation(), m.t),
            Camera::Plot2D(_) => glam::DQuat::IDENTITY,
        };
        let f = q * glam::DVec3::Z;
        // The oblique waterfall leaves the front by its shear, not a rotation (owner decision
        // 2026-11-30): its comparison lanes show as it does.
        let strength = (f.cross(glam::DVec3::Z).length() * 1.8)
            .max(self.waterfall())
            .clamp(0.0, 1.0);
        let a = plot.width / plot.height;
        let perspective = match self {
            Camera::Orbit3D(o) => matches!(
                o.projection,
                Projection::Perspective { .. } | Projection::Upright { .. }
            ),
            Camera::Morph(m) => {
                matches!(m.to.projection, Projection::Perspective { fov_y } | Projection::Upright { fov_y } if m.t * fov_y >= ORTHO_LIMIT)
            }
            Camera::Plot2D(_) => false,
        };
        let (mut lo, mut hi) = (f64::INFINITY, f64::NEG_INFINITY);
        for c in box_corners(a, depth) {
            let p = glam::DVec3::new(
                plot.x + c.x * plot.height,
                plot.y + (1.0 - c.y) * plot.height,
                c.z,
            );
            let q = vp * p.extend(1.0);
            let v = if perspective { q.w } else { q.z / q.w };
            lo = lo.min(v);
            hi = hi.max(v);
        }
        let span = (hi - lo).max(1e-9);
        if perspective {
            [1.0 / span, 0.0, -lo / span, strength]
        } else {
            [0.0, 1.0 / span, -lo / span, strength]
        }
    }

    /// The 2D map of the CSS box.
    fn flat(css: Size64) -> glam::DMat4 {
        glam::DMat4::from_cols(
            glam::DVec4::new(2.0 / css.w, 0.0, 0.0, 0.0),
            glam::DVec4::new(0.0, -2.0 / css.h, 0.0, 0.0),
            glam::DVec4::ZERO,
            glam::DVec4::new(-1.0, 1.0, 0.0, 1.0),
        )
    }

    /// (plot x, plot y css, lane z) → clip space, composed in f64 (T02-014). `Plot2D` is the
    /// orthographic map of the CSS box: (0, 0) → (−1, 1), (w, h) → (1, −1), z ignored (clip z 0).
    pub fn view_proj(&self, css: Size64) -> glam::DMat4 {
        match self {
            Camera::Plot2D(_) => Self::flat(css),
            // The 3D cameras with the whole canvas as their plot; `view_proj_in` takes the plot.
            Camera::Orbit3D(_) | Camera::Morph(_) => self.view_proj_in(
                css,
                &dash_axes::PlotRect {
                    x: 0.0,
                    y: 0.0,
                    width: css.w,
                    height: css.h,
                },
            ),
        }
    }
}

/// Limits of a camera axis (#93 `timeLimits` / `valueLimits`, supplied by the caller).
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct SpanLimits {
    pub min_span: f64,
    pub max_span: f64,
    pub lo: f64,
    pub hi: f64,
}

/// ECMAScript `Math.round` (half toward +∞).
pub fn js_round(x: f64) -> f64 {
    dash_units::js_round(x)
}

/// Zoom `s` by `factor` about the fraction `f` of it. The floor is `min(w, min_span)` when zooming
/// in (a span already below the floor never grows) and `min_span` otherwise; an unchanged span
/// returns `s` bit for bit.
pub fn zoom_about(s: Range64, f: f64, factor: f64, l: &SpanLimits) -> Range64 {
    let w = s.hi - s.lo;
    let a = s.lo + f * w;
    let floor = if factor < 1.0 {
        w.min(l.min_span)
    } else {
        l.min_span
    };
    let w2 = (w * factor).max(floor).min(l.max_span);
    if w2 == w {
        return s;
    }
    let lo = a - f * w2;
    contain(Range64 { lo, hi: lo + w2 }, l)
}

/// Pan `s` by `fraction` of its span. `step`: None = 0 (no quantisation); `Some(q)` with q > 0
/// rounds the offset to whole multiples of q (#93 A.13 F1: the caller picks it).
pub fn pan_by(s: Range64, fraction: f64, l: &SpanLimits, step: Option<f64>) -> Range64 {
    let mut d = fraction * (s.hi - s.lo);
    if let Some(q) = step.filter(|q| *q > 0.0) {
        d = js_round(d / q) * q;
    }
    contain(
        Range64 {
            lo: s.lo + d,
            hi: s.hi + d,
        },
        l,
    )
}

/// Keep `s` inside [l.lo, l.hi], shrinking it to the limits' width when wider.
pub fn contain(s: Range64, l: &SpanLimits) -> Range64 {
    if s.lo >= l.lo && s.hi <= l.hi {
        return s;
    }
    let w = (s.hi - s.lo).min(l.hi - l.lo);
    if s.lo < l.lo {
        Range64 {
            lo: l.lo,
            hi: l.lo + w,
        }
    } else {
        Range64 {
            lo: l.hi - w,
            hi: l.hi,
        }
    }
}

/// (x − plot.x)/plot.width.
pub fn fx(plot: &dash_axes::PlotRect, x: f64) -> f64 {
    (x - plot.x) / plot.width
}

/// 1 − (y − plot.y)/plot.height.
pub fn fy(plot: &dash_axes::PlotRect, y: f64) -> f64 {
    1.0 - (y - plot.y) / plot.height
}

/// Whole-ms window: ECMAScript Math.round of both ends (half toward +∞), to ≥ from + 1.
pub fn to_window(x: Range64) -> TimeWindow {
    let from = js_round(x.lo);
    TimeWindow {
        from_ms: from,
        to_ms: js_round(x.hi).max(from + 1.0),
    }
}
