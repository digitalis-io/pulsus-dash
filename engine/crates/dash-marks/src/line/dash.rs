//! A dashed or dotted 3D lane's pattern on screen (#410; T27-001, T27 §4.3 "width and dash in
//! screen space"). The pattern is measured in CSS px along each series' path as presented: per
//! draw, the item's decimated instances (the CPU path, so they are at hand) are projected through
//! the list's `view_proj` exactly as `line.wgsl` places them, and each capsule gets the path's
//! screen length at its start end (its phase) and the way it runs along the path (`sign`; 0: no
//! pattern, a guide or a lone sample's dot). The shader (`common.wgsl` `dash_cover`) cuts the
//! pattern from the phase arithmetically, so nothing is enumerated per dash and no data is
//! uploaded; a view change only changes the phases.
//!
//! Path order: a column's instances are its runs, then the segment into it, then a dot; along the
//! path the segment into a column comes first, then its run (entered at the end nearer the
//! segment's), then the segment out of it. A column with no segment into it starts a piece (the
//! phase restarts at 0, as the 2D dash restarts after a gap), as does every run after a gap
//! inside a column.

use dash_scales::decimate::{INST_KIND_SHIFT, INST_LANE_SHIFT, LineInstance};

/// Bytes of one phase: (phase at the capsule's `a` end, CSS px; sign).
pub(super) const PHASE_BYTES: u64 = 8;

/// What the projection of an instance reads (the line's view uniform, `common.wgsl`).
#[derive(Clone, Copy, Debug)]
pub struct DashView {
    /// Column-major, as the uniform's `view_proj`.
    pub view_proj: [[f32; 4]; 4],
    /// The target, device px.
    pub device_px: [f32; 2],
    pub dpr: f32,
    /// The plot rect, CSS px (x, y, w, h).
    pub plot: [f32; 4],
    /// The value mapping (ku, ou): `y = plot.y + plot.h − (u − ou)·ku`.
    pub axis: (f32, f32),
    /// World z of lane position 1 (`lane_spacing × morph_t`; 0 flat) and of lane 0.
    pub lane_dz: f32,
    pub lane_z0: f32,
    /// The front's move (from, to, progress) as `common.wgsl` `lane_pos` reads it.
    pub front_move: (u32, u32, f32),
}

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

impl DashView {
    /// CSS px (x, y) and lane z → device px, as `common.wgsl` `device`.
    fn device(&self, x: f32, y: f32, z: f32) -> [f32; 2] {
        let m = &self.view_proj;
        let c = |r: usize| m[0][r] * x + m[1][r] * y + m[2][r] * z + m[3][r];
        let w = c(3);
        let (nx, ny) = (c(0) / w, c(1) / w);
        [
            (nx + 1.0) * 0.5 * self.device_px[0],
            (1.0 - ny) * 0.5 * self.device_px[1],
        ]
    }

    fn y_of(&self, u: f32) -> f32 {
        self.plot[1] + self.plot[3] - (u - self.axis.1) * self.axis.0
    }

    /// The instance's two ends in device px (`line.wgsl` `stroke`, clips aside).
    fn ends(&self, i: &LineInstance) -> ([f32; 2], [f32; 2]) {
        let kind = (i.meta >> INST_KIND_SHIFT) & 3;
        let lane = i.meta >> INST_LANE_SHIFT;
        let z = self.lane_z0 + lane_pos(lane, self.front_move) * self.lane_dz;
        let c = (i.col & 0xFFFF) as f32;
        let xb = self.plot[0] + c + 0.5;
        let xa = if kind == 0 {
            xb - (i.col >> 16) as f32
        } else {
            xb
        };
        (
            self.device(xa, self.y_of(i.va), z),
            self.device(xb, self.y_of(i.vb), z),
        )
    }

    /// The instance's screen length, CSS px.
    fn len_css(&self, i: &LineInstance) -> f32 {
        let (a, b) = self.ends(i);
        ((b[0] - a[0]).powi(2) + (b[1] - a[1]).powi(2)).sqrt() / self.dpr.max(1e-3)
    }
}

/// The path length carried from one batch of instances to the next.
#[derive(Clone, Copy, Debug, Default)]
pub struct DashState {
    /// The series (lane) and column of the last instance, and the open piece's length so far.
    at: Option<(u32, u32)>,
    acc: Option<f32>,
}

/// The phases of `insts` (in decimation order) under `v`, continuing `st`: one (phase at `a`,
/// sign) per instance.
pub fn phases(insts: &[LineInstance], v: &DashView, st: &mut DashState, out: &mut Vec<[f32; 2]>) {
    out.clear();
    out.resize(insts.len(), [0.0, 0.0]);
    let kind = |i: &LineInstance| (i.meta >> INST_KIND_SHIFT) & 3;
    let mut k = 0;
    while k < insts.len() {
        let i = &insts[k];
        if kind(i) == 3 {
            k += 1;
            continue;
        }
        let lane = i.meta >> INST_LANE_SHIFT;
        let col = i.col & 0xFFFF;
        // A new series (another lane, or the columns starting again): no open piece.
        if st.at.is_none_or(|(l, c)| l != lane || col < c) {
            st.acc = None;
        }
        // The column's group: its runs, the segment into it, a dot.
        let mut end = k;
        while end < insts.len()
            && kind(&insts[end]) != 3
            && insts[end].meta >> INST_LANE_SHIFT == lane
            && insts[end].col & 0xFFFF == col
        {
            end += 1;
        }
        let group = k..end;
        let join = group.clone().find(|j| kind(&insts[*j]) == 0);
        let entered = match join {
            Some(j) => {
                let a = st.acc.unwrap_or(0.0);
                out[j] = [a, 1.0];
                st.acc = Some(a + v.len_css(&insts[j]));
                Some(insts[j].vb)
            }
            None => {
                st.acc = None;
                None
            }
        };
        let mut first_run = true;
        for j in group.clone().filter(|j| kind(&insts[*j]) == 1) {
            let r = &insts[j];
            let start = if first_run && entered.is_some() {
                st.acc.unwrap_or(0.0)
            } else {
                0.0
            };
            let len = v.len_css(r);
            // A run is drawn from its max (`va`) to its min (`vb`); the path enters it at the end
            // nearer the segment into the column.
            let reversed = entered
                .filter(|_| first_run)
                .is_some_and(|u| (u - r.vb).abs() < (u - r.va).abs());
            out[j] = if reversed {
                [start + len, -1.0]
            } else {
                [start, 1.0]
            };
            st.acc = Some(start + len);
            first_run = false;
        }
        if group.clone().any(|j| kind(&insts[j]) == 2) {
            st.acc = None;
        }
        st.at = Some((lane, col));
        k = end;
    }
}

impl super::gpu::Renderer {
    /// Slot 1 of the line pipelines: the dash phases of a dashed item, else the instance buffer
    /// (read but unused: `View.dash.x` is 0).
    pub(super) fn dash_slice(&self, f: &super::gpu::Frame) -> wgpu::BufferSlice<'_> {
        match (&self.dash_buf, f.dashed) {
            (Some((b, _)), true) => b.slice(..),
            _ => self.instances.buf.slice(..),
        }
    }

    /// Writes the phases of `insts` (the batch just written to the instance buffer) for `line`.
    pub(super) fn write_phases(
        &mut self,
        ctx: &dash_gpu::GpuContext,
        f: &mut super::gpu::Frame,
        line: &super::gpu::LineRef,
        insts: &[LineInstance],
        st: &mut DashState,
    ) {
        f.dashed = false;
        if line.dash.is_none() || insts.is_empty() {
            return;
        }
        let l = &f.list.view;
        let three_d = f.depth.is_some();
        let v = DashView {
            view_proj: f.list.view_proj,
            device_px: [f.size_px().0 as f32, f.size_px().1 as f32],
            dpr: f.list.dpr,
            plot: line.plot,
            axis: line.axis,
            lane_dz: if three_d {
                l.lane_spacing * l.morph_t
            } else {
                0.0
            },
            lane_z0: 0.0,
            front_move: line.depth.front_move,
        };
        let mut out = Vec::new();
        phases(insts, &v, st, &mut out);
        let need = insts.len() as u64;
        if self.dash_buf.as_ref().is_none_or(|(_, cap)| *cap < need) {
            let cap = need.next_power_of_two().max(1024);
            let usage = wgpu::BufferUsages::VERTEX | wgpu::BufferUsages::COPY_DST;
            let buf = super::gpu::create(
                ctx,
                "dash phases",
                usage,
                cap * PHASE_BYTES,
                &mut self.counters,
            );
            self.dash_buf = Some((buf, cap));
        }
        if let Some((b, _)) = self.dash_buf.as_ref() {
            ctx.queue.write_buffer(b, 0, bytemuck::cast_slice(&out));
        }
        f.dashed = true;
    }
}
