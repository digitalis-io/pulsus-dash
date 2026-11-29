//! The 3D golden pages (#69 Part 1, plan §5 `golden:3d-forms`, `golden:3d-occlusion`,
//! `golden:gallery` `axes-3l1r`, `golden:text-fallback`): seeded line pages with every T27 §4.3
//! overlay and axis row, drawn flat, at the front orthographic pose and at the default pose (C2).

use dash_gpu::GpuContext;
use dash_scene::Theme;

use crate::Image;

/// The pages of `golden:3d-forms` (line rows, then the overlay rows).
pub const PAGES_3D: [&str; 10] = [
    "line-multi",
    "line-single-ribbon",
    "line-single-compare",
    "line-area",
    "line-thresholds",
    "line-events",
    "line-regions",
    "line-threshold-areas",
    "line-ranged-events",
    "line-two-axes",
];

/// The pose of a 3D render.
#[derive(Clone, Copy, Debug, PartialEq)]
pub enum Pose {
    /// The 2D picture: the flat pipeline.
    Flat,
    /// Orbit at yaw 0, pitch 0, orthographic, framing the plot (T27-011).
    FrontOrtho,
    /// The default pose (perspective 45°, yaw −30°, pitch 20°): C2.
    Default,
    /// The default pose orbited to this yaw, degrees (`golden:3d-occlusion`).
    Yaw(f64),
}

/// Renders page `id` at `pose`, with text.
pub fn render_3d(ctx: &GpuContext, id: &str, theme: Theme, pose: Pose) -> Result<Image, String> {
    let _ = (ctx, id, theme, pose);
    Err("no 3D pages yet".to_owned())
}

/// `golden:3d-occlusion`: lanes 0..3 of four overlapping thick lines, red, green, blue and white
/// front to back, at `pose`; returns the image and the CSS px where every lane overlaps.
pub fn render_occlusion(ctx: &GpuContext, pose: Pose) -> Result<(Image, (u32, u32)), String> {
    let _ = (ctx, pose);
    Err("no occlusion page yet".to_owned())
}

/// The `axes-3l1r` gallery page (VIZ-013): three left-axis series and one on the right axis, with
/// value and time labels.
pub fn render_axes_page(ctx: &GpuContext, theme: Theme) -> Result<Image, String> {
    let _ = (ctx, theme);
    Err("no axes page yet".to_owned())
}

/// `golden:text-fallback`: the label `Ωмир 東京 ✓ \u{F8FF}` drawn natively.
pub fn render_text_fallback(ctx: &GpuContext, theme: Theme) -> Result<Image, String> {
    let _ = (ctx, theme);
    Err("no fallback page yet".to_owned())
}
