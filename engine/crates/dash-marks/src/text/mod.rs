//! M8 text (#69 Part 1, plan §4.1, feature `gpu`): the runs of `MarkItem::Text` shaped with
//! dash-text (glyph runs only, T02-019) and drawn as MSDF quads from one texture array shared by
//! every renderer of the device (the latin atlas pages, then the runtime pages). A run whose
//! fallback face is still loading is skipped this frame and asks for another (T02 §9).
//!
//! In 2D a quad is in CSS px; in 3D (plan §3.6) a label lies on the plane through its anchor while
//! the morph runs and is a billboard at p = 1; the right axis's labels stay on the right wall.
//! The instances are written only when the runs or the pages change, so a morph uploads nothing.

use std::cell::RefCell;
use std::rc::Rc;

use dash_gpu::GpuContext;
use dash_text::{Face, Family, Fonts, PAGE_PX};

use crate::desc::{Align, Baseline, DrawList, FontKind, TextAnchor, TextRun};

/// The fade over p ∈ [0.5, 1] (the overlay planes, the lanes past the 2D cap): 0 up to ½, then a
/// smoothstep (dash-scene `plane_alpha`).
pub fn second_half(p: f32) -> f32 {
    let x = ((p - 0.5) * 2.0).clamp(0.0, 1.0);
    x * x * (3.0 - 2.0 * x)
}

/// The glyph texture: `layers` layers of `PAGE_PX`², RGBA8.
#[derive(Debug)]
struct TextTexture {
    view: wgpu::TextureView,
    texture: wgpu::Texture,
    layers: u32,
    generation: u64,
}

/// The fonts and the glyph texture of a device, shared by its renderers.
#[derive(Debug, Default)]
pub struct SharedText {
    pub fonts: Fonts,
    tex: Option<TextTexture>,
    generation: u64,
}

impl SharedText {
    pub fn new(fonts: Fonts) -> Self {
        Self {
            fonts,
            tex: None,
            generation: 0,
        }
    }

    /// The device was replaced: the texture goes, and every page is uploaded again on next use.
    pub fn reset_gpu(&mut self) {
        self.tex = None;
        self.fonts.replay();
    }

    /// Writes the pending texels, (re)creating the texture with enough layers first.
    fn sync(&mut self, ctx: &GpuContext) {
        // WebGL2 (wgpu's GL backend) takes a 2D texture of 6·k layers for a cube map, which a
        // D2Array view cannot sample: such counts get one more (unused) layer.
        let mut need = self.fonts.layers().max(2);
        if need.is_multiple_of(6) {
            need += 1;
        }
        if self.tex.as_ref().is_none_or(|t| t.layers < need) {
            let had = self.tex.is_some();
            let texture = ctx.device.create_texture(&wgpu::TextureDescriptor {
                label: Some("glyph pages"),
                size: wgpu::Extent3d {
                    width: PAGE_PX,
                    height: PAGE_PX,
                    depth_or_array_layers: need,
                },
                mip_level_count: 1,
                sample_count: 1,
                dimension: wgpu::TextureDimension::D2,
                format: wgpu::TextureFormat::Rgba8Unorm,
                usage: wgpu::TextureUsages::TEXTURE_BINDING | wgpu::TextureUsages::COPY_DST,
                view_formats: &[],
            });
            let view = texture.create_view(&wgpu::TextureViewDescriptor {
                dimension: Some(wgpu::TextureViewDimension::D2Array),
                ..Default::default()
            });
            self.generation += 1;
            self.tex = Some(TextTexture {
                view,
                texture,
                layers: need,
                generation: self.generation,
            });
            if had {
                self.fonts.replay();
            }
        }
        let Some(t) = self.tex.as_ref() else {
            return;
        };
        for up in self.fonts.take_uploads() {
            if up.layer >= t.layers || up.w == 0 || up.h == 0 {
                continue;
            }
            ctx.queue.write_texture(
                wgpu::TexelCopyTextureInfo {
                    texture: &t.texture,
                    mip_level: 0,
                    origin: wgpu::Origin3d {
                        x: up.x,
                        y: up.y,
                        z: up.layer,
                    },
                    aspect: wgpu::TextureAspect::All,
                },
                &up.rgba,
                wgpu::TexelCopyBufferLayout {
                    offset: 0,
                    bytes_per_row: Some(4 * up.w),
                    rows_per_image: Some(up.h),
                },
                wgpu::Extent3d {
                    width: up.w,
                    height: up.h,
                    depth_or_array_layers: 1,
                },
            );
        }
    }
}

/// The handle renderers share (one device, one thread).
pub type TextHandle = Rc<RefCell<SharedText>>;

/// A run as drawn (the `probe-text` hook): its text, the face of each segment, its advance and
/// origin (CSS px).
#[derive(Clone, Debug, PartialEq)]
pub struct DrawnRun {
    pub text: String,
    pub faces: Vec<&'static str>,
    pub advance: f32,
    pub x: f32,
    pub y: f32,
}

#[repr(C)]
#[derive(Clone, Copy, Debug, bytemuck::Pod, bytemuck::Zeroable)]
struct Inst {
    anchor: [f32; 4],
    quad: [f32; 4],
    uv: [f32; 4],
    colour: [f32; 4],
    /// layer, kind, flags (1: fades in with the planes; 2: an axis label, the scene's tint), the
    /// run's size (px; a chip's radius is in its uv).
    extra: [f32; 4],
}

#[repr(C)]
#[derive(Clone, Copy, Debug, bytemuck::Pod, bytemuck::Zeroable)]
struct U {
    view_proj: [[f32; 4]; 4],
    device_px: [f32; 2],
    dpr: f32,
    lane_dz: f32,
    plot_h: f32,
    fade: f32,
    billboards: f32,
    range_tex: f32,
    wall: f32,
    /// How much of the 3D scene applies: the axis labels take `tint` by it (owner decision
    /// 2026-11-30).
    scene: f32,
    /// How much of the perspective floor view applies: a lane-plane run lies flat on the floor by
    /// it (owner decision 2026-11-30).
    floor: f32,
    /// [`crate::desc::LANE_TEXT_MIN_PX`].
    min_px: f32,
    tint: [f32; 4],
    /// The plot's left edge, CSS px: where a lane label stops sliding along its lane.
    plot_x: f32,
    _pad: [f32; 3],
}

const INST_BYTES: u64 = std::mem::size_of::<Inst>() as u64;

/// One run's instances, its anchor and its box around it.
#[derive(Clone, Debug)]
struct Group {
    anchor: [f32; 3],
    /// In its lane's plane (`TextAnchor::Lane`): never decluttered as a billboard.
    lane: bool,
    bbox: [f32; 4],
    inst: Vec<Inst>,
}

/// The text pipeline of one renderer.
#[derive(Debug)]
pub(crate) struct TextPass {
    shared: Option<TextHandle>,
    pipeline: wgpu::RenderPipeline,
    bgl: wgpu::BindGroupLayout,
    bind: Option<(u64, wgpu::BindGroup)>,
    sampler: wgpu::Sampler,
    uniform: wgpu::Buffer,
    instances: wgpu::Buffer,
    cap: u64,
    /// What the runs were built from: (runs, pages' generation, dpr bits), and each run's
    /// instances with its anchor and local box (x0, y0, x1, y1 CSS px from the anchor).
    last: Option<(Vec<TextRun>, u64, u32)>,
    groups: Vec<Group>,
    /// The view the instance buffer was culled for (billboards only), and its count.
    culled_for: Option<[[u32; 4]; 4]>,
    count: u32,
    /// A run waited for a fallback face: draw again.
    pub(crate) waiting: bool,
    /// The runs of the last draw.
    pub(crate) drawn: Vec<DrawnRun>,
    /// Instance writes so far (test hook: none during a morph).
    pub(crate) writes: u64,
}

fn buffer(ctx: &GpuContext, n: u64) -> wgpu::Buffer {
    ctx.device.create_buffer(&wgpu::BufferDescriptor {
        label: Some("text"),
        size: n * INST_BYTES,
        usage: wgpu::BufferUsages::VERTEX | wgpu::BufferUsages::COPY_DST,
        mapped_at_creation: false,
    })
}

/// The text pipeline and its bind group layout for one target format (#613: shared by every
/// renderer of the device).
#[derive(Clone, Debug)]
pub(crate) struct TextPipe {
    bgl: wgpu::BindGroupLayout,
    pipeline: wgpu::RenderPipeline,
}

impl TextPipe {
    pub(crate) fn new(ctx: &GpuContext, format: wgpu::TextureFormat) -> Self {
        let d = &ctx.device;
        let module = d.create_shader_module(wgpu::ShaderModuleDescriptor {
            label: Some("text.wgsl"),
            source: wgpu::ShaderSource::Wgsl(include_str!("text.wgsl").into()),
        });
        let bgl = d.create_bind_group_layout(&wgpu::BindGroupLayoutDescriptor {
            label: Some("text"),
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
                wgpu::BindGroupLayoutEntry {
                    binding: 1,
                    visibility: wgpu::ShaderStages::FRAGMENT,
                    ty: wgpu::BindingType::Texture {
                        sample_type: wgpu::TextureSampleType::Float { filterable: true },
                        view_dimension: wgpu::TextureViewDimension::D2Array,
                        multisampled: false,
                    },
                    count: None,
                },
                wgpu::BindGroupLayoutEntry {
                    binding: 2,
                    visibility: wgpu::ShaderStages::FRAGMENT,
                    ty: wgpu::BindingType::Sampler(wgpu::SamplerBindingType::Filtering),
                    count: None,
                },
            ],
        });
        let layout = d.create_pipeline_layout(&wgpu::PipelineLayoutDescriptor {
            label: Some("text"),
            bind_group_layouts: &[Some(&bgl)],
            immediate_size: 0,
        });
        let attributes = wgpu::vertex_attr_array![0 => Float32x4, 1 => Float32x4, 2 => Float32x4, 3 => Float32x4, 4 => Float32x4];
        let pipeline = d.create_render_pipeline(&wgpu::RenderPipelineDescriptor {
            label: Some("text"),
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

impl TextPass {
    /// The text pass's sampler and buffers on a shared pipeline.
    pub(crate) fn new(ctx: &GpuContext, pipe: &TextPipe) -> Self {
        let d = &ctx.device;
        let sampler = d.create_sampler(&wgpu::SamplerDescriptor {
            label: Some("glyphs"),
            mag_filter: wgpu::FilterMode::Linear,
            min_filter: wgpu::FilterMode::Linear,
            ..Default::default()
        });
        let uniform = d.create_buffer(&wgpu::BufferDescriptor {
            label: Some("text uniform"),
            size: std::mem::size_of::<U>() as u64,
            usage: wgpu::BufferUsages::UNIFORM | wgpu::BufferUsages::COPY_DST,
            mapped_at_creation: false,
        });
        Self {
            shared: None,
            pipeline: pipe.pipeline.clone(),
            bgl: pipe.bgl.clone(),
            bind: None,
            sampler,
            uniform,
            instances: buffer(ctx, 256),
            cap: 256,
            last: None,
            groups: Vec::new(),
            culled_for: None,
            count: 0,
            waiting: false,
            drawn: Vec::new(),
            writes: 0,
        }
    }

    pub(crate) fn set_shared(&mut self, s: Option<TextHandle>) {
        self.shared = s;
        self.bind = None;
        self.last = None;
        self.culled_for = None;
    }

    /// The instance groups of `runs` (and what the probe reports), shaping with `fonts`.
    fn build(&mut self, fonts: &mut Fonts, runs: &[TextRun]) -> Vec<Group> {
        fonts.begin_frame();
        self.waiting = false;
        self.drawn.clear();
        let mut groups = Vec::new();
        let tex = 1.0 / PAGE_PX as f32;
        for r in runs {
            let fam = match r.font {
                FontKind::Ui => Family::Ui,
                FontKind::Mono => Family::Mono,
            };
            let text = dash_text::sanitise(&r.text);
            let shaped = fonts.shape(&text, fam, r.size_px);
            if shaped.waiting {
                self.waiting = true;
                continue;
            }
            let mode = match r.anchor {
                TextAnchor::Plane => 0.0,
                TextAnchor::Billboard => 1.0,
                TextAnchor::Wall => 2.0,
                TextAnchor::Lane => 3.0,
            };
            let anchor = [r.at[0], r.at[1], r.lane, mode];
            let fade = if r.fade { 1.0 } else { 0.0 };
            // A lane label (fades with the planes and the scene) also carries its run's width,
            // from bit 2, so the text pass keeps it whole on the canvas.
            // A run in its lane's plane (a lane label, or the hovered lane's over it) carries it
            // too: it slides along its lane by it.
            let lane_label = r.fade && r.scene;
            let packed_width = if lane_label || r.anchor == TextAnchor::Lane {
                4.0 * shaped.advance.max(0.0).round()
            } else {
                0.0
            };
            let glyph_flags = fade + if r.scene { 2.0 } else { 0.0 } + packed_width;
            let x0 = match r.align {
                Align::Left => 0.0,
                Align::Centre => -shaped.advance / 2.0,
                Align::Right => -shaped.advance,
            };
            let base = match r.baseline {
                Baseline::Top => shaped.ascent,
                Baseline::Middle => (shaped.ascent - shaped.descent) / 2.0,
                Baseline::Alphabetic => 0.0,
            };
            let mut out = Vec::new();
            if let Some(c) = r.chip {
                let [cx, cy, cw, ch] = c.rect;
                out.push(Inst {
                    anchor,
                    quad: [
                        cx - r.at[0],
                        cy - r.at[1],
                        cx + cw - r.at[0],
                        cy + ch - r.at[1],
                    ],
                    // A chip's radius rides in its (unused) uv; extra.w is the run's size.
                    uv: [c.radius, 0.0, 0.0, 0.0],
                    colour: c.colour.to_f32(),
                    // A lane label's chip shows with the scene as its text does.
                    extra: [
                        0.0,
                        2.0,
                        if lane_label {
                            3.0 + packed_width
                        } else {
                            fade + packed_width
                        },
                        r.size_px,
                    ],
                });
            }
            let colour = r.colour.to_f32();
            for g in &shaped.glyphs {
                let gx = x0 + g.x;
                let gy = base + g.y;
                if g.face == Face::LastResort {
                    out.push(Inst {
                        anchor,
                        quad: [
                            gx,
                            gy - 0.78 * r.size_px,
                            gx + g.advance,
                            gy + 0.22 * r.size_px,
                        ],
                        uv: [0.0; 4],
                        colour,
                        extra: [0.0, 1.0, glyph_flags, r.size_px],
                    });
                    continue;
                }
                let Some(slot) = fonts.glyph(g.face, g.id) else {
                    continue;
                };
                let s = r.size_px * g.scale;
                let [l, b, rr, t] = slot.plane;
                out.push(Inst {
                    anchor,
                    quad: [gx + l * s, gy - t * s, gx + rr * s, gy - b * s],
                    uv: [
                        slot.x as f32 * tex,
                        slot.y as f32 * tex,
                        (slot.x + slot.w) as f32 * tex,
                        (slot.y + slot.h) as f32 * tex,
                    ],
                    colour,
                    extra: [slot.layer as f32, 0.0, glyph_flags, r.size_px],
                });
            }
            self.drawn.push(DrawnRun {
                text: text.clone(),
                faces: shaped.clusters.iter().map(|(_, f)| f.name()).collect(),
                advance: shaped.advance,
                x: r.at[0] + x0,
                y: r.at[1] + base,
            });
            groups.push(Group {
                anchor: [r.at[0], r.at[1], r.lane],
                lane: r.anchor == TextAnchor::Lane,
                bbox: [
                    x0,
                    base - shaped.ascent,
                    x0 + shaped.advance,
                    base + shaped.descent,
                ],
                inst: out,
            });
        }
        groups
    }

    /// The instances to draw: every group, or at p = 1 (billboards) the groups whose projected
    /// boxes do not overlap one drawn before them (the time labels crowd under perspective).
    fn cull(&self, list: &DrawList, size: (u32, u32)) -> Vec<Inst> {
        let d = &list.view;
        let billboards = list.depth == crate::desc::DepthMode::Test && d.billboards;
        if !billboards {
            return self.groups.iter().flat_map(|g| g.inst.clone()).collect();
        }
        let m = list.view_proj;
        let css = (
            size.0 as f32 / list.dpr.max(1e-6),
            size.1 as f32 / list.dpr.max(1e-6),
        );
        let dz = d.lane_spacing * d.morph_t;
        let mut kept: Vec<[f32; 4]> = Vec::new();
        let mut out = Vec::new();
        for g in &self.groups {
            // A lane-plane run is placed by its layer, not decluttered here.
            if g.lane {
                out.extend_from_slice(&g.inst);
                continue;
            }
            let [x, y, lane] = g.anchor;
            let p = [x, y, lane * dz, 1.0];
            let clip: Vec<f32> = (0..4)
                .map(|r| (0..4).map(|c| m[c][r] * p[c]).sum())
                .collect();
            if clip[3] <= 1e-6 {
                continue;
            }
            let sx = (clip[0] / clip[3] + 1.0) * 0.5 * css.0;
            let sy = (1.0 - clip[1] / clip[3]) * 0.5 * css.1;
            let b = [
                sx + g.bbox[0],
                sy + g.bbox[1],
                sx + g.bbox[2],
                sy + g.bbox[3],
            ];
            const GAP: f32 = 2.0;
            let overlaps = kept
                .iter()
                .any(|k| b[0] < k[2] + GAP && k[0] < b[2] + GAP && b[1] < k[3] && k[1] < b[3]);
            if overlaps {
                continue;
            }
            kept.push(b);
            out.extend_from_slice(&g.inst);
        }
        out
    }

    /// One pass over `view` drawing `runs`, `load` first; nothing without fonts.
    /// Whether the renderer has fonts (`set_text`): without them no label layer is drawn.
    pub(crate) fn enabled(&self) -> bool {
        self.shared.is_some()
    }

    pub(crate) fn draw(
        &mut self,
        ctx: &GpuContext,
        view: &wgpu::TextureView,
        size: (u32, u32),
        list: &DrawList,
        load: wgpu::LoadOp<wgpu::Color>,
        runs: &[TextRun],
    ) {
        let Some(shared) = self.shared.clone() else {
            return;
        };
        let mut s = shared.borrow_mut();
        let key = (runs.to_vec(), s.fonts.generation(), list.dpr.to_bits());
        let mut rebuilt = false;
        if self.last.as_ref() != Some(&key) || self.waiting {
            self.groups = self.build(&mut s.fonts, runs);
            rebuilt = true;
            // A run built while a page was evicted is built again next frame.
            let key = (runs.to_vec(), s.fonts.generation(), list.dpr.to_bits());
            self.last = (!self.waiting).then_some(key);
        }
        // The view matters only to the billboards' culling: a morph (p < 1) writes nothing.
        let billboards = list.depth == crate::desc::DepthMode::Test && list.view.billboards;
        let view_key = billboards.then(|| list.view_proj.map(|c| c.map(f32::to_bits)));
        if rebuilt || view_key != self.culled_for {
            let inst = self.cull(list, size);
            let n = inst.len() as u64;
            if n > self.cap {
                self.cap = n.next_power_of_two();
                self.instances = buffer(ctx, self.cap);
            }
            if n > 0 {
                ctx.queue
                    .write_buffer(&self.instances, 0, bytemuck::cast_slice(&inst));
            }
            self.count = n as u32;
            self.writes += 1;
            self.culled_for = view_key;
        }
        s.sync(ctx);
        let Some(t) = s.tex.as_ref() else {
            return;
        };
        if self.bind.as_ref().is_none_or(|(g, _)| *g != t.generation) {
            let bg = ctx.device.create_bind_group(&wgpu::BindGroupDescriptor {
                label: Some("text"),
                layout: &self.bgl,
                entries: &[
                    wgpu::BindGroupEntry {
                        binding: 0,
                        resource: self.uniform.as_entire_binding(),
                    },
                    wgpu::BindGroupEntry {
                        binding: 1,
                        resource: wgpu::BindingResource::TextureView(&t.view),
                    },
                    wgpu::BindGroupEntry {
                        binding: 2,
                        resource: wgpu::BindingResource::Sampler(&self.sampler),
                    },
                ],
            });
            self.bind = Some((t.generation, bg));
        }
        drop(s);
        let d = &list.view;
        let depth = list.depth == crate::desc::DepthMode::Test;
        let u = U {
            view_proj: list.view_proj,
            device_px: [size.0 as f32, size.1 as f32],
            dpr: list.dpr,
            lane_dz: if depth {
                d.lane_spacing * d.morph_t
            } else {
                0.0
            },
            plot_h: d.plot_h,
            fade: if depth { second_half(d.p) } else { 1.0 },
            billboards: if depth && d.billboards { 1.0 } else { 0.0 },
            range_tex: dash_text::msdf::RANGE_PX as f32 / PAGE_PX as f32,
            wall: if depth { d.cue[3] } else { 0.0 },
            scene: if depth { d.scene.strength } else { 0.0 },
            floor: if depth { d.floor } else { 0.0 },
            min_px: crate::desc::LANE_TEXT_MIN_PX,
            tint: d.scene.label.to_f32(),
            plot_x: d.plot_x,
            _pad: [0.0; 3],
        };
        ctx.queue
            .write_buffer(&self.uniform, 0, bytemuck::bytes_of(&u));
        let Some((_, bind)) = self.bind.as_ref() else {
            return;
        };
        let mut enc = ctx.device.create_command_encoder(&Default::default());
        {
            let mut pass = enc.begin_render_pass(&wgpu::RenderPassDescriptor {
                label: Some("text"),
                color_attachments: &[Some(wgpu::RenderPassColorAttachment {
                    view,
                    depth_slice: None,
                    resolve_target: None,
                    ops: wgpu::Operations {
                        load,
                        store: wgpu::StoreOp::Store,
                    },
                })],
                depth_stencil_attachment: None,
                timestamp_writes: None,
                occlusion_query_set: None,
                multiview_mask: None,
            });
            if self.count > 0 {
                pass.set_pipeline(&self.pipeline);
                pass.set_bind_group(0, bind, &[]);
                pass.set_vertex_buffer(0, self.instances.slice(..));
                pass.draw(0..6, 0..self.count);
            }
        }
        ctx.queue.submit([enc.finish()]);
    }
}
