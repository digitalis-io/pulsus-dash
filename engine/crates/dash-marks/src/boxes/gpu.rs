//! Draws a scene of boxes: the boxes, then the ribbons (tested, never written to the depth), then
//! the see-through floors, four samples a pixel. Geometry is uploaded once per content, who steps
//! back once per focus, and a frame only its uniforms.

use dash_gpu::{FrameTarget, GpuContext};

use super::{BoxAt, BoxData, BoxDraw, NO_ID, RIBBON_SEGMENTS};

pub const BOXES_WGSL: &str = include_str!("boxes.wgsl");

const SAMPLES: u32 = 4;
/// Five faces of two triangles.
const BOX_VERTS: u32 = 30;
const BRIGHT: u32 = 1;
const FLOOR: u32 = 2;

#[repr(C)]
#[derive(Clone, Copy, Debug, bytemuck::Pod, bytemuck::Zeroable)]
struct Uniforms {
    view_proj: [[f32; 4]; 4],
    ground: [f32; 4],
    ink: [f32; 4],
    floor: [f32; 4],
    a: [f32; 4],
    b: [f32; 4],
    c: [f32; 4],
    d: [f32; 4],
}

#[repr(C)]
#[derive(Clone, Copy, Debug, bytemuck::Pod, bytemuck::Zeroable)]
struct BoxInstance {
    plan: BoxAt,
    stand: BoxAt,
    colour: [u8; 4],
    flags: u32,
}

#[repr(C)]
#[derive(Clone, Copy, Debug, bytemuck::Pod, bytemuck::Zeroable)]
struct RibbonInstance {
    plan: [[f32; 3]; 4],
    stand: [[f32; 3]; 4],
    colour: [u8; 4],
    px: f32,
    speed: f32,
}

/// What draws boxes on one device to one format; shared by its renderers.
#[derive(Clone, Debug)]
pub struct BoxPipelines {
    format: wgpu::TextureFormat,
    depth: wgpu::TextureFormat,
    layout: wgpu::BindGroupLayout,
    solid: wgpu::RenderPipeline,
    ribbon: wgpu::RenderPipeline,
    floor: wgpu::RenderPipeline,
}

impl BoxPipelines {
    pub fn new(ctx: &GpuContext, format: wgpu::TextureFormat) -> Self {
        let d = &ctx.device;
        let depth = crate::line::depth_format(ctx.tier);
        let module = d.create_shader_module(wgpu::ShaderModuleDescriptor {
            label: Some("boxes.wgsl"),
            source: wgpu::ShaderSource::Wgsl(BOXES_WGSL.into()),
        });
        let layout = d.create_bind_group_layout(&wgpu::BindGroupLayoutDescriptor {
            label: Some("boxes"),
            entries: &[wgpu::BindGroupLayoutEntry {
                binding: 0,
                visibility: wgpu::ShaderStages::VERTEX_FRAGMENT,
                ty: wgpu::BindingType::Buffer {
                    ty: wgpu::BufferBindingType::Uniform,
                    has_dynamic_offset: false,
                    min_binding_size: None,
                },
                count: None,
            }],
        });
        let pipeline_layout = d.create_pipeline_layout(&wgpu::PipelineLayoutDescriptor {
            label: Some("boxes"),
            bind_group_layouts: &[Some(&layout)],
            immediate_size: 0,
        });
        let box_attrs = wgpu::vertex_attr_array![
            0 => Float32x3, 1 => Float32x3, 2 => Float32x3, 3 => Float32x3, 4 => Unorm8x4, 5 => Uint32
        ];
        let box_back = wgpu::vertex_attr_array![6 => Uint32];
        let ribbon_attrs = wgpu::vertex_attr_array![
            0 => Float32x3, 1 => Float32x3, 2 => Float32x3, 3 => Float32x3,
            4 => Float32x3, 5 => Float32x3, 6 => Float32x3, 7 => Float32x3,
            8 => Unorm8x4, 9 => Float32x2
        ];
        let ribbon_back = wgpu::vertex_attr_array![10 => Uint32];
        let make = |label, vs, fs, attrs: &[_], stride: usize, back: &[_], writes, cull| {
            let instances = |stride, attributes| {
                Some(wgpu::VertexBufferLayout {
                    array_stride: stride,
                    step_mode: wgpu::VertexStepMode::Instance,
                    attributes,
                })
            };
            d.create_render_pipeline(&wgpu::RenderPipelineDescriptor {
                label: Some(label),
                layout: Some(&pipeline_layout),
                vertex: wgpu::VertexState {
                    module: &module,
                    entry_point: Some(vs),
                    compilation_options: Default::default(),
                    buffers: &[instances(stride as u64, attrs), instances(4, back)],
                },
                primitive: wgpu::PrimitiveState {
                    cull_mode: cull,
                    ..Default::default()
                },
                depth_stencil: Some(wgpu::DepthStencilState {
                    format: depth,
                    depth_write_enabled: Some(writes),
                    depth_compare: Some(wgpu::CompareFunction::LessEqual),
                    stencil: Default::default(),
                    bias: Default::default(),
                }),
                multisample: wgpu::MultisampleState {
                    count: SAMPLES,
                    ..Default::default()
                },
                fragment: Some(wgpu::FragmentState {
                    module: &module,
                    entry_point: Some(fs),
                    compilation_options: Default::default(),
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
        let boxes = |label, writes| {
            make(
                label,
                "vs_box",
                "fs_box",
                &box_attrs,
                std::mem::size_of::<BoxInstance>(),
                &box_back,
                writes,
                Some(wgpu::Face::Back),
            )
        };
        Self {
            format,
            depth,
            solid: boxes("boxes", true),
            floor: boxes("box floors", false),
            ribbon: make(
                "ribbons",
                "vs_ribbon",
                "fs_ribbon",
                &ribbon_attrs,
                std::mem::size_of::<RibbonInstance>(),
                &ribbon_back,
                false,
                None,
            ),
            layout,
        }
    }
}

/// Instances on the GPU: their places, and for each whether it steps back.
#[derive(Debug)]
struct Group {
    n: u32,
    places: Option<wgpu::Buffer>,
    back: Option<wgpu::Buffer>,
}

/// The four-sample picture and its depth, of one size.
#[derive(Debug)]
struct Samples {
    size: (u32, u32),
    colour: wgpu::TextureView,
    depth: wgpu::TextureView,
}

/// Draws one scene; it owns the scene's buffers.
#[derive(Debug)]
pub struct BoxRenderer {
    p: BoxPipelines,
    uniforms: wgpu::Buffer,
    bind: wgpu::BindGroup,
    rev: Option<u64>,
    focus: Option<Vec<u32>>,
    floors_at: Vec<BoxAt>,
    boxes: Group,
    ribbons: Group,
    floors: Group,
    samples: Option<Samples>,
    uploaded: u64,
}

impl BoxRenderer {
    pub fn new(ctx: &GpuContext, p: &BoxPipelines) -> Self {
        let uniforms = ctx.device.create_buffer(&wgpu::BufferDescriptor {
            label: Some("boxes uniforms"),
            size: std::mem::size_of::<Uniforms>() as u64,
            usage: wgpu::BufferUsages::UNIFORM | wgpu::BufferUsages::COPY_DST,
            mapped_at_creation: false,
        });
        let bind = ctx.device.create_bind_group(&wgpu::BindGroupDescriptor {
            label: Some("boxes"),
            layout: &p.layout,
            entries: &[wgpu::BindGroupEntry {
                binding: 0,
                resource: uniforms.as_entire_binding(),
            }],
        });
        let none = || Group {
            n: 0,
            places: None,
            back: None,
        };
        Self {
            p: p.clone(),
            uniforms,
            bind,
            rev: None,
            focus: None,
            floors_at: Vec::new(),
            boxes: none(),
            ribbons: none(),
            floors: none(),
            samples: None,
            uploaded: 0,
        }
    }

    /// The renderer in `slot` for a target in `format`: a new one when there is none or it draws to
    /// another, on the device's set for that format in `sets`, made on first use.
    pub fn ensure<'a>(
        slot: &'a mut Option<BoxRenderer>,
        sets: &mut Vec<BoxPipelines>,
        ctx: &GpuContext,
        format: wgpu::TextureFormat,
    ) -> &'a mut BoxRenderer {
        if slot.as_ref().is_some_and(|r| r.p.format != format) {
            *slot = None;
        }
        slot.get_or_insert_with(|| {
            let at = sets.iter().position(|p| p.format == format);
            let at = at.unwrap_or_else(|| {
                sets.push(BoxPipelines::new(ctx, format));
                sets.len() - 1
            });
            BoxRenderer::new(ctx, &sets[at])
        })
    }

    /// Bytes of places and of who steps back, uploaded so far.
    pub fn uploaded(&self) -> u64 {
        self.uploaded
    }

    fn upload<T: bytemuck::Pod>(&mut self, ctx: &GpuContext, what: &[T]) -> Option<wgpu::Buffer> {
        if what.is_empty() {
            return None;
        }
        let bytes: &[u8] = bytemuck::cast_slice(what);
        let b = ctx.device.create_buffer(&wgpu::BufferDescriptor {
            label: Some("boxes instances"),
            size: bytes.len() as u64,
            usage: wgpu::BufferUsages::VERTEX | wgpu::BufferUsages::COPY_DST,
            mapped_at_creation: false,
        });
        ctx.queue.write_buffer(&b, 0, bytes);
        self.uploaded += bytes.len() as u64;
        Some(b)
    }

    fn take(&mut self, ctx: &GpuContext, data: &BoxData, draw: &BoxDraw) {
        let fresh = self.rev != Some(data.rev);
        if fresh {
            self.rev = Some(data.rev);
            let boxes: Vec<BoxInstance> = (0..data.plan.len())
                .map(|i| BoxInstance {
                    plan: data.plan[i],
                    stand: data.stand[i],
                    colour: data.colour[i],
                    flags: if data.bright[i] { BRIGHT } else { 0 },
                })
                .collect();
            let ribbons: Vec<RibbonInstance> = data
                .ribbons
                .iter()
                .map(|r| RibbonInstance {
                    plan: r.plan,
                    stand: r.stand,
                    colour: r.colour,
                    px: r.px,
                    speed: r.speed,
                })
                .collect();
            self.boxes.n = boxes.len() as u32;
            self.boxes.places = self.upload(ctx, &boxes);
            self.ribbons.n = ribbons.len() as u32;
            self.ribbons.places = self.upload(ctx, &ribbons);
        }
        if fresh || self.focus != draw.focus {
            self.focus.clone_from(&draw.focus);
            let back = |id: u32| match &draw.focus {
                Some(f) => id != NO_ID && f.binary_search(&id).is_err(),
                None => false,
            };
            let boxes: Vec<u32> = data.id.iter().map(|i| u32::from(back(*i))).collect();
            let ribbons: Vec<u32> = data
                .ribbons
                .iter()
                .map(|r| u32::from(back(r.of[0]) || back(r.of[1])))
                .collect();
            self.boxes.back = self.upload(ctx, &boxes);
            self.ribbons.back = self.upload(ctx, &ribbons);
        }
        if self.floors_at != draw.floors {
            self.floors_at.clone_from(&draw.floors);
            let floors: Vec<BoxInstance> = draw
                .floors
                .iter()
                .map(|f| BoxInstance {
                    plan: *f,
                    stand: *f,
                    colour: [0; 4],
                    flags: FLOOR,
                })
                .collect();
            self.floors.n = floors.len() as u32;
            self.floors.places = self.upload(ctx, &floors);
            self.floors.back = self.upload(ctx, &vec![0u32; floors.len()]);
        }
    }

    fn samples(&mut self, ctx: &GpuContext, size: (u32, u32)) -> Samples {
        if let Some(s) = self.samples.take()
            && s.size == size
        {
            return s;
        }
        let make = |label, format| {
            ctx.device
                .create_texture(&wgpu::TextureDescriptor {
                    label: Some(label),
                    size: wgpu::Extent3d {
                        width: size.0,
                        height: size.1,
                        depth_or_array_layers: 1,
                    },
                    mip_level_count: 1,
                    sample_count: SAMPLES,
                    dimension: wgpu::TextureDimension::D2,
                    format,
                    usage: wgpu::TextureUsages::RENDER_ATTACHMENT,
                    view_formats: &[],
                })
                .create_view(&Default::default())
        };
        Samples {
            size,
            colour: make("boxes colour", self.p.format),
            depth: make("boxes depth", self.p.depth),
        }
    }

    /// One frame of `data` as `draw` says, on the whole of `target`; false at size 0.
    pub fn render(
        &mut self,
        ctx: &GpuContext,
        data: &BoxData,
        draw: &BoxDraw,
        target: &mut dyn FrameTarget,
    ) -> bool {
        let size = target.size_px();
        if size.0 == 0 || size.1 == 0 {
            return false;
        }
        self.take(ctx, data, draw);
        let [r, g, b, a] = draw.ground.to_f32();
        let u = Uniforms {
            view_proj: draw.view_proj,
            ground: [r, g, b, a],
            ink: draw.ink.to_f32(),
            floor: draw.floor.to_f32(),
            a: [
                draw.t,
                draw.corner * draw.dpr,
                f32::from(u8::from(draw.light_theme)),
                draw.time,
            ],
            b: [draw.light[0], draw.light[1], draw.fog[0], draw.fog[1]],
            c: [size.0 as f32, size.1 as f32, draw.dpr, draw.dashes],
            d: [
                draw.hot.map_or(-1.0, |h| h as f32),
                f32::from(u8::from(draw.under)),
                draw.slope / size.1 as f32,
                draw.depth,
            ],
        };
        ctx.queue
            .write_buffer(&self.uniforms, 0, bytemuck::bytes_of(&u));
        let s = self.samples(ctx, size);
        let view = target.view();
        let mut enc = ctx.device.create_command_encoder(&Default::default());
        {
            let mut pass = enc.begin_render_pass(&wgpu::RenderPassDescriptor {
                label: Some("boxes"),
                color_attachments: &[Some(wgpu::RenderPassColorAttachment {
                    view: &s.colour,
                    depth_slice: None,
                    resolve_target: Some(&view),
                    ops: wgpu::Operations {
                        load: wgpu::LoadOp::Clear(wgpu::Color {
                            r: f64::from(r),
                            g: f64::from(g),
                            b: f64::from(b),
                            a: 1.0,
                        }),
                        store: wgpu::StoreOp::Discard,
                    },
                })],
                depth_stencil_attachment: Some(wgpu::RenderPassDepthStencilAttachment {
                    view: &s.depth,
                    depth_ops: Some(wgpu::Operations {
                        load: wgpu::LoadOp::Clear(1.0),
                        store: wgpu::StoreOp::Discard,
                    }),
                    stencil_ops: None,
                }),
                ..Default::default()
            });
            pass.set_bind_group(0, &self.bind, &[]);
            let mut group = |g: &Group, p: &wgpu::RenderPipeline, verts: u32| {
                if let (Some(places), Some(back)) = (&g.places, &g.back) {
                    pass.set_pipeline(p);
                    pass.set_vertex_buffer(0, places.slice(..));
                    pass.set_vertex_buffer(1, back.slice(..));
                    pass.draw(0..verts, 0..g.n);
                }
            };
            group(&self.boxes, &self.p.solid, BOX_VERTS);
            group(&self.ribbons, &self.p.ribbon, RIBBON_SEGMENTS * 6);
            if draw.t > 0.02 {
                group(&self.floors, &self.p.floor, BOX_VERTS);
            }
        }
        ctx.queue.submit([enc.finish()]);
        self.samples = Some(s);
        true
    }
}
