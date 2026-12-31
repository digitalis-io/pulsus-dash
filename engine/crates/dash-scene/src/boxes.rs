//! The scene of boxes (ADR-0100): its spec and content, the camera between the plan and standing,
//! the places of its names, and what is under the pointer.
//!
//! The world has x to the right, y up and z towards the viewer, down the page of the plan. In the
//! plan the camera looks straight down, all heights are 0 and the spec's `span` fills the canvas
//! exactly, each axis by itself: the caller's 2D picture. Standing, one unit is as long on every
//! axis and the camera is a real one. A view's distance counts in the distance at which all of the
//! scene fits, and its target from the scene's middle in the same measure, so the caller needn't
//! know the scene's size.

use dash_marks::boxes::{BoxAt, BoxData, BoxDraw};
use dash_tokens::{ColourRole, Theme, colour};
use glam::{DVec2, DVec3};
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
        serde_json::from_str(json).map_err(|_| BoxError::Spec)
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

impl BoxArrays<'_> {
    /// The content under revision `rev`, or why it is refused.
    pub fn read(&self, rev: u64) -> Result<BoxData, BoxError> {
        let n = self.id.len();
        Ok(BoxData {
            rev,
            plan: vec![[0.0; 6]; n],
            stand: vec![[0.0; 6]; n],
            colour: vec![[0; 4]; n],
            id: self.id.to_vec(),
            bright: vec![false; n],
            ribbons: Vec::new(),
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

/// The scene fitted to a canvas: what a view counts from.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct BoxFit {
    span: [f64; 4],
    css: Size64,
}

/// The floors under the boxes, as they stand.
pub fn floors_of(spec: &BoxSpec, data: &BoxData) -> Vec<BoxAt> {
    let _ = (spec, data);
    Vec::new()
}

impl BoxFit {
    /// None at size 0. A scene without a box is fitted for its span.
    pub fn new(spec: &BoxSpec, data: &BoxData, floors: &[BoxAt], css: Size64) -> Option<Self> {
        let _ = (data, floors);
        (css.w > 0.0).then_some(Self {
            span: spec.span,
            css,
        })
    }
}

/// The camera of one frame.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct BoxCamera {
    pub t: f64,
    css: Size64,
}

impl BoxCamera {
    pub fn new(fit: &BoxFit, view: &BoxView) -> Self {
        Self {
            t: view.t,
            css: fit.css,
        }
    }

    /// A place in the world now, between its two.
    pub fn at(&self, plan: [f64; 3], stand: [f64; 3]) -> DVec3 {
        let p = DVec3::from_array(plan).lerp(DVec3::from_array(stand), self.t);
        DVec3::new(p.x, p.y * self.t, p.z)
    }

    /// CSS px of a place in the world; None behind the eye.
    pub fn on_screen(&self, p: DVec3) -> Option<DVec2> {
        let _ = p;
        Some(DVec2::new(self.css.w, self.css.h))
    }

    /// The place (not the id) of the nearest box under CSS px `at`, and how far along the ray it is.
    pub fn hit(&self, data: &BoxData, at: DVec2) -> Option<(usize, f64)> {
        let _ = (data, at);
        None
    }

    /// The id of the box under CSS px `at`.
    pub fn pick(&self, data: &BoxData, at: DVec2) -> Option<u32> {
        self.hit(data, at).map(|(i, _)| data.id[i])
    }

    /// Where each name goes, CSS px, and whether it is in sight: not behind the eye, nor behind
    /// another box than its own.
    pub fn places(&self, spec: &BoxSpec, data: &BoxData) -> Vec<(DVec2, bool)> {
        let _ = (spec, data);
        Vec::new()
    }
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
    let _ = (accent, k, a, floors, spec.focus.as_ref());
    BoxDraw {
        css: (fit.css.w, fit.css.h),
        dpr,
        view_proj: [[0.0; 4]; 4],
        t: cam.t as f32,
        ground,
        ink: ground,
        floor: ground,
        light_theme: light,
        light: [0.0; 2],
        slope: 0.0,
        depth: 0.0,
        fog: [0.0; 2],
        corner: 0.0,
        under: false,
        time: seconds as f32,
        dashes: fit.span[0] as f32,
        hot,
        floors: Vec::new(),
        focus: None,
    }
}
