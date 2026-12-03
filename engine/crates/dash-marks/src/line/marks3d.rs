//! The draw style's marks in 3D (#410 part 2; T27 §4.3 "bars": an M11 box per sample at its lane,
//! its 2D base and height; "points": M4 sprites at (t, v, lane)): a `MarkItem::Marks` with lanes in
//! a depth-tested list is drawn with the Line item before it, under that item's view
//! (`marks3d.wgsl`): its under pass right there (the 2D shapes in their lanes' planes, in the 2D
//! order, fading out as the scene comes in) and, after every Line item of the list and before the
//! fills' over pass, its boxes and sprites, the lanes farthest from the eye first (by their lanes
//! as presented: the front's move and the camera's side included), depth-tested and written.
//!
//! The geometry is uploaded once per marks id and kept while it is drawn (a few recent ones
//! beyond), so a camera-only frame (morph, orbit, pan, hover) uploads nothing. It is split over
//! instance buffers no larger than the device's `max_buffer_size` (or the test hook's limit),
//! packed through a bounded staging slice, in order; a run may span two buffers.

use std::ops::Range;

use dash_gpu::GpuContext;

use super::gpu::{Frame, Renderer, create};
use super::pipeline::Mark3dInstance;
use crate::desc::{LaneMarks, OverlayShape};

const INST_BYTES: u64 = std::mem::size_of::<Mark3dInstance>() as u64;
/// Marks packed per staging write.
const STAGING_MARKS: usize = 1 << 14;
/// Marks kept on the GPU beyond the ones drawn now.
const KEEP: usize = 6;
/// Vertices per instance: a rect's or a sprite's quad, a box's six faces.
const QUAD_VERTS: u32 = 6;
const BOX_VERTS: u32 = 36;

/// One run of marks on the GPU: its lane, whether it holds sprites (else boxes) and its pieces
/// (buffer, instances).
#[derive(Debug)]
pub(super) struct MarksRun {
    pub(super) lane: u16,
    sprites: bool,
    parts: Vec<(usize, Range<u32>)>,
}

/// A Marks item's geometry on the GPU.
#[derive(Debug)]
pub(super) struct MarksGeom {
    id: u64,
    bufs: Vec<wgpu::Buffer>,
    pub(super) runs: Vec<MarksRun>,
    used: u64,
}

impl MarksGeom {
    /// Per run, how many instance buffers it spans (a test hook's).
    pub(super) fn run_buffers(&self) -> Vec<usize> {
        self.runs.iter().map(|r| r.parts.len()).collect()
    }
}

/// Which pass of the 3D marks.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) enum MarksPass {
    /// Right after the Line item's strokes: the 2D shapes in the 2D order.
    Under,
    /// After every Line item: the boxes and sprites, farthest first.
    Over,
    /// After the established marks, farthest first: a comparison layer's fading in with its Line
    /// item (depth not written).
    Fading,
}

/// A shape as one instance (its kind: 0 a box, 1 a sprite, 2 none) and its value row.
fn instance(s: &OverlayShape, lane: u16, series: [u8; 4]) -> Mark3dInstance {
    let (geom, colour, kind, row) = match *s {
        OverlayShape::Rect { css, colour } => (
            [css[0], css[1], css[0] + css[2], css[1] + css[3]],
            colour,
            0,
            css[1] + css[3] / 2.0,
        ),
        OverlayShape::Disc {
            centre,
            r_css,
            colour,
        } => ([centre[0], centre[1], r_css, 0.0], colour, 1, centre[1]),
        OverlayShape::Segment { colour, .. } => ([0.0; 4], colour, 2, 0.0),
    };
    Mark3dInstance {
        geom,
        colour: colour.to_f32(),
        lane: u32::from(lane),
        kind,
        series,
        row,
    }
}

impl Renderer {
    /// The largest marks instance buffer, instances.
    fn marks_buffer_len(&self, ctx: &GpuContext) -> u64 {
        let limit = ctx
            .device
            .limits()
            .max_buffer_size
            .min(self.opts.max_marks_buffer.unwrap_or(u64::MAX));
        (limit / INST_BYTES).max(1)
    }

    /// The index in `self.marks3d` of `lanes`' geometry, uploaded unless it is there already.
    pub(super) fn marks3d_geom(
        &mut self,
        ctx: &GpuContext,
        shapes: &[OverlayShape],
        lanes: &LaneMarks,
        frame: u64,
    ) -> Option<usize> {
        if let Some(k) = self.marks3d.iter().position(|g| g.id == lanes.id) {
            self.marks3d[k].used = frame;
            return Some(k);
        }
        let total = (shapes.len() as u64).min(lanes.runs.iter().map(|r| u64::from(r.1)).sum());
        if total == 0 {
            return None;
        }
        let per = self.marks_buffer_len(ctx);
        // Each run's first shape, to give every shape its run's lane and series colour.
        let mut firsts = Vec::with_capacity(lanes.runs.len());
        let mut at = 0u64;
        for &(_, n) in &lanes.runs {
            firsts.push(at);
            at += u64::from(n);
        }
        let mut bufs = Vec::new();
        let mut staging: Vec<Mark3dInstance> =
            Vec::with_capacity(STAGING_MARKS.min(total as usize));
        let mut r = 0usize;
        let mut start = 0u64;
        while start < total {
            let count = per.min(total - start);
            let usage = wgpu::BufferUsages::VERTEX | wgpu::BufferUsages::COPY_DST;
            let buf = create(
                ctx,
                "marks3d instances",
                usage,
                count * INST_BYTES,
                &mut self.counters,
            );
            let mut k = start;
            while k < start + count {
                let end = (k + STAGING_MARKS as u64).min(start + count);
                staging.clear();
                for v in k..end {
                    while r + 1 < firsts.len() && firsts[r + 1] <= v {
                        r += 1;
                    }
                    let lane = lanes.runs.get(r).map_or(0, |x| x.0);
                    let series = lanes.series.get(r).copied().unwrap_or([0, 0, 0, 255]);
                    staging.push(instance(&shapes[v as usize], lane, series));
                }
                let bytes: &[u8] = bytemuck::cast_slice(&staging);
                ctx.queue
                    .write_buffer(&buf, (k - start) * INST_BYTES, bytes);
                self.counters.marks_bytes += bytes.len() as u64;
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
            let sprites = shapes
                .get(v0 as usize)
                .is_some_and(|s| matches!(s, OverlayShape::Disc { .. }));
            let mut parts = Vec::new();
            let mut v = v0;
            while v < v1 {
                let b = v / per;
                let end = v1.min((b + 1) * per);
                parts.push((b as usize, (v - b * per) as u32..(end - b * per) as u32));
                v = end;
            }
            runs.push(MarksRun {
                lane,
                sprites,
                parts,
            });
            v0 = v1;
        }
        self.marks3d.push(MarksGeom {
            id: lanes.id,
            bufs,
            runs,
            used: frame,
        });
        Some(self.marks3d.len() - 1)
    }

    /// Drops the marks not drawn lately, keeping [`KEEP`] beyond the ones drawn at `frame`.
    pub(super) fn marks3d_trim(&mut self, frame: u64) {
        let old = self.marks3d.iter().filter(|g| g.used != frame).count();
        if old <= KEEP {
            return;
        }
        let mut stamps: Vec<u64> = self
            .marks3d
            .iter()
            .filter(|g| g.used != frame)
            .map(|g| g.used)
            .collect();
        stamps.sort_unstable();
        let cut = stamps[old - KEEP - 1];
        self.marks3d.retain(|g| g.used == frame || g.used > cut);
    }

    /// One pass over the runs `runs` of marks `geom`, in the order given, under the view written
    /// last.
    pub(super) fn marks3d_pass(
        &mut self,
        ctx: &GpuContext,
        f: &mut Frame,
        geom: usize,
        runs: &[usize],
        which: MarksPass,
    ) {
        if runs.is_empty() || f.depth.is_none() || geom >= self.marks3d.len() {
            return;
        }
        let view_bg = ctx.device.create_bind_group(&wgpu::BindGroupDescriptor {
            label: Some("marks3d view"),
            layout: &self.p.view_bgl,
            entries: &self.view_entries(),
        });
        let g = &self.marks3d[geom];
        let mut enc = ctx.device.create_command_encoder(&Default::default());
        {
            let mut pass = Self::begin_pass(&mut enc, f);
            pass.set_bind_group(0, &view_bg, &[]);
            // (pipeline: 0 under, 1 box, 2 sprite, 3 and 4 their fading forms) as bound.
            let mut bound_pipe = u8::MAX;
            let mut bound_buf = usize::MAX;
            for &r in runs {
                let Some(run) = g.runs.get(r) else {
                    continue;
                };
                let (pipe, verts) = match (which, run.sprites) {
                    (MarksPass::Under, _) => (0, QUAD_VERTS),
                    (MarksPass::Over, false) => (1, BOX_VERTS),
                    (MarksPass::Over, true) => (2, QUAD_VERTS),
                    (MarksPass::Fading, false) => (3, BOX_VERTS),
                    (MarksPass::Fading, true) => (4, QUAD_VERTS),
                };
                if pipe != bound_pipe {
                    pass.set_pipeline(match pipe {
                        0 => &self.p.marks_under,
                        1 => &self.p.marks_box,
                        2 => &self.p.marks_sprite,
                        3 => &self.p.marks_box_fading,
                        _ => &self.p.marks_sprite_fading,
                    });
                    bound_pipe = pipe;
                }
                for (b, range) in &run.parts {
                    if *b != bound_buf {
                        pass.set_vertex_buffer(0, g.bufs[*b].slice(..));
                        bound_buf = *b;
                    }
                    pass.draw(0..verts, range.clone());
                }
            }
        }
        ctx.queue.submit([enc.finish()]);
    }
}
