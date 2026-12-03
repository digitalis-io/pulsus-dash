//! The lanes' styled fill in 3D (#410; T27 §4.3 "fill / gradient"): a `MarkItem::Fill` with lanes
//! in a depth-tested list is drawn with the next Line item, under that item's view
//! (`fill3d.wgsl`): its under pass right before the item (the 2D order, fading out as the scene
//! comes in) and its over pass after every Line item of the list, lane by lane front to back
//! (fading in with the scene; the nearest fill per pixel, the waterfall's occlusion). The front
//! lane is lane 0 (a view orbited behind the lanes draws them in the same order). One vertex
//! buffer, grown to a power of two and never shrunk; the same on T1 and T2.

use std::ops::Range;

use dash_gpu::GpuContext;

use super::gpu::{Frame, Renderer, create};
use super::pipeline::Fill3dVertex;
use crate::desc::{FillVertex, LaneFill};

/// The vertex buffer starts at 4 096 vertices.
const MIN_VERTS: u64 = 4096;
const VERT_BYTES: u64 = std::mem::size_of::<Fill3dVertex>() as u64;

/// A run's lane and its vertices.
pub(super) type LaneRange = (u16, Range<u32>);

/// Which pass of the 3D fill.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) enum FillPass {
    /// Before the lanes' strokes, back to front.
    Under,
    /// After every Line item, front to back.
    Over,
}

impl Renderer {
    /// Uploads `vertices` with the lanes of their runs (`lanes.runs`: (lane, count), in the 2D
    /// fill's order) and their depth below the line, and returns each run's lane and vertex range,
    /// in that order.
    pub(super) fn fill3d_upload(
        &mut self,
        ctx: &GpuContext,
        vertices: &[FillVertex],
        lanes: &LaneFill,
    ) -> Vec<LaneRange> {
        let mut out = Vec::with_capacity(vertices.len());
        let mut ranges = Vec::with_capacity(lanes.runs.len());
        let mut at = 0usize;
        for &(lane, n) in &lanes.runs {
            let end = (at + n as usize).min(vertices.len());
            out.extend((at..end).map(|k| Fill3dVertex {
                pos: vertices[k].pos,
                lane: u32::from(lane),
                colour: vertices[k].colour,
                below: lanes.below_css.get(k).copied().unwrap_or(f32::MAX),
            }));
            ranges.push((lane, at as u32..end as u32));
            at = end;
        }
        let need = out.len() as u64;
        if need == 0 {
            return Vec::new();
        }
        if self.fill3d.as_ref().is_none_or(|(_, cap)| *cap < need) {
            let cap = need.next_power_of_two().max(MIN_VERTS);
            let usage = wgpu::BufferUsages::VERTEX | wgpu::BufferUsages::COPY_DST;
            let buf = create(
                ctx,
                "fill3d vertices",
                usage,
                cap * VERT_BYTES,
                &mut self.counters,
            );
            self.fill3d = Some((buf, cap));
        }
        if let Some((buf, _)) = self.fill3d.as_ref() {
            ctx.queue.write_buffer(buf, 0, bytemuck::cast_slice(&out));
        }
        ranges
    }

    /// One pass of the uploaded 3D fill (`ranges` as uploaded) under the view written last: the
    /// under pass in the 2D order, the over pass front to back.
    pub(super) fn fill3d_pass(
        &mut self,
        ctx: &GpuContext,
        f: &mut Frame,
        ranges: &[LaneRange],
        which: FillPass,
    ) {
        let Some((buf, _)) = self.fill3d.as_ref() else {
            return;
        };
        if ranges.is_empty() || f.depth.is_none() {
            return;
        }
        let view_bg = ctx.device.create_bind_group(&wgpu::BindGroupDescriptor {
            label: Some("fill3d view"),
            layout: &self.p.view_bgl,
            entries: &self.view_entries(),
        });
        let mut enc = ctx.device.create_command_encoder(&Default::default());
        {
            let mut pass = Self::begin_pass(&mut enc, f);
            pass.set_bind_group(0, &view_bg, &[]);
            pass.set_vertex_buffer(0, buf.slice(..));
            match which {
                FillPass::Under => {
                    pass.set_pipeline(&self.p.fill_under);
                    let all = ranges[0].1.start..ranges[ranges.len() - 1].1.end;
                    pass.draw(all, 0..1);
                }
                FillPass::Over => {
                    pass.set_pipeline(&self.p.fill_over);
                    let mut order: Vec<&LaneRange> = ranges.iter().collect();
                    order.sort_by_key(|r| r.0);
                    for (_, r) in order {
                        pass.draw(r.clone(), 0..1);
                    }
                }
            }
        }
        ctx.queue.submit([enc.finish()]);
    }
}
