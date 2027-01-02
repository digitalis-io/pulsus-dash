//! The picture kept under a moving pointer (T27-014, T27-016): on T2 a frame of many lines takes long
//! on a slow GPU, and a hover changes only the crosshair, the dots and which line stands out. The
//! rest is drawn once into a texture, and each frame is that picture and what lies over it.

use dash_gpu::{FrameTarget, GpuContext};

use super::gpu::Renderer;
use crate::desc::{DrawList, DrawnEvent};

/// The pictures held: the layer as it stands, and with the lines of the left or the right axis dimmed.
/// Of more the one not used for longest goes.
const STILLS: usize = 3;

/// Which picture: the layer's build and how its lines are drawn in it.
pub type StillKey = (u64, u32);

/// A frame under a pointer: what stays, what is drawn over it, and both as one list.
#[derive(Clone, Copy, Debug)]
pub struct Parts<'a> {
    pub under: &'a DrawList,
    pub over: &'a DrawList,
    pub whole: &'a DrawList,
}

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

/// A texture for a picture; None when the device refuses it.
fn still_texture(
    ctx: &GpuContext,
    format: wgpu::TextureFormat,
    size: (u32, u32),
) -> Option<wgpu::TextureView> {
    let memory = ctx.device.push_error_scope(wgpu::ErrorFilter::OutOfMemory);
    let valid = ctx.device.push_error_scope(wgpu::ErrorFilter::Validation);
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
        usage: wgpu::TextureUsages::RENDER_ATTACHMENT | wgpu::TextureUsages::TEXTURE_BINDING,
        view_formats: &[],
    });
    let view = texture.create_view(&wgpu::TextureViewDescriptor::default());
    // On T2 the device is in this thread: a scope's answer is there at once.
    let bad = [refused(valid.pop()), refused(memory.pop())].contains(&true);
    (!bad).then_some(view)
}

/// Whether a scope that is over caught an error.
fn refused(popped: impl Future<Output = Option<wgpu::Error>>) -> bool {
    let mut cx = std::task::Context::from_waker(std::task::Waker::noop());
    matches!(
        std::pin::pin!(popped).poll(&mut cx),
        std::task::Poll::Ready(Some(_))
    )
}

impl Renderer {
    /// `over` on the picture of `under`, which is drawn only when there is none kept under `key`; the
    /// pictures of another layer build go. [`Self::render`] drops them all. Where the device can't make
    /// the texture, the frames of that layer build are drawn whole.
    pub fn render_kept(
        &mut self,
        ctx: &GpuContext,
        key: StillKey,
        parts: &Parts,
        target: &mut dyn FrameTarget,
    ) -> Option<DrawnEvent> {
        let Parts { under, over, whole } = *parts;
        let size = target.size_px();
        if size.0 == 0 || size.1 == 0 {
            return None;
        }
        self.stills.retain(|s| s.key.0 == key.0 && s.size == size);
        if self.no_stills == Some(key.0) {
            return self.render(ctx, whole, target);
        }
        let kept = self.stills.iter().position(|s| s.key == key);
        let view = if let Some(k) = kept {
            let still = self.stills.remove(k);
            let view = still.view.clone();
            self.stills.push(still);
            view
        } else {
            let format = target.format();
            let asked = if std::mem::take(&mut self.fail_still) {
                (0, 0)
            } else {
                size
            };
            let Some(view) = still_texture(ctx, format, asked) else {
                self.no_stills = Some(key.0);
                return self.render(ctx, whole, target);
            };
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

    /// Test hook: the device refuses the next picture's texture.
    pub fn fail_next_still(&mut self) {
        self.fail_still = true;
    }

    /// Test hook: how many pictures were drawn to be kept.
    pub fn still_draws(&self) -> u64 {
        self.still_draws
    }
}
