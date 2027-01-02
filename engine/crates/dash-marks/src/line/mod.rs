//! The M1 line mark: decimation passes and the capsule pipeline (feature `gpu`).

mod dash;
mod defer;
mod fill3d;
mod gpu;
mod marks3d;
mod mixed;
mod passes;
mod pipeline;
mod ranges;
mod scene;
mod still;
mod t1;

pub(crate) use gpu::RAMP_ROWS;
pub use gpu::{DebugCounters, Pending, Renderer, RendererOptions, RendererPipelines, Sync};
pub use passes::PassKind;
pub use pipeline::{AREA_WGSL, LINE_WGSL, MARKS3D_WGSL, RIBBON_WGSL, depth_format};
pub use still::{Parts, StillKey};
