//! The picture kept under a moving pointer (T27-014, T27-016): on T2 a frame of many lines takes long
//! on a slow GPU, and a hover changes only the crosshair, the dots and which line stands out. The
//! rest is drawn once into a texture, and each frame is that picture and what lies over it.

use dash_gpu::{FrameTarget, GpuContext};

use super::gpu::Renderer;
use crate::desc::{DrawList, DrawnEvent};

/// The pictures held: the layer as it stands, and with its lines dimmed.
const STILLS: usize = 2;

/// Which picture: the layer's build and how its lines are drawn in it.
pub type StillKey = (u64, u32);

/// One kept picture.
#[derive(Debug)]
pub(super) struct Still {
    key: StillKey,
    size: (u32, u32),
    view: wgpu::TextureView,
}

/// A texture as a frame's target.
struct StillTarget {
    view: wgpu::TextureView,
    format: wgpu::TextureFormat,
    size: (u32, u32),
}

impl FrameTarget for StillTarget {
    fn format(&self) -> wgpu::TextureFormat {
        self.format
    }
    fn size_px(&self) -> (u32, u32) {
        self.size
    }
    fn view(&mut self) -> wgpu::TextureView {
        self.view.clone()
    }
}

impl Renderer {
    /// `over` on the picture of `under`, which is drawn only when the one kept under `key` is not it;
    /// the pictures of another layer build go. [`Self::render`] drops them all.
    pub fn render_kept(
        &mut self,
        ctx: &GpuContext,
        key: StillKey,
        under: &DrawList,
        over: &DrawList,
        target: &mut dyn FrameTarget,
    ) -> Option<DrawnEvent> {
        let size = target.size_px();
        if size.0 == 0 || size.1 == 0 {
            return None;
        }
        self.stills.retain(|s| s.key.0 == key.0 && s.size == size);
        let kept = self.stills.iter().find(|s| s.key == key);
        let view = if let Some(s) = kept {
            s.view.clone()
        } else {
            let format = target.format();
            let texture = ctx.device.create_texture(&wgpu::TextureDescriptor {
                label: Some("still"),
                size: wgpu::Extent3d {
                    width: size.0,
                    height: size.1,
                    depth_or_array_layers: 1,
                },
                mip_level_count: 1,
                sample_count: 1,
                dimension: wgpu::TextureDimension::D2,
                format,
                usage: wgpu::TextureUsages::RENDER_ATTACHMENT
                    | wgpu::TextureUsages::TEXTURE_BINDING,
                view_formats: &[],
            });
            let view = texture.create_view(&wgpu::TextureViewDescriptor::default());
            let mut still = StillTarget {
                view: view.clone(),
                format,
                size,
            };
            let drawn = self.render_over(ctx, None, under, &mut still);
            if !under.items.is_empty() && drawn.is_none() {
                // Not all of it: shown as far as it is, and drawn again.
                self.render_over(ctx, Some(&view), over, target);
                return None;
            }
            if self.stills.len() == STILLS {
                self.stills.remove(0);
            }
            self.stills.push(Still {
                key,
                size,
                view: view.clone(),
            });
            self.still_draws += 1;
            view
        };
        self.render_over(ctx, Some(&view), over, target)
    }

    /// Test hook: how many pictures were drawn to be kept.
    pub fn still_draws(&self) -> u64 {
        self.still_draws
    }
}
