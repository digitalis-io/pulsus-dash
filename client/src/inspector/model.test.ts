// unit:inspector-model, unit:inspector-pivots, unit:pivot-context (T25 §10, plan #192 §5).
import { describe, expect, it } from 'vitest';
import { exploreHrefFor } from '../boards/exploreLink';
import { formatValue } from '../i18n/format';
import { DEFAULT_CONTEXT } from '../state/contextSearch';
import { K1, K2, P_LABELS, P_ORIGIN, P_TARGET, P_T, pEnv, pRequest } from '../test/inspectorKit';
import { selectionOf } from '../charts/inspectTarget';
import { fkey } from '../test/categoryFixtures';
import { frameOf } from '../test/geoKit';
import { G, M12, N, O2, TH } from '../vis/geo/fixtures/series';
import type { GeoFrame } from '../vis/geo/frame';
import { geoTarget, resolveGeoMembers, type GeoInspectorTarget } from '../vis/geo/targets';
import { inspectorModel } from './model';
import { pivotInstant, pivotWindow } from './pivots';
import type { InspectorTarget, Pivot } from './types';

const S = { kind: 'time', base: 's' } as const;

const pivot = (pivots: readonly Pivot[], id: Pivot['id']): Pivot | undefined =>
  pivots.find((p) => p.id === id);

/** The logs pivot's `q`, or null when it has no href. */
function logsQ(pivots: readonly Pivot[]): string | null {
  const href = pivot(pivots, 'logs')?.href ?? null;
  return href === null ? null : new URL(href, 'http://x').searchParams.get('q');
}

const fact = (m: ReturnType<typeof inspectorModel>, label: string): string | undefined =>
  m.facts.find((f) => f.label === label)?.value;

const factLines = (m: ReturnType<typeof inspectorModel>): string[] =>
  m.facts.map((f) => `${f.label} ${f.value}`);

const point = (labels: Readonly<Record<string, string>>): InspectorTarget => ({
  ...P_TARGET,
  labels,
});

const bucket = (index: number, lower: number | null, upper: number): InspectorTarget => ({
  type: 'bucket',
  index,
  tMs: P_T,
  toMs: P_T + 30_000,
  lower,
  upper,
  count: 7,
  countUnit: { kind: 'none' },
});

describe('unit:inspector-model', () => {
  it('a heatmap cell of several steps says that it is the highest of them (#857)', () => {
    const p = pRequest();
    const target = { type: 'bucket', index: 0, tMs: 0, toMs: 60_000, lower: null, upper: 1, count: 7, countUnit: { kind: 'none' } } as const; // prettier-ignore
    expect(fact(inspectorModel({ ...p, target: { ...target, steps: 4 } }, pEnv()), 'Shown as')).toBe('highest of 4 steps'); // prettier-ignore
    expect(fact(inspectorModel({ ...p, target }, pEnv()), 'Shown as')).toBeUndefined();
  });

  it('a bar over time: the step it covers, not an instant (#849)', () => {
    const p = pRequest();
    if (p.target.type !== 'point') throw new Error('not a point');
    const span = { fromMs: p.target.tMs - 60_000, toMs: p.target.tMs };
    const m = inspectorModel({ ...p, target: { ...p.target, vis: 'bars', span } }, pEnv());
    expect(m.subheading).toBe('13:40:20 – 13:41:20');
    expect(factLines(m).some((l) => l.startsWith('Time '))).toBe(false);
    expect(fact(m, 'From – to')).toBe('2026-11-19 13:40:20.000 UTC – 2026-11-19 13:41:20.000 UTC');
    // What is said is what the heading shows, not the step's end alone (#854).
    expect(m.announce).toMatch(/ at 13:40:20 – 13:41:20$/);
    const back = Date.UTC(2026, 9, 25, 1);
    const hour = { fromMs: back - 3_600_000, toMs: back };
    const env = { ...pEnv(), timeZone: 'Europe/London' };
    const b = inspectorModel({ ...p, target: { ...p.target, vis: 'bars', span: hour } }, env);
    expect(b.subheading).toBe('01:00:00 BST – 01:00:00 GMT');
  });

  it('fixture P: the fixed sections', () => {
    const m = inspectorModel(pRequest(), pEnv());
    expect(m.heading).toBe('p99 latency');
    expect(m.subheading).toBe('13:41:20.000');
    expect(m.primary).toBe(formatValue(2.84, S));
    expect(m.primaryKind).toBe('value');
    expect(factLines(m)).toContain('Raw 2.84');
    expect(fact(m, 'Time')).toBe('2026-11-19 13:41:20.000 UTC');
    expect(m.labels).toEqual([
      ['job', 'shop/checkout'],
      ['quantile', '0.99'],
    ]);
    expect(pivot(m.pivots, 'explore')?.href).not.toBeNull();
    expect(pivot(m.pivots, 'logs')?.href).not.toBeNull();
    const reasons = {
      traces: 'Traces are not available yet',
      profiles: 'Profiles are not available yet',
      entity: 'The entity catalogue is not available yet',
    } as const;
    for (const [id, reason] of Object.entries(reasons)) {
      const p = pivot(m.pivots, id as Pivot['id']);
      expect(p?.href, id).toBeNull();
      expect(p?.reason, id).toBe(reason);
    }
    expect(m.actions.map((a) => [a.label, a.reason])).toEqual([
      ['Pin', 'Available with investigations (M-UI4)'],
      ['Create alert', 'Available with alerting (M-UI4)'],
      ['Ask AI ✦', 'Available with the AI assistant (M-UI4)'],
    ]);
    expect(m.announce).toBe(`Inspector: p99 latency, ${formatValue(2.84, S)} at 13:41:20`);
    expect(m.query).toEqual({ lang: 'PromQL', text: 'histogram_quantile(0.99, x)' });
    expect(m.copyValue).toBe('2.84');
  });

  it('edge: NaN, no labels, no query, buckets and a log time', () => {
    const value: InspectorTarget = {
      type: 'value',
      key: null,
      labels: {},
      name: 'T',
      value: NaN,
      tMs: null,
      state: null,
    };
    const v = inspectorModel(
      pRequest({ origin: { ...P_ORIGIN, query: null }, target: value }),
      pEnv(),
    );
    expect(v.primary).toBe('no value');
    expect(v.labels).toEqual([]);
    expect(v.query).toBeNull();
    expect(v.subheading).toBe('');
    const b0 = inspectorModel(pRequest({ target: bucket(0, null, 0.1) }), pEnv());
    expect(factLines(b0)).toContain(`Range ≤ ${formatValue(0.1, S)}`);
    const b3 = inspectorModel(pRequest({ target: bucket(3, 1, Infinity) }), pEnv());
    expect(factLines(b3)).toContain(`Range > ${formatValue(1, S)}`);
    const b1 = inspectorModel(pRequest({ target: bucket(1, 0.1, 1) }), pEnv());
    expect(factLines(b1)).toContain(`Range ${formatValue(0.1, S)} – ${formatValue(1, S)}`);
    expect(factLines(b1)).toContain('Raw count 7');
    const log: InspectorTarget = {
      type: 'logLine',
      streamKey: K1,
      labels: { app: 'x' },
      tsNs: 1763559680123456789n,
      level: 'error',
      line: 'boom',
      metadata: { trace_id: 'abc' },
      parsed: null,
    };
    const l = inspectorModel(pRequest({ target: log }), pEnv());
    expect(factLines(l)).toContain('Time 1763559680123456789 ns');
    expect(l.primary).toBe('boom');
    expect(l.primaryKind).toBe('line');
    expect(l.copyValue).toBe('boom');
    // A program's colours for a terminal are not what its line says.
    const red = inspectorModel(
      pRequest({ target: { ...log, line: '\u001b[31mboom\u001b[0m' } }),
      pEnv(),
    );
    expect([red.primary, red.copyValue]).toEqual(['boom', 'boom']);
    expect(l.extraLabels).toEqual([{ title: 'Metadata', labels: [['trace_id', 'abc']] }]);
  });

  it('a value target with a crossed threshold carries its state', () => {
    const value: InspectorTarget = {
      type: 'value',
      key: K1,
      labels: {},
      name: 'T',
      value: 3,
      tMs: P_T,
      state: 'failing',
    };
    const m = inspectorModel(pRequest({ target: value }), pEnv());
    expect(m.primaryState).toBe('failing');
    expect(factLines(m)).toContain('State Failing');
  });
});

describe('unit:inspector-pivots', () => {
  it('P: the logs pivot at ±1 min', () => {
    const m = inspectorModel(pRequest(), pEnv());
    const href = pivot(m.pivots, 'logs')?.href ?? '';
    const u = new URL(href, 'http://x');
    expect(u.pathname).toBe('/t/acme/query/logql');
    expect(u.searchParams.get('from')).toBe('2026-11-19T13:40:20.000Z');
    expect(u.searchParams.get('to')).toBe('2026-11-19T13:42:20.000Z');
    expect(u.searchParams.get('refresh')).toBe('off');
    expect(u.searchParams.get('q')).toBe('{service_name="checkout"}');
    expect(pivot(m.pivots, 'explore')?.href).toBe(
      exploreHrefFor('acme', 'promql', 'line', pEnv().ctx.search, 'histogram_quantile(0.99, x)'),
    );
    expect(m.pivots.map((p) => p.id)).toEqual([
      'explore',
      'logs',
      'traces',
      'profiles',
      'entity',
      'labelFilter',
      'labelFilter',
    ]);
  });

  it('the Label filter chips: Explore with f=<k>=<v> added (T25 §4.3, #193)', () => {
    const search = pEnv().ctx.search;
    const text = 'histogram_quantile(0.99, x)';
    const m = inspectorModel(pRequest(), pEnv([{ key: 'env', value: 'prod' }]));
    const chips = m.pivots.filter((p) => p.id === 'labelFilter');
    expect(chips.map((p) => [p.label, p.filter, p.reason])).toEqual([
      ['job=shop/checkout', { key: 'job', value: 'shop/checkout' }, null],
      ['quantile=0.99', { key: 'quantile', value: '0.99' }, null],
    ]);
    expect(chips[0]?.href).toBe(
      exploreHrefFor('acme', 'promql', 'line', search, text, [
        { key: 'env', value: 'prod' },
        { key: 'job', value: 'shop/checkout' },
      ]),
    );
    const u = new URL(chips[1]?.href ?? '', 'http://x');
    expect(u.pathname).toBe('/t/acme/query/promql');
    expect(u.searchParams.getAll('f')).toEqual(['env=prod', 'quantile=0.99']);
    expect(u.searchParams.get('q')).toBe(text);
    expect(chips[0]?.context).toEqual(['Carried: time, filters · Not carried yet: baseline']);
  });

  it('a Label filter chip replaces a filter with its key; one already applied keeps it', () => {
    const f = [
      { key: 'job', value: 'shop/web' },
      { key: 'quantile', value: '0.99' },
    ];
    const m = inspectorModel(pRequest(), pEnv(f));
    const chips = m.pivots.filter((p) => p.id === 'labelFilter');
    expect(chips.map((p) => p.label)).toEqual(['job=shop/checkout', 'quantile=0.99']);
    const u = new URL(chips[0]?.href ?? '', 'http://x');
    expect(u.searchParams.getAll('f')).toEqual(['job=shop/checkout', 'quantile=0.99']);
    // A bar click writes its pair as a board filter first (T22-007): the chip stays, unchanged f=.
    const v = new URL(chips[1]?.href ?? '', 'http://x');
    expect(v.searchParams.getAll('f')).toEqual(['job=shop/web', 'quantile=0.99']);
  });

  it('the Label filter chip is disabled without a query or a label', () => {
    const noQuery = inspectorModel(pRequest({ origin: { ...P_ORIGIN, query: null } }), pEnv());
    const a = noQuery.pivots.filter((p) => p.id === 'labelFilter');
    expect(a.map((p) => [p.label, p.href, p.reason])).toEqual([
      ['Label filter', null, 'Run the panel to open it in Query'],
    ]);
    const none = inspectorModel(
      pRequest({ target: point({ __name__: 'up', bad: 'x'.repeat(201) }) }),
      pEnv(),
    );
    const b = none.pivots.filter((p) => p.id === 'labelFilter');
    expect(b.map((p) => [p.label, p.href, p.reason])).toEqual([
      ['Label filter', null, 'No label to filter by'],
    ]);
  });

  it("on Explore the Label filter chip adds to Explore's own filters", () => {
    const m = inspectorModel(
      pRequest({ origin: { ...P_ORIGIN, surface: 'explore', panelId: null } }),
      pEnv([{ key: 'env', value: 'prod' }]),
    );
    const chip = m.pivots.find((p) => p.id === 'labelFilter');
    const u = new URL(chip?.href ?? '', 'http://x');
    expect(u.pathname).toBe('/t/acme/query/promql');
    expect(u.searchParams.getAll('f')).toEqual(['env=prod', 'job=shop/checkout']);
  });

  it('the logs selector per identity', () => {
    const q = (t: InspectorTarget) => logsQ(inspectorModel(pRequest({ target: t }), pEnv()).pivots);
    expect(q(point({ service_name: 'pay"ments' }))).toBe('{service_name="pay\\"ments"}');
    expect(q(point({ job: 'checkout' }))).toBe('{service_name="checkout"}');
    const none = inspectorModel(pRequest({ target: point({ job: 'shop/' }) }), pEnv());
    expect(pivot(none.pivots, 'logs')?.href).toBeNull();
    expect(pivot(none.pivots, 'logs')?.reason).toBe(
      'No log stream label on this series (needs service_name or job)',
    );
    const log: InspectorTarget = {
      type: 'logLine',
      streamKey: K1,
      labels: { service_name: 'a', env: 'x' },
      tsNs: BigInt(P_T) * 1_000_000n,
      level: 'info',
      line: 'l',
      metadata: null,
      parsed: null,
    };
    expect(q(log)).toBe('{env="x",service_name="a"}');
  });

  it('a filter alone makes the selector', () => {
    const f = [{ key: 'env', value: 'prod' }];
    const a = inspectorModel(pRequest({ target: point({ job: 'shop/' }) }), pEnv(f));
    expect(logsQ(a.pivots)).toBe('{env="prod"}');
    const b = inspectorModel(pRequest({ target: bucket(2, 1, 2) }), pEnv(f));
    expect(logsQ(b.pivots)).toBe('{env="prod"}');
  });

  it('Explore has no Explore chip', () => {
    const m = inspectorModel(
      pRequest({ origin: { ...P_ORIGIN, surface: 'explore', panelId: null } }),
      pEnv(),
    );
    expect(pivot(m.pivots, 'explore')).toBeUndefined();
    expect(m.pivots[0]?.id).toBe('logs');
  });

  it('a board panel without a run has a disabled Explore chip', () => {
    const m = inspectorModel(pRequest({ origin: { ...P_ORIGIN, query: null } }), pEnv());
    expect(pivot(m.pivots, 'explore')?.href).toBeNull();
    expect(pivot(m.pivots, 'explore')?.reason).toBe('Run the panel to open it in Query');
  });
});

describe('unit:pivot-context', () => {
  const C1 = [
    { key: 'env', value: 'prod' },
    { key: 'instance', value: '10.0.0.1:9090' },
    { key: 'job', value: 'shop/web' },
  ];
  const C1b = [
    { key: 'env', value: 'prod' },
    { key: 'instance', value: '10.0.0.1:9090' },
    { key: 'job', value: 'shop/checkout' },
  ];

  it('no filters: both lines carry time and filters', () => {
    const m = inspectorModel(pRequest(), pEnv());
    const line = 'Carried: time, filters · Not carried yet: baseline';
    expect(pivot(m.pivots, 'explore')?.context).toEqual([line]);
    expect(pivot(m.pivots, 'logs')?.context).toEqual([line]);
    expect(pivot(m.pivots, 'traces')?.context).toEqual([]);
  });

  it('C1: a conflicting filter keeps both matchers and says so', () => {
    const m = inspectorModel(pRequest(), pEnv(C1));
    const logs = pivot(m.pivots, 'logs');
    expect(logsQ(m.pivots)).toBe('{env="prod",service_name="checkout",service_name="web"}');
    expect(logs?.notCarried).toEqual(['instance']);
    expect(logs?.context).toEqual([
      'Carried: time · Not carried yet: baseline',
      'Not carried to logs: instance',
      'Context filter job=shop/web conflicts with this target: no logs can match',
    ]);
  });

  it("C1': no conflict; Explore carries the filters in URL order (#193)", () => {
    const m = inspectorModel(pRequest(), pEnv(C1b));
    expect(logsQ(m.pivots)).toBe('{env="prod",service_name="checkout"}');
    const logs = pivot(m.pivots, 'logs');
    expect(logs?.context.some((l) => l.includes('conflicts'))).toBe(false);
    expect(logs?.context.some((l) => l.includes('Not carried yet: baseline'))).toBe(true);
    const explore = pivot(m.pivots, 'explore');
    const u = new URL(explore?.href ?? '', 'http://x');
    expect(u.searchParams.getAll('f')).toEqual([
      'env=prod',
      'instance=10.0.0.1:9090',
      'job=shop/checkout',
    ]);
    expect(explore?.context).toEqual(['Carried: time, filters · Not carried yet: baseline']);
    expect(explore?.notCarried).toEqual([]);
  });

  it('C1: the Explore href carries every filter and no "Filters not applied" line', () => {
    const m = inspectorModel(pRequest(), pEnv(C1));
    const explore = pivot(m.pivots, 'explore');
    const u = new URL(explore?.href ?? '', 'http://x');
    expect(u.searchParams.getAll('f')).toEqual([
      'env=prod',
      'instance=10.0.0.1:9090',
      'job=shop/web',
    ]);
    expect(explore?.context.some((l) => l.includes('Filters not applied'))).toBe(false);
  });

  it('C2: every Context member but the time a pivot sets is carried', () => {
    const search = { from: 'now-6h', to: 'now-5m', refresh: '1m' } as const;
    const m = inspectorModel(pRequest(), pEnv([], { ctx: { search, filters: [] } }));
    const explore = new URL(pivot(m.pivots, 'explore')?.href ?? '', 'http://x').searchParams;
    const logs = new URL(pivot(m.pivots, 'logs')?.href ?? '', 'http://x').searchParams;
    expect([explore.get('from'), explore.get('to'), explore.get('refresh')]).toEqual([
      'now-6h',
      'now-5m',
      '1m',
    ]);
    expect(logs.get('refresh')).toBe('off');
    const others = Object.keys(DEFAULT_CONTEXT).filter(
      (k) => k !== 'from' && k !== 'to' && k !== 'refresh',
    );
    for (const k of others) {
      const v = (search as Readonly<Record<string, string>>)[k];
      expect(explore.get(k), k).toBe(v);
      expect(logs.get(k), k).toBe(v);
    }
    expect(P_LABELS.job).toBe('shop/checkout');
  });
});

describe('unit:inspector-model (mark)', () => {
  const K = fkey(3);
  const W = { fromMs: Date.UTC(2026, 10, 19, 12), toMs: Date.UTC(2026, 10, 19, 13) };
  const RATE = { kind: 'suffix', suffix: '/s' } as const;
  const target: Extract<InspectorTarget, { type: 'mark' }> = {
    type: 'mark',
    target: {
      panelId: 'p1',
      kind: 'barchart',
      title: 'Requests by version',
      mark: {
        key: K,
        labels: { version: '2.31' },
        name: '2.31',
        value: 120,
        state: 'failing',
        baseline: 60,
        anomaly: null,
      },
      members: null,
      unit: RATE,
      window: W,
      query: { lang: 'promql', text: 'sum by (version) (rate(x[5m]))' },
    },
  };
  const origin = { ...P_ORIGIN, title: 'Requests by version', window: W, unit: RATE };

  it('a bar: value, baseline, state, key and the reduced window; no instant', () => {
    const m = inspectorModel(pRequest({ origin, target }), pEnv());
    expect(m.subheading).toBe('');
    expect(m.primary).toBe(formatValue(120, RATE));
    expect(m.primaryState).toBe('failing');
    expect(factLines(m)).toEqual([
      'Raw 120',
      `Baseline ${formatValue(60, RATE)}`,
      'State Failing',
      `Series key ${K}`,
      'Reduced over 12:00:00.000 – 13:00:00.000',
    ]);
    expect(m.labels).toEqual([['version', '2.31']]);
    expect(m.members).toBeNull();
    expect(m.announce).toBe(`Inspector: Requests by version, ${formatValue(120, RATE)}`);
    expect(m.copyValue).toBe('120');
    expect(selectionOf(target)).toEqual({ keys: [K], fromMs: null, toMs: null });
    expect(pivot(m.pivots, 'explore')?.href).toContain('vis=barchart');
    expect(pivotInstant(target)).toBeNull();
    expect(pivotWindow(target, W)).toEqual(W);
  });

  it('no baseline fact without a finite baseline; no data for a non-finite value', () => {
    const bare: InspectorTarget = {
      type: 'mark',
      target: {
        ...target.target,
        mark: { ...target.target.mark, value: NaN, baseline: null, state: null },
      },
    };
    const m = inspectorModel(pRequest({ origin, target: bare }), pEnv());
    expect(m.primary).toBe('no data');
    expect(m.primaryState).toBeNull();
    expect(m.facts.map((f) => f.label)).toEqual(['Raw', 'Series key', 'Reduced over']);
  });
});

// T22-034 (#431): a gauge or bullet tile inspects as a mark with its target and scale.
describe('unit:inspector-model (gauge and bullet)', () => {
  const K = fkey(4);
  const W = { fromMs: Date.UTC(2026, 10, 19, 12), toMs: Date.UTC(2026, 10, 19, 13) };
  const PCT = { kind: 'percent' } as const;
  const mark = {
    key: K,
    labels: { host: 'a' },
    name: 'a',
    value: 70,
    state: 'watch' as const,
    baseline: null,
    anomaly: null,
  };
  const origin = { ...P_ORIGIN, title: 'Disk', window: W, unit: PCT };

  it('a bullet: value, target, scale and state; Explore opens on Auto', () => {
    const target: InspectorTarget = {
      type: 'mark',
      target: {
        panelId: 'p1',
        kind: 'bullet',
        title: 'Disk',
        mark,
        members: null,
        unit: PCT,
        window: W,
        query: { lang: 'promql', text: 'disk' },
        target: 80,
        scale: { min: 0, max: 100 },
      },
    };
    const m = inspectorModel(pRequest({ origin, target }), pEnv());
    expect(m.primary).toBe(formatValue(70, PCT));
    expect(m.primaryState).toBe('watch');
    expect(factLines(m)).toEqual([
      'Raw 70',
      `Target ${formatValue(80, PCT)}`,
      `Scale ${formatValue(0, PCT)} – ${formatValue(100, PCT)}`,
      'State Watch',
      `Series key ${K}`,
      'Reduced over 12:00:00.000 – 13:00:00.000',
    ]);
    expect(pivot(m.pivots, 'explore')?.href).not.toContain('vis=');
  });

  it('a gauge: no target fact without a target', () => {
    const target: InspectorTarget = {
      type: 'mark',
      target: {
        panelId: 'p1',
        kind: 'gauge',
        title: 'Disk',
        mark,
        members: null,
        unit: PCT,
        window: W,
        query: null,
        target: null,
        scale: { min: 0, max: 100 },
      },
    };
    const m = inspectorModel(pRequest({ origin, target }), pEnv());
    expect(m.facts.map((f) => f.label)).toEqual([
      'Raw',
      'Scale',
      'State',
      'Series key',
      'Reduced over',
    ]);
  });
});

describe('unit:geo-inspect (T24 §4.13, T25 §4.9; plan #234 Part 3 §4.5)', () => {
  const ORIGIN = { ...P_ORIGIN, title: 'Latency map', unit: { kind: 'time', base: 'ms' } as const };
  const g = frameOf(G(), { th: TH });
  const geo = (t: GeoInspectorTarget): InspectorTarget => ({ type: 'geo', target: t });
  const req = (t: GeoInspectorTarget) =>
    pRequest({ origin: ORIGIN, target: geo(t), selection: selectionOf(geo(t)) });
  const marker = (key: string, f: GeoFrame = g) =>
    geoTarget(f, f.seq, { kind: 'marker', id: key, keys: [key] });

  it('cluster:k03: Cluster of 5 near Mons, worst degraded, the five rows, values 75 ms – 210 ms', () => {
    const t = geoTarget(g, g.seq, {
      kind: 'cluster',
      id: 'cluster:k03',
      keys: ['k01', 'k02', 'k03', 'k04', 'k08'],
    });
    const m = inspectorModel(req(t), pEnv());
    expect(m.heading).toBe('Cluster of 5');
    expect(m.subheading).toBe('near Mons');
    expect(fact(m, 'Worst state')).toBe('Degraded');
    expect(fact(m, 'Values')).toBe('75 ms – 210 ms');
    expect(m.members?.texts.count).toBe(5);
    expect(m.members?.texts.shown).toEqual(t.rows.map((r) => r.name));
    expect(m.members?.texts.labels).toEqual(t.rows.map((r) => r.labels));
    expect(m.members?.runs).toBeNull();
    expect(m.members?.resolve).toBeNull();
    expect(m.pivots).toEqual([]);
    expect(m.announce).toBe('Inspector: Cluster of 5, near Mons, worst degraded');
  });

  it('a marker: k01 with its place, value, facts and the mark pivots (f=env=prod)', () => {
    const m = inspectorModel(req(marker('k01')), pEnv([{ key: 'env', value: 'prod' }]));
    expect(m.heading).toBe('{cloud_region="eu-west-1"}');
    expect(m.subheading).toBe('Dublin');
    expect(m.primary).toBe('120 ms');
    expect(m.primaryState).toBeNull();
    expect(fact(m, 'Value status')).toBe('OK');
    expect(fact(m, 'Location')).toBe('53.3400, -6.2500');
    expect(fact(m, 'Source')).toBe('cloud_region eu-west-1 (aws)');
    expect(fact(m, 'Group')).toBe('{cloud_region="eu-west-1"}');
    expect(fact(m, 'Draw')).toBe('On the map');
    expect(m.members).toBeNull();
    expect(pivot(m.pivots, 'explore')?.href).not.toBeNull();
    expect(pivot(m.pivots, 'explore')?.context).toEqual([
      'Carried: time, filters · Not carried yet: baseline',
    ]);
    // T25-010: the selector is the identity AND the filters, so f=env=prod alone enables Logs.
    expect(logsQ(m.pivots)).toBe('{env="prod"}');
    // With no filter, k01 has no log stream label: Logs is off.
    const bare = inspectorModel(req(marker('k01')), pEnv());
    expect(pivot(bare.pivots, 'logs')?.href).toBeNull();
    expect(pivot(bare.pivots, 'logs')?.reason).toBe(
      'No log stream label on this series (needs service_name or job)',
    );
    expect(m.announce).toBe('Inspector: {cloud_region="eu-west-1"}, 120 ms, ok');
    expect(m.copyValue).toBe('120');
    expect(pivotWindow(geo(marker('k01')), ORIGIN.window)).toEqual(ORIGIN.window);
  });

  it('the table k10: No value, invalid: coords lat, Not placed; k03 in other; k07 failing', () => {
    const k10 = inspectorModel(req(marker('k10')), pEnv());
    const values = k10.facts.map((f) => f.value);
    expect(values).toEqual(
      expect.arrayContaining(['No value', 'invalid: coords lat', 'Not placed']),
    );
    expect(k10.subheading).toBe('invalid');
    expect(fact(k10, 'Group')).toBe('{lat="91", lon="0"} (in other (11))');
    const k07 = inspectorModel(req(marker('k07')), pEnv());
    expect(k07.primary).toBe('300 ms');
    expect(k07.primaryState).toBe('failing');
    expect(k07.announce).toBe('Inspector: {lat="40.7128", lon="-74.0060"}, 300 ms, failing');
    expect(fact(k07, 'Source')).toBe('lat 40.7128, -74.006');
  });

  it('the aggregate and a group of O2; M12 resolves past 8', () => {
    const o2 = frameOf(O2(), { opts: { groupBy: 'env' } });
    const agg = geoTarget(o2, o2.seq, { kind: 'aggregate' });
    const a = inspectorModel(req(agg), pEnv());
    expect(a.heading).toBe('other (3)');
    expect(a.subheading).toBe('3 groups, 4 series');
    expect(a.facts).toEqual([]);
    expect(a.members?.texts.shown).toEqual(['"other (2)"', 'e8', 'e9']);
    expect(a.members?.texts.labels).toEqual([{ env: 'other (2)' }, { env: 'e8' }, { env: 'e9' }]);
    expect(a.pivots).toEqual([]);
    expect(a.announce).toBe('Inspector: other (3), 3 groups, 4 series');
    const grp = geoTarget(o2, o2.seq, { kind: 'group', from: agg, entry: 1 });
    const gm = inspectorModel(req(grp), pEnv());
    expect(gm.heading).toBe('e8');
    expect(gm.subheading).toBe('2 series');
    expect(fact(gm, 'Values')).toBe('9 ms – 11 ms');
    expect(gm.members?.texts.count).toBe(2);
    expect(gm.announce).toBe('Inspector: e8, 2 series');
    const m12 = frameOf(M12());
    const c = geoTarget(m12, m12.seq, {
      kind: 'cluster',
      id: 'cluster:m12',
      keys: m12.rows.map((r) => r.key),
    });
    const cm = inspectorModel(req(c), pEnv());
    expect(cm.members?.texts.shown).toHaveLength(8);
    expect(cm.members?.texts.labels).toHaveLength(8);
    expect(cm.members?.texts.count).toBe(12);
    expect(cm.members?.resolve).toEqual({ panelId: 'p1', runId: 'geo:cluster:m12' });
    expect(cm.announce).toBe('Inspector: Cluster of 12, near 10.0000, 10.0000');
    expect(resolveGeoMembers(c, 'geo:cluster:m12')?.texts).toHaveLength(12);
    expect(resolveGeoMembers(c, 'geo:cluster:m11')).toBeNull();
  });

  it('levels: the N aggregate at depth 0, its e18 group at depth 1', () => {
    const n = frameOf(N(), { opts: { groupBy: 'env' } });
    const agg = geoTarget(n, n.seq, { kind: 'aggregate' });
    const a0 = inspectorModel(req(agg), pEnv());
    expect(a0.announce).toBe('Inspector: other (12), 12 groups, 23 series');
    const a00 = inspectorModel(req(agg), pEnv(), 0);
    expect(a00.announce).toBe(a0.announce);
    expect(a00.members?.texts).toEqual(a0.members?.texts);
    const grp = geoTarget(n, n.seq, { kind: 'group', from: agg, entry: 11 });
    const g0 = inspectorModel(req(grp), pEnv());
    const g1 = inspectorModel(req(grp), pEnv(), 1);
    expect(g0.announce).toBe('Inspector: e18, 12 series');
    expect(g1.announce).toBe('Inspector: Level 2: e18, 12 series');
    const marker = geoTarget(n, n.seq, { kind: 'marker', id: 'n27', keys: ['n27'] });
    expect(inspectorModel(req(marker), pEnv(), 2).announce).toBe(
      'Inspector: Level 3: {env="e18", lat="10", lon="10", pod="p27"}, 27 ms',
    );
    // Facts and members do not depend on the depth.
    expect(g1.facts).toEqual(g0.facts);
    expect(g1.members?.texts).toEqual(g0.members?.texts);
    expect(g1.members?.resolve).toEqual(g0.members?.resolve);
    expect(g1.heading).toBe(g0.heading);
  });
});

// #421 (T28-003, ADR-0071): a point's value in its series' field format; a missing one reads the
// field's no-value text.
describe('unit:inspector-model field formats', () => {
  const formats = {
    [P_TARGET.key]: { unit: { kind: 'bits', prefix: 'si' } as const, decimals: 2, noValue: 'n/a' },
  };
  it('per key', () => {
    const origin = { ...P_ORIGIN, unit: { kind: 'bytes' } as const, formats };
    const m = inspectorModel(pRequest({ origin, target: { ...P_TARGET, value: 1.25e9 } }), pEnv());
    expect(m.primary).toBe('1.25 Gb');
    const missing = inspectorModel(
      pRequest({ origin, target: { ...P_TARGET, value: NaN } }),
      pEnv(),
    );
    expect(missing.primary).toBe('n/a');
    const other = inspectorModel(
      pRequest({ origin, target: { ...P_TARGET, key: K2, value: 2048 } }),
      pEnv(),
    );
    expect(other.primary).toBe('2 KiB');
  });
});
