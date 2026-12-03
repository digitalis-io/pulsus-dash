//! A dashed or dotted lane's pattern on screen (#410; T27-001, T27 §4.3 "width and dash in
//! screen space"). The pattern is measured in CSS px along each series' path as presented, and
//! derived on the GPU from geometry that stays resident:
//!
//! - once per geometry change (the data, its window, columns, lanes, colours): the item's
//!   capsules are decimated on the CPU, put in path order ([`path_order`]: their way along the
//!   path, where each piece starts, the phase a piece cut at the window's start keeps) and uploaded
//!   with them as an instance buffer and two textures ([`DashGeom`]);
//! - every draw: `dash_len.wgsl` projects each capsule through the view exactly as `line.wgsl`
//!   places it and `dash_scan.wgsl` sums the screen lengths along each piece (a segmented
//!   Hillis–Steele scan in `Rg32Float` targets, ⌈log₂ n⌉ passes); the line's vertex stage reads its
//!   capsule's sum (`common.wgsl` `dash_phase_tex`) and the fragment stage cuts the pattern
//!   (`pattern`). A camera, morph or hover frame uploads nothing; the phases are continuous
//!   whatever the draw's batches, as they are summed before any batch is drawn.
//!
//! Path order: a column's instances are decimated as its runs, then the segment into it, then a
//! dot; along the path the segment into a column comes first, then its run (entered at the end
//! nearer the segment's), then the segment out of it. A column with no segment into it starts a
//! piece (the phase restarts, as the 2D dash restarts after a gap), as does every run after a gap
//! inside a column. Where `Rg32Float` cannot be rendered to, or the geometry is beyond one buffer
//! or texture, [`phases`] computes them on the CPU per draw instead (the old path).

use dash_scales::decimate::{INST_KIND_SHIFT, INST_LANE_SHIFT, LineInstance};

/// Bytes of one capsule's way along its path (sign, whether it ends its piece).
pub(super) const PHASE_BYTES: u64 = 8;

/// `common.wgsl` `lane_pos`: where `lane` is drawn while the front moves.
pub fn lane_pos(lane: u32, front_move: (u32, u32, f32)) -> f32 {
    let (was, now, k) = front_move;
    let k = k.clamp(0.0, 1.0);
    if k >= 1.0 {
        return lane as f32;
    }
    let i = if lane == 0 {
        now
    } else if lane <= now {
        lane - 1
    } else {
        lane
    };
    let o = if i == was {
        0
    } else if i < was {
        i + 1
    } else {
        i
    };
    o as f32 + (lane as f32 - o as f32) * k
}

/// The capsules of a dashed item in path order, and per capsule its way along the path (sign: ±1;
/// 0 a lone dot) with whether it ends its piece (1: the piece's last capsule, which holds a dot at
/// its far end), and its path flags (sign, piece start, the start's phase, 1). A piece starts at
/// a capsule whose path does not continue the open piece: a run with no segment into its column,
/// a run after a gap inside a column, or a segment that does not leave the open piece's last
/// column (its origin column, `col − dx`, is a sample after a gap that drew no capsule of its
/// own). `start_css` gives each series' first piece the phase its hidden part gives it;
/// `series_of` maps a lane to its series.
pub fn path_order(
    insts: &[LineInstance],
    series_of: impl Fn(u32) -> usize,
    start_css: &[f32],
) -> (Vec<LineInstance>, Vec<[f32; 2]>, Vec<[f32; 4]>) {
    let kind = |i: &LineInstance| (i.meta >> INST_KIND_SHIFT) & 3;
    let mut out = Vec::with_capacity(insts.len());
    let mut way = Vec::with_capacity(insts.len());
    let mut path: Vec<[f32; 4]> = Vec::with_capacity(insts.len());
    // The series (lane) and column of the last group, and the open piece's (lane, last column).
    let mut at: Option<(u32, u32)> = None;
    let mut open: Option<(u32, u32)> = None;
    let mut first_piece = true;
    let mut k = 0;
    while k < insts.len() {
        let i = &insts[k];
        let lane = i.meta >> INST_LANE_SHIFT;
        let col = i.col & 0xFFFF;
        if kind(i) == 3 {
            k += 1;
            continue;
        }
        if at.is_none_or(|(l, c)| l != lane || col < c) {
            first_piece = true;
            open = None;
        }
        let mut end = k;
        while end < insts.len()
            && kind(&insts[end]) != 3
            && insts[end].meta >> INST_LANE_SHIFT == lane
            && insts[end].col & 0xFFFF == col
        {
            end += 1;
        }
        let start_of = |first: &mut bool| -> f32 {
            let s = if *first {
                start_css.get(series_of(lane)).copied().unwrap_or(0.0)
            } else {
                0.0
            };
            *first = false;
            s
        };
        let join = (k..end).find(|j| kind(&insts[*j]) == 0);
        let entered = join.map(|j| {
            out.push(insts[j]);
            way.push([1.0, 0.0]);
            // The segment continues the open piece only from that piece's last column.
            let origin = col.saturating_sub(insts[j].col >> 16);
            let fresh = open != Some((lane, origin));
            let s = if fresh {
                start_of(&mut first_piece)
            } else {
                0.0
            };
            path.push([1.0, f32::from(u8::from(fresh)), s, 1.0]);
            insts[j].vb
        });
        // The column's runs (spans, and a lone run's dot) in the decimator's order, then its own
        // trailing dot: the last of them decides whether the piece stays open into the next
        // column (#410 r4: an isolated dot before a gap never closes a later run's piece).
        let mut first_run = true;
        let mut dot = false;
        for j in (k..end).filter(|j| kind(&insts[*j]) != 0) {
            let r = &insts[j];
            if kind(r) == 2 {
                out.push(*r);
                way.push([0.0, 0.0]);
                path.push([0.0, 1.0, 0.0, 1.0]);
                first_piece = false;
                first_run = false;
                dot = true;
                continue;
            }
            let continues = first_run && entered.is_some();
            // The path enters a run at the end nearer the segment into its column; a run starting
            // a piece leaves at the end nearer the segment out of its column, if one follows.
            let reversed = match entered.filter(|_| first_run) {
                Some(u) => (u - r.vb).abs() < (u - r.va).abs(),
                None => {
                    let last_run = !(j + 1..end).any(|x| kind(&insts[x]) == 1);
                    last_run
                        && next_join_from(insts, end, lane, col)
                            .is_some_and(|u| (u - r.va).abs() < (u - r.vb).abs())
                }
            };
            let sign = if reversed { -1.0 } else { 1.0 };
            out.push(*r);
            way.push([sign, 0.0]);
            let s = if continues {
                0.0
            } else {
                start_of(&mut first_piece)
            };
            path.push([sign, f32::from(u8::from(!continues)), s, 1.0]);
            first_run = false;
            dot = false;
        }
        open = (!dot).then_some((lane, col));
        at = Some((lane, col));
        k = end;
    }
    // A piece's last capsule: the next one starts a piece (or there is none).
    for (i, w) in way.iter_mut().enumerate() {
        let last = path.get(i + 1).is_none_or(|p| p[1] > 0.5);
        w[1] = f32::from(u8::from(last && w[0] != 0.0));
    }
    (out, way, path)
}

/// A dashed item's capsules straight from its samples (its lane chunk holds the 2D path's
/// vertices, a few per drawn column), in path order: a segment between each two consecutive finite
/// samples (from the earlier's column, `dx` back, to the later's: within one column a vertical
/// leg, so a run that reverses there keeps every leg in order), a dot for a lone sample; with
/// [`path_order`]'s ways and path flags (a piece starts after a gap; the series' first piece
/// takes its `start_css` phase; a piece's last segment holds its far dot).
pub(super) fn path_legs(
    line: &super::gpu::LineRef,
    bits: &[u32],
    lanes: &[u16],
    start_css: &[f32],
) -> (Vec<LineInstance>, Vec<[f32; 2]>, Vec<[f32; 4]>) {
    use dash_scales::decimate::{INST_CAPS, INST_SLOT, KIND_DOT, KIND_SEGMENT};
    let (lo, hi) = line.window;
    let mut out = Vec::new();
    let mut way: Vec<[f32; 2]> = Vec::new();
    let mut path: Vec<[f32; 4]> = Vec::new();
    for (k, s) in (line.series.start..line.series.end).enumerate() {
        let s = s as usize;
        let slot = u32::from(line.colour_slots.get(k).copied().unwrap_or(0)) & INST_SLOT;
        let lane = u32::from(lanes.get(k).copied().unwrap_or(0)) << INST_LANE_SHIFT;
        let meta = |kind: u32| slot | INST_CAPS | lane | (kind << INST_KIND_SHIFT);
        let (a, b) = (
            line.chunk.offsets[s] as usize,
            line.chunk.offsets[s + 1] as usize,
        );
        let finite = |i: usize| bits[i] != dash_scales::encode::GAP_BITS;
        let col = |i: usize| dash_scales::column_of(line.chunk.t_ms(s, i - a), lo, hi, line.n);
        let mut first_piece = true;
        let mut open = false;
        for i in a..b {
            if !finite(i) {
                open = false;
                continue;
            }
            let next = i + 1 < b && finite(i + 1);
            let prev = i > a && finite(i - 1);
            if !prev && !next {
                out.push(LineInstance {
                    col: col(i),
                    va: f32::from_bits(bits[i]),
                    vb: f32::from_bits(bits[i]),
                    meta: meta(KIND_DOT),
                });
                way.push([0.0, 0.0]);
                path.push([0.0, 1.0, 0.0, 1.0]);
                first_piece = false;
                continue;
            }
            if !next {
                continue;
            }
            let (c0, c1) = (col(i), col(i + 1));
            out.push(LineInstance {
                col: c1 | (c1.saturating_sub(c0) << 16),
                va: f32::from_bits(bits[i]),
                vb: f32::from_bits(bits[i + 1]),
                meta: meta(KIND_SEGMENT),
            });
            way.push([1.0, 0.0]);
            let fresh = !open;
            let phase = if fresh && first_piece {
                start_css.get(k).copied().unwrap_or(0.0)
            } else {
                0.0
            };
            if fresh {
                first_piece = false;
            }
            path.push([1.0, f32::from(u8::from(fresh)), phase, 1.0]);
            open = true;
        }
    }
    for (i, w) in way.iter_mut().enumerate() {
        let last = path.get(i + 1).is_none_or(|p| p[1] > 0.5);
        w[1] = f32::from(u8::from(last && w[0] != 0.0));
    }
    (out, way, path)
}

/// The value the next column's segment leaves from, when that segment starts at column `col` of
/// `lane` (the groups after `from`).
fn next_join_from(insts: &[LineInstance], from: usize, lane: u32, col: u32) -> Option<f32> {
    let kind = |i: &LineInstance| (i.meta >> INST_KIND_SHIFT) & 3;
    let first = insts.get(from)?;
    if first.meta >> INST_LANE_SHIFT != lane {
        return None;
    }
    let next = first.col & 0xFFFF;
    insts[from..]
        .iter()
        .take_while(|i| i.meta >> INST_LANE_SHIFT == lane && i.col & 0xFFFF == next)
        .find(|i| kind(i) == 0 && next.saturating_sub(i.col >> 16) == col)
        .map(|i| i.va)
}

/// A dashed item's resident geometry and its scan targets (#410).
#[derive(Debug)]
pub(super) struct DashGeom {
    key: DashKey,
    pub(super) count: u32,
    pub(super) instances: wgpu::Buffer,
    pub(super) way: wgpu::Buffer,
    len_bg: wgpu::BindGroup,
    scan_bgs: [wgpu::BindGroup; 2],
    scan_views: [wgpu::TextureView; 2],
    steps: u32,
    used: u64,
}

impl DashGeom {
    /// The scan's result.
    pub(super) fn phases(&self) -> &wgpu::TextureView {
        &self.scan_views[(self.steps % 2) as usize]
    }
}

/// What a dashed item's geometry depends on.
#[derive(Clone, Debug, PartialEq)]
pub(super) struct DashKey {
    ranges: super::gpu::RangesKey,
    encoding: dash_scales::encode::Encoding,
    lanes: Vec<u16>,
    slots: Vec<u8>,
    start: Vec<u32>,
    far: bool,
    /// The value guides drawn first (resident with the capsules).
    guides: Vec<u32>,
}

/// The most instances a dashed item's resident geometry holds: one vertex buffer (16 bytes each,
/// `max_buffer_size`) and one scan texture (`max_texture_dimension_2d`²). The storage binding
/// limit plays no part: the geometry is a vertex buffer and textures.
pub fn resident_capacity(limits: &wgpu::Limits) -> u64 {
    let dim = u64::from(limits.max_texture_dimension_2d);
    (limits.max_buffer_size / 16).min(dim * dim)
}

/// Whether `n` capsules take the dashed path under `limits` (the production decision): within
/// [`resident_capacity`], with their scan layout.
pub fn dashed_layout(n: u64, limits: &wgpu::Limits) -> Option<(u32, u32)> {
    if n > resident_capacity(limits) {
        return None;
    }
    scan_layout(n, limits.max_texture_dimension_2d)
}

/// The scan textures' row width and rows for `n` capsules under a device's
/// `max_texture_dimension_2d`: rows of up to `max_dim` texels (a multiple of 64, so a row's bytes
/// meet the copy alignment), as few rows as fit; None only when `n` exceeds the largest texture.
pub fn scan_layout(n: u64, max_dim: u32) -> Option<(u32, u32)> {
    let cap = (max_dim / 64) * 64;
    if cap == 0 {
        return None;
    }
    let width = (n.max(1).min(u64::from(cap)) as u32)
        .next_multiple_of(64)
        .min(cap);
    let rows = n.max(1).div_ceil(u64::from(width));
    (rows <= u64::from(max_dim)).then_some((width, rows as u32))
}
/// Bytes between the scan steps' uniforms (the dynamic offset alignment).
const SCAN_STRIDE: u64 = 256;
/// Dashed geometries kept beyond the ones drawn now.
const KEEP_DASHED: usize = 4;

impl super::gpu::Renderer {
    /// Slot 1 of the line pipelines: a dashed item's capsules' way along their paths, else the
    /// instance buffer (read but unused: `View.dash.x` is 0).
    pub(super) fn dash_slice(&self, f: &super::gpu::Frame) -> wgpu::BufferSlice<'_> {
        match f.dash_geom.and_then(|g| self.dash_geoms.get(g)) {
            Some(g) => g.way.slice(u64::from(f.dash_base) * 8..),
            None => self.instances.buf.slice(..),
        }
    }

    /// Slot 0: a dashed item's resident capsules, the resident guides, else the instance buffer.
    pub(super) fn instance_slice(&self, f: &super::gpu::Frame) -> wgpu::BufferSlice<'_> {
        match (
            f.dash_geom.and_then(|g| self.dash_geoms.get(g)),
            &self.guide_cache,
        ) {
            (Some(g), _) => g.instances.slice(u64::from(f.dash_base) * 16..),
            (None, Some((_, b))) if f.guides_resident => b.slice(..),
            _ => self.instances.buf.slice(..),
        }
    }

    /// The index of `line`'s resident dashed geometry, built (and uploaded) unless it is there;
    /// None when it cannot be (no float targets, or beyond one buffer or texture).
    pub(super) fn dash_geom(
        &mut self,
        ctx: &dash_gpu::GpuContext,
        line: &super::gpu::LineRef,
        guides: &[LineInstance],
        key: super::gpu::RangesKey,
        frame: u64,
    ) -> Option<usize> {
        let (Some(_), Some(_)) = (&self.p.dash_len, &self.p.dash_scan) else {
            return None;
        };
        let lanes = super::passes::lanes_of(line);
        let start: Vec<f32> = line.dash_start.map(|s| s.to_vec()).unwrap_or_default();
        let dkey = DashKey {
            ranges: key,
            encoding: line.encoding,
            lanes: lanes.clone(),
            slots: line.colour_slots.to_vec(),
            start: start.iter().map(|x| x.to_bits()).collect(),
            far: line.far,
            guides: guides
                .iter()
                .flat_map(|g| [g.col, g.va.to_bits(), g.vb.to_bits(), g.meta])
                .collect(),
        };
        if let Some(k) = self.dash_geoms.iter().position(|g| g.key == dkey) {
            self.dash_geoms[k].used = frame;
            return Some(k);
        }
        let i = self.resident_cpu_index(line.chunk, line.encoding);
        let bits = self.resident_bits(i)?;
        let ranges = self.ranges_now()?;
        let offsets = &line.chunk.offsets[line.series.start as usize..=line.series.end as usize];
        // The geometry's own limits: one vertex buffer and the scan's texture (the per-draw
        // batches, bounded by the instance buffer's storage binding on T1, split the draws only).
        let limits = ctx.device.limits();
        let max = resident_capacity(&limits);
        let series_of = |lane: u32| {
            lanes
                .iter()
                .position(|l| u32::from(*l) == lane)
                .unwrap_or(0)
        };
        let (capsules, cway, cpath) = if line.far {
            // A far item's ends are clipped by the decimation (A.3.3): its capsules.
            let far = Some(dash_scales::decimate::FarClip {
                values: &line.chunk.values,
                clip: line.encoding.clip_box(),
            });
            let d = dash_scales::decimate::decimate(&dash_scales::decimate::DecimateInput {
                values_bits: &bits,
                offsets,
                ranges: &ranges,
                n: line.n,
                guides: 0,
                colour_slots: line.colour_slots,
                lanes: &lanes,
                window: 0..max,
                far,
            });
            if d.total > max {
                return None;
            }
            path_order(&d.instances, series_of, &start)
        } else {
            // The lane's own legs in order (#410 r5): its samples are the 2D path's vertices, so a
            // run reversing inside a column keeps every leg and its length.
            let _ = &ranges;
            path_legs(line, &bits, &lanes, &start)
        };
        if capsules.is_empty() || capsules.len() as u64 + guides.len() as u64 > max {
            return None;
        }
        // The guides first, each a piece of its own with no pattern.
        let mut insts = guides.to_vec();
        insts.extend(capsules);
        let mut way = vec![[0.0f32; 2]; guides.len()];
        way.extend(cway);
        let mut path = vec![[0.0f32, 1.0, 0.0, 1.0]; guides.len()];
        path.extend(cpath);
        let n = insts.len() as u32;
        let (width, rows) = dashed_layout(u64::from(n), &limits)?;
        let dev = &ctx.device;
        let usage = wgpu::BufferUsages::VERTEX | wgpu::BufferUsages::COPY_DST;
        let instances = super::gpu::create(
            ctx,
            "dash instances",
            usage,
            u64::from(n) * 16,
            &mut self.counters,
        );
        let way_buf =
            super::gpu::create(ctx, "dash way", usage, u64::from(n) * 8, &mut self.counters);
        ctx.queue
            .write_buffer(&instances, 0, bytemuck::cast_slice(&insts));
        ctx.queue
            .write_buffer(&way_buf, 0, bytemuck::cast_slice(&way));
        let cells = (width * rows) as usize;
        let mut inst_px = vec![0u32; cells * 4];
        let mut path_px = vec![0f32; cells * 4];
        for (k, x) in insts.iter().enumerate() {
            inst_px[k * 4..k * 4 + 4].copy_from_slice(&[
                x.col,
                x.va.to_bits(),
                x.vb.to_bits(),
                x.meta,
            ]);
            path_px[k * 4..k * 4 + 4].copy_from_slice(&path[k]);
        }
        let tex = |label: &str, format: wgpu::TextureFormat, usage: wgpu::TextureUsages| {
            dev.create_texture(&wgpu::TextureDescriptor {
                label: Some(label),
                size: wgpu::Extent3d {
                    width,
                    height: rows,
                    depth_or_array_layers: 1,
                },
                mip_level_count: 1,
                sample_count: 1,
                dimension: wgpu::TextureDimension::D2,
                format,
                usage,
                view_formats: &[],
            })
        };
        let up = wgpu::TextureUsages::TEXTURE_BINDING | wgpu::TextureUsages::COPY_DST;
        let inst_tex = tex("dash inst", wgpu::TextureFormat::Rgba32Uint, up);
        let path_tex = tex("dash path", wgpu::TextureFormat::Rgba32Float, up);
        let layout = wgpu::TexelCopyBufferLayout {
            offset: 0,
            bytes_per_row: Some(width * 16),
            rows_per_image: Some(rows),
        };
        let extent = wgpu::Extent3d {
            width,
            height: rows,
            depth_or_array_layers: 1,
        };
        ctx.queue.write_texture(
            inst_tex.as_image_copy(),
            bytemuck::cast_slice(&inst_px),
            layout,
            extent,
        );
        ctx.queue.write_texture(
            path_tex.as_image_copy(),
            bytemuck::cast_slice(&path_px),
            layout,
            extent,
        );
        let rt = wgpu::TextureUsages::TEXTURE_BINDING | wgpu::TextureUsages::RENDER_ATTACHMENT;
        let scan_views = [
            tex("dash scan a", wgpu::TextureFormat::Rg32Float, rt).create_view(&Default::default()),
            tex("dash scan b", wgpu::TextureFormat::Rg32Float, rt).create_view(&Default::default()),
        ];
        let steps = 32 - (n.max(1) - 1).leading_zeros();
        let mut u = vec![0u8; (SCAN_STRIDE * u64::from(steps.max(1))) as usize];
        for k in 0..steps {
            let at = (SCAN_STRIDE * u64::from(k)) as usize;
            u[at..at + 4].copy_from_slice(&(1u32 << k).to_le_bytes());
            u[at + 4..at + 8].copy_from_slice(&width.to_le_bytes());
        }
        let ubuf = super::gpu::create(
            ctx,
            "dash scan steps",
            wgpu::BufferUsages::UNIFORM | wgpu::BufferUsages::COPY_DST,
            u.len() as u64,
            &mut self.counters,
        );
        ctx.queue.write_buffer(&ubuf, 0, &u);
        self.counters.dash_bytes +=
            (insts.len() * 24 + inst_px.len() * 4 + path_px.len() * 4 + u.len()) as u64;
        let len_bg = dev.create_bind_group(&wgpu::BindGroupDescriptor {
            label: Some("dash len"),
            layout: &self.p.dash_len_bgl,
            entries: &[
                wgpu::BindGroupEntry {
                    binding: 0,
                    resource: wgpu::BindingResource::TextureView(
                        &inst_tex.create_view(&Default::default()),
                    ),
                },
                wgpu::BindGroupEntry {
                    binding: 1,
                    resource: wgpu::BindingResource::TextureView(
                        &path_tex.create_view(&Default::default()),
                    ),
                },
            ],
        });
        let scan_bg = |src: &wgpu::TextureView| {
            dev.create_bind_group(&wgpu::BindGroupDescriptor {
                label: Some("dash scan"),
                layout: &self.p.dash_scan_bgl,
                entries: &[
                    wgpu::BindGroupEntry {
                        binding: 0,
                        resource: wgpu::BindingResource::Buffer(wgpu::BufferBinding {
                            buffer: &ubuf,
                            offset: 0,
                            size: std::num::NonZeroU64::new(16),
                        }),
                    },
                    wgpu::BindGroupEntry {
                        binding: 1,
                        resource: wgpu::BindingResource::TextureView(src),
                    },
                ],
            })
        };
        let scan_bgs = [scan_bg(&scan_views[0]), scan_bg(&scan_views[1])];
        self.dash_geoms.push(DashGeom {
            key: dkey,
            count: n,
            instances,
            way: way_buf,
            len_bg,
            scan_bgs,
            scan_views,
            steps,
            used: frame,
        });
        Some(self.dash_geoms.len() - 1)
    }

    /// The screen phases of dashed geometry `g` under the view written last (the Line item's):
    /// the lengths, then the scan's steps, on the GPU.
    pub(super) fn dash_scan(&mut self, ctx: &dash_gpu::GpuContext, g: usize) {
        let (Some(len_p), Some(scan_p)) = (&self.p.dash_len, &self.p.dash_scan) else {
            return;
        };
        let Some(geom) = self.dash_geoms.get(g) else {
            return;
        };
        // The view's phase texture is the stand-in while the scan writes its own.
        let view_bg = ctx.device.create_bind_group(&wgpu::BindGroupDescriptor {
            label: Some("dash len view"),
            layout: &self.p.view_bgl,
            entries: &self.view_entries_with(None),
        });
        let mut enc = ctx.device.create_command_encoder(&Default::default());
        fn pass_on<'e>(
            enc: &'e mut wgpu::CommandEncoder,
            target: &wgpu::TextureView,
        ) -> wgpu::RenderPass<'e> {
            enc.begin_render_pass(&wgpu::RenderPassDescriptor {
                label: Some("dash scan"),
                color_attachments: &[Some(wgpu::RenderPassColorAttachment {
                    view: target,
                    depth_slice: None,
                    resolve_target: None,
                    ops: wgpu::Operations {
                        load: wgpu::LoadOp::Clear(wgpu::Color::TRANSPARENT),
                        store: wgpu::StoreOp::Store,
                    },
                })],
                depth_stencil_attachment: None,
                timestamp_writes: None,
                occlusion_query_set: None,
                multiview_mask: None,
            })
        }
        {
            let mut pass = pass_on(&mut enc, &geom.scan_views[0]);
            pass.set_pipeline(len_p);
            pass.set_bind_group(0, &view_bg, &[]);
            pass.set_bind_group(1, &geom.len_bg, &[]);
            pass.draw(0..3, 0..1);
        }
        for k in 0..geom.steps {
            let (src, dst) = ((k % 2) as usize, ((k + 1) % 2) as usize);
            let mut pass = pass_on(&mut enc, &geom.scan_views[dst]);
            pass.set_pipeline(scan_p);
            pass.set_bind_group(
                0,
                &geom.scan_bgs[src],
                &[(SCAN_STRIDE * u64::from(k)) as u32],
            );
            pass.draw(0..3, 0..1);
        }
        ctx.queue.submit([enc.finish()]);
    }

    /// Drops the dashed geometries not drawn lately.
    pub(super) fn dash_trim(&mut self, frame: u64) {
        while self.dash_geoms.iter().filter(|g| g.used != frame).count() > KEEP_DASHED {
            if let Some(k) = self
                .dash_geoms
                .iter()
                .enumerate()
                .filter(|(_, g)| g.used != frame)
                .min_by_key(|(_, g)| g.used)
                .map(|(k, _)| k)
            {
                self.dash_geoms.remove(k);
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::scan_layout;

    #[test]
    fn the_scan_layout_fills_the_device_texture() {
        // #410 r3: nine million capsules on a 4 096-square device: one texture of 4 096 × 2 198
        // (the old fixed 2 048 width needed 4 395 rows and fell back).
        assert_eq!(scan_layout(9_000_000, 4096), Some((4096, 2198)));
        assert_eq!(scan_layout(4096 * 4096, 4096), Some((4096, 4096)));
        assert_eq!(scan_layout(4096 * 4096 + 1, 4096), None);
        assert_eq!(scan_layout(1, 8192), Some((64, 1)));
        assert_eq!(scan_layout(100, 8192), Some((128, 1)));
        assert_eq!(scan_layout(20_000, 8192), Some((8192, 3)));
        // #410 r4: the production decision with a 256 MiB buffer and a 128 MiB storage binding
        // (T1's batch limit, 8 388 608 instances, which only splits the draws).
        let limits = wgpu::Limits {
            max_buffer_size: 256 << 20,
            max_storage_buffer_binding_size: 128 << 20,
            max_texture_dimension_2d: 4096,
            ..wgpu::Limits::default()
        };
        assert_eq!(super::dashed_layout(9_000_000, &limits), Some((4096, 2198)));
        assert_eq!(super::resident_capacity(&limits), 4096 * 4096);
        assert_eq!(super::dashed_layout(4096 * 4096 + 1, &limits), None);
        let small = wgpu::Limits {
            max_buffer_size: 1 << 20,
            ..limits.clone()
        };
        assert_eq!(super::dashed_layout(65_537, &small), None);
        assert!(super::dashed_layout(65_536, &small).is_some());
        for (n, max) in [(9_000_000u64, 4096u32), (123_457, 2048), (64, 64)] {
            let Some((w, r)) = scan_layout(n, max) else {
                panic!("{n} on {max}")
            };
            assert!(
                w <= max && r <= max && u64::from(w) * u64::from(r) >= n,
                "{n}"
            );
            assert_eq!(w % 64, 0);
        }
    }
}
