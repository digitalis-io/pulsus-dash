//! The time axis (#69 Part 1, plan §4.1; T02-018): a port of `canvas2d/timeTicks.ts` over a
//! [`ZoneTable`] of UTC offsets the main thread sends from `Intl` (no zone database in the engine).

/// A zone's UTC offsets: from each `start_ms` (UTC) on, `offset_ms` is added to UTC for the wall
/// clock. Sorted by start; the first entry holds before its start too.
#[derive(Clone, Debug, PartialEq, Default)]
pub struct ZoneTable {
    pub transitions: Vec<(f64, f64)>,
}

impl ZoneTable {
    /// UTC: one zero offset.
    pub fn utc() -> Self {
        Self::default()
    }
}

/// One tick of the time axis (TS `TimeTick`).
#[derive(Clone, Debug, PartialEq)]
pub struct TimeTick {
    pub ms: f64,
    /// CSS px from the plot's left edge.
    pub x: f64,
    pub label: String,
    pub major: bool,
}

/// TS `timeTicks`.
pub fn time_ticks(
    from_ms: f64,
    to_ms: f64,
    width_px: f64,
    zone: &ZoneTable,
    measure: &dyn Fn(&str) -> f64,
    min_gap_px: f64,
) -> Vec<TimeTick> {
    let _ = (from_ms, to_ms, width_px, zone, measure, min_gap_px);
    Vec::new()
}
