//! Draws a scene of boxes.

use dash_gpu::{FrameTarget, GpuContext};

use super::{BoxData, BoxDraw};

pub const BOXES_WGSL: &str = include_str!("boxes.wgsl");

/// What draws boxes on one device to one format; shared by its renderers.
#[derive(Clone, Debug)]
pub struct BoxPipelines;

impl BoxPipelines {
    pub fn new(_: &GpuContext, _: wgpu::TextureFormat) -> Self {
        Self
    }
}

/// Draws one scene; it owns the scene's buffers.
#[derive(Debug)]
pub struct BoxRenderer;

impl BoxRenderer {
    pub fn new(_: &GpuContext, _: &BoxPipelines) -> Self {
        Self
    }

    pub fn uploaded(&self) -> u64 {
        0
    }

    pub fn render(
        &mut self,
        _: &GpuContext,
        _: &BoxData,
        _: &BoxDraw,
        _: &mut dyn FrameTarget,
    ) -> bool {
        false
    }
}
