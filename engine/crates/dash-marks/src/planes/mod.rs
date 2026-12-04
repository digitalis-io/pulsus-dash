//! M2 world planes (#69 Part 1, plan §4.6, feature `gpu`): the quads of `MarkItem::Planes`, drawn
//! after the lines in one pass, translucent and depth-tested against the strokes' prepass (no
//! depth write). The instances are written only when the planes change: a morph moves only the
//! uniform (plan §3.1).

use dash_gpu::GpuContext;

use crate::desc::{DrawList, PlaneQuad};

#[repr(C)]
#[derive(Clone, Copy, Debug, bytemuck::Pod, bytemuck::Zeroable)]
struct Inst {
    origin: [f32; 4],
    u: [f32; 4],
    v: [f32; 4],
    colour: [f32; 4],
}

#[repr(C)]
#[derive(Clone, Copy, Debug, bytemuck::Pod, bytemuck::Zeroable)]
struct U {
    view_proj: [[f32; 4]; 4],
    lane_dz: f32,
    plane_fade: f32,
    lit: f32,
    /// How much of the 3D scene applies: the ticks take `tint` by it (owner decision 2026-11-30).
    scene: f32,
    tint: [f32; 4],
    /// The target's size, device px, the device pixel ratio and the rules' dash period, CSS px.
    px: [f32; 4],
}

const INST_BYTES: u64 = std::mem::size_of::<Inst>() as u64;

/// The plane pipeline and its buffers. One per renderer.
#[derive(Debug)]
pub(crate) struct PlanePass {
    pipeline: wgpu::RenderPipeline,
    pipeline_flat: wgpu::RenderPipeline,
    bind: wgpu::BindGroup,
    uniform: wgpu::Buffer,
    instances: wgpu::Buffer,
    cap: u64,
    /// The quads in the instance buffer (a morph reuses them).
    last: Vec<PlaneQuad>,
    /// Instance writes so far (test hook: none during a morph).
    pub(crate) writes: u64,
}

fn buffer(ctx: &GpuContext, n: u64) -> wgpu::Buffer {
    ctx.device.create_buffer(&wgpu::BufferDescriptor {
        label: Some("planes"),
        size: n * INST_BYTES,
        usage: wgpu::BufferUsages::VERTEX | wgpu::BufferUsages::COPY_DST,
        mapped_at_creation: false,
    })
}

/// The plane pipelines (depth-tested and flat) and their bind group layout for one target format
/// (#613: shared by every renderer of the device).
#[derive(Clone, Debug)]
pub(crate) struct PlanesPipe {
    bgl: wgpu::BindGroupLayout,
    pipeline: wgpu::RenderPipeline,
    pipeline_flat: wgpu::RenderPipeline,
}

impl PlanesPipe {
    pub(crate) fn new(ctx: &GpuContext, format: wgpu::TextureFormat) -> Self {
        let d = &ctx.device;
        let module = d.create_shader_module(wgpu::ShaderModuleDescriptor {
            label: Some("planes.wgsl"),
            source: wgpu::ShaderSource::Wgsl(include_str!("planes.wgsl").into()),
        });
        let bgl = d.create_bind_group_layout(&wgpu::BindGroupLayoutDescriptor {
            label: Some("planes"),
            entries: &[wgpu::BindGroupLayoutEntry {
                binding: 0,
                visibility: wgpu::ShaderStages::VERTEX,
                ty: wgpu::BindingType::Buffer {
                    ty: wgpu::BufferBindingType::Uniform,
                    has_dynamic_offset: false,
                    min_binding_size: None,
                },
                count: None,
            }],
        });
        let layout = d.create_pipeline_layout(&wgpu::PipelineLayoutDescriptor {
            label: Some("planes"),
            bind_group_layouts: &[Some(&bgl)],
            immediate_size: 0,
        });
        let attributes = wgpu::vertex_attr_array![0 => Float32x4, 1 => Float32x4, 2 => Float32x4, 3 => Float32x4];
        let make = |depth: Option<wgpu::TextureFormat>| {
            d.create_render_pipeline(&wgpu::RenderPipelineDescriptor {
                label: Some("planes"),
                layout: Some(&layout),
                vertex: wgpu::VertexState {
                    module: &module,
                    entry_point: Some("vs"),
                    compilation_options: wgpu::PipelineCompilationOptions::default(),
                    buffers: &[Some(wgpu::VertexBufferLayout {
                        array_stride: INST_BYTES,
                        step_mode: wgpu::VertexStepMode::Instance,
                        attributes: &attributes,
                    })],
                },
                primitive: wgpu::PrimitiveState::default(),
                depth_stencil: depth.map(|format| wgpu::DepthStencilState {
                    format,
                    depth_write_enabled: Some(false),
                    depth_compare: Some(wgpu::CompareFunction::LessEqual),
                    stencil: wgpu::StencilState::default(),
                    bias: wgpu::DepthBiasState::default(),
                }),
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
            })
        };
        let pipeline = make(Some(crate::line::depth_format(ctx.tier)));
        let pipeline_flat = make(None);
        Self {
            bgl,
            pipeline,
            pipeline_flat,
        }
    }
}

impl PlanePass {
    /// The plane pass's buffers on shared pipelines.
    pub(crate) fn new(ctx: &GpuContext, pipe: &PlanesPipe) -> Self {
        let d = &ctx.device;
        let uniform = d.create_buffer(&wgpu::BufferDescriptor {
            label: Some("planes uniform"),
            size: std::mem::size_of::<U>() as u64,
            usage: wgpu::BufferUsages::UNIFORM | wgpu::BufferUsages::COPY_DST,
            mapped_at_creation: false,
        });
        let bind = d.create_bind_group(&wgpu::BindGroupDescriptor {
            label: Some("planes"),
            layout: &pipe.bgl,
            entries: &[wgpu::BindGroupEntry {
                binding: 0,
                resource: uniform.as_entire_binding(),
            }],
        });
        Self {
            pipeline: pipe.pipeline.clone(),
            pipeline_flat: pipe.pipeline_flat.clone(),
            bind,
            uniform,
            instances: buffer(ctx, 64),
            cap: 64,
            last: Vec::new(),
            writes: 0,
        }
    }

    /// One pass over `view`: the quads, depth-tested when `depth` is given (cleared first when
    /// `clear_depth`).
    #[allow(clippy::too_many_arguments)]
    pub(crate) fn draw(
        &mut self,
        ctx: &GpuContext,
        view: &wgpu::TextureView,
        depth: Option<&wgpu::TextureView>,
        clear_depth: bool,
        list: &DrawList,
        size: (u32, u32),
        load: wgpu::LoadOp<wgpu::Color>,
        quads: &[PlaneQuad],
    ) {
        let n = quads.len() as u64;
        if self.last != quads {
            if n > self.cap {
                self.cap = n.next_power_of_two();
                self.instances = buffer(ctx, self.cap);
            }
            let inst: Vec<Inst> = quads
                .iter()
                .map(|q| Inst {
                    origin: [
                        q.origin[0],
                        q.origin[1],
                        q.origin[2],
                        // 1: a 3D face (fades in, lit); 2: an axis tick (the scene's tint);
                        // 3: a front shape of the 2D picture only (fades out).
                        if q.fade {
                            1.0
                        } else if q.scene {
                            2.0
                        } else if q.fade_out {
                            3.0
                        } else {
                            0.0
                        },
                    ],
                    // w: the rule (< 0 a lit face, 0 a solid rule, 1 a dashed one) and its
                    // width, CSS px.
                    u: [q.u[0], q.u[1], q.u[2], q.rule.code().0],
                    v: [q.v[0], q.v[1], q.v[2], q.rule.code().1],
                    colour: q.colour.to_f32(),
                })
                .collect();
            ctx.queue
                .write_buffer(&self.instances, 0, bytemuck::cast_slice(&inst));
            self.last = quads.to_vec();
            self.writes += 1;
        }
        let d = &list.view;
        let u = U {
            view_proj: list.view_proj,
            lane_dz: d.lane_spacing * d.morph_t,
            plane_fade: crate::text::second_half(d.p),
            lit: if depth.is_some() { 1.0 } else { 0.0 },
            scene: d.scene.strength,
            tint: d.scene.label.to_f32(),
            px: [
                size.0 as f32,
                size.1 as f32,
                list.dpr.max(1e-3),
                crate::desc::RULE_DASH_CSS,
            ],
        };
        ctx.queue
            .write_buffer(&self.uniform, 0, bytemuck::bytes_of(&u));
        let mut enc = ctx.device.create_command_encoder(&Default::default());
        {
            let mut pass = enc.begin_render_pass(&wgpu::RenderPassDescriptor {
                label: Some("planes"),
                color_attachments: &[Some(wgpu::RenderPassColorAttachment {
                    view,
                    depth_slice: None,
                    resolve_target: None,
                    ops: wgpu::Operations {
                        load,
                        store: wgpu::StoreOp::Store,
                    },
                })],
                depth_stencil_attachment: depth.map(|d| wgpu::RenderPassDepthStencilAttachment {
                    view: d,
                    depth_ops: Some(wgpu::Operations {
                        load: if clear_depth {
                            wgpu::LoadOp::Clear(1.0)
                        } else {
                            wgpu::LoadOp::Load
                        },
                        store: wgpu::StoreOp::Store,
                    }),
                    stencil_ops: None,
                }),
                timestamp_writes: None,
                occlusion_query_set: None,
                multiview_mask: None,
            });
            pass.set_pipeline(if depth.is_some() {
                &self.pipeline
            } else {
                &self.pipeline_flat
            });
            pass.set_bind_group(0, &self.bind, &[]);
            pass.set_vertex_buffer(0, self.instances.slice(..));
            pass.draw(0..6, 0..n as u32);
        }
        ctx.queue.submit([enc.finish()]);
    }
}
