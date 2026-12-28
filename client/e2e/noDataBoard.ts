/**
 * A board with a panel of every kind whose answers the test makes (#888 A3a): with data, or whole and
 * empty. Every query route is answered here, on the request's own grid, so the fake needs no
 * transcript per kind.
 */
import type { Page, Route } from '@playwright/test';
import type { PanelInput } from './boardApi.ts';

export type Mode = 'data' | 'empty';

const HIST = 'sum by (le) (rate(nd_seconds_bucket[5m]))';
const panel = (
  i: number,
  title: string,
  vis: NonNullable<PanelInput['vis']>,
  text = `nd_${title.toLowerCase().replaceAll(' ', '_')}`,
  lang: 'promql' | 'logql' = 'promql',
): PanelInput => ({
  id: `p-${String(i)}`,
  title,
  text,
  lang,
  grid: [(i % 5) * 2, Math.floor(i / 5) * 5, 2, 5],
  vis,
});

/** Five a row, 2 × 5. */
export const KINDS: readonly PanelInput[] = [
  panel(0, 'Line', { kind: 'line' }),
  panel(1, 'Bars', { kind: 'bars' }),
  panel(2, 'Heatmap', { kind: 'heatmap' }, HIST),
  panel(3, 'Stat', { kind: 'stat' }),
  panel(4, 'Gauge', { kind: 'gauge' }),
  panel(5, 'Bar chart', { kind: 'barchart' }),
  panel(6, 'Pie', { kind: 'pie' }),
  panel(7, 'Bar gauge', { kind: 'bargauge' }),
  panel(8, 'Histogram', { kind: 'histogram' }),
  panel(9, 'Timeline', { kind: 'stateTimeline' }),
  panel(10, 'Table', { kind: 'table' }),
  panel(11, 'Map', { kind: 'geomap' }),
  panel(12, 'Volume', { kind: 'bars' }, '{app="nd"}', 'logql'),
  panel(13, 'Own text', { kind: 'stat', fields: { defaults: { noValue: '0' }, overrides: [] } }),
  panel(14, 'Logs', { kind: 'logs' }, '{app="nd"}', 'logql'),
];

const COMPLETE = { truncated: false, warnings: [], infos: [] };
const hex = (n: number): string => n.toString(16).padStart(16, '0');

interface Body {
  query: string;
  from: number;
  to: number;
  step_ms?: number;
  limit?: number;
}

function labelsOf(query: string): Record<string, string>[] {
  if (query === HIST) return ['0.1', '0.5', '+Inf'].map((le) => ({ le }));
  if (query === 'nd_stat' || query === 'nd_own_text') return [{ job: 'api' }];
  return ['api', 'web', 'worker'].map((job, i) => ({
    job,
    lat: String(20 + 15 * i),
    lon: String(10 - 40 * i),
  }));
}

function rangeBody(b: Body, mode: Mode): unknown {
  const step = b.step_ms ?? 15_000;
  const start = Math.ceil(b.from / step) * step;
  const end = Math.floor(b.to / step) * step;
  const timestamps: number[] = [];
  for (let t = start; t <= end; t += step) timestamps.push(t);
  return {
    planned: {
      query: b.query,
      expanded: b.query,
      bytes: b.query.length,
      value_type: 'vector',
      rate_candidate: false,
      rate_applied: false,
      histogram: b.query === HIST,
      step_ms: step,
    },
    start,
    end,
    step,
    frames:
      mode === 'empty'
        ? []
        : labelsOf(b.query).map((labels, i) => ({
            key: hex(i + 1),
            labels,
            timestamps,
            values: timestamps.map((t) => 3 + 2 * i + Math.sin(t / 240_000 + i)),
          })),
    completeness: COMPLETE,
  };
}

const plannedLog = (b: Body, step: number) => ({
  query: b.query,
  expanded: b.query,
  bytes: b.query.length,
  step_ms: step,
});

function volumeBody(b: Body, mode: Mode): unknown {
  const r = rangeBody({ ...b, step_ms: 60_000 }, mode) as { frames: { labels: unknown }[] };
  return {
    ...r,
    planned: plannedLog(b, 60_000),
    frames: r.frames.slice(0, 1).map((f) => ({ ...f, labels: { level: 'info' } })),
  };
}

function logsBody(b: Body, mode: Mode): unknown {
  const entries = Array.from({ length: Math.min(b.limit ?? 40, 40) }, (_, i) => ({
    ts_ns: String(BigInt(Math.floor(b.to) - 1_000 * (i + 1)) * 1_000_000n),
    line: `request ${String(i)} served`,
    level: 'info',
  }));
  return {
    planned: plannedLog(b, 15_000),
    kind: 'streams',
    start: b.from,
    end: b.to,
    step: 15_000,
    direction: 'backward',
    streams:
      mode === 'empty' ? [] : [{ key: hex(9), labels: { app: 'nd', level: 'info' }, entries }],
    completeness: COMPLETE,
  };
}

export interface Answers {
  /** What the next answers are. */
  mode: Mode;
  /** Before each answer. */
  delayMs: number;
  /** Requests answered so far. */
  answered: number;
}

export async function answerAll(page: Page, mode: Mode): Promise<Answers> {
  const s: Answers = { mode, delayMs: 0, answered: 0 };
  const serve =
    (of: (b: Body, mode: Mode) => unknown) =>
    async (route: Route): Promise<void> => {
      const b = route.request().postDataJSON() as Body;
      const at = s.mode;
      if (s.delayMs > 0) await new Promise((r) => setTimeout(r, s.delayMs));
      s.answered += 1;
      // The panel may have let go of it meanwhile.
      await route
        .fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify(of(b, at)),
        })
        .catch(() => undefined);
    };
  await page.route('**/api/dash/v1/query/promql/range*', serve(rangeBody));
  await page.route('**/api/dash/v1/query/logql/volume*', serve(volumeBody));
  await page.route('**/api/dash/v1/query/logql/range*', serve(logsBody));
  return s;
}
