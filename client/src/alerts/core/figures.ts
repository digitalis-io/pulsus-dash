/**
 * The backtest's figures (#578 §3.2, §4.4; ALR-011, T16 §4.5 step 3): what the simulated rule
 * would have done over the window.
 *
 * - `fired` and `markers`: the history records entering Firing.
 * - `spans`: each instance's [enter Firing, leave Firing), an open one ending at the window's end.
 * - `matched` / `incidents`: an incident (open: ending at the window's end) is matched when a span
 *   overlaps [start − 30 min, end] and the span's instance has no `entity_id` or one of the
 *   incident's entities; the instance's labels are the rule's over its series' (the placeholder's
 *   the rule's), as the context route reads them. Null when the history is unavailable.
 * - `unmatchedFirings`: the spans that match no incident (all of them when unavailable).
 * - `medianLeadMs`: the median over matched incidents of start − the first matching span's start.
 * - `pagesPerMonth`: the pages the notification groups would have sent, per 30 days, rounded to
 *   0.1; 0 when the rule does not notify, null while the routing is unknown. Each group follows its members' outbox records: a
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
  /** null while the routing is unknown (a notifying rule); 0 when the rule does not notify. */
  readonly pagesPerMonth: number | null;
}

/** The routing groups of the instances. */
export interface Routing {
  readonly groups: readonly Group[];
  /** Per series, then the placeholder's last: the group indexes. */
  readonly seriesGroups: readonly (readonly number[])[];
}

export interface FiguresContext {
  readonly history: IncidentHistory;
  /** null while the routing is unknown (the context loading, failed or not asked). */
  readonly routing: Routing | null;
  /** The rule's labels, merged over each instance's series labels (the placeholder has only them). */
  readonly ruleLabels: Readonly<Record<string, string>>;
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
  return figuresOf(markers, spans, d, ctx, (routing) => pages(s, d, routing, windowEnd));
}

/**
 * The figures of the firings `markers` and `spans` (in run order) whose notifications page as
 * `pagesIn` counts them under a routing: what `figures` and a sharded run's merge share (#673
 * §3.1).
 */
export function figuresOf(
  markers: readonly { readonly series: number; readonly t: number }[],
  spans: readonly Span[],
  d: BacktestData,
  ctx: FiguresContext,
  pagesIn: (routing: Routing) => number,
): Figures {
  const windowEnd = d.startMs + d.n * d.stepMs;
  const base = { fired: markers.length, markers, spans };
  const routing = ctx.routing;
  let pagesPerMonth: number | null = 0;
  if (ctx.notify) {
    pagesPerMonth =
      routing === null
        ? null
        : Math.round((pagesIn(routing) * MONTH_MS * 10) / (d.n * d.stepMs)) / 10;
  }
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
  // The instance's entity as the context route reads it: the rule's labels over the series'
  // (the placeholder has only the rule's).
  const ruleEntity = ctx.ruleLabels['entity_id'];
  const entityOf = (series: number): string | undefined =>
    ruleEntity ?? (series < 0 ? undefined : d.series[series]?.labels['entity_id']);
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

/**
 * Every outbox record in tick order, each tick's in run order: its time, its member (any id
 * unique to the instance) and whether the member is active after it (`activity`).
 */
export interface OutboxEvents {
  readonly t: Float64Array;
  readonly member: Int32Array;
  readonly active: Uint8Array;
}

/**
 * The pages every group would have sent in the window. The outbox records of every instance are
 * put in tick order once (a counting sort by tick: every record is at a tick), then handed to the
 * groups of their instance.
 */
function pages(s: Simulation, d: BacktestData, routing: Routing, windowEnd: number): number {
  const tickOf = (t: number): number =>
    Math.min(d.n, Math.max(0, Math.round((t - d.startMs) / d.stepMs)));
  const starts = new Int32Array(d.n + 2);
  let total = 0;
  for (const run of s.runs) {
    for (const r of run.records) {
      if (!r.outbox) continue;
      total++;
      const k = tickOf(r.t) + 1;
      starts[k] = (starts[k] ?? 0) + 1;
    }
  }
  for (let k = 1; k < starts.length; k++) starts[k] = (starts[k] ?? 0) + (starts[k - 1] ?? 0);
  const member = new Int32Array(total);
  const t = new Float64Array(total);
  const active = new Uint8Array(total);
  s.runs.forEach((run, m) => {
    for (const r of run.records) {
      if (!r.outbox) continue;
      const k = tickOf(r.t);
      const at = starts[k] ?? 0;
      starts[k] = at + 1;
      member[at] = m;
      t[at] = r.t;
      active[at] = activity(r);
    }
  });
  const groupsOf = s.runs.map(
    (run) => routing.seriesGroups[run.series < 0 ? d.series.length : run.series] ?? [],
  );
  return pagesOf({ t, member, active }, (m) => groupsOf[m] ?? [], routing, windowEnd);
}

/** An outbox record's `active` when nobody saw its alert fine: it ends and nobody is told. */
const UNSEEN_END = 2;

/** 1: active after the record (firing, nodata or error); 0: ended; UNSEEN_END. */
export const activity = (r: Transition): number =>
  r.unseen !== undefined ? UNSEEN_END : ACTIVE.has(r.to) ? 1 : 0;

/** The pages of the outbox events `ev`, each member's groups `groupsOf(member)`. */
export function pagesOf(
  ev: OutboxEvents,
  groupsOf: (member: number) => readonly number[],
  routing: Routing,
  windowEnd: number,
): number {
  const lists: number[][] = routing.groups.map(() => []);
  for (let e = 0; e < ev.t.length; e++) {
    for (const g of groupsOf(ev.member[e] ?? 0)) lists[g]?.push(e);
  }
  let n = 0;
  routing.groups.forEach((g, gi) => {
    n += groupPages(g, lists[gi] ?? [], ev, windowEnd);
  });
  return n;
}

/** A group's flush state. */
interface GroupState {
  readonly active: Set<number>;
  open: boolean;
  dirty: boolean;
  flushAt: number;
}

/** A member's outbox record: the active set, opening the group or marking it dirty (§4.4). */
function applyRecord(st: GroupState, g: Group, m: number, t: number, act: number): void {
  const now = act === 1;
  const was = st.active.size;
  if (st.active.has(m) === now) return;
  if (now) st.active.add(m);
  else st.active.delete(m);
  if (st.open) {
    st.dirty ||= act !== UNSEEN_END;
  } else if (was === 0) {
    st.open = true;
    st.flushAt = t + g.waitMs;
    st.dirty = true;
  }
}

/** One group's pages from its members' outbox records (indexes in tick order, §4.4). */
function groupPages(
  g: Group,
  events: readonly number[],
  ev: OutboxEvents,
  windowEnd: number,
): number {
  const st: GroupState = { active: new Set(), open: false, dirty: false, flushAt: 0 };
  let lastPage = -Infinity;
  let n = 0;
  let e = 0;
  const at = (k: number): number | undefined => {
    const x = events[k];
    return x === undefined ? undefined : ev.t[x];
  };
  const apply = (k: number): void => {
    const x = events[k];
    if (x !== undefined) {
      applyRecord(st, g, ev.member[x] ?? 0, ev.t[x] ?? 0, ev.active[x] ?? 0);
    }
  };
  for (;;) {
    if (!st.open) {
      if (e >= events.length) return n;
      apply(e++);
      continue;
    }
    for (let t = at(e); t !== undefined && t <= st.flushAt; t = at(++e)) apply(e);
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
    const next = at(e) ?? Infinity;
    const k = Math.min(
      Math.ceil((next - st.flushAt) / iv),
      Math.ceil((lastPage + g.repeatMs - st.flushAt) / iv),
    );
    if (k > 0) st.flushAt += Math.min(k, Math.ceil((windowEnd - st.flushAt) / iv)) * iv;
  }
}
