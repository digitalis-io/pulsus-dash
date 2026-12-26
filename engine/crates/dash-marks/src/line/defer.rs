//! `Sync::Defer` (plan #68 C1 §3.1): the T1 status read-back without blocking. A render whose
//! total is unknown copies status bytes 0..32 (draw-indirect args, then w4 = the uncapped total)
//! into a 32-byte MAP_READ buffer and maps it; [`Renderer::poll`] reports the outcome. A failed
//! read-back asks for a rerun; the third failure in a row is final.
//!
//! Every Line item has its own total and its own read-back (#565): a list draws one item per axis
//! and per series style, and a frame is complete only when every one of them fitted the capacity it
//! was drawn at.

use std::sync::Arc;
use std::sync::atomic::{AtomicU8, Ordering};

use dash_scales::encode::Encoding;

use super::gpu::{Pending, RangesKey, Renderer};
use crate::desc::DrawnEvent;

/// What a T1 line item's total depends on: its column ranges (chunk, series, window, columns,
/// DPR) and its encoding. The guides drawn before it are not part of its total.
#[derive(Clone, Copy, Debug, PartialEq)]
pub(super) struct TotalKey {
    pub(super) ranges: RangesKey,
    pub(super) encoding: Encoding,
}

/// Totals kept beyond the ones the last render used (a hover or a pose back and forth).
const KEEP_TOTALS: usize = 8;

/// The totals read back, by what they depend on, each with the render that used it last.
#[derive(Debug, Default)]
pub(super) struct Totals(Vec<(TotalKey, u64, u64)>);

impl Totals {
    /// The total of `key`, if it was read back; marked as used by render `frame`.
    pub(super) fn get(&mut self, key: &TotalKey, frame: u64) -> Option<u64> {
        let t = self.0.iter_mut().find(|(k, ..)| k == key)?;
        t.2 = frame;
        Some(t.1)
    }

    fn put(&mut self, key: TotalKey, total: u64, frame: u64) {
        self.0.retain(|(k, ..)| *k != key);
        self.0.push((key, total, frame));
        // Never one the last render used: a list of any length settles.
        let old = self.0.iter().filter(|(.., f)| *f != frame).count();
        let mut drop = old.saturating_sub(KEEP_TOTALS);
        self.0.retain(|(.., f)| {
            let gone = *f != frame && drop > 0;
            drop -= usize::from(gone);
            !gone
        });
    }
}

/// Map states shared with the `map_async` callback.
const MAP_WAITING: u8 = 0;
const MAP_OK: u8 = 1;
const MAP_ERR: u8 = 2;

/// Read-backs that may fail in a row before the frame gives up (T03-025).
const MAX_READ_FAILURES: u32 = 3;

/// One outstanding status read-back.
#[derive(Debug)]
pub(super) struct Readback {
    buf: wgpu::Buffer,
    state: Arc<AtomicU8>,
    key: TotalKey,
    /// Guides and instance capacity of the frame drawn.
    guides: u64,
    cap: u64,
    /// Test hook (`fail_maps_after`): report this map as failed.
    fail: bool,
}

/// The outstanding read-backs of the last render, one per Line item whose total was unknown.
#[derive(Debug, Default)]
pub(super) struct Readbacks {
    pub(super) items: Vec<Readback>,
    /// The frame's drawn event, if everything else of it was drawn.
    pub(super) drawn: Option<DrawnEvent>,
}

impl Readbacks {
    pub(super) fn clear(&mut self) {
        self.items.clear();
        self.drawn = None;
    }
}

impl Readback {
    /// Maps `buf` (32 bytes, MAP_READ, already the target of a submitted copy).
    pub(super) fn start(
        buf: wgpu::Buffer,
        key: TotalKey,
        guides: u64,
        cap: u64,
        fail: bool,
    ) -> Self {
        let state = Arc::new(AtomicU8::new(MAP_WAITING));
        let s = state.clone();
        buf.slice(..).map_async(wgpu::MapMode::Read, move |r| {
            s.store(if r.is_ok() { MAP_OK } else { MAP_ERR }, Ordering::Release);
        });
        Self {
            buf,
            state,
            key,
            guides,
            cap,
            fail,
        }
    }

    /// w4 of the mapped header.
    fn total(&self) -> Option<u64> {
        let bytes = self.buf.slice(..).get_mapped_range().ok()?;
        let w4 = bytes
            .get(16..20)
            .map(|b| u64::from(bytemuck::pod_read_unaligned::<u32>(b)));
        drop(bytes);
        self.buf.unmap();
        w4
    }
}

impl Renderer {
    /// `Sync::Defer`: the outcome of the last render's status read-backs. `Idle` when nothing is
    /// outstanding (always under `Block`); `Waiting` until every map completes; then `Complete`
    /// (the frame drawn was whole: guides + total ≤ capacity for every Line item), `Rerun` (one was
    /// under-sized, or its read-back failed: the next render knows the totals read and sizes for
    /// them) or, at the third failed read-back in a row, `Failed`.
    pub fn poll(&mut self) -> Pending {
        if self.pending.items.is_empty() {
            return Pending::Idle;
        }
        let waiting = |p: &Readback| p.state.load(Ordering::Acquire) == MAP_WAITING;
        if self.pending.items.iter().any(waiting) {
            return Pending::Waiting;
        }
        let Readbacks { items, drawn } = std::mem::take(&mut self.pending);
        let (mut failed, mut whole) = (false, true);
        for p in items {
            let ok = p.state.load(Ordering::Acquire) == MAP_OK && !p.fail;
            let Some(total) = ok.then(|| p.total()).flatten() else {
                failed = true;
                continue;
            };
            whole &= p.guides + total <= p.cap;
            self.known.put(p.key, total, self.fill_frame);
            self.total = Some(total);
        }
        if failed {
            self.read_failures += 1;
            if self.read_failures >= MAX_READ_FAILURES {
                self.read_failures = 0;
                return Pending::Failed;
            }
            return Pending::Rerun;
        }
        self.read_failures = 0;
        match drawn {
            Some(d) if whole => Pending::Complete(d),
            _ => Pending::Rerun,
        }
    }
}
