//! Device-loss recovery policy (plan #68 C1 §4.3), target-independent so it is tested natively:
//! the first loss in 60 s restores the device; a second loss within 60 s, or a restore that
//! finds no GPU, is fatal (the main thread treats `fatal` as a second trap); a restore that lands
//! on another tier than the frames were created on moves those frames to Canvas 2D.

use dash_gpu::Tier;

use crate::events::{self, FailReason};

/// A second device loss within this window is fatal.
pub const LOST_AGAIN_MS: f64 = 60_000.0;

/// Why a device was lost, as wgpu's `DeviceLostReason` says (#611): a category, never its message.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum LostReason {
    Unknown,
    Destroyed,
}

impl LostReason {
    /// The code a device-lost callback hands to the render loop (an atomic; 0 = no loss yet).
    pub const fn code(self) -> u8 {
        match self {
            Self::Unknown => 1,
            Self::Destroyed => 2,
        }
    }

    /// The reason of a `code` (an unset or unknown code is `Unknown`).
    pub const fn from_code(code: u8) -> Self {
        match code {
            2 => Self::Destroyed,
            _ => Self::Unknown,
        }
    }
}

/// The allowlisted reason a `fatal` event carries (#611, T05-013): a category code, never a
/// payload, a message or a path.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum FatalCategory {
    /// A second loss within 60 s.
    DeviceLost(LostReason),
    /// A restore that found no device.
    RestoreFailed,
}

impl FatalCategory {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::DeviceLost(LostReason::Unknown) => "device-lost:unknown",
            Self::DeviceLost(LostReason::Destroyed) => "device-lost:destroyed",
            Self::RestoreFailed => "restore-failed",
        }
    }
}

/// An uncaptured GPU error's kind (wgpu's `Error` variant), never its text.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum GpuErrorKind {
    OutOfMemory,
    Validation,
    Internal,
}

/// Why the GPU could not start (#611, T05-013): a category; the error it came from (a driver's
/// or the browser's message) is dropped where it is made, so no text can reach a log.
#[derive(Clone, Copy, Debug, PartialEq, Eq, thiserror::Error)]
pub enum InitFailure {
    #[error("no-adapter")]
    NoAdapter,
    #[error("device")]
    Device,
    #[error("surface")]
    Surface,
}

impl InitFailure {
    /// A device request that failed; its error is dropped.
    pub fn device<E>(_error: E) -> Self {
        Self::Device
    }

    /// A surface that could not be made or configured; its error is dropped.
    pub fn surface<E>(_error: E) -> Self {
        Self::Surface
    }
}

/// The worker's console lines of a failure (#611, T05-013). They take a category and nothing else,
/// so no payload, message or path (a panic's, a driver's, a validation error's) can reach the
/// console in any build.
pub mod lines {
    use super::{FatalCategory, GpuErrorKind, InitFailure, LostReason};

    /// WebGPU did not start; WebGL2 is tried next.
    pub fn webgpu_retry(f: InitFailure) -> String {
        format!("pulsus engine: webgpu unavailable ({f}); trying webgl2")
    }

    /// No GPU at all: the boot's status is 4.
    pub fn no_gpu(f: InitFailure) -> String {
        format!("pulsus engine: no gpu ({f})")
    }

    /// A panic, before its trap.
    pub const PANIC: &str = "pulsus engine: panic";

    /// A frame whose surface could not be made.
    pub const SURFACE: &str = "pulsus engine: surface";

    /// A device loss.
    pub fn lost(r: LostReason) -> String {
        format!("pulsus engine: {}", FatalCategory::DeviceLost(r).as_str())
    }

    /// An uncaptured GPU error.
    pub const fn gpu_error(k: GpuErrorKind) -> &'static str {
        match k {
            GpuErrorKind::OutOfMemory => "pulsus engine: gpu error: oom",
            GpuErrorKind::Validation => "pulsus engine: gpu error: validation",
            GpuErrorKind::Internal => "pulsus engine: gpu error: internal",
        }
    }
}

/// Queues frame `id`'s `failed{reason}` once (the render worker's `Engine::fail`): it moves the
/// frame to Canvas 2D. Returns whether it was queued now.
pub fn queue_failure(
    failed: &mut std::collections::BTreeSet<u32>,
    queued: &mut Vec<String>,
    id: u32,
    reason: FailReason,
) -> bool {
    let first = failed.insert(id);
    if first {
        queued.push(events::failed(id, reason));
    }
    first
}

/// The render worker's branch for a frame whose surface could not be made (#611): the frame's
/// `failed{surface}` is queued and the fixed warning (`lines::SURFACE`) returned for the console.
/// The error, which may carry the browser's exception text, is dropped here.
pub fn surface_failed<E>(
    failed: &mut std::collections::BTreeSet<u32>,
    queued: &mut Vec<String>,
    id: u32,
    _error: E,
) -> &'static str {
    queue_failure(failed, queued, id, FailReason::Surface);
    lines::SURFACE
}

/// What a device loss leads to.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum LossAction {
    /// Request a new device on the same canvases.
    Restore,
    /// The engine cannot go on.
    Fatal,
}

/// The losses seen so far.
#[derive(Clone, Copy, Debug, Default)]
pub struct LossPolicy {
    lost_at: Option<f64>,
}

impl LossPolicy {
    /// A loss reported at `now_ms` (main time origin).
    pub fn on_lost(&mut self, now_ms: f64) -> LossAction {
        if self.lost_at.is_some_and(|t| now_ms - t < LOST_AGAIN_MS) {
            return LossAction::Fatal;
        }
        self.lost_at = Some(now_ms);
        LossAction::Restore
    }
}

/// How a restore ended.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Restored {
    /// A device on the frames' tier: every frame is redrawn on its canvas.
    Same,
    /// A device on another tier: the frames' canvases are set up for the old tier.
    TierChanged(Tier),
    /// No device.
    Failed,
}

/// The outcome of a restore from tier `old` that found `new` (None: no GPU).
pub fn restored(old: Tier, new: Option<Tier>) -> Restored {
    match new {
        None => Restored::Failed,
        Some(t) if t == old => Restored::Same,
        Some(t) => Restored::TierChanged(t),
    }
}

/// The events of a restore over the frames `ids`: none when the tier holds; on a tier change the
/// new tier with its status and `adapter`, then `failed{tier}` for every frame (each moves to
/// Canvas 2D; later frames use the new tier); `fatal` when no device was found.
pub fn restore_events(ids: &[u32], outcome: Restored, adapter: &str) -> Vec<String> {
    match outcome {
        Restored::Same => Vec::new(),
        Restored::TierChanged(t) => std::iter::once(events::tier(t, adapter))
            .chain(ids.iter().map(|id| events::failed(*id, FailReason::Tier)))
            .collect(),
        Restored::Failed => vec![events::fatal(FatalCategory::RestoreFailed.as_str())],
    }
}
