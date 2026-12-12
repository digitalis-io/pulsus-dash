/**
 * The backtest's figures (#578 §3.2, §4.4; ALR-011, T16 §4.5 step 3): what the simulated rule
 * would have done over the window.
 *
 * - `fired` and `markers`: the history records entering Firing.
 * - `spans`: each instance's [enter Firing, leave Firing), an open one ending at the window's end.
 * - `matched` / `incidents`: an incident (open: ending at the window's end) is matched when a span
 *   overlaps [start − 30 min, end] and the span's series has no `entity_id` or one of the
 *   incident's entities; null when the history is unavailable.
 * - `unmatchedFirings`: the spans that match no incident (all of them when unavailable).
 * - `medianLeadMs`: the median over matched incidents of start − the first matching span's start.
 * - `pagesPerMonth`: the pages the notification groups would have sent, per 30 days, rounded to
 *   0.1 (0 when the rule does not notify). Each group follows its members' outbox records: a
 *   member is active while its last outbox state is firing, nodata or error; a group opening
 *   flushes after its wait, then every interval, paging when its active set changed or the repeat
 *   interval passed, and closes at a flush with nobody active. Flushes after the window's end are
 *   not counted.
 *
 * The window is the data's ticks: [startMs, startMs + n × stepMs).
 */
import type { BacktestData, Simulation } from './simulate';
import type { State, Transition } from './types';

/** A past incident; `endMs` null while open. */
export interface BacktestIncident {
  readonly id: string;
  readonly startMs: number;
  readonly endMs: number | null;
  readonly entities: readonly string[];
}

/** The organisation's incident history over the window. */
export type IncidentHistory =
  | { readonly available: false }
  | {
      readonly available: true;
      readonly truncated: boolean;
      readonly incidents: readonly BacktestIncident[];
    };

/** A notification group and its route's timings. */
export interface Group {
  readonly key: string;
  readonly waitMs: number;
  readonly intervalMs: number;
  readonly repeatMs: number;
}

export interface Span {
  readonly series: number;
  readonly from: number;
  readonly to: number;
}

export interface Figures {
  readonly fired: number;
  readonly markers: readonly { readonly series: number; readonly t: number }[];
  readonly spans: readonly Span[];
  /** null only when the history is unavailable. */
  readonly matched: number | null;
  readonly incidents: number | null;
  readonly unmatchedFirings: number;
  readonly medianLeadMs: number | null;
  readonly pagesPerMonth: number;
}

export interface FiguresContext {
  readonly history: IncidentHistory;
  readonly groups: readonly Group[];
  /** Per series, then the placeholder's last: the group indexes. */
  readonly seriesGroups: readonly (readonly number[])[];
  readonly notify: boolean;
}

/** An incident matches a firing that started up to this long before it. */
export const LEAD_WINDOW_MS = 30 * 60 * 1000;
/** A month of the pages figure: 30 days. */
const MONTH_MS = 2_592_000_000;

const ACTIVE: ReadonlySet<State> = new Set<State>(['firing', 'nodata', 'error']);

/** The figures of a simulation over its data. */
export function figures(s: Simulation, d: BacktestData, ctx: FiguresContext): Figures {
  const windowEnd = d.startMs + d.n * d.stepMs;
  const markers: { series: number; t: number }[] = [];
  const spans: Span[] = [];
  for (const run of s.runs) {
    let open: number | null = null;
    for (const r of run.records) {
      if (!r.history || r.from === r.to) continue;
      if (r.to === 'firing') {
        markers.push({ series: run.series, t: r.t });
        open = r.t;
      } else if (r.from === 'firing' && open !== null) {
        spans.push({
          series: run.series,
          from: Math.max(open, d.startMs),
          to: Math.min(r.t, windowEnd),
        });
        open = null;
      }
    }
    if (open !== null)
      spans.push({ series: run.series, from: Math.max(open, d.startMs), to: windowEnd });
  }
  const base = { fired: markers.length, markers, spans };
  const pagesPerMonth = ctx.notify
    ? Math.round((pages(s, d, ctx, windowEnd) * MONTH_MS * 10) / (d.n * d.stepMs)) / 10
    : 0;
  const h = ctx.history;
  if (!h.available) {
    return {
      ...base,
      matched: null,
      incidents: null,
      unmatchedFirings: spans.length,
      medianLeadMs: null,
      pagesPerMonth,
    };
  }
  const entityOf = (series: number): string | undefined => d.series[series]?.labels['entity_id'];
  const spanMatched = new Uint8Array(spans.length);
  const leads: number[] = [];
  for (const inc of h.incidents) {
    const lo = inc.startMs - LEAD_WINDOW_MS;
    const hi = inc.endMs ?? windowEnd;
    let first = Infinity;
    spans.forEach((sp, k) => {
      const e = entityOf(sp.series);
      if (e !== undefined && !inc.entities.includes(e)) return;
      if (sp.from > hi || sp.to <= lo) return;
      spanMatched[k] = 1;
      first = Math.min(first, sp.from);
    });
    if (Number.isFinite(first)) leads.push(inc.startMs - first);
  }
  return {
    ...base,
    matched: leads.length,
    incidents: h.incidents.length,
    unmatchedFirings: spanMatched.reduce((n, m) => n + (m === 0 ? 1 : 0), 0),
    medianLeadMs: median(leads),
    pagesPerMonth,
  };
}

/** The median; the mean of the middle two for an even count; null when empty. */
function median(xs: readonly number[]): number | null {
  if (xs.length === 0) return null;
  const s = [...xs].sort((a, b) => a - b);
  const m = s.length >> 1;
  const hi = s[m] ?? 0;
  return s.length % 2 === 1 ? hi : ((s[m - 1] ?? 0) + hi) / 2;
}

/** The pages every group would have sent in the window. */
function pages(s: Simulation, d: BacktestData, ctx: FiguresContext, windowEnd: number): number {
  let total = 0;
  ctx.groups.forEach((g, gi) => {
    const events: { m: number; r: Transition }[] = [];
    s.runs.forEach((run, m) => {
      const of = ctx.seriesGroups[run.series < 0 ? d.series.length : run.series] ?? [];
      if (!of.includes(gi)) return;
      for (const r of run.records) if (r.outbox) events.push({ m, r });
    });
    events.sort((a, b) => a.r.t - b.r.t);
    total += groupPages(g, events, windowEnd);
  });
  return total;
}

/** A group's flush state. */
interface GroupState {
  readonly active: Set<number>;
  open: boolean;
  dirty: boolean;
  flushAt: number;
}

/** A member's outbox record: the active set, opening the group or marking it dirty (§4.4). */
function applyRecord(st: GroupState, g: Group, m: number, r: Transition): void {
  const was = st.active.size;
  const now = ACTIVE.has(r.to);
  if (st.active.has(m) === now) return;
  if (now) st.active.add(m);
  else st.active.delete(m);
  if (st.open) {
    st.dirty = true;
  } else if (was === 0) {
    st.open = true;
    st.flushAt = r.t + g.waitMs;
    st.dirty = true;
  }
}

/** One group's pages from its members' outbox records in time order (§4.4). */
function groupPages(
  g: Group,
  events: readonly { m: number; r: Transition }[],
  windowEnd: number,
): number {
  const st: GroupState = { active: new Set(), open: false, dirty: false, flushAt: 0 };
  let lastPage = -Infinity;
  let n = 0;
  let e = 0;
  for (;;) {
    if (!st.open) {
      const x = events[e++];
      if (x === undefined) return n;
      applyRecord(st, g, x.m, x.r);
      continue;
    }
    for (let x = events[e]; x !== undefined && x.r.t <= st.flushAt; x = events[++e]) {
      applyRecord(st, g, x.m, x.r);
    }
    if (st.flushAt >= windowEnd) return n;
    if (st.active.size > 0 && (st.dirty || st.flushAt - lastPage >= g.repeatMs)) {
      n++;
      lastPage = st.flushAt;
      st.dirty = false;
    }
    if (st.active.size === 0) {
      st.open = false;
      continue;
    }
    // The next flush that can page: the first at or after the next record, or once the repeat
    // interval has passed; the flushes between them change nothing.
    const iv = g.intervalMs;
    st.flushAt += iv;
    const next = events[e]?.r.t ?? Infinity;
    const k = Math.min(
      Math.ceil((next - st.flushAt) / iv),
      Math.ceil((lastPage + g.repeatMs - st.flushAt) / iv),
    );
    if (k > 0) st.flushAt += Math.min(k, Math.ceil((windowEnd - st.flushAt) / iv)) * iv;
  }
}
