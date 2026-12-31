//! The scene of boxes (ADR-0100): its spec and content, the camera between the plan and standing,
//! the places of its names, and what is under the pointer.
//!
//! The world has x to the right, y up and z towards the viewer, down the page of the plan. In the
//! plan the camera looks straight down, all heights are 0 and the spec's `span` fills the canvas
//! exactly, each axis by itself: the caller's 2D picture. Standing, one unit is as long on every
//! axis and the camera is a real one. A view's distance counts in the distance at which all of the
//! scene fits, and its target from the scene's middle in the same measure, so the caller needn't
//! know the scene's size.

use dash_marks::boxes::{BoxAt, BoxData, BoxDraw, NO_ID, Ribbon};
use dash_tokens::{ColourRole, Rgba8, Theme, colour};
use glam::{DMat4, DVec2, DVec3, DVec4};
use serde::Deserialize;

use crate::Size64;

/// The most a scene holds.
pub const MAX_BOXES: usize = 10_000;
pub const MAX_RIBBONS: usize = 2_000;
pub const MAX_LABELS: usize = 500;
pub const MAX_FLOORS: usize = 16;

/// The pose of a scene that names none: turned to the left, seen from a little above.
pub const HOME_YAW: f64 = -0.5;
pub const HOME_PITCH: f64 = 0.42;
pub const HOME_FOV: f64 = 34.0 * std::f64::consts::PI / 180.0;

/// The plan's lens: so long that a turn starts without a jump, and exact since all lies in a plane.
const PLAN_FOV: f64 = 0.25 * std::f64::consts::PI / 180.0;
/// How much of the canvas the standing scene takes.
const MARGIN: f64 = 0.94;
/// How far a floor reaches past the boxes on all sides, of the scene's width.
const FLOOR_PAST: f64 = 0.02;
/// Dashes over the scene's width.
const DASHES: f64 = 16.0;
/// Names are hidden behind boxes while there are no more tests a frame than this.
const MAX_HIDDEN_TESTS: usize = 400_000;

#[derive(Debug, thiserror::Error, PartialEq)]
pub enum BoxError {
    #[error("too many {0}")]
    TooMany(&'static str),
    #[error("{0}: another length")]
    Length(&'static str),
    #[error("{0}: not a number, or a size below 0")]
    Value(&'static str),
    #[error("spec")]
    Spec,
}

/// Where a name stands: over its box, or beside a place.
#[derive(Clone, Copy, Debug, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct LabelAt {
    /// The box it names; NO_ID or a missing one: none, and nothing hides it.
    pub id: u32,
    pub at: [f64; 3],
    #[serde(default)]
    pub stand: Option<[f64; 3]>,
}

#[derive(Clone, Copy, Debug, Deserialize, PartialEq)]
pub struct FloorAt {
    pub y: f64,
}

/// What the page says of a scene beside its content.
#[derive(Clone, Debug, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct BoxSpec {
    /// x and z at the canvas's left, top, right and bottom in the plan.
    pub span: [f64; 4],
    #[serde(default)]
    pub corner: f64,
    /// Ribbons lie under the boxes in the plan.
    #[serde(default)]
    pub under: bool,
    #[serde(default)]
    pub moving: bool,
    #[serde(default)]
    pub focus: Option<Vec<u32>>,
    #[serde(default)]
    pub selected: Option<u32>,
    #[serde(default)]
    pub labels: Vec<LabelAt>,
    #[serde(default)]
    pub floors: Vec<FloorAt>,
    /// Yaw and pitch the scene stands up in and is fitted for.
    #[serde(default)]
    pub home: Option<[f64; 2]>,
}

impl BoxSpec {
    pub fn from_json(json: &str) -> Result<Self, BoxError> {
        let mut s: Self = serde_json::from_str(json).map_err(|_| BoxError::Spec)?;
        let [x0, z0, x1, z1] = s.span;
        if !(s.span.iter().all(|v| v.is_finite()) && x1 > x0 && z1 > z0) {
            return Err(BoxError::Value("span"));
        }
        let odd = !(s.corner >= 0.0 && s.corner.is_finite())
            || s.floors.iter().any(|f| !f.y.is_finite())
            || s.home.iter().flatten().any(|v| !v.is_finite());
        if odd {
            return Err(BoxError::Value("spec"));
        }
        if s.labels.len() > MAX_LABELS {
            return Err(BoxError::TooMany("labels"));
        }
        if s.floors.len() > MAX_FLOORS {
            return Err(BoxError::TooMany("floors"));
        }
        if let Some(f) = s.focus.as_mut() {
            f.sort_unstable();
        }
        Ok(s)
    }
}

/// A scene's content as it comes over the seam: flat arrays. An empty `stand`, `bright` or
/// `ribbon_stand` means as in the plan, none, as in the plan.
#[derive(Clone, Copy, Debug, Default)]
pub struct BoxArrays<'a> {
    pub plan: &'a [f32],
    pub stand: &'a [f32],
    pub colour: &'a [u32],
    pub id: &'a [u32],
    pub bright: &'a [u8],
    pub ribbon: &'a [f32],
    pub ribbon_stand: &'a [f32],
    pub ribbon_of: &'a [u32],
    pub ribbon_px: &'a [f32],
    pub ribbon_colour: &'a [u32],
    pub ribbon_speed: &'a [f32],
}

fn finite(name: &'static str, v: &[f32]) -> Result<(), BoxError> {
    if v.iter().all(|x| x.is_finite()) {
        Ok(())
    } else {
        Err(BoxError::Value(name))
    }
}

impl BoxArrays<'_> {
    /// The content under revision `rev`, or why it is refused.
    pub fn read(&self, rev: u64) -> Result<BoxData, BoxError> {
        let (n, m) = (self.id.len(), self.ribbon_px.len());
        if n > MAX_BOXES {
            return Err(BoxError::TooMany("boxes"));
        }
        if m > MAX_RIBBONS {
            return Err(BoxError::TooMany("ribbons"));
        }
        let lengths = [
            ("boxes", self.plan.len() == 6 * n),
            (
                "standing boxes",
                self.stand.is_empty() || self.stand.len() == 6 * n,
            ),
            ("colours", self.colour.len() == n),
            ("bright", self.bright.is_empty() || self.bright.len() == n),
            ("ribbons", self.ribbon.len() == 12 * m),
            (
                "standing ribbons",
                self.ribbon_stand.is_empty() || self.ribbon_stand.len() == 12 * m,
            ),
            ("ribbon ends", self.ribbon_of.len() == 2 * m),
            ("ribbon colours", self.ribbon_colour.len() == m),
            ("ribbon speeds", self.ribbon_speed.len() == m),
        ];
        if let Some((name, _)) = lengths.iter().find(|l| !l.1) {
            return Err(BoxError::Length(name));
        }
        finite("boxes", self.plan)?;
        finite("standing boxes", self.stand)?;
        finite("ribbons", self.ribbon)?;
        finite("standing ribbons", self.ribbon_stand)?;
        finite("ribbon widths", self.ribbon_px)?;
        finite("ribbon speeds", self.ribbon_speed)?;
        let plan: Vec<BoxAt> = self.plan.as_chunks::<6>().0.to_vec();
        let stand = if self.stand.is_empty() {
            plan.clone()
        } else {
            self.stand.as_chunks::<6>().0.to_vec()
        };
        // w, d and h.
        if plan
            .iter()
            .chain(&stand)
            .any(|b| b[2] < 0.0 || b[3] < 0.0 || b[5] < 0.0)
        {
            return Err(BoxError::Value("boxes"));
        }
        let points = |v: &[f32], i: usize| -> [[f32; 3]; 4] {
            std::array::from_fn(|p| std::array::from_fn(|c| v[12 * i + 3 * p + c]))
        };
        let ribbons = (0..m)
            .map(|i| {
                let plan = points(self.ribbon, i);
                Ribbon {
                    plan,
                    stand: if self.ribbon_stand.is_empty() {
                        plan
                    } else {
                        points(self.ribbon_stand, i)
                    },
                    of: [self.ribbon_of[2 * i], self.ribbon_of[2 * i + 1]],
                    px: self.ribbon_px[i].max(0.0),
                    colour: self.ribbon_colour[i].to_le_bytes(),
                    speed: self.ribbon_speed[i],
                }
            })
            .collect();
        Ok(BoxData {
            rev,
            plan,
            stand,
            colour: self.colour.iter().map(|c| c.to_le_bytes()).collect(),
            id: self.id.to_vec(),
            bright: if self.bright.is_empty() {
                vec![false; n]
            } else {
                self.bright.iter().map(|b| *b != 0).collect()
            },
            ribbons,
        })
    }
}

/// How the scene is looked at.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct BoxView {
    /// 0 the plan, 1 standing; eased by the caller.
    pub t: f64,
    /// Radians about the upright axis; 0 looks along −z.
    pub yaw: f64,
    /// Radians; positive looks down.
    pub pitch: f64,
    /// In distances at which the scene fits.
    pub distance: f64,
    /// From the scene's middle, in the same measure.
    pub target: [f64; 3],
    pub fov: f64,
}

impl BoxView {
    /// `spec`'s own pose, standing as far as `t`.
    pub fn home(spec: &BoxSpec, t: f64) -> Self {
        let [yaw, pitch] = spec.home.unwrap_or([HOME_YAW, HOME_PITCH]);
        Self {
            t,
            yaw,
            pitch,
            distance: 1.0,
            target: [0.0; 3],
            fov: HOME_FOV,
        }
    }
}

/// The camera's right, up and forward.
fn axes(yaw: f64, pitch: f64) -> [DVec3; 3] {
    let (sy, cy) = yaw.sin_cos();
    let (sp, cp) = pitch.sin_cos();
    let f = DVec3::new(-sy * cp, -sp, -cy * cp);
    let r = DVec3::new(cy, 0.0, -sy);
    [r, r.cross(f), f]
}

/// A block of the world.
#[derive(Clone, Copy, Debug, PartialEq)]
struct Bounds {
    lo: DVec3,
    hi: DVec3,
}

impl Bounds {
    fn of(boxes: &[BoxAt]) -> Option<Self> {
        let mut all: Option<Self> = None;
        for b in boxes {
            let [x, z, w, d, y, h] = b.map(f64::from);
            let (lo, hi) = (DVec3::new(x, y, z), DVec3::new(x + w, y + h, z + d));
            all = Some(match all {
                None => Self { lo, hi },
                Some(a) => Self {
                    lo: a.lo.min(lo),
                    hi: a.hi.max(hi),
                },
            });
        }
        all
    }

    fn corners(&self) -> [DVec3; 8] {
        std::array::from_fn(|i| {
            DVec3::new(
                if i & 1 == 0 { self.lo.x } else { self.hi.x },
                if i & 2 == 0 { self.lo.y } else { self.hi.y },
                if i & 4 == 0 { self.lo.z } else { self.hi.z },
            )
        })
    }
}

/// The scene fitted to a canvas: what a view counts from.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct BoxFit {
    span: [f64; 4],
    css: Size64,
    /// The standing scene.
    bounds: Bounds,
    middle: DVec3,
    distance: f64,
}

/// The floors under the boxes, as they stand.
pub fn floors_of(spec: &BoxSpec, data: &BoxData) -> Vec<BoxAt> {
    let Some(b) = Bounds::of(&data.stand) else {
        return Vec::new();
    };
    let past = (b.hi.x - b.lo.x) * FLOOR_PAST;
    spec.floors
        .iter()
        .map(|f| {
            [
                b.lo.x - past,
                b.lo.z - past,
                b.hi.x - b.lo.x + 2.0 * past,
                b.hi.z - b.lo.z + 2.0 * past,
                f.y - 0.07,
                0.05,
            ]
            .map(|v| v as f32)
        })
        .collect()
}

impl BoxFit {
    /// None at size 0. A scene without a box is fitted for its span.
    pub fn new(spec: &BoxSpec, data: &BoxData, floors: &[BoxAt], css: Size64) -> Option<Self> {
        if !(css.w > 0.0 && css.h > 0.0) {
            return None;
        }
        let [x0, z0, x1, z1] = spec.span;
        let mut b = Bounds::of(&data.stand).unwrap_or(Bounds {
            lo: DVec3::new(x0, 0.0, z0),
            hi: DVec3::new(x1, 0.0, z1),
        });
        if let Some(f) = Bounds::of(floors) {
            b.lo = b.lo.min(f.lo);
            b.hi = b.hi.max(f.hi);
        }
        // Lines may reach further than the boxes (axes).
        for p in data.ribbons.iter().flat_map(|r| [r.stand[0], r.stand[3]]) {
            let p = DVec3::from_array(p.map(f64::from));
            b.lo = b.lo.min(p);
            b.hi = b.hi.max(p);
        }
        let [yaw, pitch] = spec.home.unwrap_or([HOME_YAW, HOME_PITCH]);
        let [r, u, f] = axes(yaw, pitch);
        let tan = (HOME_FOV / 2.0).tan();
        let aspect = css.w / css.h;
        let mut middle = (b.lo + b.hi) / 2.0;
        let mut distance = 1.0;
        // Near things are larger, so the middle on screen isn't the scene's: a few steps find both.
        for _ in 0..12 {
            distance = b
                .corners()
                .iter()
                .map(|c| {
                    let d = *c - middle;
                    let side = (d.dot(r) / aspect).abs().max(d.dot(u).abs());
                    side / (MARGIN * tan) - d.dot(f)
                })
                .fold(1e-3, f64::max);
            let (mut lo, mut hi) = (DVec2::INFINITY, DVec2::NEG_INFINITY);
            for c in b.corners() {
                let d = c - middle;
                let p = DVec2::new(d.dot(r), d.dot(u)) / (distance + d.dot(f)).max(1e-9);
                lo = lo.min(p);
                hi = hi.max(p);
            }
            let off = (lo + hi) / 2.0 * distance;
            middle += r * off.x + u * off.y;
        }
        Some(Self {
            span: spec.span,
            css,
            bounds: b,
            middle,
            distance,
        })
    }
}

/// The camera of one frame.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct BoxCamera {
    pub t: f64,
    pub view_proj: DMat4,
    /// Where the light comes from, x and z.
    pub light: DVec2,
    /// The distances at which the fade begins and ends.
    pub fog: DVec2,
    /// `BoxDraw::slope` and `BoxDraw::depth`.
    slope: f64,
    depth: f64,
    css: Size64,
    eye: DVec3,
    /// Right and up by what a canvas's half is wide and high at distance 1, and forward.
    r: DVec3,
    u: DVec3,
    f: DVec3,
}

impl BoxCamera {
    pub fn new(fit: &BoxFit, view: &BoxView) -> Self {
        let t = view.t.clamp(0.0, 1.0);
        let mix = |a: f64, b: f64| a + (b - a) * t;
        let [x0, z0, x1, z1] = fit.span;
        let (wide, high) = (x1 - x0, z1 - z0);
        let fov = PLAN_FOV + (view.fov - PLAN_FOV) * t * t;
        let tan = (fov / 2.0).tan();
        // What the canvas is high at the target.
        let stand_high = 2.0 * fit.distance * view.distance * (view.fov / 2.0).tan();
        let h = mix(high, stand_high);
        let d = h / 2.0 / tan;
        let flat = DVec3::new((x0 + x1) / 2.0, 0.0, (z0 + z1) / 2.0);
        let target = flat.lerp(
            fit.middle + DVec3::from_array(view.target) * fit.distance,
            t,
        );
        let yaw = view.yaw * t;
        let pitch = mix(std::f64::consts::FRAC_PI_2, view.pitch);
        let [r, u, f] = axes(yaw, pitch);
        let eye = target - f * d;
        // In the plan the span fills the width whatever the canvas's shape; standing, a unit is as
        // long across as up.
        let kx = mix(high / wide, fit.css.h / fit.css.w) / tan;
        let ky = 1.0 / tan;
        // Near and far from what there is at this moment, plan and standing.
        let (lo, hi) = (fit.bounds.lo, fit.bounds.hi);
        let all = Bounds {
            lo: DVec3::new(lo.x.min(x0), lo.y.min(0.0) * t, lo.z.min(z0)),
            hi: DVec3::new(hi.x.max(x1), hi.y.max(0.0) * t, hi.z.max(z1)),
        };
        let (mut near, mut far) = (f64::INFINITY, 0.0f64);
        for c in all.corners() {
            let away = (c - eye).dot(f);
            near = near.min(away);
            far = far.max(away);
        }
        let pad = (all.hi - all.lo).length() * 0.05 + 1e-3;
        let far = far.max(d) + pad;
        let near = (near - pad).max(far * 1e-3);
        let look = DMat4::from_cols(
            DVec4::new(r.x, u.x, f.x, 0.0),
            DVec4::new(r.y, u.y, f.y, 0.0),
            DVec4::new(r.z, u.z, f.z, 0.0),
            DVec4::new(-r.dot(eye), -u.dot(eye), -f.dot(eye), 1.0),
        );
        let proj = DMat4::from_cols(
            DVec4::new(kx, 0.0, 0.0, 0.0),
            DVec4::new(0.0, ky, 0.0, 0.0),
            DVec4::new(0.0, 0.0, far / (far - near), 1.0),
            DVec4::new(0.0, 0.0, -near * far / (far - near), 0.0),
        );
        let turn = yaw - 0.9;
        let size = hi - lo;
        Self {
            t,
            view_proj: proj * look,
            light: DVec2::new(-turn.sin(), turn.cos()),
            slope: 2.0 * tan * (pitch.cos() / pitch.sin().max(0.1)).max(0.0),
            depth: near * far / (far - near),
            fog: DVec2::new(d, d + 0.9 * size.x + size.z),
            css: fit.css,
            eye,
            r: r / kx,
            u: u / ky,
            f,
        }
    }

    /// A place in the world now, between its two.
    pub fn at(&self, plan: [f64; 3], stand: [f64; 3]) -> DVec3 {
        let p = DVec3::from_array(plan).lerp(DVec3::from_array(stand), self.t);
        DVec3::new(p.x, p.y * self.t, p.z)
    }

    /// CSS px of a place in the world; None behind the eye.
    pub fn on_screen(&self, p: DVec3) -> Option<DVec2> {
        let c = self.view_proj * p.extend(1.0);
        (c.w > 1e-6).then(|| {
            DVec2::new(
                (c.x / c.w + 1.0) / 2.0 * self.css.w,
                (1.0 - c.y / c.w) / 2.0 * self.css.h,
            )
        })
    }

    /// The place (not the id) of the nearest box under CSS px `at`, and how far along the ray it is.
    pub fn hit(&self, data: &BoxData, at: DVec2) -> Option<(usize, f64)> {
        let n = DVec2::new(2.0 * at.x / self.css.w - 1.0, 1.0 - 2.0 * at.y / self.css.h);
        let dir = self.f + self.r * n.x + self.u * n.y;
        // No exact 0, which times 0 is no number.
        let inv = DVec3::from_array(
            dir.to_array()
                .map(|v| 1.0 / if v == 0.0 { 1e-300 } else { v }),
        );
        let mut best: Option<(usize, f64)> = None;
        for (i, (a, b)) in data.plan.iter().zip(&data.stand).enumerate() {
            if data.id[i] == NO_ID {
                continue;
            }
            let m: [f64; 6] = std::array::from_fn(|k| {
                f64::from(a[k]) + (f64::from(b[k]) - f64::from(a[k])) * self.t
            });
            let lo = DVec3::new(m[0], m[4] * self.t, m[1]);
            let hi = lo + DVec3::new(m[2], m[5] * self.t, m[3]);
            let (p, q) = ((lo - self.eye) * inv, (hi - self.eye) * inv);
            let (near, far) = (p.min(q).max_element(), p.max(q).min_element());
            // From inside a box none of its faces is drawn. In the plan the later one lies on top,
            // as it was drawn.
            if near <= far && near > 0.0 && best.is_none_or(|(_, d)| near <= d) {
                best = Some((i, near));
            }
        }
        best
    }

    /// The id of the box under CSS px `at`.
    pub fn pick(&self, data: &BoxData, at: DVec2) -> Option<u32> {
        self.hit(data, at).map(|(i, _)| data.id[i])
    }

    /// Where each name goes, CSS px, and whether it is in sight: not behind the eye, nor behind
    /// another box than its own.
    pub fn places(&self, spec: &BoxSpec, data: &BoxData) -> Vec<(DVec2, bool)> {
        let hides = spec.labels.len() * data.plan.len() <= MAX_HIDDEN_TESTS && self.t > 0.5;
        spec.labels
            .iter()
            .map(|l| {
                let p = self.at(l.at, l.stand.unwrap_or(l.at));
                let Some(s) = self.on_screen(p) else {
                    return (DVec2::ZERO, false);
                };
                if !hides || l.id == NO_ID {
                    return (s, true);
                }
                let away = (p - self.eye).dot(self.f);
                let clear = match self.hit(data, s) {
                    Some((i, d)) => data.id[i] == l.id || d > away * (1.0 - 1e-6),
                    None => true,
                };
                (s, clear)
            })
            .collect()
    }
}

/// `a` with `k` of `b` in it.
fn blend(a: Rgba8, b: Rgba8, k: f64) -> [u8; 3] {
    std::array::from_fn(|i| {
        let (x, y) = (f64::from(a.0[i]), f64::from(b.0[i]));
        (x + (y - x) * k).round() as u8
    })
}

/// One frame.
#[allow(clippy::too_many_arguments)]
pub fn draw_of(
    spec: &BoxSpec,
    fit: &BoxFit,
    cam: &BoxCamera,
    floors: &[BoxAt],
    theme: Theme,
    dpr: f32,
    seconds: f64,
    hot: Option<u32>,
) -> BoxDraw {
    let ground = colour(theme, ColourRole::Surface1);
    let light = theme == Theme::Light;
    let (accent, k, a) = if light {
        (dash_tokens::colour::light::ACCENT, 0.06, 0.22)
    } else {
        (dash_tokens::colour::dark::ACCENT, 0.1, 0.42)
    };
    let [r, g, b] = blend(ground, accent, k);
    BoxDraw {
        css: (fit.css.w, fit.css.h),
        dpr,
        view_proj: cam
            .view_proj
            .to_cols_array_2d()
            .map(|c| c.map(|v| v as f32)),
        t: cam.t as f32,
        ground,
        ink: colour(theme, ColourRole::Text),
        floor: Rgba8([r, g, b, (a * 255.0f64).round() as u8]),
        light_theme: light,
        light: cam.light.as_vec2().to_array(),
        slope: cam.slope as f32,
        depth: cam.depth as f32,
        fog: cam.fog.as_vec2().to_array(),
        corner: spec.corner as f32,
        under: spec.under,
        // Dashes repeat each second times their speed; a day's seconds keep an f32's hundredths.
        time: (seconds % 4096.0) as f32,
        dashes: (DASHES / (spec.span[2] - spec.span[0])) as f32,
        hot,
        floors: floors.to_vec(),
        focus: spec.focus.clone(),
    }
}
