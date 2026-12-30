import { beforeAll, describe, expect, it } from 'vitest';
import type { DataPanelSpec, VarValue } from '../api/types';
import type { ShownState } from '../boards/boardRunContext';
import { wideUsesLoader } from '../boards/wideLoader';
import { emptyDraft, specFromDraft } from './draft';
import {
  addAlertBlock,
  bindListed,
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
import { listedAll } from './listedAll';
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
    // The minimum step's variable is read now, not bound: no query names it, and a rule has none.
    expect(s.vars).toBeUndefined();
    // A data interval's is: a re-sync of a later change reads it (#883).
    const queries = (RATIO.queries ?? []).map((q) =>
      q.ref === 'A' ? { ...q, dataInterval: '$res' } : q,
    );
    const open = { ...source({ ...RATIO, queries }, 60_000), vars };
    const bound = linkedSpec(draftFromPanel(base(), open, seed(1)), open);
    expect([bound.vars, bound.queries[0]?.scrapeMs]).toEqual([{ res: ['1m'] }, 60_000]);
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

// #888 A3f (ALR-098, T16-034): a variable whose All is its listed values.
describe('unit:all-listed: binding All', () => {
  const pods = (n: number) => Array.from({ length: n }, (_, i) => `p${String(i)}`);
  const all = { selection: { all: true } } as const;
  const panelOf = (...texts: string[]): DataPanelSpec => {
    const { id, title, grid, vis } = CPU;
    if (texts.length === 1)
      return { id, title, grid, vis, query: { lang: 'promql', text: texts[0] ?? '' } };
    const queries = texts.map((text, i) => ({
      ref: (['A', 'B', 'C'] as const)[i] ?? ('D' as const),
      lang: /^[A-D] /.test(text) ? ('expression' as const) : ('promql' as const),
      text,
    }));
    return { id, title, grid, vis, queries };
  };
  const made = (p: DataPanelSpec, n: number) => {
    const wide = n > 200;
    const vars = new Map<string, VarValue>([['pod', wide ? { all: '.+' } : { values: pods(n) }]]);
    const states = new Map<string, ShownState>([
      ['pod', { kind: 'ready', ...all, ...(wide ? { wide: n } : {}) }],
    ]);
    const listed = listedAll(p, vars, states, new Map([['pod', 'Pod']]));
    const src: PanelSource = { ...source(p, 15_000), vars, listed };
    return { src, listed, block: addAlertBlock(p, p, vars, states) };
  };
  const bound = (src: PanelSource) => {
    const { vars, varAll } = draftFromPanel(base(), src, seed(1)).keep;
    return { vars, varAll };
  };
  const EVERY = { vars: { pod: [] }, varAll: { pod: '.+' } };

  beforeAll(async () => {
    await wideUsesLoader.load();
  });

  it('every use whole: every value, or today’s when chosen', () => {
    const { src, listed, block } = made(panelOf('up{pod=~"$pod"}'), 3);
    expect(block).toBeNull();
    expect(listed).toEqual([{ name: 'pod', label: 'Pod', values: pods(3), every: true }]);
    expect(bound(src)).toEqual(EVERY);
    const [l] = listed;
    if (l === undefined) throw new Error('none');
    const { keep } = draftFromPanel(base(), src, seed(1));
    const only = bindListed(keep, l, false);
    expect(only).toEqual({ filters: keep.filters, vars: { pod: pods(3) } });
    expect(bindListed(only, l, true)).toEqual(keep);
  });

  it.each([
    ['=', ['up{pod="$pod"}']],
    ['!~', ['up{pod!~"$pod"}']],
    ['a part', ['up{pod=~"$pod:1"}']],
    ['one of two queries', ['up{pod=~"$pod"}', 'up{pod!~"$pod"}']],
  ])('%s: the listed values', (_, texts) => {
    const { src, listed } = made(panelOf(...texts), 3);
    expect(listed[0]?.every).toBe(false);
    expect(bound(src)).toEqual({ vars: { pod: pods(3) }, varAll: undefined });
  });

  it('all the queries count, whatever the condition names', () => {
    const p = panelOf('up{pod=~"$pod"}', 'up{pod!~"$pod"}', 'A / 2');
    const { src } = made(p, 3);
    const s = linkedSpec(draftFromPanel(base(), src, seed(1)), src);
    expect(s.queries.map((q) => q.ref)).toEqual(['A', 'C']);
    expect([s.vars, s.varAll]).toEqual([{ pod: pods(3) }, undefined]);
  });

  it('a line filter', () => {
    const query = { lang: 'logql', text: 'count_over_time({a="1"} |~ "$pod" [1m])' } as const;
    expect(made({ ...CPU, query }, 3).listed[0]?.every).toBe(false);
    const whole = { lang: 'logql', text: 'count_over_time({pod=~"$pod"} [1m])' } as const;
    expect(made({ ...CPU, query: whole }, 3).listed[0]?.every).toBe(true);
  });

  it('over 200 values: every value and no choice, or refused', () => {
    const { src, listed, block } = made(panelOf('up{pod=~"$pod"}'), 201);
    expect([block, listed[0]?.values]).toEqual([null, null]);
    expect(bound(src)).toEqual(EVERY);
    for (const texts of [['up{pod!~"$pod"}'], ['up{pod=~"$pod"}', 'up{pod!~"$pod"}']])
      expect(made(panelOf(...texts), 201).block).toBe('tooMany');
    expect(made({ ...panelOf('up{pod=~"$pod"}'), minStep: '$pod' }, 201).block).toBe('tooMany');
  });

  it('refused while the check isn’t there, and for a list without a value', () => {
    wideUsesLoader.reset();
    expect(made(panelOf('up{pod=~"$pod"}'), 201).block).toBe('variables');
    const p = panelOf('up{pod=~"$pod"}');
    const empty = new Map<string, ShownState>([['pod', { kind: 'empty', ...all }]]);
    expect(addAlertBlock(p, p, new Map(), empty)).toBe('noValues');
    const two = panelOf('up{pod=~"$pod", job="$job"}');
    expect(addAlertBlock(two, two, new Map(), empty)).toBe('variables');
  });

  it('promoted thresholds alike', () => {
    const bindings = (src: PanelSource) =>
      promoteSpecs(base(), src, 'A', '5m', promoteRows(CPU), String).map((s) => [s.vars, s.varAll]);
    const every = [EVERY.vars, EVERY.varAll];
    expect(bindings(made(panelOf('up{pod=~"$pod"}'), 3).src)).toEqual([every, every]);
    const now = [{ pod: pods(3) }, undefined];
    expect(bindings(made(panelOf('up{pod!~"$pod"}'), 3).src)).toEqual([now, now]);
  });

  it('a pattern of its own, and picked values, stay as they were', () => {
    const p = panelOf('up{pod=~"$pod"}');
    const states = new Map<string, ShownState>([['pod', { kind: 'ready', ...all }]]);
    expect(listedAll(p, new Map([['pod', { all: '.*' }]]), states, new Map())).toEqual([]);
    const picked = new Map<string, ShownState>([
      ['pod', { kind: 'ready', selection: { values: ['a'] } }],
    ]);
    expect(listedAll(p, new Map([['pod', { values: ['a'] }]]), picked, new Map())).toEqual([]);
  });
});

describe('thresholds in percent (#422, T28-003)', () => {
  const steps = [{ value: 80, state: 'failing' as const, label: '' }];
  const gauge = (options?: { min: number; max: number }): DataPanelSpec => ({
    ...CPU,
    vis: {
      kind: 'gauge',
      thresholds: { direction: 'above', mode: 'percent', steps },
      ...(options === undefined ? {} : { options }),
    },
  });

  it('are promoted as values', () => {
    const p = gauge({ min: 0, max: 500 });
    const [spec] = promoteSpecs(base(), source(p, 15_000), 'A', '5m', promoteRows(p), String);
    expect(spec?.condition).toMatchObject({ op: 'above', value: 400 });
    expect(spec?.title).toBe('CPU · failing above 400');
  });

  it('not of limits that nobody knows, and a field’s own are its own', () => {
    expect(promoteRows(gauge())).toEqual([]);
    const own: DataPanelSpec = {
      ...CPU,
      vis: {
        kind: 'gauge',
        fields: {
          overrides: [
            {
              match: { by: 'name', name: 'a' },
              set: { thresholds: { direction: 'above', steps } },
            },
          ],
        },
      },
    };
    expect(promoteRows(own)).toEqual([]);
  });
});
