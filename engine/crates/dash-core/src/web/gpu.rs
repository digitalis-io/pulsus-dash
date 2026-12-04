//! The render worker's GPU (plan #68 C1 §4.1, §4.2): one device for every frame, WebGPU (T1) or,
//! with `forceT2` or when WebGPU has no adapter or device, WebGL2 (T2). On T1 each frame has its
//! own surface on its transferred `OffscreenCanvas`; on T2 every frame draws on one shared GL
//! surface at its own size and the result is transferred to the frame's `bitmaprenderer`.

use std::sync::Arc;
use std::sync::atomic::{AtomicBool, AtomicU8, Ordering};

use dash_gpu::{FrameTarget, GpuContext, Tier};
use wasm_bindgen::JsCast;

use crate::recovery::LostReason;

/// Why the GPU could not start.
#[derive(Debug, thiserror::Error)]
pub(crate) enum InitError {
    #[error("no adapter")]
    NoAdapter,
    #[error("device: {0}")]
    Device(String),
    #[error("surface: {0}")]
    Surface(String),
}

/// The device and what made it.
pub(crate) struct Gpu {
    pub(crate) ctx: GpuContext,
    pub(crate) adapter: wgpu::Adapter,
    pub(crate) instance: wgpu::Instance,
    /// T2: the shared GL canvas and its surface.
    pub(crate) shared: Option<Shared>,
    /// Set by the device-lost callback.
    pub(crate) lost: Arc<AtomicBool>,
    /// The last loss's reason (#611): `LostReason::code`, 0 before any loss. An atomic, so the
    /// callback never blocks the render loop (T03-008).
    pub(crate) lost_why: Arc<AtomicU8>,
}

impl std::fmt::Debug for Gpu {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("Gpu")
            .field("tier", &self.ctx.tier)
            .field("adapter", &self.ctx.info.name)
            .finish()
    }
}

/// T2's one GL surface.
#[derive(Debug)]
pub(crate) struct Shared {
    pub(crate) canvas: web_sys::OffscreenCanvas,
    pub(crate) surface: wgpu::Surface<'static>,
    pub(crate) config: wgpu::SurfaceConfiguration,
}

fn instance(backends: wgpu::Backends) -> wgpu::InstanceDescriptor {
    let mut d = wgpu::InstanceDescriptor::new_without_display_handle();
    d.backends = backends;
    d
}

async fn device(
    adapter: &wgpu::Adapter,
    limits: wgpu::Limits,
) -> Result<(wgpu::Device, wgpu::Queue), InitError> {
    let desc = wgpu::DeviceDescriptor {
        label: Some("dash-render"),
        required_limits: limits,
        ..wgpu::DeviceDescriptor::default()
    };
    adapter
        .request_device(&desc)
        .await
        .map_err(|e| InitError::Device(e.to_string()))
}

/// The surface format: `Bgra8Unorm` or `Rgba8Unorm`, never sRGB (D-BLEND).
pub(crate) fn format(caps: &wgpu::SurfaceCapabilities) -> Option<wgpu::TextureFormat> {
    [
        wgpu::TextureFormat::Bgra8Unorm,
        wgpu::TextureFormat::Rgba8Unorm,
    ]
    .into_iter()
    .find(|f| caps.formats.contains(f))
}

/// The device's loss flag and its last reason code.
type Watch = (Arc<AtomicBool>, Arc<AtomicU8>);

/// wgpu's reason as the engine's category.
fn lost_reason(r: wgpu::DeviceLostReason) -> LostReason {
    match r {
        wgpu::DeviceLostReason::Destroyed => LostReason::Destroyed,
        wgpu::DeviceLostReason::Unknown => LostReason::Unknown,
    }
}

fn watch(device: &wgpu::Device) -> Watch {
    let lost = Arc::new(AtomicBool::new(false));
    let why = Arc::new(AtomicU8::new(0));
    let (l, w) = (lost.clone(), why.clone());
    device.set_device_lost_callback(move |reason, message| {
        // #611 (T05-013): only the category is logged and reported; the driver's message, which
        // may hold labels or paths, only in a debug build.
        let r = lost_reason(reason);
        w.store(r.code(), Ordering::Release);
        let what = crate::recovery::FatalCategory::DeviceLost(r).as_str();
        web_sys::console::warn_1(&format!("pulsus engine: {what}").into());
        if cfg!(debug_assertions) {
            web_sys::console::debug_1(&format!("pulsus engine: device lost: {message}").into());
        }
        l.store(true, Ordering::Release);
        // The frame loop may be idle: a tick handles the loss (review r1 #2).
        super::wake();
    });
    // Validation errors are logged, never a panic: a frame that fails reports `failed`.
    // #611: its category only; the text (labels, shader source) in a debug build.
    device.on_uncaptured_error(Arc::new(|e: wgpu::Error| {
        let what = match &e {
            wgpu::Error::OutOfMemory { .. } => "oom",
            wgpu::Error::Validation { .. } => "validation",
            wgpu::Error::Internal { .. } => "internal",
        };
        web_sys::console::warn_1(&format!("pulsus engine: gpu error: {what}").into());
        if cfg!(debug_assertions) {
            web_sys::console::debug_1(&format!("pulsus engine: {e}").into());
        }
    }));
    (lost, why)
}

/// T1: WebGPU with the adapter's buffer limits (the instance buffer may be as large as allowed).
async fn webgpu() -> Result<Gpu, InitError> {
    let instance =
        wgpu::util::new_instance_with_webgpu_detection(instance(wgpu::Backends::BROWSER_WEBGPU))
            .await;
    let adapter = instance
        .request_adapter(&wgpu::RequestAdapterOptions::default())
        .await
        .map_err(|_| InitError::NoAdapter)?;
    // Clamped to the adapter: a limit above it fails `requestDevice` (an adapter below a default).
    let limits = dash_gpu::requested_limits(Tier::T1, &adapter.limits());
    let (device, queue) = device(&adapter, limits).await?;
    let (lost, lost_why) = watch(&device);
    let ctx = GpuContext::from_device(device, queue, Tier::T1, adapter.get_info());
    Ok(Gpu {
        ctx,
        adapter,
        instance,
        shared: None,
        lost,
        lost_why,
    })
}

/// T2: WebGL2 on one shared `OffscreenCanvas` (a GL adapter needs a surface).
async fn webgl2() -> Result<Gpu, InitError> {
    let instance = wgpu::Instance::new(instance(wgpu::Backends::GL));
    let canvas = web_sys::OffscreenCanvas::new(1, 1)
        .map_err(|_| InitError::Surface("OffscreenCanvas".into()))?;
    let surface = instance
        .create_surface(wgpu::SurfaceTarget::OffscreenCanvas(canvas.clone()))
        .map_err(|e| InitError::Surface(e.to_string()))?;
    let adapter = instance
        .request_adapter(&wgpu::RequestAdapterOptions {
            compatible_surface: Some(&surface),
            ..Default::default()
        })
        .await
        .map_err(|_| InitError::NoAdapter)?;
    let limits = dash_gpu::requested_limits(Tier::T2, &adapter.limits());
    let (device, queue) = device(&adapter, limits).await?;
    let caps = surface.get_capabilities(&adapter);
    let format = format(&caps).ok_or_else(|| InitError::Surface("no unorm format".into()))?;
    let config = wgpu::SurfaceConfiguration {
        usage: wgpu::TextureUsages::RENDER_ATTACHMENT,
        format,
        width: 1,
        height: 1,
        present_mode: wgpu::PresentMode::Fifo,
        desired_maximum_frame_latency: 2,
        alpha_mode: wgpu::CompositeAlphaMode::Auto,
        view_formats: Vec::new(),
        color_space: wgpu::SurfaceColorSpace::Auto,
    };
    surface.configure(&device, &config);
    let (lost, lost_why) = watch(&device);
    let mut ctx = GpuContext::from_device(device, queue, Tier::T2, adapter.get_info());
    // #410: the dashed lanes' phase scan renders to `Rg32Float` (EXT_color_buffer_float).
    ctx.float_targets = adapter
        .get_texture_format_features(wgpu::TextureFormat::Rg32Float)
        .allowed_usages
        .contains(wgpu::TextureUsages::RENDER_ATTACHMENT);
    Ok(Gpu {
        ctx,
        adapter,
        instance,
        shared: Some(Shared {
            canvas,
            surface,
            config,
        }),
        lost,
        lost_why,
    })
}

impl Gpu {
    /// WebGPU unless `force_t2`, else (or when it fails) WebGL2.
    pub(crate) async fn init(force_t2: bool) -> Result<Gpu, InitError> {
        if !force_t2 {
            match webgpu().await {
                Ok(g) => return Ok(g),
                Err(e) => web_sys::console::warn_1(
                    &format!("pulsus engine: WebGPU unavailable ({e}); trying WebGL2").into(),
                ),
            }
        }
        webgl2().await
    }

    /// Why the device was lost last (`Unknown` before any loss).
    pub(crate) fn lost_reason(&self) -> LostReason {
        LostReason::from_code(self.lost_why.load(Ordering::Acquire))
    }

    /// The adapter as `<html data-dash-adapter>` shows it.
    pub(crate) fn adapter_text(&self) -> String {
        let i = &self.ctx.info;
        [i.name.as_str(), i.driver.as_str(), i.driver_info.as_str()]
            .into_iter()
            .filter(|s| !s.is_empty())
            .collect::<Vec<_>>()
            .join("; ")
    }
}

/// A surface texture as a frame target.
pub(crate) struct SurfaceTarget {
    pub(crate) texture: wgpu::SurfaceTexture,
    pub(crate) format: wgpu::TextureFormat,
    pub(crate) size: (u32, u32),
}

impl FrameTarget for SurfaceTarget {
    fn format(&self) -> wgpu::TextureFormat {
        self.format
    }
    fn size_px(&self) -> (u32, u32) {
        self.size
    }
    fn view(&mut self) -> wgpu::TextureView {
        self.texture
            .texture
            .create_view(&wgpu::TextureViewDescriptor::default())
    }
}

/// The `bitmaprenderer` context of a T2 frame's canvas.
pub(crate) fn bitmap_context(
    canvas: &web_sys::OffscreenCanvas,
) -> Option<web_sys::ImageBitmapRenderingContext> {
    canvas
        .get_context("bitmaprenderer")
        .ok()
        .flatten()?
        .dyn_into::<web_sys::ImageBitmapRenderingContext>()
        .ok()
}
