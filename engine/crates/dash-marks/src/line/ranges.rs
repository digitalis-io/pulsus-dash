//! The column ranges of the drawn Line items (A.15.1, #565): one table per item, by (chunk, series,
//! window, columns, DPR), kept with its GPU copy (T1) while the item is drawn. A panel of several
//! styles draws several items, some of them more than once a frame (`mixed.rs`), so none may push
//! another's out.

use dash_gpu::GpuContext;
use dash_scales::{ColumnRanges, column_ranges};

use super::gpu::{DebugCounters, Grow, LineRef, RangesKey};

/// One item's table.
#[derive(Debug)]
pub(super) struct RangesCache {
    key: RangesKey,
    pub(super) ranges: ColumnRanges,
    /// T1: the table's buffer, and whether it holds this table.
    gpu: Option<Grow>,
    uploaded: bool,
    /// The render that used it last.
    used: u64,
}

impl RangesCache {
    /// T1: the table in its buffer, written when it is new.
    pub(super) fn upload(&mut self, ctx: &GpuContext, counters: &mut DebugCounters) {
        if self.uploaded {
            return;
        }
        let words = self.ranges.words();
        let bytes = 4 * words.len() as u64;
        let buf = match self.gpu.as_mut() {
            Some(g) => {
                g.ensure(ctx, bytes, counters);
                g
            }
            None => {
                use wgpu::BufferUsages as U;
                let usage = U::STORAGE | U::COPY_DST | U::COPY_SRC;
                self.gpu
                    .insert(Grow::new(ctx, "ranges", usage, bytes, counters))
            }
        };
        ctx.queue
            .write_buffer(&buf.buf, 0, bytemuck::cast_slice(words));
        self.uploaded = true;
    }

    pub(super) fn gpu(&self) -> Option<&wgpu::Buffer> {
        self.gpu.as_ref().map(|g| &g.buf)
    }
}

/// The tables of the last render's items; the one selected last is the last.
#[derive(Debug, Default)]
pub(super) struct RangesCaches(Vec<RangesCache>);

impl RangesCaches {
    /// Makes `key`'s table the current one; true when it was built. A table the render does not
    /// use hands its buffer on, so a zoom or a pan allocates nothing.
    pub(super) fn select(&mut self, key: RangesKey, line: &LineRef, frame: u64) -> bool {
        if let Some(i) = self.0.iter().position(|c| c.key == key) {
            self.0[i].used = frame;
            let c = self.0.remove(i);
            self.0.push(c);
            return false;
        }
        // The tables are in the order of their use: the first one is the oldest.
        let old = self.0.iter().position(|c| c.used != frame);
        let gpu = old.and_then(|i| self.0.remove(i).gpu);
        let (from, to) = line.window;
        self.0.push(RangesCache {
            key,
            ranges: column_ranges(line.chunk, line.series.clone(), from, to, line.n),
            gpu,
            uploaded: false,
            used: frame,
        });
        true
    }

    /// The current item's table.
    pub(super) fn now(&self) -> Option<&RangesCache> {
        self.0.last()
    }

    pub(super) fn now_mut(&mut self) -> Option<&mut RangesCache> {
        self.0.last_mut()
    }

    /// Takes the current table out while its item draws; [`Self::put_back`] returns it.
    pub(super) fn take(&mut self) -> Option<RangesCache> {
        self.0.pop()
    }

    pub(super) fn put_back(&mut self, c: RangesCache) {
        self.0.push(c);
    }

    /// Drops the tables render `frame` drew nothing with, when it drew any.
    pub(super) fn trim(&mut self, frame: u64) {
        if self.now().is_some_and(|c| c.used == frame) {
            self.0.retain(|c| c.used == frame);
        }
    }
}
