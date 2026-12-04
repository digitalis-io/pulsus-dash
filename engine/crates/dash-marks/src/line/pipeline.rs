//! The line mark's pipelines: P1–P5 compute (`decimate.wgsl`, `link.wgsl`, `scan.wgsl`; T1 only)
//! and the capsule render pipeline (`line.wgsl`): triangle list, 6 vertices per instance, `LineInstance` as
//! an instance vertex buffer, `src-alpha, one-minus-src-alpha` blending, no depth, no MSAA. The
//! area pipeline (`area.wgsl`, #282 Part 2b) draws the same instances with the same layout and
//! blend. Both render modules are `common.wgsl` followed by their own source.

use dash_gpu::GpuContext;

use super::gpu::INSTANCE_BYTES;

#[derive(Clone, Debug)]
pub(super) struct Pipelines {
    pub(super) view_bgl: wgpu::BindGroupLayout,
    pub(super) line: wgpu::RenderPipeline,
    /// The area under the joins (ADR-0036), onto the frame.
    pub(super) area: wgpu::RenderPipeline,
    /// The line into the dim layer (plan #68 C2c2 §3.3): `Rgba8Unorm`, premultiplied (colour
    /// `SrcAlpha, OneMinusSrcAlpha`; alpha `One, OneMinusSrcAlpha`).
    pub(super) line_dim: wgpu::RenderPipeline,
    /// #69 Part 1 (plan §3.3): the depth-tested draw. The prepass writes the depth of each stroke
    /// fragment at least half covered (no colour); the line then tests against it (≤, no write);
    /// the ribbons (`ribbon.wgsl`) test and blend.
    pub(super) line_prepass: wgpu::RenderPipeline,
    /// The strokes' cores (owner decision 2026-11-30): tested `<` with a small negative bias and
    /// written, so each pixel of a lane is drawn once.
    pub(super) line_core: wgpu::RenderPipeline,
    /// The strokes' anti-aliased fringes, where no core was drawn (≤, no write).
    pub(super) line_test: wgpu::RenderPipeline,
    pub(super) ribbon: wgpu::RenderPipeline,
    /// The 3D scene (owner decision 2026-11-30): its backdrop (one triangle, no instances), and
    /// the lanes' halo blended `max` on the dark scene and `min` on the light one (tested `≤`, no
    /// write).
    pub(super) backdrop: wgpu::RenderPipeline,
    pub(super) glow_add: wgpu::RenderPipeline,
    pub(super) glow_over: wgpu::RenderPipeline,
    /// The lanes' styled fill in 3D (#410, `fill3d.wgsl`): under the strokes (tested `≤`, never
    /// written) and over the lanes behind them (tested `<` and written, front to back).
    pub(super) fill_under: wgpu::RenderPipeline,
    pub(super) fill_over: wgpu::RenderPipeline,
    /// #410 r3: a fill fading in with its Line item (a comparison layer's crossfade): its settled
    /// look (the fill over the scene) laid over the established fills at the fade's progress,
    /// tested `<`, never written, so the picture moves from one to the other with the fade.
    pub(super) fill_fading: wgpu::RenderPipeline,
    /// #410: a dashed lane's screen phases: each capsule's screen length (`dash_len.wgsl`, group 1
    /// its instances and path flags) and the segmented scan's passes (`dash_scan.wgsl`), into
    /// `Rg32Float`; None where that format cannot be rendered to.
    pub(super) dash_len: Option<wgpu::RenderPipeline>,
    pub(super) dash_scan: Option<wgpu::RenderPipeline>,
    pub(super) dash_len_bgl: wgpu::BindGroupLayout,
    pub(super) dash_scan_bgl: wgpu::BindGroupLayout,
    /// The draw style's marks in 3D (#410 part 2, `marks3d.wgsl`): the 2D shapes in their lanes'
    /// planes under the strokes' order (never tested or written), then the bars' boxes (back faces
    /// culled) and the points' sprites, tested `≤` and written, the lanes farthest first.
    pub(super) marks_under: wgpu::RenderPipeline,
    pub(super) marks_box: wgpu::RenderPipeline,
    pub(super) marks_sprite: wgpu::RenderPipeline,
    /// A comparison layer's marks fading in with its Line item: tested `≤`, never written, after
    /// the established marks, so a faint one never keeps a mark behind it from drawing.
    pub(super) marks_box_fading: wgpu::RenderPipeline,
    pub(super) marks_sprite_fading: wgpu::RenderPipeline,
    pub(super) depth_format: wgpu::TextureFormat,
}

/// The depth format of a tier (plan §3.3): `Depth32Float` on T1, `Depth24Plus` on T2.
pub fn depth_format(tier: dash_gpu::Tier) -> wgpu::TextureFormat {
    match tier {
        dash_gpu::Tier::T1 => wgpu::TextureFormat::Depth32Float,
        dash_gpu::Tier::T2 => wgpu::TextureFormat::Depth24Plus,
    }
}

/// `line.wgsl` after the shared view and mapping (`common.wgsl`).
pub const LINE_WGSL: &str = concat!(include_str!("common.wgsl"), include_str!("line.wgsl"));
/// `area.wgsl` after the shared view and mapping (`common.wgsl`).
pub const AREA_WGSL: &str = concat!(include_str!("common.wgsl"), include_str!("area.wgsl"));
/// `ribbon.wgsl` after the shared view and mapping (`common.wgsl`).
pub const RIBBON_WGSL: &str = concat!(include_str!("common.wgsl"), include_str!("ribbon.wgsl"));

/// `dash_len.wgsl` after the shared view and mapping (`common.wgsl`).
pub const DASH_LEN_WGSL: &str = concat!(include_str!("common.wgsl"), include_str!("dash_len.wgsl"));

/// `fill3d.wgsl` after the shared view and mapping (`common.wgsl`).
pub const FILL3D_WGSL: &str = concat!(include_str!("common.wgsl"), include_str!("fill3d.wgsl"));

/// `marks3d.wgsl` after the shared view and mapping (`common.wgsl`).
pub const MARKS3D_WGSL: &str = concat!(include_str!("common.wgsl"), include_str!("marks3d.wgsl"));

/// One mark of the 3D marks (`marks3d.wgsl`, #410 part 2): a 2D rect (x0, y0, x1, y1) or disc
/// (cx, cy, r, 0), CSS px; its 2D straight-alpha colour; its lane; its kind (0 a box, 1 a sprite,
/// 2 none); its series' own colour and the 2D view's multiplier; its value row, CSS px.
#[repr(C)]
#[derive(Clone, Copy, Debug, bytemuck::Pod, bytemuck::Zeroable)]
pub(super) struct Mark3dInstance {
    pub(super) geom: [f32; 4],
    pub(super) colour: [f32; 4],
    pub(super) lane: u32,
    pub(super) kind: u32,
    pub(super) series: [u8; 4],
    pub(super) row: f32,
}

/// One vertex of the 3D fill (`fill3d.wgsl`): CSS px, its lane, its straight-alpha colour and how
/// far below its line it lies.
#[repr(C)]
#[derive(Clone, Copy, Debug, bytemuck::Pod, bytemuck::Zeroable)]
pub(super) struct Fill3dVertex {
    pub(super) pos: [f32; 2],
    pub(super) lane: u32,
    pub(super) colour: [f32; 4],
    /// CSS px from its series' line into the band.
    pub(super) below: f32,
    /// Its series' own colour and the 2D view's alpha multiplier (`LaneFill::series`).
    pub(super) series: [u8; 4],
}

/// The winding of a 3D mark's front faces (`marks3d.wgsl` `vs_box` winds each face about its
/// outward normal in CSS x, y down, lanes back; the view maps that frame to clip space with one
/// fixed handedness in every pose).
const MARKS_FRONT_FACE: wgpu::FrontFace = wgpu::FrontFace::Ccw;

/// The dim layer's format (plan #68 C2c2 §3.3).
pub(super) const DIM_FORMAT: wgpu::TextureFormat = wgpu::TextureFormat::Rgba8Unorm;

/// The T1 decimation passes P1–P5 (never created on T2, which has no compute).
#[derive(Clone, Debug)]
pub(super) struct ComputePipelines {
    pub(super) pass_bgl: wgpu::BindGroupLayout,
    pub(super) data_bgl: wgpu::BindGroupLayout,
    pub(super) reduce: wgpu::ComputePipeline,
    pub(super) count: wgpu::ComputePipeline,
    pub(super) scan: wgpu::ComputePipeline,
    pub(super) emit: wgpu::ComputePipeline,
    pub(super) spill: wgpu::ComputePipeline,
}

impl ComputePipelines {
    /// The number of compute pipelines.
    pub(super) const COUNT: u32 = 5;
}

fn storage_entry(binding: u32, read_only: bool) -> wgpu::BindGroupLayoutEntry {
    wgpu::BindGroupLayoutEntry {
        binding,
        visibility: wgpu::ShaderStages::COMPUTE,
        ty: wgpu::BindingType::Buffer {
            ty: wgpu::BufferBindingType::Storage { read_only },
            has_dynamic_offset: false,
            min_binding_size: None,
        },
        count: None,
    }
}

fn uniform_entry(visibility: wgpu::ShaderStages) -> wgpu::BindGroupLayoutEntry {
    wgpu::BindGroupLayoutEntry {
        binding: 0,
        visibility,
        ty: wgpu::BindingType::Buffer {
            ty: wgpu::BufferBindingType::Uniform,
            has_dynamic_offset: false,
            min_binding_size: None,
        },
        count: None,
    }
}

/// An unfilterable float 2D texture read with `textureLoad`.
fn float_texture_entry(binding: u32, visibility: wgpu::ShaderStages) -> wgpu::BindGroupLayoutEntry {
    wgpu::BindGroupLayoutEntry {
        binding,
        visibility,
        ty: wgpu::BindingType::Texture {
            sample_type: wgpu::TextureSampleType::Float { filterable: false },
            view_dimension: wgpu::TextureViewDimension::D2,
            multisampled: false,
        },
        count: None,
    }
}

fn module(ctx: &GpuContext, label: &str, src: &str) -> wgpu::ShaderModule {
    ctx.device
        .create_shader_module(wgpu::ShaderModuleDescriptor {
            label: Some(label),
            source: wgpu::ShaderSource::Wgsl(src.into()),
        })
}

/// The decimation compute pipelines (explicit layouts: one uniform group, one data group of eight
/// storage buffers).
pub(super) fn compute_pipelines(ctx: &GpuContext) -> ComputePipelines {
    let d = &ctx.device;
    let decimate_m = module(ctx, "decimate.wgsl", include_str!("decimate.wgsl"));
    let link_m = module(ctx, "link.wgsl", include_str!("link.wgsl"));
    let scan_m = module(ctx, "scan.wgsl", include_str!("scan.wgsl"));
    let pass_bgl = d.create_bind_group_layout(&wgpu::BindGroupLayoutDescriptor {
        label: Some("pass"),
        entries: &[uniform_entry(wgpu::ShaderStages::COMPUTE)],
    });
    let mut entries: Vec<wgpu::BindGroupLayoutEntry> =
        (0..3).map(|b| storage_entry(b, true)).collect();
    entries.extend((3..8).map(|b| storage_entry(b, false)));
    let data_bgl = d.create_bind_group_layout(&wgpu::BindGroupLayoutDescriptor {
        label: Some("data"),
        entries: &entries,
    });
    let compute_layout = d.create_pipeline_layout(&wgpu::PipelineLayoutDescriptor {
        label: Some("decimation"),
        bind_group_layouts: &[Some(&pass_bgl), Some(&data_bgl)],
        immediate_size: 0,
    });
    let compute = |m: &wgpu::ShaderModule, entry: &str| {
        d.create_compute_pipeline(&wgpu::ComputePipelineDescriptor {
            label: Some(entry),
            layout: Some(&compute_layout),
            module: m,
            entry_point: Some(entry),
            compilation_options: wgpu::PipelineCompilationOptions::default(),
            cache: None,
        })
    };
    ComputePipelines {
        reduce: compute(&decimate_m, "reduce"),
        spill: compute(&decimate_m, "spill"),
        count: compute(&link_m, "count"),
        emit: compute(&link_m, "emit"),
        scan: compute(&scan_m, "scan"),
        pass_bgl,
        data_bgl,
    }
}

/// The capsule render pipeline (both tiers).
pub(super) fn pipelines(ctx: &GpuContext, format: wgpu::TextureFormat) -> Pipelines {
    let d = &ctx.device;
    let line_m = module(ctx, "line.wgsl", LINE_WGSL);
    let area_m = module(ctx, "area.wgsl", AREA_WGSL);
    // The view uniform, and the value ramp's texture and sampler (T30-005).
    let [ramp_tex, ramp_smp] = crate::ramp::layout_entries(1);
    let view_bgl = d.create_bind_group_layout(&wgpu::BindGroupLayoutDescriptor {
        label: Some("view"),
        entries: &[
            uniform_entry(wgpu::ShaderStages::VERTEX | wgpu::ShaderStages::FRAGMENT),
            ramp_tex,
            ramp_smp,
            // #410: a dashed lane's screen phases (`dash.rs`), read by the vertex stage.
            float_texture_entry(3, wgpu::ShaderStages::VERTEX),
        ],
    });
    let render_layout = d.create_pipeline_layout(&wgpu::PipelineLayoutDescriptor {
        label: Some("line"),
        bind_group_layouts: &[Some(&view_bgl)],
        immediate_size: 0,
    });
    let attributes = wgpu::vertex_attr_array![0 => Uint32, 1 => Float32, 2 => Float32, 3 => Uint32];
    let dash_attributes = wgpu::vertex_attr_array![4 => Float32x2];
    let zfmt = depth_format(ctx.tier);
    let make_vs = |label: &str,
                   m: &wgpu::ShaderModule,
                   vs: &str,
                   fs: &str,
                   format: wgpu::TextureFormat,
                   blend: wgpu::BlendState,
                   depth: Option<(bool, wgpu::ColorWrites)>,
                   core: bool| {
        d.create_render_pipeline(&wgpu::RenderPipelineDescriptor {
            label: Some(label),
            layout: Some(&render_layout),
            vertex: wgpu::VertexState {
                module: m,
                entry_point: Some(vs),
                compilation_options: wgpu::PipelineCompilationOptions::default(),
                buffers: &[
                    Some(wgpu::VertexBufferLayout {
                        array_stride: INSTANCE_BYTES,
                        step_mode: wgpu::VertexStepMode::Instance,
                        attributes: &attributes,
                    }),
                    // #410: each instance's way along its path (`dash.rs`: its sign); the
                    // instance buffer stands in when the item has no pattern (`View.dash.x` 0).
                    Some(wgpu::VertexBufferLayout {
                        array_stride: super::dash::PHASE_BYTES,
                        step_mode: wgpu::VertexStepMode::Instance,
                        attributes: &dash_attributes,
                    }),
                ],
            },
            primitive: wgpu::PrimitiveState::default(),
            depth_stencil: depth.map(|(write, _)| wgpu::DepthStencilState {
                format: zfmt,
                depth_write_enabled: Some(write),
                depth_compare: Some(if core {
                    wgpu::CompareFunction::Less
                } else {
                    wgpu::CompareFunction::LessEqual
                }),
                stencil: wgpu::StencilState::default(),
                bias: if core {
                    wgpu::DepthBiasState {
                        constant: -2,
                        slope_scale: 0.0,
                        clamp: 0.0,
                    }
                } else {
                    wgpu::DepthBiasState::default()
                },
            }),
            multisample: wgpu::MultisampleState::default(),
            fragment: Some(wgpu::FragmentState {
                module: m,
                entry_point: Some(fs),
                compilation_options: wgpu::PipelineCompilationOptions::default(),
                targets: &[Some(wgpu::ColorTargetState {
                    format,
                    blend: Some(blend),
                    write_mask: depth.map_or(wgpu::ColorWrites::ALL, |(_, w)| w),
                })],
            }),
            multiview_mask: None,
            cache: None,
        })
    };
    let make_full =
        |label: &str,
         m: &wgpu::ShaderModule,
         fs: &str,
         format: wgpu::TextureFormat,
         blend: wgpu::BlendState,
         depth: Option<(bool, wgpu::ColorWrites)>,
         core: bool| { make_vs(label, m, "vs", fs, format, blend, depth, core) };
    let make =
        |label: &str,
         m: &wgpu::ShaderModule,
         format: wgpu::TextureFormat,
         blend: wgpu::BlendState| make_full(label, m, "fs", format, blend, None, false);
    let line = make("line", &line_m, format, wgpu::BlendState::ALPHA_BLENDING);
    let alpha = wgpu::BlendState::ALPHA_BLENDING;
    let line_prepass = make_full(
        "line prepass",
        &line_m,
        "fs_depth",
        format,
        alpha,
        Some((true, wgpu::ColorWrites::empty())),
        false,
    );
    let line_core = make_full(
        "line core",
        &line_m,
        "fs_core",
        format,
        alpha,
        Some((true, wgpu::ColorWrites::ALL)),
        true,
    );
    let line_test = make_full(
        "line test",
        &line_m,
        "fs_fringe",
        format,
        alpha,
        Some((false, wgpu::ColorWrites::ALL)),
        false,
    );
    let ribbon_m = module(ctx, "ribbon.wgsl", RIBBON_WGSL);
    let ribbon = make_full(
        "ribbon",
        &ribbon_m,
        "fs",
        format,
        alpha,
        Some((false, wgpu::ColorWrites::ALL)),
        false,
    );
    let area = make("area", &area_m, format, wgpu::BlendState::ALPHA_BLENDING);
    let premultiplied = wgpu::BlendState {
        color: wgpu::BlendComponent {
            src_factor: wgpu::BlendFactor::SrcAlpha,
            dst_factor: wgpu::BlendFactor::OneMinusSrcAlpha,
            operation: wgpu::BlendOperation::Add,
        },
        alpha: wgpu::BlendComponent {
            src_factor: wgpu::BlendFactor::One,
            dst_factor: wgpu::BlendFactor::OneMinusSrcAlpha,
            operation: wgpu::BlendOperation::Add,
        },
    };
    let line_dim = make("line dim", &line_m, DIM_FORMAT, premultiplied);
    let extreme = |operation| wgpu::BlendState {
        color: wgpu::BlendComponent {
            src_factor: wgpu::BlendFactor::One,
            dst_factor: wgpu::BlendFactor::One,
            operation,
        },
        alpha: wgpu::BlendComponent {
            src_factor: wgpu::BlendFactor::One,
            dst_factor: wgpu::BlendFactor::One,
            operation,
        },
    };
    let tested = Some((false, wgpu::ColorWrites::ALL));
    let glow_add = make_vs(
        "line glow add",
        &line_m,
        "vs_glow",
        "fs_glow_add",
        format,
        extreme(wgpu::BlendOperation::Max),
        tested,
        false,
    );
    let glow_over = make_vs(
        "line glow over",
        &line_m,
        "vs_glow",
        "fs_glow_over",
        format,
        extreme(wgpu::BlendOperation::Min),
        tested,
        false,
    );
    let backdrop = d.create_render_pipeline(&wgpu::RenderPipelineDescriptor {
        label: Some("backdrop"),
        layout: Some(&render_layout),
        vertex: wgpu::VertexState {
            module: &line_m,
            entry_point: Some("vs_backdrop"),
            compilation_options: wgpu::PipelineCompilationOptions::default(),
            buffers: &[],
        },
        primitive: wgpu::PrimitiveState::default(),
        depth_stencil: Some(wgpu::DepthStencilState {
            format: zfmt,
            depth_write_enabled: Some(false),
            depth_compare: Some(wgpu::CompareFunction::Always),
            stencil: wgpu::StencilState::default(),
            bias: wgpu::DepthBiasState::default(),
        }),
        multisample: wgpu::MultisampleState::default(),
        fragment: Some(wgpu::FragmentState {
            module: &line_m,
            entry_point: Some("fs_backdrop"),
            compilation_options: wgpu::PipelineCompilationOptions::default(),
            targets: &[Some(wgpu::ColorTargetState {
                format,
                blend: Some(wgpu::BlendState::ALPHA_BLENDING),
                write_mask: wgpu::ColorWrites::ALL,
            })],
        }),
        multiview_mask: None,
        cache: None,
    });
    let fill3d_m = module(ctx, "fill3d.wgsl", FILL3D_WGSL);
    let fill3d_with = |label: &str,
                       vs: &str,
                       fs: &str,
                       write: bool,
                       compare: wgpu::CompareFunction| {
        d.create_render_pipeline(&wgpu::RenderPipelineDescriptor {
            label: Some(label),
            layout: Some(&render_layout),
            vertex: wgpu::VertexState {
                module: &fill3d_m,
                entry_point: Some(vs),
                compilation_options: wgpu::PipelineCompilationOptions::default(),
                buffers: &[Some(wgpu::VertexBufferLayout {
                    array_stride: std::mem::size_of::<Fill3dVertex>() as u64,
                    step_mode: wgpu::VertexStepMode::Vertex,
                    attributes: &wgpu::vertex_attr_array![0 => Float32x2, 1 => Uint32, 2 => Float32x4, 3 => Float32, 4 => Unorm8x4],
                })],
            },
            primitive: wgpu::PrimitiveState::default(),
            depth_stencil: Some(wgpu::DepthStencilState {
                format: zfmt,
                depth_write_enabled: Some(write),
                depth_compare: Some(compare),
                stencil: wgpu::StencilState::default(),
                bias: wgpu::DepthBiasState::default(),
            }),
            multisample: wgpu::MultisampleState::default(),
            fragment: Some(wgpu::FragmentState {
                module: &fill3d_m,
                entry_point: Some(fs),
                compilation_options: wgpu::PipelineCompilationOptions::default(),
                targets: &[Some(wgpu::ColorTargetState {
                    format,
                    blend: Some(wgpu::BlendState::ALPHA_BLENDING),
                    write_mask: wgpu::ColorWrites::ALL,
                })],
            }),
            multiview_mask: None,
            cache: None,
        })
    };
    let fill3d = |label: &str, vs: &str, write: bool, compare: wgpu::CompareFunction| {
        fill3d_with(label, vs, "fs", write, compare)
    };
    let fill_under = fill3d(
        "fill3d under",
        "vs_under",
        false,
        wgpu::CompareFunction::LessEqual,
    );
    let fill_over = fill3d("fill3d over", "vs_over", true, wgpu::CompareFunction::Less);
    let fill_fading = fill3d_with(
        "fill3d fading",
        "vs_fading",
        "fs_fading",
        false,
        wgpu::CompareFunction::Less,
    );
    let marks_m = module(ctx, "marks3d.wgsl", MARKS3D_WGSL);
    let marks = |label: &str,
                 vs: &str,
                 write: bool,
                 compare: wgpu::CompareFunction,
                 cull: Option<wgpu::Face>| {
        d.create_render_pipeline(&wgpu::RenderPipelineDescriptor {
            label: Some(label),
            layout: Some(&render_layout),
            vertex: wgpu::VertexState {
                module: &marks_m,
                entry_point: Some(vs),
                compilation_options: wgpu::PipelineCompilationOptions::default(),
                buffers: &[Some(wgpu::VertexBufferLayout {
                    array_stride: std::mem::size_of::<Mark3dInstance>() as u64,
                    step_mode: wgpu::VertexStepMode::Instance,
                    attributes: &wgpu::vertex_attr_array![0 => Float32x4, 1 => Float32x4, 2 => Uint32, 3 => Uint32, 4 => Unorm8x4, 5 => Float32],
                })],
            },
            primitive: wgpu::PrimitiveState {
                cull_mode: cull,
                front_face: MARKS_FRONT_FACE,
                ..wgpu::PrimitiveState::default()
            },
            depth_stencil: Some(wgpu::DepthStencilState {
                format: zfmt,
                depth_write_enabled: Some(write),
                depth_compare: Some(compare),
                stencil: wgpu::StencilState::default(),
                bias: wgpu::DepthBiasState::default(),
            }),
            multisample: wgpu::MultisampleState::default(),
            fragment: Some(wgpu::FragmentState {
                module: &marks_m,
                entry_point: Some("fs"),
                compilation_options: wgpu::PipelineCompilationOptions::default(),
                targets: &[Some(wgpu::ColorTargetState {
                    format,
                    blend: Some(wgpu::BlendState::ALPHA_BLENDING),
                    write_mask: wgpu::ColorWrites::ALL,
                })],
            }),
            multiview_mask: None,
            cache: None,
        })
    };
    let marks_under = marks(
        "marks3d under",
        "vs_under",
        false,
        wgpu::CompareFunction::Always,
        None,
    );
    let marks_box = marks(
        "marks3d box",
        "vs_box",
        true,
        wgpu::CompareFunction::LessEqual,
        Some(wgpu::Face::Back),
    );
    let marks_sprite = marks(
        "marks3d sprite",
        "vs_sprite",
        true,
        wgpu::CompareFunction::LessEqual,
        None,
    );
    let marks_box_fading = marks(
        "marks3d box fading",
        "vs_box",
        false,
        wgpu::CompareFunction::LessEqual,
        Some(wgpu::Face::Back),
    );
    let marks_sprite_fading = marks(
        "marks3d sprite fading",
        "vs_sprite",
        false,
        wgpu::CompareFunction::LessEqual,
        None,
    );
    let tex_u = wgpu::BindGroupLayoutEntry {
        binding: 0,
        visibility: wgpu::ShaderStages::FRAGMENT,
        ty: wgpu::BindingType::Texture {
            sample_type: wgpu::TextureSampleType::Uint,
            view_dimension: wgpu::TextureViewDimension::D2,
            multisampled: false,
        },
        count: None,
    };
    let dash_len_bgl = d.create_bind_group_layout(&wgpu::BindGroupLayoutDescriptor {
        label: Some("dash len"),
        entries: &[tex_u, float_texture_entry(1, wgpu::ShaderStages::FRAGMENT)],
    });
    let dash_scan_bgl = d.create_bind_group_layout(&wgpu::BindGroupLayoutDescriptor {
        label: Some("dash scan"),
        entries: &[
            wgpu::BindGroupLayoutEntry {
                binding: 0,
                visibility: wgpu::ShaderStages::FRAGMENT,
                ty: wgpu::BindingType::Buffer {
                    ty: wgpu::BufferBindingType::Uniform,
                    has_dynamic_offset: true,
                    min_binding_size: None,
                },
                count: None,
            },
            float_texture_entry(1, wgpu::ShaderStages::FRAGMENT),
        ],
    });
    let scan_target =
        |label: &str, layout: &wgpu::PipelineLayout, m: &wgpu::ShaderModule, fs: &str| {
            d.create_render_pipeline(&wgpu::RenderPipelineDescriptor {
                label: Some(label),
                layout: Some(layout),
                vertex: wgpu::VertexState {
                    module: m,
                    entry_point: Some("vs_full"),
                    compilation_options: wgpu::PipelineCompilationOptions::default(),
                    buffers: &[],
                },
                primitive: wgpu::PrimitiveState::default(),
                depth_stencil: None,
                multisample: wgpu::MultisampleState::default(),
                fragment: Some(wgpu::FragmentState {
                    module: m,
                    entry_point: Some(fs),
                    compilation_options: wgpu::PipelineCompilationOptions::default(),
                    targets: &[Some(wgpu::ColorTargetState {
                        format: wgpu::TextureFormat::Rg32Float,
                        blend: None,
                        write_mask: wgpu::ColorWrites::ALL,
                    })],
                }),
                multiview_mask: None,
                cache: None,
            })
        };
    let (dash_len, dash_scan) = if ctx.float_targets {
        let len_m = module(ctx, "dash_len.wgsl", DASH_LEN_WGSL);
        let scan_m = module(ctx, "dash_scan.wgsl", include_str!("dash_scan.wgsl"));
        let len_layout = d.create_pipeline_layout(&wgpu::PipelineLayoutDescriptor {
            label: Some("dash len"),
            bind_group_layouts: &[Some(&view_bgl), Some(&dash_len_bgl)],
            immediate_size: 0,
        });
        let scan_layout = d.create_pipeline_layout(&wgpu::PipelineLayoutDescriptor {
            label: Some("dash scan"),
            bind_group_layouts: &[Some(&dash_scan_bgl)],
            immediate_size: 0,
        });
        (
            Some(scan_target("dash len", &len_layout, &len_m, "fs_len")),
            Some(scan_target("dash scan", &scan_layout, &scan_m, "fs_scan")),
        )
    } else {
        (None, None)
    };
    Pipelines {
        marks_under,
        marks_box,
        marks_sprite,
        marks_box_fading,
        marks_sprite_fading,
        fill_fading,
        dash_len,
        dash_scan,
        dash_len_bgl,
        dash_scan_bgl,
        fill_under,
        fill_over,
        backdrop,
        glow_add,
        glow_over,
        line,
        area,
        line_dim,
        line_prepass,
        line_core,
        line_test,
        ribbon,
        depth_format: zfmt,
        view_bgl,
    }
}
