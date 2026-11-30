//! The time axis (#69 Part 1, plan §4.1; T02-018): a port of `canvas2d/timeTicks.ts` over a
//! [`ZoneTable`] of UTC offsets the main thread sends from `Intl` (no zone database in the engine,
//! no `chrono-tz`). Candidates are generated on the local wall clock and converted with
//! `'compatible'` disambiguation, as `@internationalized/date` does; labels are the `en-GB`
//! formats of `i18n/format.ts` (`HH:MM:SS`, `HH:MM`, `D Mon`).

const DAY_MS: f64 = 86_400_000.0;

/// A zone's UTC offsets: from each `start_ms` (UTC) on, `offset_ms` is added to UTC for the wall
/// clock. Sorted by start; the first entry holds before its start too. Empty = UTC.
#[derive(Clone, Debug, PartialEq, Default)]
pub struct ZoneTable {
    pub transitions: Vec<(f64, f64)>,
}

impl ZoneTable {
    /// UTC: one zero offset.
    pub fn utc() -> Self {
        Self::default()
    }

    /// The offset at UTC instant `t`.
    pub fn offset_at(&self, t: f64) -> f64 {
        let i = self.transitions.partition_point(|(s, _)| *s <= t);
        match i.checked_sub(1).and_then(|k| self.transitions.get(k)) {
            Some((_, o)) => *o,
            None => self.transitions.first().map_or(0.0, |(_, o)| *o),
        }
    }

    /// The wall clock of UTC instant `t`, ms.
    pub fn local(&self, t: f64) -> f64 {
        t + self.offset_at(t)
    }

    /// The UTC instant of wall clock `w` with `'compatible'` disambiguation: of two instants (a
    /// repeated hour) the earlier; in a gap (a skipped hour) the offset before the gap, so the
    /// instant lands after it.
    pub fn to_utc(&self, w: f64) -> f64 {
        let mut offsets: Vec<f64> = Vec::with_capacity(4);
        // The offsets in force within a day of the wall time are the candidates.
        for probe in [w - DAY_MS, w, w + DAY_MS] {
            let o = self.offset_at(probe);
            if !offsets.contains(&o) {
                offsets.push(o);
            }
        }
        let mut valid: Option<f64> = None;
        for o in &offsets {
            let t = w - o;
            if self.offset_at(t) == *o {
                valid = Some(valid.map_or(t, |v: f64| v.min(t)));
            }
        }
        if let Some(t) = valid {
            return t;
        }
        // A gap: the offset in force a day before (before the transition).
        w - self.offset_at(w - DAY_MS)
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

/// The sub-day steps, seconds (TS `SUB_DAY_STEPS_S`).
const SUB_DAY_STEPS_S: [u32; 17] = [
    1, 2, 5, 10, 15, 30, 60, 120, 300, 600, 900, 1800, 3600, 7200, 10800, 21600, 43200,
];
/// The day steps, days (TS `DAY_STEPS`).
const DAY_STEPS: [u32; 4] = [1, 2, 7, 14];

#[derive(Clone, Copy, Debug)]
enum Step {
    Sub(u32),
    Day(u32),
}

impl Step {
    fn ms(self) -> f64 {
        match self {
            Step::Sub(n) => f64::from(n) * 1000.0,
            Step::Day(n) => f64::from(n) * DAY_MS,
        }
    }
}

const MONTHS: [&str; 12] = [
    "Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sept", "Oct", "Nov", "Dec",
];

/// Civil (year, month 1–12, day) of a day number since the epoch (H. Hinnant's algorithm).
fn civil(days: i64) -> (i64, u32, u32) {
    let z = days + 719_468;
    let era = z.div_euclid(146_097);
    let doe = z.rem_euclid(146_097);
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let y = yoe + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = (doy - (153 * mp + 2) / 5 + 1) as u32;
    let m = if mp < 10 { mp + 3 } else { mp - 9 } as u32;
    (if m <= 2 { y + 1 } else { y }, m, d)
}

/// The wall clock's fields of UTC instant `t`: (day number, ms of the day).
fn fields(t: f64, zone: &ZoneTable) -> (i64, f64) {
    let w = zone.local(t);
    let day = (w / DAY_MS).floor();
    (day as i64, w - day * DAY_MS)
}

/// `formatTime`: `HH:MM:SS` (h23).
pub fn format_time(t: f64, zone: &ZoneTable) -> String {
    let (_, ms) = fields(t, zone);
    let s = (ms / 1000.0).floor() as u64;
    format!("{:02}:{:02}:{:02}", s / 3600, (s / 60) % 60, s % 60)
}

/// `formatHourMinute`: `HH:MM` (h23).
pub fn format_hour_minute(t: f64, zone: &ZoneTable) -> String {
    let (_, ms) = fields(t, zone);
    let m = (ms / 60_000.0).floor() as u64;
    format!("{:02}:{:02}", m / 60, m % 60)
}

/// `formatDayMonth`: `D Mon` (`en-GB` short months, so `Sept`).
pub fn format_day_month(t: f64, zone: &ZoneTable) -> String {
    let (day, _) = fields(t, zone);
    let (_, m, d) = civil(day);
    format!("{d} {}", MONTHS[(m as usize).saturating_sub(1) % 12])
}

fn is_midnight(t: f64, zone: &ZoneTable) -> bool {
    fields(t, zone).1 == 0.0
}

struct Args<'a> {
    from: f64,
    to: f64,
    width: f64,
    zone: &'a ZoneTable,
    measure: &'a dyn Fn(&str) -> f64,
    min_gap: f64,
}

fn sample_width(s: Step, a: &Args) -> f64 {
    match s {
        Step::Day(_) => (a.measure)(&format_day_month(a.from, a.zone)),
        Step::Sub(n) if n < 60 => (a.measure)("00:00:00"),
        Step::Sub(_) => (a.measure)("00:00")
            .max((a.measure)(&format_day_month(a.from, a.zone)))
            .max((a.measure)(&format_day_month(a.to, a.zone))),
    }
}

/// The candidates of one step, up to the first instant past `to` (at most 10 000).
fn candidates(s: Step, a: &Args) -> Vec<(f64, String, bool)> {
    const LIMIT: usize = 10_000;
    let mut out = Vec::new();
    match s {
        Step::Sub(n) => {
            let (day, ms) = fields(a.from, a.zone);
            // Whole seconds since local midnight (the TS drops the start's milliseconds).
            let since = (ms / 1000.0).floor();
            let n64 = f64::from(n);
            let mut wall = day as f64 * DAY_MS + (since / n64).floor() * n64 * 1000.0;
            for _ in 0..LIMIT {
                let t = a.zone.to_utc(wall);
                if t > a.to {
                    break;
                }
                let midnight = n >= 60 && is_midnight(t, a.zone);
                let label = if n < 60 {
                    format_time(t, a.zone)
                } else if midnight {
                    format_day_month(t, a.zone)
                } else {
                    format_hour_minute(t, a.zone)
                };
                out.push((t, label, midnight));
                wall += n64 * 1000.0;
            }
        }
        Step::Day(n) => {
            let (mut day, _) = fields(a.from, a.zone);
            let n = i64::from(n);
            while day.rem_euclid(n) != 0 {
                day += 1;
            }
            for _ in 0..LIMIT {
                let t = a.zone.to_utc(day as f64 * DAY_MS);
                if t > a.to {
                    break;
                }
                out.push((t, format_day_month(t, a.zone), true));
                day += n;
            }
        }
    }
    out
}

fn ticks_for(s: Step, a: &Args) -> Vec<TimeTick> {
    let range = a.to - a.from;
    let mut kept = Vec::new();
    let mut last = f64::NEG_INFINITY;
    for (ms, label, major) in candidates(s, a) {
        if ms <= last {
            continue;
        }
        last = ms;
        let x = (ms - a.from) / range * a.width;
        let w = (a.measure)(&label);
        if x - w / 2.0 < 0.0 || x + w / 2.0 > a.width {
            continue;
        }
        kept.push(TimeTick {
            ms,
            x,
            label,
            major,
        });
    }
    let mut out = Vec::new();
    let mut right = f64::NEG_INFINITY;
    for t in kept {
        let w = (a.measure)(&t.label);
        if t.x - w / 2.0 - right < a.min_gap {
            continue;
        }
        right = t.x + w / 2.0;
        out.push(t);
    }
    out
}

/// TS `timeTicks`: the ticks of the smallest step whose labels fit; if that step leaves no tick in
/// the plot (a window shorter than the step), smaller steps are tried.
pub fn time_ticks(
    from_ms: f64,
    to_ms: f64,
    width_px: f64,
    zone: &ZoneTable,
    measure: &dyn Fn(&str) -> f64,
    min_gap_px: f64,
) -> Vec<TimeTick> {
    let range = to_ms - from_ms;
    if range.is_nan() || range <= 0.0 || width_px.is_nan() || width_px <= 0.0 {
        return Vec::new();
    }
    let a = Args {
        from: from_ms,
        to: to_ms,
        width: width_px,
        zone,
        measure,
        min_gap: min_gap_px,
    };
    let all: Vec<Step> = SUB_DAY_STEPS_S
        .iter()
        .map(|n| Step::Sub(*n))
        .chain(DAY_STEPS.iter().map(|n| Step::Day(*n)))
        .collect();
    let chosen = all
        .iter()
        .position(|s| width_px * s.ms() / range >= sample_width(*s, &a) + min_gap_px)
        .unwrap_or(all.len() - 1);
    for s in all[..=chosen].iter().rev() {
        let t = ticks_for(*s, &a);
        if !t.is_empty() {
            return t;
        }
    }
    Vec::new()
}
