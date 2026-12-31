//! Boxes that stand up and the ribbons between them (ADR-0100): what a scene holds and one frame of
//! it, without a GPU; under feature `gpu`, what draws them ([`BoxRenderer`]).
//!
//! A box and a ribbon have two places: in the plan (the caller's flat picture, seen from above) and
//! standing. Everything between the two is worked out on the GPU from one number, so a turn, an
//! orbit or a hover uploads no geometry.

use dash_tokens::Rgba8;

#[cfg(feature = "gpu")]
mod gpu;
#[cfg(feature = "gpu")]
pub use gpu::{BOXES_WGSL, BoxPipelines, BoxRenderer};

/// A box: x, z (its corner to the left and at the back), w, d, y (its underside), h; plan units, z
/// down the page.
pub type BoxAt = [f32; 6];

/// Nothing is asked by this id: such a box is never picked, such an end of a ribbon never dimmed.
pub const NO_ID: u32 = u32::MAX;

/// Segments a ribbon is drawn with.
pub const RIBBON_SEGMENTS: u32 = 24;

/// A cubic between two boxes, drawn `px` CSS px wide on screen at any distance.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Ribbon {
    /// Its four points (x, y, z) in the plan, where y counts for nothing, and standing.
    pub plan: [[f32; 3]; 4],
    pub stand: [[f32; 3]; 4],
    /// The ids of the boxes it goes from and to.
    pub of: [u32; 2],
    pub px: f32,
    pub colour: [u8; 4],
    /// Dashes a second that run along it; 0: a plain line.
    pub speed: f32,
}

/// What a scene is made of. `rev` differs for every other content.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct BoxData {
    pub rev: u64,
    pub plan: Vec<BoxAt>,
    /// As many as `plan`.
    pub stand: Vec<BoxAt>,
    pub colour: Vec<[u8; 4]>,
    pub id: Vec<u32>,
    /// Boxes that stay bright however far away.
    pub bright: Vec<bool>,
    pub ribbons: Vec<Ribbon>,
}

/// One frame of a scene.
#[derive(Clone, Debug, PartialEq)]
pub struct BoxDraw {
    pub css: (f64, f64),
    pub dpr: f32,
    /// World (heights already scaled by `t`) to clip space.
    pub view_proj: [[f32; 4]; 4],
    /// 0 the plan, 1 standing.
    pub t: f32,
    pub ground: Rgba8,
    /// The outline of the box pointed at.
    pub ink: Rgba8,
    pub floor: Rgba8,
    pub light_theme: bool,
    /// Where the light comes from, x and z.
    pub light: [f32; 2],
    /// How much nearer level ground gets over the canvas's height, per unit of distance.
    pub slope: f32,
    /// What turns a distance w into depth: depth = a - `depth` / w.
    pub depth: f32,
    /// The distances from which and to which boxes fade into the ground.
    pub fog: [f32; 2],
    /// The radius of a box's corners in the plan, CSS px.
    pub corner: f32,
    /// Whether ribbons lie under the boxes in the plan.
    pub under: bool,
    /// Seconds, for the dashes that run.
    pub time: f32,
    /// Dashes per unit of length.
    pub dashes: f32,
    /// The place (not the id) of the box that is outlined.
    pub hot: Option<u32>,
    /// The see-through floors, as boxes standing.
    pub floors: Vec<BoxAt>,
    /// The ids that keep their colour while the others step back, sorted; None: all.
    pub focus: Option<Vec<u32>>,
}
