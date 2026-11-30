//! The 3D scene's passes (owner decision 2026-11-30; T27 §4.3): the backdrop, a vertical navy
//! gradient with a vignette drawn first over the clear at the scene's strength, and the lanes'
//! halo, one wide soft pass of each lane's instances after its strokes (no post-processing blur).
//! At strength 0 neither is drawn, so the morph's start and a front pose are the 2D picture.

use dash_gpu::GpuContext;

use super::gpu::{Frame, Renderer};
use super::passes::Pass;
use super::pipeline::Pipelines;
use crate::desc::{GlowBlend, Scene3d};

/// The view uniform's `scene`: (strength, the back lanes' halo alpha, the selected lane's, the
/// halo's reach in device px); both alphas 0 without a halo.
pub(super) fn uniform(s: &Scene3d, dpr: f32) -> [f32; 4] {
    let on = if s.glow.is_some() { 1.0 } else { 0.0 };
    [
        s.strength,
        dash_tokens::opacity::GLOW * on,
        dash_tokens::opacity::GLOW_SELECTED * on,
        dash_tokens::size::CHART_GLOW * dpr,
    ]
}

/// The halo pipeline of `s`: none at strength 0 or without a halo (forced colours).
pub(super) fn glow_pipeline<'p>(p: &'p Pipelines, s: &Scene3d) -> Option<&'p wgpu::RenderPipeline> {
    if s.strength <= 0.0 {
        return None;
    }
    s.glow.map(|g| match g {
        GlowBlend::Add => &p.glow_add,
        GlowBlend::Over => &p.glow_over,
    })
}

impl Renderer {
    /// The backdrop of a depth-tested frame with a scene: the frame's first pass (it clears).
    pub(super) fn draw_backdrop(&mut self, ctx: &GpuContext, f: &mut Frame) {
        if f.depth.is_none() || f.list.view.scene.strength <= 0.0 {
            return;
        }
        self.write_view(ctx, f, [0.0; 4], (0.0, 0.0), &Pass::all(0.0), &[]);
        let bind = ctx.device.create_bind_group(&wgpu::BindGroupDescriptor {
            label: Some("backdrop"),
            layout: &self.p.view_bgl,
            entries: &[wgpu::BindGroupEntry {
                binding: 0,
                resource: self.view_buf.as_entire_binding(),
            }],
        });
        let mut enc = ctx.device.create_command_encoder(&Default::default());
        {
            let mut pass = Self::begin_pass(&mut enc, f);
            pass.set_pipeline(&self.p.backdrop);
            pass.set_bind_group(0, &bind, &[]);
            pass.draw(0..3, 0..1);
        }
        ctx.queue.submit([enc.finish()]);
    }
}
