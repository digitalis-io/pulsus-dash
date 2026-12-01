//! The value ramp's texture (T30-005, ADR-0056, feature `gpu`): the 256-texel LUT of each theme
//! (`dash_tokens::value_ramp_lut`), one row each (0 dark, 1 light), as a 256 × 2 `Rgba8Unorm` 2D
//! texture holding the sRGB bytes as they are (D-BLEND: the pipelines blend sRGB values, as their
//! colour uniforms are), sampled linearly and clamped. A 2D texture, as WebGL2 has no 1D ones. It
//! is built once per renderer: the uniform picks the theme's row, so a theme change rebuilds
//! nothing. Later rows (T28 schemes, #422) join the same texture.

use dash_gpu::GpuContext;
use dash_tokens::{Theme, VALUE_RAMP_TEXELS, value_ramp_lut};

use crate::line::RAMP_ROWS;

/// The ramp texture's view and sampler (the texture lives as long as its view).
#[derive(Debug)]
pub(crate) struct Ramp {
    pub(crate) view: wgpu::TextureView,
    pub(crate) sampler: wgpu::Sampler,
}

/// The ramp's two bind group layout entries at `first` (the texture) and `first + 1` (the
/// sampler), read by the fragment stage.
pub(crate) fn layout_entries(first: u32) -> [wgpu::BindGroupLayoutEntry; 2] {
    [
        wgpu::BindGroupLayoutEntry {
            binding: first,
            visibility: wgpu::ShaderStages::FRAGMENT,
            ty: wgpu::BindingType::Texture {
                sample_type: wgpu::TextureSampleType::Float { filterable: true },
                view_dimension: wgpu::TextureViewDimension::D2,
                multisampled: false,
            },
            count: None,
        },
        wgpu::BindGroupLayoutEntry {
            binding: first + 1,
            visibility: wgpu::ShaderStages::FRAGMENT,
            ty: wgpu::BindingType::Sampler(wgpu::SamplerBindingType::Filtering),
            count: None,
        },
    ]
}

impl Ramp {
    pub(crate) fn new(ctx: &GpuContext) -> Self {
        let texture = ctx.device.create_texture(&wgpu::TextureDescriptor {
            label: Some("value ramp"),
            size: wgpu::Extent3d {
                width: VALUE_RAMP_TEXELS as u32,
                height: RAMP_ROWS,
                depth_or_array_layers: 1,
            },
            mip_level_count: 1,
            sample_count: 1,
            dimension: wgpu::TextureDimension::D2,
            format: wgpu::TextureFormat::Rgba8Unorm,
            usage: wgpu::TextureUsages::TEXTURE_BINDING | wgpu::TextureUsages::COPY_DST,
            view_formats: &[],
        });
        let mut texels = Vec::with_capacity(4 * VALUE_RAMP_TEXELS * RAMP_ROWS as usize);
        texels.extend_from_slice(&value_ramp_lut(Theme::Dark));
        texels.extend_from_slice(&value_ramp_lut(Theme::Light));
        ctx.queue.write_texture(
            wgpu::TexelCopyTextureInfo {
                texture: &texture,
                mip_level: 0,
                origin: wgpu::Origin3d::ZERO,
                aspect: wgpu::TextureAspect::All,
            },
            &texels,
            wgpu::TexelCopyBufferLayout {
                offset: 0,
                bytes_per_row: Some(4 * VALUE_RAMP_TEXELS as u32),
                rows_per_image: Some(RAMP_ROWS),
            },
            wgpu::Extent3d {
                width: VALUE_RAMP_TEXELS as u32,
                height: RAMP_ROWS,
                depth_or_array_layers: 1,
            },
        );
        let view = texture.create_view(&wgpu::TextureViewDescriptor::default());
        let sampler = ctx.device.create_sampler(&wgpu::SamplerDescriptor {
            label: Some("value ramp"),
            address_mode_u: wgpu::AddressMode::ClampToEdge,
            address_mode_v: wgpu::AddressMode::ClampToEdge,
            mag_filter: wgpu::FilterMode::Linear,
            min_filter: wgpu::FilterMode::Linear,
            ..Default::default()
        });
        Self { view, sampler }
    }

    /// The ramp's two bind group entries at `first` and `first + 1`.
    pub(crate) fn entries(&self, first: u32) -> [wgpu::BindGroupEntry<'_>; 2] {
        [
            wgpu::BindGroupEntry {
                binding: first,
                resource: wgpu::BindingResource::TextureView(&self.view),
            },
            wgpu::BindGroupEntry {
                binding: first + 1,
                resource: wgpu::BindingResource::Sampler(&self.sampler),
            },
        ]
    }
}
