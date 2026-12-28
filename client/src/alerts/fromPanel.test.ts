import { describe, expect, it } from 'vitest';
import type { DataPanelSpec, VarValue } from '../api/types';
import type { ShownState } from '../boards/boardRunContext';
import { emptyDraft, specFromDraft } from './draft';
import {
  addAlertBlock,
  defaultConditionRef,
  draftFromPanel,
  linkedSpec,
  promoteRows,
  promoteSpecs,
  ruleVarsOf,
  shownPanel,
  suggestThreshold,
  type PanelSource,
} from './fromPanel';
import { queryHash } from './links/hash';
import type { AlertSeed } from './seed';

const P99: DataPanelSpec = {
  id: 'p-1',
  title: 'p99 latency',
  grid: { x: 0, y: 0, w: 6, h: 8 },
  queries: [
    { ref: 'A', lang: 'promql', text: 'sum(rate(errors_total{service="$service"}[5m]))' },
    { ref: 'B', lang: 'promql', text: 'sum(rate(requests_total{env=~"$env"}[5m]))' },
    { ref: 'C', lang: 'expression', text: 'A / B' },
  ],
  vis: { kind: 'line' },
};

const LOGS: DataPanelSpec = {
  id: 'p-2',
  title: 'Errors',
  grid: { x: 0, y: 0, w: 6, h: 8 },
  query: { lang: 'logql', text: '{app="checkout"} |= "error"' },
  vis: { kind: 'logs' },
};

const CPU: DataPanelSpec = {
  id: 'p-3',
  title: 'CPU',
  grid: { x: 0, y: 0, w: 6, h: 8 },
  query: { lang: 'promql', text: 'avg(cpu_percent)' },
  vis: {
    kind: 'line',
    unit: { id: 'percent' },
    thresholds: {
      direction: 'above',
      steps: [
        { value: 80, state: 'watch', label: '' },
        { value: 95, state: 'failing', label: '' },
      ],
    },
  },
};

const VARS: ReadonlyMap<string, VarValue> = new Map<string, VarValue>([
  ['service', 'checkout'],
  ['env', { all: '.*' }],
]);

const WINDOW = { fromMs: Date.UTC(2026, 10, 19, 12), toMs: Date.UTC(2026, 10, 19, 13) };

function source(panel: DataPanelSpec, stepMs: number | null): PanelSource {
  return {
    board: { uid: 'b-1', title: 'Checkout', version: 42 },
    panel,
    stepMs,
    vars: VARS,
    filters: [{ label: 'region', value: 'eu' }],
  };
}

const seed = (threshold: number | null): AlertSeed => ({ window: WINDOW, threshold });
const base = () => emptyDraft('demo', 'demo', 'payments');

const NONE: ReadonlyMap<string, ShownState> = new Map();

describe('addAlertBlock (ALR-089)', () => {
  it('unsaved, a log list, an unready variable, else none', () => {
    expect(addAlertBlock(P99, null, VARS, NONE)).toBe('unsaved');
    expect(addAlertBlock(LOGS, LOGS, VARS, NONE)).toBe('logs');
    expect(addAlertBlock(P99, P99, new Map<string, VarValue>([['env', { all: '.*' }]]), NONE)).toBe(
      'variables',
    );
    expect(addAlertBlock(P99, P99, VARS, NONE)).toBeNull();
    expect(addAlertBlock(CPU, CPU, new Map(), NONE)).toBeNull();
  });
});

describe('the condition defaults', () => {
  it('the first expression, else the first data ref', () => {
    expect(defaultConditionRef(P99)).toBe('C');
    expect(defaultConditionRef(CPU)).toBe('A');
  });

  it('suggestThreshold rounds the extreme out to two significant digits', () => {
    expect(suggestThreshold([0.2, 1.437, 0.9], 'above')).toBe(1.5);
    expect(suggestThreshold([12.3, 47], 'below')).toBe(12);
    expect(suggestThreshold([], 'above')).toBeNull();
    expect(suggestThreshold([NaN], 'above')).toBeNull();
    expect(suggestThreshold([0], 'above')).toBe(0);
    expect(suggestThreshold([-1.437], 'above')).toBe(-1.4);
  });
});

describe('ruleVarsOf (T16-034)', () => {
  it('a value, values and All as [] with its regex', () => {
    expect(ruleVarsOf(P99.queries?.map((q) => q.text) ?? [], VARS)).toEqual({
      vars: { service: ['checkout'], env: [] },
      varAll: { env: '.*' },
    });
    expect(ruleVarsOf(['up'], VARS)).toEqual({});
    expect(
      ruleVarsOf(['up{a="$a"}'], new Map<string, VarValue>([['a', { values: ['x', 'y'] }]])),
    ).toEqual({ vars: { a: ['x', 'y'] } });
  });
});

describe('draftFromPanel and linkedSpec (ALR-089, T16-031)', () => {
  it('every ref at the run step, the threshold on the default ref, the link at v42', () => {
    const src = source(P99, 30_000);
    const d = draftFromPanel(base(), src, seed(0.02));
    expect(d.queries.map((q) => [q.ref, q.kind, q.planStepMs])).toEqual([
      ['A', 'query', 30_000],
      ['B', 'query', 30_000],
      ['C', 'expression', 30_000],
    ]);
    expect(d.condition).toMatchObject({ type: 'threshold', ref: 'C', op: 'above', value: '0.02' });
    expect(d.keep).toEqual({
      vars: { service: ['checkout'], env: [] },
      varAll: { env: '.*' },
      filters: [{ label: 'region', value: 'eu' }],
    });
    expect(d.title).toBe('p99 latency');
    const s = linkedSpec(d, src);
    expect(s.queries.map((q) => [q.ref, q.planStepMs])).toEqual([
      ['A', 30_000],
      ['B', 30_000],
      ['C', 30_000],
    ]);
    expect(s.condition).toEqual({ type: 'threshold', ref: 'C', op: 'above', value: 0.02 });
    expect(s.links).toEqual([
      {
        board: 'b-1',
        panel: 'p-1',
        refs: ['A', 'B', 'C'],
        origin: true,
        source: {
          boardVersion: 42,
          queryHash: queryHash(
            (P99.queries ?? []).map((q) => ({ ref: q.ref, lang: q.lang, text: q.text })),
            ['C'],
          ),
        },
      },
    ]);
  });

  it('a fast run plans at 1 s; no run step leaves the interval', () => {
    expect(draftFromPanel(base(), source(P99, 250), seed(1)).queries[0]?.planStepMs).toBe(1000);
    expect(
      draftFromPanel(base(), source(P99, null), seed(1)).queries[0]?.planStepMs,
    ).toBeUndefined();
  });

  it("a series' ref takes the threshold, and the save keeps its closure only", () => {
    const src = source(P99, 30_000);
    const d = draftFromPanel(base(), src, {
      ...seed(1.2),
      series: { key: 'k', labels: { pod: 'a' }, ref: 'A' },
    });
    expect(d.condition.ref).toBe('A');
    const s = linkedSpec(d, src);
    expect(s.queries.map((q) => q.ref)).toEqual(['A']);
    expect(s.links?.[0]?.refs).toEqual(['A']);
    expect(s.vars).toEqual({ service: ['checkout'], env: [] });
    // The draft itself still holds every ref.
    expect(specFromDraft(d).queries).toHaveLength(3);
  });
});

describe('a minimum step and data intervals (ADR-0092)', () => {
  const RATIO: DataPanelSpec = {
    ...P99,
    minStep: '$res',
    queries: [
      { ref: 'A', lang: 'promql', text: 'a', dataInterval: '1m' },
      { ref: 'B', lang: 'promql', text: 'b' },
      { ref: 'C', lang: 'expression', text: 'A / B' },
    ],
  };
  const vars = new Map<string, VarValue>([['res', '1m']]);

  it("the run's step and the panel's windows, the expression's the largest of its inputs", () => {
    const src = { ...source(RATIO, 60_000), vars };
    const s = linkedSpec(draftFromPanel(base(), src, seed(1)), src);
    expect(s.queries.map((q) => [q.ref, q.planStepMs, q.scrapeMs])).toEqual([
      ['A', 60_000, 60_000],
      ['B', 60_000, undefined],
      ['C', 60_000, 60_000],
    ]);
    // The setting's variable is read now, not bound: no query names it.
    expect(s.vars).toBeUndefined();
    // A panel without data intervals makes the rule of before: no key, so version 1 (ADR-0092).
    for (const q of draftFromPanel(base(), source(CPU, 60_000), seed(1)).queries)
      expect(q).not.toHaveProperty('scrapeMs');
    // Neither setting is in the panel's hash: a changed one is no drift.
    const plain = { ...source({ ...RATIO, minStep: '5m' }, 60_000), vars };
    expect(linkedSpec(draftFromPanel(base(), plain, seed(1)), plain).links).toEqual(s.links);
  });

  it("a setting's variable that isn't ready refuses the alert", () => {
    expect(addAlertBlock(RATIO, RATIO, new Map(), new Map())).toBe('variables');
    expect(addAlertBlock(RATIO, RATIO, vars, new Map())).toBeNull();
    const one: DataPanelSpec = {
      ...CPU,
      query: { lang: 'promql', text: 'up', dataInterval: '$x' },
    };
    expect(addAlertBlock(one, one, vars, new Map())).toBe('variables');
  });
});

describe('promotion (ALR-090)', () => {
  it('watch unchecked; a failing step is SEV1 with its title', () => {
    const rows = promoteRows(CPU);
    expect(rows.map((r) => [r.value, r.state, r.checked])).toEqual([
      [80, 'watch', false],
      [95, 'failing', true],
    ]);
    const specs = promoteSpecs(
      base(),
      source(CPU, 15_000),
      'A',
      '5m',
      rows.filter((r) => r.checked),
      (v) => `${String(v)} %`,
    );
    expect(specs).toHaveLength(1);
    const [s] = specs;
    expect(s?.title).toBe('CPU · failing above 95 %');
    expect(s?.severity).toBe('SEV1');
    expect(s?.for).toBe('5m');
    expect(s?.condition).toEqual({ type: 'threshold', ref: 'A', op: 'above', value: 95 });
    expect(s?.links?.[0]?.source.boardVersion).toBe(42);
  });

  it('severity by state and a label over the state', () => {
    const panel: DataPanelSpec = {
      ...CPU,
      vis: {
        ...CPU.vis,
        thresholds: {
          direction: 'below',
          steps: [
            { value: 10, state: 'degraded', label: 'Low' },
            { value: 5, state: 'watch', label: '' },
          ],
        },
      },
    };
    const rows = promoteRows(panel).map((r) => ({ ...r, checked: true }));
    const specs = promoteSpecs(base(), source(panel, 15_000), 'A', '10m', rows, String);
    expect(specs.map((s) => [s.title, s.severity, s.condition.op])).toEqual([
      ['CPU · Low below 10', 'SEV2', 'below'],
      ['CPU · watch below 5', 'SEV4', 'below'],
    ]);
  });
});

describe('the seed op (#673 §3.6; VIZ-059)', () => {
  it('seed op', () => {
    const src = source(CPU, 15_000);
    const d = draftFromPanel(base(), src, {
      window: { fromMs: 0, toMs: 1 },
      threshold: 1.7,
      op: 'below',
    });
    expect([d.condition.type, d.condition.op, d.condition.value]).toEqual([
      'threshold',
      'below',
      '1.7',
    ]);
    const above = draftFromPanel(base(), src, { window: { fromMs: 0, toMs: 1 }, threshold: 1.7 });
    expect(above.condition.op).toBe('above');
  });
});

describe('a rule’s title (#888 A3c, ALR-098)', () => {
  const errors: DataPanelSpec = {
    ...CPU,
    title: 'Errors of $svc',
    query: { lang: 'promql', text: 'sum(errors{service="$svc"})' },
  };
  const states = new Map([
    ['svc', { kind: 'ready', selection: { values: ['checkout'] } } as const],
  ]);

  it('is the title as shown, and the rest of the panel is the saved one', () => {
    const shown = shownPanel(errors, states);
    expect(shown).toEqual({ ...errors, title: 'Errors of checkout' });
    expect(shownPanel(CPU, states)).toBe(CPU);
    const src = source(shown, 60_000);
    expect(draftFromPanel(base(), src, seed(1)).title).toBe('Errors of checkout');
    const f = (v: number): string => String(v);
    expect(promoteSpecs(base(), src, 'A', '5m', promoteRows(shown), f).map((r) => r.title)).toEqual(
      ['Errors of checkout · watch above 80', 'Errors of checkout · failing above 95'],
    );
  });

  it('a long one leaves room for the threshold', () => {
    const src = source({ ...CPU, title: 'x'.repeat(200) }, 60_000);
    const [first] = promoteSpecs(base(), src, 'A', '5m', promoteRows(CPU), String);
    expect(first?.title).toBe(`${'x'.repeat(182)}… · watch above 80`);
  });
});

it('Add alert waits for a variable that only the title has, while it loads (#888 A3c)', () => {
  const p: DataPanelSpec = { ...CPU, title: 'CPU of $svc' };
  const block = (kind: string) => addAlertBlock(p, p, new Map(), new Map([['svc', { kind }]]));
  expect(block('loading')).toBe('variables');
  expect(block('ready')).toBeNull();
  // One without a value never comes: the title stays as written.
  expect(block('unset')).toBeNull();
  expect(addAlertBlock(p, p, new Map(), new Map())).toBeNull();
});
