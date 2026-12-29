/**
 * The leading rule, case by case (#888; the numbers are the rows of the code review of part A2): what may differ from
 * the source is never exact, and nothing is dropped without a word.
 */
import { describe, expect, it } from 'vitest';
import type { DataPanelSpec, PanelSpec } from '../api/types';
import { checkBoardSpec } from '../boards/spec';
import { convertBoard, variableQuestions, type Answers } from './convert';
import { convertText, NO_EXTRAS } from './queries';
import { readSource } from './read';
import type { PanelReport } from './report';

type Json = Record<string, unknown>;
const target = (refId: string, expr: string, more: Json = {}): Json => ({ refId, expr, ...more });
const panel = (type: string, targets: readonly Json[], more: Json = {}): Json => ({
  id: 1,
  title: 'P',
  type,
  gridPos: { x: 0, y: 0, w: 12, h: 8 },
  datasource: { type: 'prometheus', uid: 'm' },
  targets,
  ...more,
});
async function convert(p: Json | readonly Json[], more: Json = {}, answers: Json = {}) {
  const panels = Array.isArray(p) ? (p as Json[]) : [p];
  const r = await readSource(JSON.stringify({ title: 'T', schemaVersion: 39, panels, ...more }));
  if (!r.ok) throw new Error(r.code);
  const known: Answers = new Map(Object.entries(answers) as [string, readonly string[] | null][]);
  const [b] = convertBoard(r.board, known);
  if (b === undefined) throw new Error('no board');
  expect(checkBoardSpec(b.spec)).toEqual([]);
  const report = (i = 0): PanelReport => {
    const x = b.report.panels[i];
    if (x === undefined) throw new Error('no panel');
    return x;
  };
  return {
    ...b,
    source: r.board,
    vis: (b.spec.panels[0] as PanelSpec).vis,
    texts: b.spec.panels.flatMap((x) => {
      const d = x as DataPanelSpec;
      return d.queries?.map((q) => q.text) ?? (d.query === undefined ? [] : [d.query.text]);
    }),
    codes: report().notes.map((n) => n.code) as string[],
    verdict: report().verdict,
    notes: JSON.stringify(report().notes),
    report1: report,
  };
}
const vars = (...list: Json[]): Json => ({ templating: { list } });
const field = (defaults: Json, overrides: readonly Json[] = []): Json => ({
  fieldConfig: { defaults, overrides },
});
const STEPS = {
  mode: 'absolute',
  steps: [
    { color: 'green', value: null },
    { color: 'red', value: 5 },
  ],
};
const TABLE = { format: 'table', instant: true };

describe('1: All without a saved selection', () => {
  const v = (more: Json): Json => ({
    name: 'v',
    type: 'query',
    query: 'label_values(up, pod)',
    includeAll: true,
    ...more,
  });
  const p = panel('timeseries', [target('A', 'sum(x{pod=~"$v"})')]);
  it.each([
    ['none saved', { current: {} }],
    ['no member at all', {}],
    ['an empty one', { current: { text: 'All', value: '' } }],
    ['one that is gone', { current: { value: ['gone'] }, multi: true }],
  ])('%s: opens on All', async (_n, more) => {
    const r = await convert(p, vars(v(more)), { v: ['a', 'b'] });
    expect(r.spec.variables?.[0]?.default).toEqual(['$__all']);
  });
  it('a saved value that is listed stays, and without All it is the first', async () => {
    const kept = await convert(p, vars(v({ current: { value: 'b' } })), { v: ['a', 'b'] });
    expect(kept.spec.variables?.[0]?.default).toEqual(['b']);
    const first = await convert(p, vars(v({ includeAll: false })), { v: ['a', 'b'] });
    expect(first.spec.variables?.[0]?.default).toBeUndefined();
    const custom = await convert(
      p,
      vars({ name: 'v', type: 'custom', query: 'a,b', includeAll: true }),
    );
    expect(custom.spec.variables?.[0]?.default).toEqual(['$__all']);
  });
});

describe('2: the styles of old tables', () => {
  const old = (
    styles: readonly Json[],
    columns: readonly Json[] = [{ text: 'Current', value: 'current' }],
  ) =>
    panel('table-old', [target('A', 'sum by (a) (x)', { legendFormat: '{{a}}' })], {
      transform: 'timeseries_aggregations',
      columns,
      styles,
    });
  const seconds = { pattern: 'Current', type: 'number', unit: 's', decimals: 2, colorMode: null };
  const rest = { pattern: '/.*/', type: 'number', unit: 'short', decimals: 2, colorMode: null };
  it('by the name of the calculation, the first that matches', async () => {
    const r = await convert(old([seconds, rest]));
    expect(r.vis.unit).toEqual({ id: 'seconds' });
    expect(r.verdict).toBe('exact');
  });
  it('coloured cells are never lost without a word', async () => {
    const red = {
      ...seconds,
      colorMode: 'cell',
      colors: ['red', 'orange', 'green'],
      thresholds: ['1', '2'],
    };
    expect((await convert(old([red, rest]))).verdict).toBe('approximated');
  });
  it('columns of different units', async () => {
    const two = [
      { text: 'Current', value: 'current' },
      { text: 'Max', value: 'max' },
    ];
    const r = await convert(old([{ ...seconds, decimals: 0 }, rest], two));
    expect(r.verdict).toBe('exact');
    const own = (name: string, set: object) => ({ match: { by: 'name', name }, set });
    expect(r.vis.fields).toEqual({
      overrides: [
        own('Last', { displayName: 'Current', unit: { id: 'seconds' }, decimals: 0 }),
        own('Max', { unit: { id: 'count' }, decimals: 2 }),
      ],
    });
  });
  it('a style or an override of no column', async () => {
    const r = await convert(old([{ ...seconds, pattern: 'Gone' }, rest]));
    expect([r.verdict, r.notes.includes('Gone')]).toEqual(['approximated', true]);
    const look = await convert(
      panel(
        'table',
        [target('A', 'sum by (a) (x)', TABLE)],
        field({}, [
          {
            matcher: { id: 'byName', options: 'Gone' },
            properties: [{ id: 'custom.width', value: 80 }],
          },
        ]),
      ),
    );
    expect([look.verdict, look.notes.includes('Gone')]).toEqual(['exact', true]);
  });
});

describe('3: a table over time', () => {
  const range = [target('A', 'sum by (a, b) (x)', { format: 'table' })];
  const organize = (options: Json): Json => ({ transformations: [{ id: 'organize', options }] });
  it('hidden columns are named and approximated', async () => {
    const r = await convert(panel('table', range, organize({ excludeByName: { b: true } })));
    expect([r.verdict, r.notes.includes('hidden b')]).toEqual(['approximated', true]);
  });
  it('order, width, footer and sort are named', async () => {
    const r = await convert(
      panel('table', range, {
        ...organize({ indexByName: { a: 1, Value: 0 } }),
        ...field({}, [
          {
            matcher: { id: 'byName', options: 'a' },
            properties: [{ id: 'custom.width', value: 80 }],
          },
        ]),
        options: {
          sortBy: [{ displayName: 'Value', desc: true }],
          footer: { show: true, reducer: ['sum'] },
        },
      }),
    );
    for (const what of ['order', 'width', 'footer', 'sort']) expect(r.notes, what).toContain(what);
  });
  it('a join of its one query', async () => {
    const r = await convert(
      panel('table', range, {
        transformations: [{ id: 'joinByField', options: { byField: 'a' } }],
      }),
    );
    expect(r.verdict).toBe('approximated');
  });
});

it('4: overrides of label columns are not lost', async () => {
  const on = (
    id: string,
    value: unknown,
    expr = 'sum by (a) (x)',
    matcher: Json = { id: 'byName', options: 'a' },
  ) =>
    convert(
      panel(
        'table',
        [target('A', expr, TABLE)],
        field({}, [{ matcher, properties: [{ id, value }] }]),
      ),
    );
  const mapped = await on('mappings', [{ type: 'value', options: { x: { text: 'X' } } }]);
  expect(mapped.vis.fields?.overrides).toEqual([
    {
      match: { by: 'name', name: 'a' },
      set: { mappings: [{ match: { kind: 'text', text: 'x' }, text: 'X' }] },
    },
  ]);
  const lost = { type: 'range', options: { from: 1, to: 2, result: { text: 'X' } } };
  expect((await on('mappings', [lost])).codes).toContain('mappings');
  expect((await on('custom.cellOptions', { type: 'color-background' })).verdict).toBe(
    'approximated',
  );
  expect((await on('thresholds', STEPS)).verdict).toBe('approximated');
  const named = await on('displayName', 'Name');
  expect(named.vis.fields?.overrides).toEqual([
    { match: { by: 'name', name: 'a' }, set: { displayName: 'Name' } },
  ]);
  expect(named.codes).not.toContain('columnNames');
  // The query doesn't say its labels, so nobody knows what the pattern hides.
  expect(
    (await on('custom.hidden', true, 'x', { id: 'byRegexp', options: '/^a.*/' })).verdict,
  ).toBe('approximated');
});

it('5: saved filters make each panel of their source approximated', async () => {
  const f = (more: Json): Json =>
    vars({ name: 'f', type: 'adhoc', filters: [{ key: 'a', operator: '=', value: 'b' }], ...more });
  const logs = {
    ...panel('logs', [target('A', '{a="b"}')]),
    id: 2,
    datasource: { type: 'loki', uid: 'l' },
  };
  const both = [panel('timeseries', [target('A', 'sum(x)')]), logs];
  const r = await convert(both, f({ datasource: { type: 'prometheus', uid: 'm' } }));
  expect(r.report.panels.map((x) => x.verdict)).toEqual(['approximated', 'exact']);
  expect(r.report.variables[0]).toMatchObject({ panels: 1 });
  expect((await convert(both, f({}))).report.verdicts.approximated).toBe(2);
  const base = await convert(
    both,
    vars({ name: 'f', type: 'adhoc', baseFilters: [{ key: 'a', operator: '=', value: 'b' }] }),
  );
  expect(base.report.verdicts.approximated).toBe(2);
});

describe('6: settings that only some kinds read', () => {
  const x = [target('A', 'sum by (a) (x)')];
  const reduce = { reduceOptions: { calcs: ['lastNotNull'] } };
  it('colours by thresholds on a kind without them', async () => {
    const r = await convert(
      panel('piechart', x, {
        options: reduce,
        ...field({ color: { mode: 'thresholds' }, thresholds: STEPS }),
      }),
    );
    expect(r.codes).toContain('thresholdsUnread');
  });
  it('a heatmap has the unit of its axis', async () => {
    const h = [target('A', 'sum by (le) (rate(x_bucket[5m]))', { format: 'heatmap' })];
    const now = await convert(
      panel('heatmap', h, { options: { calculate: false, yAxis: { unit: 's', reverse: true } } }),
    );
    expect(now.vis.unit).toEqual({ id: 'seconds' });
    expect(now.notes).toContain('yAxis.reverse');
    const old = await convert(
      panel('heatmap', h, { dataFormat: 'tsbuckets', yAxis: { format: 'percentunit', max: '1' } }),
    );
    expect(old.vis.unit).toEqual({ id: 'percentUnit' });
    expect(old.notes).toContain('yAxis.max');
    const hidden = await convert(panel('heatmap', h, { options: { filterValues: { le: 3 } } }));
    expect(hidden.codes).toContain('settingValues');
    expect((await convert(panel('heatmap', h, { yAxis: { format: 's' } }))).codes).toContain(
      'heatmapRaw',
    );
  });
  it('the values of a pie’s legend, and no-value texts of a table', async () => {
    const pie = await convert(
      panel('piechart', x, { options: { ...reduce, legend: { values: ['percent'] } } }),
    );
    expect(pie.notes).toContain('legend.values');
    const table = await convert(
      panel('table', [target('A', 'sum by (a) (x)', TABLE)], field({ noValue: 'gone' })),
    );
    expect(table.vis.fields).toEqual({ defaults: { noValue: 'gone' } });
  });
  it('a setting that nobody knows makes the panel approximated', async () => {
    const r = await convert(panel('timeseries', x, { options: { newFeature: { on: true } } }));
    expect([r.verdict, r.notes.includes('newFeature.on')]).toEqual(['approximated', true]);
  });
});

it('7: the field of a bar chart’s axis', async () => {
  const bars = (xField: string, expr = 'sum by (a) (x)', more: Json = TABLE) =>
    convert(panel('barchart', [target('A', expr, more)], { options: { xField } }));
  expect(await bars('a')).toMatchObject({
    verdict: 'exact',
    vis: { options: { categoryBy: 'a' } },
  });
  for (const r of [await bars('Time'), await bars('b'), await bars('a', 'x')]) {
    expect(r.verdict).toBe('approximated');
    expect(r.vis.options?.categoryBy).toBeUndefined();
  }
  expect((await bars('a', 'sum by (a, b) (x)')).verdict).toBe('approximated');
});

it('8: a query without a text is not no query', async () => {
  const cloud = {
    refId: 'B',
    datasource: { type: 'cloudwatch' },
    metricName: 'CPU',
    dimensions: { host: 'h' },
  };
  const mixed = await convert(panel('timeseries', [target('A', 'sum(x)'), cloud]));
  expect(mixed.codes).toContain('queryDropped');
  expect(JSON.stringify(mixed.report.panels[0]?.queries)).toContain('metricName');
  const alone = await convert(panel('timeseries', [cloud]));
  expect([alone.verdict, alone.codes]).toEqual(['missing', ['sqlOnly']]);
  const classic = {
    refId: 'C',
    datasource: { type: '__expr__' },
    type: 'classic_conditions',
    conditions: [{ query: { params: ['A'] } }],
  };
  expect((await convert(panel('timeseries', [target('A', 'sum(x)'), classic]))).codes).toContain(
    'expressionDropped',
  );
  // What the editor leaves of a query that was never written is none.
  const blank = {
    refId: 'B',
    datasource: { type: 'prometheus' },
    expr: '',
    editorMode: 'code',
    range: true,
  };
  expect((await convert(panel('timeseries', [target('A', 'sum(x)'), blank]))).verdict).toBe(
    'exact',
  );
});

describe('credentials in queries (second review, 1)', () => {
  const S = 's3cr3t';
  const URL_ = `https://user:${S}@h.example/x?token=${S}`;
  const all = async (p: Json, more: Json = {}, answers: Json = {}) => {
    const r = await convert(p, more, answers);
    expect(JSON.stringify([r.spec, r.report])).not.toContain(S);
    return r;
  };
  it('a query without a text: its source and the names of its members, no value', async () => {
    const q = {
      refId: 'A',
      datasource: { type: 'acme-http' },
      headers: [{ key: 'Authorization', value: `Bearer ${S}` }],
      password: S,
      url: URL_,
      params: { anything: S },
      [`odd ${S}`]: 1,
    };
    const alone = await all(panel('timeseries', [q]));
    for (const said of [
      JSON.stringify(alone.spec),
      JSON.stringify(alone.report.panels[0]?.queries),
    ])
      for (const word of ['acme-http', 'headers', 'password', 'params'])
        expect(said).toContain(word);
    const beside = await all(panel('timeseries', [target('B', 'sum(x)'), q]));
    expect(beside.codes).toContain('queryDropped');
    await all(panel('timeseries', [target('B', 'sum(x)'), { ...q, hide: true }]));
  });
  it('the text of a query that has no place here', async () => {
    const texts = [
      `from(url: "${URL_}", token: "${S}")`,
      `SELECT * FROM url('${URL_}', password='${S}', "api_key" = "${S} x")`,
      `{"headers":{"Authorization":"Bearer ${S}"},"password":"${S}\\"${S}"}`,
      `[{"key":"X-Api-Key","value":"${S}"},{"name":"Authorization","value":"Basic ${S}"}]`,
      `curl -H 'Authorization: Bearer ${S}'`,
    ];
    for (const query of texts) {
      const q = { refId: 'A', datasource: { type: 'acme-http' }, query };
      expect((await all(panel('timeseries', [q]))).codes, query).toContain('textLeftOut');
      await all(panel('timeseries', [target('B', 'sum(x)'), q]));
    }
  });
  it('a query that runs: without them it may find something else', async () => {
    const r = await all(panel('timeseries', [target('A', `sum(x{a="${URL_}"})`)]));
    expect([r.verdict, r.codes]).toEqual(['approximated', ['queryCredentials']]);
    // A label of that name is no credential.
    const label = await convert(
      panel('timeseries', [target('A', 'sum(x{secret="a", token="b"})')]),
    );
    expect([label.verdict, label.texts]).toEqual(['exact', ['sum(x{secret="a", token="b"})']]);
  });
  it('variables, titles and all other members', async () => {
    for (const type of ['constant', 'custom', 'textbox', 'query']) {
      const v = vars({
        name: 'v',
        type,
        query: type === 'query' ? `label_values(x{a="${URL_}"}, b)` : URL_,
        current: { value: URL_ },
        options: [{ value: URL_ }],
        includeAll: true,
        allValue: URL_,
      });
      const p = panel(
        'timeseries',
        [target('A', 'sum(x{a="$v"})')],
        field({ unit: URL_, displayName: URL_, noValue: URL_ }),
      );
      const r = await all({ ...p, title: `${URL_} $v` }, { ...v, title: URL_ }, { v: [URL_] });
      expect(r.verdict, type).toBe('approximated');
    }
  });
});

it('thresholds drawn on bars, and the chosen fields of logs, are more than looks', async () => {
  const drawn = field({ custom: { thresholdsStyle: { mode: 'area' } }, thresholds: STEPS });
  for (const type of ['barchart', 'histogram']) {
    const r = await convert(panel(type, [target('A', 'sum by (a) (x)')], drawn));
    const said = r
      .report1()
      .notes.some(
        (n) => n.level === 'approximated' && JSON.stringify(n.args).includes('thresholdsStyle'),
      );
    expect(said, type).toBe(true);
  }
  const logs = target('A', '{a="b"}', { datasource: { type: 'loki' } });
  const r = await convert(panel('logs', [logs], { options: { displayedFields: ['a'] } }));
  expect(r.verdict).toBe('approximated');
});

it(
  'thousands of variables end soon, and those over the limit are counted',
  { timeout: 60_000 },
  async () => {
    const list = Array.from({ length: 6000 }, (_, i): Json => ({
      name: `v${String(i)}`,
      type: 'query',
      query: `label_values(x{a="$v${String(i + 1)}"}, b)`,
    }));
    const from = performance.now();
    const r = await convert(
      panel('timeseries', [target('A', 'sum(x{a="$v1", b="$v5999"})')]),
      vars(...list),
    );
    expect(performance.now() - from).toBeLessThan(10_000);
    expect(r.report.board.find((n) => (n.code as string) === 'variablesCut')?.args).toEqual({
      count: 5500,
      max: 500,
    });
    expect(r.verdict).not.toBe('exact');
  },
);

describe('texts in languages that do not run here (third review, 1 and 2)', () => {
  const S = 'S3CR3T';
  const signs = [
    `from(token:"${S}")`,
    `Authorization: ApiKey ${S}`,
    `password => '${S}'`,
    `pwd := ${S}`,
    `{"value":"${S}","key":"X-Api-Key"}`,
    `{"key":"api_key","type":"header","value":"${S}"}`,
    `"{\\"pass\\u0077ord\\":\\"${S}\\"}"`,
    `curl --password ${S}`,
    `curl -u name:${S}`,
    `CREATE USER x IDENTIFIED BY '${S}'`,
    `CREATE USER x identified\n  by '${S}'`,
    `P A S S W O R D ${S}`,
    `access-key ${S}`,
    `PRIVATE_KEY ${S}`,
    `%70assword=${S}`,
    `https://u:${S}@h.example/`,
    `Basic ${S}`,
    `f('x', 'a8f5f167f44f4964e6c998dee827110c${S}')`,
  ];
  const clean = async (p: Json, more: Json = {}) => {
    const r = await convert(p, more);
    expect(JSON.stringify([r.spec, r.report])).not.toContain(S);
    return r;
  };
  const sql = { type: 'mysql' };
  it.each(signs)('%s', async (query) => {
    const alone = await clean(panel('table', [{ refId: 'A', rawSql: query }], { datasource: sql }));
    expect([alone.verdict, alone.codes]).toEqual([
      'missing',
      expect.arrayContaining(['textLeftOut']),
    ]);
    expect(JSON.stringify(alone.spec)).toContain('mysql');
    const beside = await clean(
      panel('timeseries', [target('A', 'sum(x)'), { refId: 'B', datasource: sql, rawSql: query }]),
    );
    expect(beside.codes).toContain('textLeftOut');
    const note = { list: [{ name: 'N', datasource: sql, rawQuery: query, query }] };
    const noted = await clean(panel('timeseries', [target('A', 'sum(x)')]), { annotations: note });
    expect(JSON.stringify(noted.report.board)).toContain('mysql');
    const v = { name: 'v', type: 'query', datasource: sql, query, regex: '' };
    await clean(panel('timeseries', [target('A', 'sum(x{a="$v"})')]), vars(v));
  });
  it('one without a sign is kept', async () => {
    const q = 'SELECT time, count(*) FROM orders GROUP BY time';
    const r = await convert(panel('table', [{ refId: 'A', rawSql: q }], { datasource: sql }));
    expect(r.codes).toEqual(['sqlOnly']);
    expect(JSON.stringify(r.spec)).toContain(q);
    const list = [{ name: 'N', datasource: sql, rawQuery: q, query: q }];
    const a = await convert(panel('timeseries', [target('A', 'sum(x)')]), {
      annotations: { list },
    });
    expect(JSON.stringify(a.report.board)).toContain(q);
  });
  it('a query that runs loses the value to the end of its string or line', async () => {
    const q = async (expr: string, type = 'loki') => {
      const r = await clean(panel('timeseries', [target('A', expr)], { datasource: { type } }));
      expect([r.verdict, r.codes.includes('queryCredentials')], expr).toEqual([
        'approximated',
        true,
      ]);
      return r.texts[0];
    };
    expect(await q(`{a="b"} |= "?token=x ${S}" |= "c"`)).toBe('{a="b"} |= "?token=…" |= "c"');
    expect(await q(`{a="b"} |= "Authorization: ApiKey ${S} ${S}"`)).toBe(
      '{a="b"} |= "Authorization: …"',
    );
    expect(await q(`sum(x) #auth=a ${S}\n+ sum(y)`, 'prometheus')).toContain('+ sum(y)');
    const log = await convert(
      panel('logs', [target('A', '{a="b"} |= "bearer token expired"')], {
        datasource: { type: 'loki' },
      }),
    );
    expect(log.verdict).toBe('exact');
  });
});

it('a name that a setting chooses by is another one without its credential (third review, 3)', async () => {
  const o = {
    matcher: { id: 'byName', options: '/a?user=1' },
    properties: [{ id: 'unit', value: 's' }],
  };
  expect(
    (await convert(panel('timeseries', [target('A', 'sum(x)')], field({}, [o])))).verdict,
  ).toBe('approximated');
  const t = [{ id: 'organize', options: { includeByName: { a: 'https://u:p@h.example' } } }];
  expect(
    (await convert(panel('table', [target('A', 'sum by (a) (x)', TABLE)], { transformations: t })))
      .verdict,
  ).toBe('approximated');
  const look = {
    description: 'https://u:p@h.example',
    links: [{ title: 'l', url: 'https://u:p@h.example' }],
  };
  expect(await convert(panel('timeseries', [target('A', 'sum(x)')], look))).toMatchObject({
    verdict: 'exact',
  });
});

describe('what a source speaks is decided once (third review, 4)', () => {
  const text = 'sum(up)';
  it('a variable of an unknown type', async () => {
    const ds = (query: string) => vars({ name: 'ds', type: 'datasource', query });
    for (const datasource of ['$ds', { uid: '${ds}' }]) {
      const p = { ...panel('timeseries', [target('A', text)]), datasource };
      expect((await convert(p, ds('acme-metrics'))).verdict).toBe('missing');
      expect((await convert(p, ds('prometheus'))).verdict).toBe('exact');
    }
  });
  it('an unknown type wins over a name in the uid, at the panel and at the query', async () => {
    for (const type of ['acme-metrics', 'acme-prometheus-like', 'lokix']) {
      const datasource = { type, uid: 'prometheus' };
      expect(
        (await convert({ ...panel('timeseries', [target('A', text)]), datasource })).verdict,
        type,
      ).toBe('missing');
      expect(
        (await convert(panel('timeseries', [target('A', text, { datasource })]))).verdict,
        type,
      ).toBe('missing');
    }
  });
  it('a variable that asks such a source is not asked here', async () => {
    for (const type of ['acme-metrics', 'mysql']) {
      const v = {
        name: 'v',
        type: 'query',
        datasource: { type, uid: 'loki' },
        query: 'label_values(up, a)',
        current: { value: 'x' },
      };
      const r = await convert(panel('timeseries', [target('A', 'sum(x{a="$v"})')]), vars(v));
      expect(variableQuestions(r.source, new Map())).toEqual([]);
      expect([r.verdict, r.report.variables[0]?.notes.map((n) => n.code)], type).toEqual([
        'approximated',
        expect.arrayContaining(['varForeign']),
      ]);
    }
  });
});

it('a value that is written into the query stands in the title and the name too', async () => {
  const group = {
    name: 'group',
    type: 'custom',
    query: 'namespace,pod',
    current: { value: 'namespace' },
  };
  const names = { displayName: 'By $group' };
  const p = {
    ...panel(
      'timeseries',
      [target('A', 'sum by ($group) (x)', { legendFormat: '$group' })],
      field(names),
    ),
    title: 'Lines by $group, ${group}',
  };
  const r = await convert(p, vars(group));
  expect(r.spec.panels[0]?.title).toBe('Lines by namespace, namespace');
  expect(JSON.stringify(r.vis)).not.toContain('$group');
  expect(r.codes).not.toContain('titleVariable');
  // One that stays a variable, here or in another query, can still change.
  const both = {
    ...p,
    targets: [target('A', 'sum by ($group) (x)'), target('B', 'sum(x{a="$group"})')],
  };
  expect((await convert(both, vars(group))).spec.panels[0]?.title).toBe(
    'Lines by $group, ${group}',
  );
});

it('a log query without a matcher that chooses is refused, so it is no panel', async () => {
  const logs = (expr: string) => ({
    ...panel('logs', [target('A', expr)]),
    datasource: { type: 'loki' },
  });
  // The store of logs knows no metric's name: this variable never lists anything.
  const v = {
    name: 'v',
    type: 'query',
    datasource: { type: 'loki' },
    query: 'label_values(kube_pod_info, ns)',
  };
  const gone = await convert(logs('{ns="$v"} |= "x"'), vars(v));
  expect(variableQuestions(gone.source, new Map())).toEqual([]);
  expect([gone.verdict, gone.codes]).toEqual(['missing', expect.arrayContaining(['logSelector'])]);
  const list = { ...v, query: 'label_values(ns)' };
  expect((await convert(logs('{ns="$v"}'), vars(list), { v: [], 'v (label)': [] })).verdict).toBe(
    'missing',
  );
  expect((await convert(logs('{ns="$v"}'), vars(list), { v: ['a'] })).verdict).toBe('exact');
  expect((await convert(logs('{ns="$v", app="shop"}'), vars(v))).verdict).toBe('approximated');
  expect((await convert(logs('sum(rate({ns=~".*"} | a="b" [5m]))'))).verdict).toBe('missing');
  expect((await convert(logs('{a!=""}'))).verdict).toBe('exact');
  const all = { ...list, includeAll: true, allValue: '.*' };
  const some = await convert(logs('{ns=~"$v"}'), vars(all), { v: ['a'] });
  expect([some.verdict, some.spec.variables?.[0]?.allValue]).toEqual(['approximated', '.+']);
  // Where another matcher chooses, All stays what it is.
  for (const more of ['{ns=~"$v-x"}', '{ns=~"$v", app="shop"}'])
    expect((await convert(logs(more), vars(all), { v: ['a'] })).verdict).toBe('exact');
});

it('9: few points and a macro of the step', async () => {
  const few = (expr: string, more: Json = { maxDataPoints: 1 }) =>
    convert(panel('timeseries', [target('A', expr)], more));
  expect((await few('increase(x[$__interval])')).codes).toContain('maxPoints');
  expect((await few('rate(x[$__rate_interval])', { maxDataPoints: 100 })).codes).toContain(
    'maxPoints',
  );
  expect((await few('increase(x[5m])')).verdict).toBe('exact');
  const el = {
    kind: 'Panel',
    spec: {
      id: 1,
      title: 'P',
      vizConfig: { kind: 'timeseries', spec: {} },
      data: {
        spec: {
          queryOptions: { maxDataPoints: 1 },
          queries: [
            {
              spec: {
                refId: 'A',
                query: { kind: 'prometheus', spec: { expr: 'increase(x[$__interval])' } },
              },
            },
          ],
        },
      },
    },
  };
  const layout = {
    kind: 'GridLayout',
    spec: {
      items: [{ kind: 'GridLayoutItem', spec: { element: { name: 'e' }, width: 12, height: 8 } }],
    },
  };
  const r = await readSource(JSON.stringify({ spec: { title: 'T', elements: { e: el }, layout } }));
  if (!r.ok) throw new Error(r.code);
  expect(convertBoard(r.board, new Map())[0]?.report.panels[0]?.notes.map((n) => n.code)).toContain(
    'maxPoints',
  );
});

it('12: hostile texts end soon', { timeout: 60_000 }, async () => {
  const from = performance.now();
  const long = `sum(${'rate(x[$__rate_interval]) + '.repeat(40_000)}1)`;
  const r = await convert(panel('timeseries', [target('A', long)], { interval: '1m' }));
  expect(r.verdict).toBe('missing');
  const vs = vars({
    name: 'v',
    type: 'query',
    query: `label_values(x{${'a="$v",'.repeat(200_000)}}, a)`,
  });
  await convert(panel('timeseries', [target('A', 'sum(x{a="$v"})')]), vs);
  const under = `sum(${'rate(x[$__rate_interval]) + '.repeat(500)}1)`;
  await convert(
    Array.from({ length: 200 }, (_, id) => ({
      ...panel('timeseries', [target('A', under)], { interval: '1m' }),
      id,
    })),
  );
  const many = Array.from({ length: 2000 }, (_, i) =>
    target(`R${String(i)}`, `sum by (l${String(i)}) (x)`, TABLE),
  );
  const patterns = Array.from({ length: 2000 }, (_, i) => ({
    matcher: { id: 'byRegexp', options: `/(a|b|c)*x${String(i)}.*y/` },
    properties: [{ id: 'unit', value: 's' }],
  }));
  await convert(panel('table', many, field({}, patterns)));
  await convert(panel('table', many.slice(0, 90), field({}, patterns)));
  expect(performance.now() - from).toBeLessThan(10_000);
});

it('13: a pattern without slashes is of the whole name', async () => {
  const filter = async (regex: string) => {
    const r = await readSource(
      JSON.stringify({
        title: 'T',
        schemaVersion: 39,
        panels: [],
        ...vars({ name: 'v', type: 'query', query: 'label_values(up, env)', regex }),
      }),
    );
    return r.ok ? variableQuestions(r.board, new Map())[0]?.query : '';
  };
  expect(await filter('prod')).toBe('label_values(up{env=~"prod"}, env)');
  expect(await filter('/prod/')).toBe('label_values(up{env=~".*prod.*"}, env)');
  // `^a|b$`, as the source writes it.
  expect(await filter('a|b')).toBe('label_values(up{env=~".*(?:^a|b\\x24).*"}, env)');
  const o = {
    matcher: { id: 'byRegexp', options: 'prod' },
    properties: [{ id: 'unit', value: 's' }],
  };
  const r = await convert(panel('timeseries', [target('A', 'sum(x)')], field({}, [o])));
  expect(r.vis.fields?.overrides).toEqual([
    { match: { by: 'regex', pattern: 'prod' }, set: { unit: { id: 'seconds' } } },
  ]);
});

it('14: a comparison is no line filter', async () => {
  const lang = async (expr: string) => {
    const r = await convert({ ...panel('timeseries', [target('A', expr)]), datasource: null });
    return (r.spec.panels[0] as DataPanelSpec).query?.lang;
  };
  expect(await lang('kube_x{condition="Ready"} != 0')).toBe('promql');
  expect(await lang('a{b="c"} !=  on (x) d{e="f"}')).toBe('promql');
  expect(await lang('{a="b"} != "x"')).toBe('logql');
  expect(await lang('{a="b"} !~ `x`')).toBe('logql');
  expect(await lang('sum(rate({a="b"} | json [5m]))')).toBe('logql');
});

it('15: an expression beside metrics and logs', async () => {
  const mixed = [
    target('A', 'sum(x)', { datasource: { type: 'prometheus' } }),
    target('B', '{a="b"}', { datasource: { type: 'loki' } }),
    { refId: 'C', datasource: { type: '__expr__' }, type: 'math', expression: '$A * 2' },
  ];
  expect((await convert(panel('timeseries', mixed))).codes).toContain('expressionDropped');
  const logs = [target('B', '{a="b"}', { datasource: { type: 'loki' } }), mixed[2] ?? {}];
  expect((await convert(panel('logs', logs))).codes).toContain('expressionDropped');
});

it('16: a time range that is never empty', async () => {
  const open = async (from: string, to: string) => {
    const r = await convert(panel('timeseries', [target('A', 'sum(x)')]), { time: { from, to } });
    return [r.spec.time?.from, r.spec.time?.to, r.report.board.some((n) => n.code === 'boardTime')];
  };
  expect(await open('now/d', 'now/d')).toEqual(['now/d', 'now', true]);
  expect(await open('now-1d/d', 'now-1d/d')).toEqual(['now-1d', 'now', true]);
  expect(await open('now/w', 'now/w')).toEqual(['now-7d', 'now', true]);
  expect(await open('now-1h', 'now-6h')).toEqual(['now-6h', 'now', true]);
  expect(await open('now/d', 'now-5m')).toEqual(['now-6h', 'now', true]);
  expect(await open('now-6h', 'now-5m')).toEqual(['now-6h', 'now-5m', false]);
  expect(await open('2026-01-02T00:00:00Z', '2026-01-01T00:00:00Z')).toEqual([
    'now-6h',
    'now',
    true,
  ]);
});

it('17: the texts of the first gauges and stats', async () => {
  const fieldOptions = {
    calcs: ['last'],
    defaults: {},
    mappings: [{ id: 1, type: 1, value: '1', text: 'Up' }],
    thresholds: STEPS.steps,
  };
  const r = await convert(panel('stat', [target('A', 'sum(x)')], { options: { fieldOptions } }));
  expect(r.vis.fields?.defaults?.mappings).toEqual([
    { match: { kind: 'value', value: 1 }, text: 'Up' },
  ]);
});

describe('20: what a query itself says', () => {
  it('its step, exemplars, and a minimum step that nobody can read', async () => {
    const one = (expr: string, more: Json, p: Json = {}) =>
      convert(panel('timeseries', [target('A', expr, more)], p));
    const loki = { datasource: { type: 'loki' } };
    expect(
      (await one('sum(count_over_time({a="b"}[$__interval]))', { ...loki, step: '5m' })).codes,
    ).toContain('logStep');
    expect(
      (await one('sum(count_over_time({a="b"}[$__interval]))', { ...loki, resolution: 5 })).codes,
    ).toContain('logStep');
    expect((await one('sum(count_over_time({a="b"}[5m]))', { ...loki, step: '5m' })).verdict).toBe(
      'exact',
    );
    expect((await one('rate(x[$__interval])', { interval: '$foo' })).codes).toContain(
      'minStepUnsure',
    );
    expect((await one('rate(x[5m])', { interval: '$foo' })).verdict).toBe('exact');
    expect(await one('sum(x)', { exemplar: true })).toMatchObject({
      verdict: 'exact',
      codes: ['exemplars'],
    });
  });
  it('the text of a value', async () => {
    const v = vars({ name: 'v', type: 'custom', query: 'one : 1' });
    expect(
      (await convert(panel('timeseries', [target('A', 'sum(x{a="${v.text}"})')]), v)).codes,
    ).toContain('format');
    expect(
      (await convert(panel('timeseries', [target('A', 'sum(x{a="${v.value}"})')]), v)).codes,
    ).not.toContain('format');
  });
});

describe('a built-in or unknown variable with a format or a member', () => {
  const one = (expr: string, title = 'P'): ReturnType<typeof convert> =>
    convert({ ...panel('timeseries', [target('A', expr)]), title }, vars());
  it.each(['__interval', '__rate_interval'])('%s: the plain macro', async (name) => {
    const r = await one(`sum(rate(x[\${${name}:raw}]))`);
    expect([r.texts[0], r.codes, r.verdict]).toEqual([`sum(rate(x[\${${name}}]))`, [], 'exact']);
  });
  it.each([
    ['sum(x) > ${__from:date:seconds}', ['format', 'macro']],
    ['sum(x{a="${__org.id}"})', ['format', 'macro']],
    ['sum(x{a="${__user.login}"})', ['format', 'macro']],
    ['sum(x{a="${zz:csv}"})', ['format', 'unknownVariable']],
  ])('%s: said, and not exact', async (expr, codes) => {
    const r = await one(expr);
    expect(r.codes).toEqual(expect.arrayContaining(codes));
    expect(r.verdict).toBe('approximated');
  });
  it('a title with one says so, and what isn’t known in brackets stays', async () => {
    expect((await one('sum(x)', 'Of ${zz:csv}')).codes).toContain('titleVariable');
    expect((await one('sum(x{a="[[zz:csv]]"})')).texts[0]).toBe('sum(x{a="[[zz:csv]]"})');
  });
});

it('21: a filter that names a variable', async () => {
  const list = vars(
    { name: 'job', type: 'custom', query: 'a' },
    { name: 'v', type: 'query', query: 'label_values(up, pod)', regex: '/$job-.*/' },
  );
  const r = await convert(panel('timeseries', [target('A', 'sum(x{pod="$v"})')]), list, {
    v: ['a-1'],
  });
  expect(r.report.variables[1]?.notes.map((n) => n.code)).toEqual(['varFilterDropped']);
  expect(r.spec.variables?.[0]?.query?.text).toBe('label_values(up, pod)');
});

it('22: the notes of every part', async () => {
  const targets = 'ABCDE'.split('').map((r) => target(r, `sum(${r})`));
  const o = {
    matcher: { id: 'byFrameRefID', options: 'E' },
    properties: [{ id: 'custom.transform', value: 'constant' }],
  };
  expect((await convert(panel('timeseries', targets, field({}, [o])))).codes).toContain(
    'overrideValues',
  );
});

it('23: a repeat for each data source, or for a variable that no query has', async () => {
  const p = panel('timeseries', [target('A', 'sum(x)')], { repeat: 'ds', datasource: '$ds' });
  expect(
    (await convert(p, vars({ name: 'ds', type: 'datasource', query: 'prometheus' }))).codes,
  ).toContain('repeat');
  const title = panel('timeseries', [target('A', 'sum(x)')], { repeat: 'v' });
  const r = await convert(title, vars({ name: 'v', type: 'custom', query: 'a,b', multi: true }));
  expect([r.verdict, r.codes]).toEqual(['exact', ['repeatSame']]);
});

it('24: two queries of one letter', async () => {
  const r = await convert(panel('timeseries', [target('A', 'sum(x)'), target('A', 'sum(y)')]));
  expect([r.verdict, r.texts]).toEqual(['exact', ['sum(x)', 'sum(y)']]);
});

it('25: panels of another source of metrics', async () => {
  const p = (id: number, uid: string): Json => ({
    ...panel('timeseries', [target('A', 'sum(x)')]),
    id,
    datasource: { type: 'prometheus', uid },
  });
  const ds = { name: 'ds', type: 'datasource', query: 'prometheus', current: { value: 'a' } };
  const r = await convert([p(1, 'a'), p(2, 'b'), p(3, 'a'), p(4, '$ds')], vars(ds));
  expect(r.report.panels.map((x) => x.verdict)).toEqual([
    'exact',
    'approximated',
    'exact',
    'exact',
  ]);
  expect(r.report1(1).notes.map((n) => n.code)).toEqual(['otherSource']);
});

it('27: rows of the oldest files', async () => {
  const row = (id: number, more: Json): Json => ({
    panels: [{ ...panel('graph', [target('A', 'sum(x)')]), id }],
    ...more,
  });
  const r = await readSource(
    JSON.stringify({
      title: 'T',
      rows: [row(1, { title: 'One', showTitle: true, collapse: true }), row(2, { title: 'Two' })],
    }),
  );
  if (!r.ok) throw new Error(r.code);
  const [b] = convertBoard(r.board, new Map());
  expect(b?.spec.sections.map((s) => [s.title, s.collapsed, s.panels.length])).toEqual([
    ['One', true, 1],
    ['Two', false, 1],
  ]);
});

describe('variables', () => {
  it('29: one that is never refreshed keeps its saved list', async () => {
    const v = {
      name: 'v',
      type: 'query',
      query: 'label_values(up, pod)',
      refresh: 0,
      options: [{ value: 'old' }, { value: 'b' }],
      current: { value: 'old' },
    };
    const r = await convert(panel('timeseries', [target('A', 'sum(x{pod="$v"})')]), vars(v), {
      v: ['b', 'new'],
    });
    expect(r.spec.variables?.[0]).toMatchObject({
      kind: 'custom',
      values: ['old', 'b'],
      default: ['old'],
    });
  });
  it('30: all that is picked is written in when there are too many', async () => {
    const list = Array.from({ length: 33 }, (_, i): Json => ({
      name: `v${String(i)}`,
      type: 'query',
      query: 'label_values(up, pod)',
      multi: true,
      includeAll: i === 32,
      current: { value: i === 32 ? '$__all' : ['a.1', 'b'] },
    }));
    const text = `sum(x{${list.map((_, i) => `l${String(i)}=~"$v${String(i)}"`).join(',')}})`;
    const answers = Object.fromEntries(list.map((_, i) => [`v${String(i)}`, ['a.1', 'b', 'c']]));
    const got = await convert(panel('timeseries', [target('A', text)]), vars(...list), answers);
    expect(got.texts[0]).toContain('l32=~"(a\\\\.1|b|c)"');
    const two = await convert(
      panel('timeseries', [target('A', text)]),
      vars(...[...list].reverse()),
      answers,
    );
    expect(two.texts[0]).toContain('l0=~"(a\\\\.1|b)"');
  });
  it('no series has the label at all: what the source finds, said as info', async () => {
    const v = vars({ name: 'v', type: 'query', query: 'label_values(up, cluster)' });
    const p = (l: string) => panel('timeseries', [target('A', `sum(x{${l}="$v"})`)]);
    const none = { v: [], 'v (label)': [] };
    expect(await convert(p('cluster'), v, none)).toMatchObject({ verdict: 'exact' });
    expect((await convert(p('cluster'), v, { v: [], 'v (label)': ['c'] })).verdict).toBe(
      'approximated',
    );
    expect((await convert(p('cluster'), v, { v: [], 'v (label)': null })).verdict).toBe(
      'approximated',
    );
    // In a matcher of another label nobody has asked.
    expect((await convert(p('other'), v, none)).verdict).toBe('approximated');
    const r = await convert(p('cluster'), v, none);
    expect(variableQuestions(r.source, new Map([['v', []]])).map((q) => [q.name, q.query])).toEqual(
      [['v (label)', 'label_values(cluster)']],
    );
  });
});

it('31: a dollar in a legend stays one', async () => {
  const targets = 'ABCDE'
    .split('')
    .map((r) => target(r, `sum(${r})`, { legendFormat: 'US$5 $x ${1}' }));
  const r = await convert(panel('timeseries', targets));
  expect(r.codes).toContain('packed');
  // `$$` for label_replace, neither of them for the planner.
  expect(r.texts[0]).toContain('"US\\x24\\x245 \\x24\\x24x \\x24\\x24{1}"');
});

it('32: a name ends where the source ends it', () => {
  const plan = { as: 'variable', several: false, bare: false, empty: false, fixed: false } as const;
  const plans = new Map([
    ['v', { ...plan, name: 'v', value: 'x' }],
    ['sep', { ...plan, as: 'text' as const, name: 'sep', value: '', fixed: true }],
  ]);
  expect(convertText('sum(x{a="$v${sep}db"})', 'promql', plans, NO_EXTRAS, '').text).toBe(
    'sum(x{a="${v}db"})',
  );
});

it('33: overrides over the limit are counted', async () => {
  const os = Array.from({ length: 32 }, (_, i) => ({
    matcher: { id: 'byName', options: `s${String(i)}` },
    properties: [{ id: 'unit', value: 's' }],
  }));
  const r = await convert(
    panel('timeseries', [target('A', 'sum(x)')], field({ displayName: 'N' }, os)),
  );
  expect(r.vis.fields?.overrides).toHaveLength(32);
  expect(r.codes).toContain('overridesCut');
});

it('34: the log store of a family of plugins, with a language of its own', async () => {
  const r = await convert({
    ...panel('logs', [target('A', '{a="b"} x')]),
    datasource: { type: 'victoriametrics-logs-datasource' },
  });
  expect(r.verdict).toBe('missing');
});

it('a query in the form of a table on a kind that shows one value', async () => {
  // All rows are one field there, of which one value is shown; here each series has its own.
  const r = await convert(
    panel('stat', [target('A', 'sum by (a) (x)', TABLE)], field({ thresholds: STEPS })),
  );
  expect(r.codes).toContain('tableRows');
});
