//! The lanes' styled fill in 3D (#410; T27 §4.3 "fill / gradient"): a `MarkItem::Fill` with lanes
//! in a depth-tested list is drawn with the next Line item, under that item's view
//! (`fill3d.wgsl`): its under pass right before the item (the 2D order, fading out as the scene
//! comes in) and, after every Line item of the list, its over pass: every fill's runs together,
//! nearest to the eye first by their lanes as presented (the front's move and the camera's side
//! included), each pixel taking only its nearest fill.
//!
//! The geometry is uploaded once per fill id and kept while it is drawn (a few recent ones
//! beyond), so a camera-only frame (morph, orbit, pan, hover) uploads nothing. It is split over
//! vertex buffers no larger than the device's `max_buffer_size` (or the test hook's limit), packed
//! through a bounded staging slice, in order; a run may span two buffers.

use std::ops::Range;

use dash_gpu::GpuContext;

use super::gpu::{Frame, Renderer, create};
use super::pipeline::Fill3dVertex;
use crate::desc::{FillVertex, LaneFill};

const VERT_BYTES: u64 = std::mem::size_of::<Fill3dVertex>() as u64;
/// Vertices packed per staging write.
const STAGING_VERTS: usize = 1 << 16;
/// Fills kept on the GPU beyond the ones drawn now.
const KEEP: usize = 6;

/// One run of a fill on the GPU: its lane and its pieces (buffer, vertices).
#[derive(Debug)]
pub(super) struct RunGeom {
    pub(super) lane: u16,
    parts: Vec<(usize, Range<u32>)>,
}

/// A fill's geometry on the GPU.
#[derive(Debug)]
pub(super) struct FillGeom {
    id: u64,
    bufs: Vec<wgpu::Buffer>,
    pub(super) runs: Vec<RunGeom>,
    used: u64,
}

/// Which pass of the 3D fill.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) enum FillPass {
    /// Before the lanes' strokes, in the 2D order.
    Under,
    /// After every Line item, nearest first.
    Over,
    /// After the established fills, farthest first: a fill fading in (depth not written).
    Fading,
}

impl Renderer {
    /// The largest fill vertex buffer, vertices (whole triangles).
    fn fill_buffer_verts(&self, ctx: &GpuContext) -> u64 {
        let limit = ctx
            .device
            .limits()
            .max_buffer_size
            .min(self.opts.max_fill_buffer.unwrap_or(u64::MAX));
        ((limit / VERT_BYTES).max(3) / 3) * 3
    }

    /// The index in `self.fill3d` of `lanes`' geometry, uploaded unless it is there already.
    pub(super) fn fill3d_geom(
        &mut self,
        ctx: &GpuContext,
        vertices: &[FillVertex],
        lanes: &LaneFill,
        frame: u64,
    ) -> Option<usize> {
        if let Some(k) = self.fill3d.iter().position(|g| g.id == lanes.id) {
            self.fill3d[k].used = frame;
            return Some(k);
        }
        let total = vertices.len() as u64;
        if total == 0 {
            return None;
        }
        let per = self.fill_buffer_verts(ctx);
        // Each run's first vertex, to give every vertex its run's lane and series colour.
        let mut firsts = Vec::with_capacity(lanes.runs.len());
        let mut at = 0u64;
        for &(_, n) in &lanes.runs {
            firsts.push(at);
            at += u64::from(n);
        }
        let mut bufs = Vec::new();
        let mut staging: Vec<Fill3dVertex> = Vec::with_capacity(STAGING_VERTS.min(total as usize));
        let mut r = 0usize;
        let mut start = 0u64;
        while start < total {
            let count = per.min(total - start);
            let usage = wgpu::BufferUsages::VERTEX | wgpu::BufferUsages::COPY_DST;
            let buf = create(
                ctx,
                "fill3d vertices",
                usage,
                count * VERT_BYTES,
                &mut self.counters,
            );
            let mut k = start;
            while k < start + count {
                let end = (k + STAGING_VERTS as u64).min(start + count);
                staging.clear();
                for v in k..end {
                    while r + 1 < firsts.len() && firsts[r + 1] <= v {
                        r += 1;
                    }
                    let lane = lanes.runs.get(r).map_or(0, |x| x.0);
                    let series = lanes.series.get(r).copied().unwrap_or([0, 0, 0, 255]);
                    let x = &vertices[v as usize];
                    staging.push(Fill3dVertex {
                        pos: x.pos,
                        lane: u32::from(lane),
                        colour: x.colour,
                        below: lanes.below_css.get(v as usize).copied().unwrap_or(f32::MAX),
                        series,
                    });
                }
                let bytes: &[u8] = bytemuck::cast_slice(&staging);
                ctx.queue
                    .write_buffer(&buf, (k - start) * VERT_BYTES, bytes);
                self.counters.fill_bytes += bytes.len() as u64;
                k = end;
            }
            bufs.push(buf);
            start += count;
        }
        // Each run's pieces, buffer by buffer.
        let mut runs = Vec::with_capacity(lanes.runs.len());
        let mut v0 = 0u64;
        for &(lane, n) in &lanes.runs {
            let v1 = (v0 + u64::from(n)).min(total);
            let mut parts = Vec::new();
            let mut v = v0;
            while v < v1 {
                let b = v / per;
                let end = v1.min((b + 1) * per);
                parts.push((b as usize, (v - b * per) as u32..(end - b * per) as u32));
                v = end;
            }
            runs.push(RunGeom { lane, parts });
            v0 = v1;
        }
        self.fill3d.push(FillGeom {
            id: lanes.id,
            bufs,
            runs,
            used: frame,
        });
        Some(self.fill3d.len() - 1)
    }

    /// Drops the fills not drawn lately, keeping [`KEEP`] beyond the ones drawn at `frame`.
    pub(super) fn fill3d_trim(&mut self, frame: u64) {
        let old = self.fill3d.iter().filter(|g| g.used != frame).count();
        if old <= KEEP {
            return;
        }
        let mut stamps: Vec<u64> = self
            .fill3d
            .iter()
            .filter(|g| g.used != frame)
            .map(|g| g.used)
            .collect();
        stamps.sort_unstable();
        let cut = stamps[old - KEEP - 1];
        self.fill3d.retain(|g| g.used == frame || g.used > cut);
    }

    /// One pass over the runs `runs` of fill `geom`, in the order given, under the view written
    /// last.
    pub(super) fn fill3d_pass(
        &mut self,
        ctx: &GpuContext,
        f: &mut Frame,
        geom: usize,
        runs: &[usize],
        which: FillPass,
    ) {
        if runs.is_empty() || f.depth.is_none() || geom >= self.fill3d.len() {
            return;
        }
        let view_bg = ctx.device.create_bind_group(&wgpu::BindGroupDescriptor {
            label: Some("fill3d view"),
            layout: &self.p.view_bgl,
            entries: &self.view_entries(),
        });
        let g = &self.fill3d[geom];
        let mut enc = ctx.device.create_command_encoder(&Default::default());
        {
            let mut pass = Self::begin_pass(&mut enc, f);
            pass.set_bind_group(0, &view_bg, &[]);
            pass.set_pipeline(match which {
                FillPass::Under => &self.p.fill_under,
                FillPass::Over => &self.p.fill_over,
                FillPass::Fading => &self.p.fill_fading,
            });
            let mut bound = usize::MAX;
            for &r in runs {
                let Some(run) = g.runs.get(r) else {
                    continue;
                };
                for (b, range) in &run.parts {
                    if *b != bound {
                        pass.set_vertex_buffer(0, g.bufs[*b].slice(..));
                        bound = *b;
                    }
                    pass.draw(range.clone(), 0..1);
                }
            }
        }
        ctx.queue.submit([enc.finish()]);
    }
}

/// The presented depth of `lane` of an item (its plot's middle, the front's move included): clip
/// z / w, smaller nearer.
pub(super) fn lane_depth(f: &Frame, plot: [f32; 4], lane: u16, front_move: (u32, u32, f32)) -> f32 {
    let l = &f.list.view;
    let z = super::dash::lane_pos(u32::from(lane), front_move) * l.lane_spacing * l.morph_t;
    let (x, y) = (plot[0] + plot[2] / 2.0, plot[1] + plot[3] / 2.0);
    let m = &f.list.view_proj;
    let c = |r: usize| m[0][r] * x + m[1][r] * y + m[2][r] * z + m[3][r];
    let w = c(3);
    if w.abs() < 1e-12 {
        return f32::MAX;
    }
    c(2) / w
}
