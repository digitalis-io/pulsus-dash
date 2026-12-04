//! The styled fill pipeline (T27-003, T27-004; #405, feature `gpu`): the triangles of a
//! `MarkItem::Fill`, drawn by `Renderer::draw` after the guides before it and before the next
//! Line item, in a pass of its own (`LoadOp::Load`, or the clear when nothing came before), no
//! scissor (the CPU clipped them to the plot) and the line pipeline's blend. One vertex buffer,
//! grown to a power of two and never shrunk; the same on T1 and T2 (no storage buffer, no compute).

use dash_gpu::GpuContext;

use crate::desc::{FillVertex, RampRows};
use crate::ramp::Ramp;

/// One vertex as the shader reads it.
#[repr(C)]
#[derive(Clone, Copy, Debug, bytemuck::Pod, bytemuck::Zeroable)]
struct Vert {
    pos: [f32; 2],
    colour: [f32; 4],
}

/// The fill uniform (`fill.wgsl` `U`).
#[repr(C)]
#[derive(Clone, Copy, Debug, bytemuck::Pod, bytemuck::Zeroable)]
struct FillU {
    view_proj: [[f32; 4]; 4],
    device_px: [f32; 2],
    reveal_x: f32,
    pad: f32,
    /// T30-004: the value ramp (1 when on, the LUT row's v, the low and high values' CSS rows).
    ramp: [f32; 4],
}

const VERT_BYTES: u64 = std::mem::size_of::<Vert>() as u64;
/// The vertex buffer starts at 4 096 vertices and doubles as needed (never shrunk).
const MIN_VERTS: u64 = 4096;

/// What one fill pass draws onto.
pub(crate) struct FillTarget<'a> {
    pub(crate) view: &'a wgpu::TextureView,
    pub(crate) size: (u32, u32),
    pub(crate) view_proj: [[f32; 4]; 4],
    pub(crate) dpr: f32,
    pub(crate) load: wgpu::LoadOp<wgpu::Color>,
}

/// The fill pipeline and its buffers. One per renderer.
#[derive(Debug)]
pub(crate) struct Fill {
    pipeline: wgpu::RenderPipeline,
    bind: wgpu::BindGroup,
    uniform: wgpu::Buffer,
    vertices: wgpu::Buffer,
    cap: u64,
}

fn vertex_buffer(ctx: &GpuContext, n: u64) -> wgpu::Buffer {
    ctx.device.create_buffer(&wgpu::BufferDescriptor {
        label: Some("fill vertices"),
        size: n * VERT_BYTES,
        usage: wgpu::BufferUsages::VERTEX | wgpu::BufferUsages::COPY_DST,
        mapped_at_creation: false,
    })
}

/// The fill's pipeline and bind group layout for one target format (#613: shared by every
/// renderer of the device).
#[derive(Clone, Debug)]
pub(crate) struct FillPipe {
    bgl: wgpu::BindGroupLayout,
    pipeline: wgpu::RenderPipeline,
}

impl FillPipe {
    pub(crate) fn new(ctx: &GpuContext, format: wgpu::TextureFormat) -> Self {
        let d = &ctx.device;
        let module = d.create_shader_module(wgpu::ShaderModuleDescriptor {
            label: Some("fill.wgsl"),
            source: wgpu::ShaderSource::Wgsl(include_str!("fill.wgsl").into()),
        });
        let [ramp_tex, ramp_smp] = crate::ramp::layout_entries(1);
        let bgl = d.create_bind_group_layout(&wgpu::BindGroupLayoutDescriptor {
            label: Some("fill"),
            entries: &[
                wgpu::BindGroupLayoutEntry {
                    binding: 0,
                    visibility: wgpu::ShaderStages::VERTEX | wgpu::ShaderStages::FRAGMENT,
                    ty: wgpu::BindingType::Buffer {
                        ty: wgpu::BufferBindingType::Uniform,
                        has_dynamic_offset: false,
                        min_binding_size: None,
                    },
                    count: None,
                },
                ramp_tex,
                ramp_smp,
            ],
        });
        let layout = d.create_pipeline_layout(&wgpu::PipelineLayoutDescriptor {
            label: Some("fill"),
            bind_group_layouts: &[Some(&bgl)],
            immediate_size: 0,
        });
        let attributes = wgpu::vertex_attr_array![0 => Float32x2, 1 => Float32x4];
        let pipeline = d.create_render_pipeline(&wgpu::RenderPipelineDescriptor {
            label: Some("fill"),
            layout: Some(&layout),
            vertex: wgpu::VertexState {
                module: &module,
                entry_point: Some("vs"),
                compilation_options: wgpu::PipelineCompilationOptions::default(),
                buffers: &[Some(wgpu::VertexBufferLayout {
                    array_stride: VERT_BYTES,
                    step_mode: wgpu::VertexStepMode::Vertex,
                    attributes: &attributes,
                })],
            },
            primitive: wgpu::PrimitiveState::default(),
            depth_stencil: None,
            multisample: wgpu::MultisampleState::default(),
            fragment: Some(wgpu::FragmentState {
                module: &module,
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
        });
        Self { bgl, pipeline }
    }
}

impl Fill {
    /// The fill's buffers on a shared pipeline, bound to this renderer's ramp.
    pub(crate) fn new(ctx: &GpuContext, pipe: &FillPipe, ramp: &Ramp) -> Self {
        let d = &ctx.device;
        let uniform = d.create_buffer(&wgpu::BufferDescriptor {
            label: Some("fill uniform"),
            size: std::mem::size_of::<FillU>() as u64,
            usage: wgpu::BufferUsages::UNIFORM | wgpu::BufferUsages::COPY_DST,
            mapped_at_creation: false,
        });
        let bind = d.create_bind_group(&wgpu::BindGroupDescriptor {
            label: Some("fill"),
            layout: &pipe.bgl,
            entries: &{
                let [t, s] = ramp.entries(1);
                [
                    wgpu::BindGroupEntry {
                        binding: 0,
                        resource: uniform.as_entire_binding(),
                    },
                    t,
                    s,
                ]
            },
        });
        Self {
            pipeline: pipe.pipeline.clone(),
            bind,
            uniform,
            vertices: vertex_buffer(ctx, MIN_VERTS),
            cap: MIN_VERTS,
        }
    }

    /// One pass over `t.view` drawing `vertices` (a triangle list), clipped at `reveal_x_css`.
    pub(crate) fn draw(
        &mut self,
        ctx: &GpuContext,
        t: FillTarget<'_>,
        vertices: &[FillVertex],
        reveal_x_css: Option<f32>,
        ramp: Option<RampRows>,
    ) {
        let n = vertices.len() as u64;
        if n > self.cap {
            self.cap = n.next_power_of_two();
            self.vertices = vertex_buffer(ctx, self.cap);
        }
        if n > 0 {
            let v: Vec<Vert> = vertices
                .iter()
                .map(|v| Vert {
                    pos: v.pos,
                    colour: v.colour,
                })
                .collect();
            ctx.queue
                .write_buffer(&self.vertices, 0, bytemuck::cast_slice(&v));
            let u = FillU {
                view_proj: t.view_proj,
                device_px: [t.size.0 as f32, t.size.1 as f32],
                reveal_x: reveal_x_css.map_or(f32::MAX, |x| x * t.dpr),
                pad: 0.0,
                ramp: ramp.map_or([0.0; 4], |r| {
                    [
                        1.0,
                        (r.row as f32 + 0.5) / crate::line::RAMP_ROWS as f32,
                        r.lo_css,
                        r.hi_css,
                    ]
                }),
            };
            ctx.queue
                .write_buffer(&self.uniform, 0, bytemuck::bytes_of(&u));
        }
        let mut enc = ctx.device.create_command_encoder(&Default::default());
        {
            let mut pass = enc.begin_render_pass(&wgpu::RenderPassDescriptor {
                label: Some("fill"),
                color_attachments: &[Some(wgpu::RenderPassColorAttachment {
                    view: t.view,
                    depth_slice: None,
                    resolve_target: None,
                    ops: wgpu::Operations {
                        load: t.load,
                        store: wgpu::StoreOp::Store,
                    },
                })],
                depth_stencil_attachment: None,
                timestamp_writes: None,
                occlusion_query_set: None,
                multiview_mask: None,
            });
            if n > 0 {
                pass.set_pipeline(&self.pipeline);
                pass.set_bind_group(0, &self.bind, &[]);
                pass.set_vertex_buffer(0, self.vertices.slice(..n * VERT_BYTES));
                pass.draw(0..n as u32, 0..1);
            }
        }
        ctx.queue.submit([enc.finish()]);
    }
}
