/** Panels (#888 M2, M5; VIZ-060, VIZ-062), and the leading rule: never exact when something may differ. */
import { describe, expect, it } from 'vitest';
import type { DataPanelSpec } from '../api/types';
import { checkBoardSpec } from '../boards/spec';
import { convertBoard, type Answers } from './convert';
import { readSource } from './read';
import type { ImportReport } from './report';

const PROM = { type: 'prometheus', uid: 'm' };
const target = (refId: string, expr: string, more: object = {}) => ({ refId, expr, ...more });
const panel = (type: string, targets: readonly object[], more: object = {}) => ({
  id: 1,
  title: 'P',
  type,
  gridPos: { x: 0, y: 0, w: 12, h: 8 },
  datasource: PROM,
  targets,
  ...more,
});

async function convert(
  p: object | readonly object[],
  more: object = {},
  answers: Answers = new Map(),
) {
  const r = await readSource(
    JSON.stringify({
      uid: 'u',
      title: 'T',
      schemaVersion: 39,
      panels: Array.isArray(p) ? p : [p],
      ...more,
    }),
  );
  if (!r.ok) throw new Error(r.code);
  const boards = convertBoard(r.board, answers);
  for (const b of boards) expect(checkBoardSpec(b.spec)).toEqual([]);
  const [first] = boards;
  if (first === undefined) throw new Error('no board');
  return { ...first, boards };
}
const codes = (r: ImportReport): string[] => (r.panels[0]?.notes ?? []).map((n) => n.code);
const list = (...v: object[]) => ({ templating: { list: v } });

describe('unknown kinds', () => {
  it('a plugin is a table of its queries', async () => {
    const { spec, report } = await convert(panel('acme-panel', [target('A', 'sum by (a) (x)')]));
    expect(spec.panels[0]).toMatchObject({
      title: 'P',
      grid: { x: 0, y: 0, w: 6, h: 6 },
      vis: { kind: 'table' },
      query: { text: 'sum by (a) (x)' },
    });
    expect(report.panels[0]).toMatchObject({
      verdict: 'approximated',
      notes: [{ code: 'otherKind', args: { kind: 'acme-panel' } }],
    });
  });

  it('a query that can’t run here is kept as text, in its place', async () => {
    const sql = {
      id: 1,
      title: 'Rows',
      type: 'table',
      gridPos: { x: 12, y: 0, w: 12, h: 8 },
      datasource: { type: 'mysql' },
      targets: [{ refId: 'A', rawSql: 'SELECT 1' }],
    };
    const { spec, report } = await convert(sql);
    expect(spec.panels[0]).toMatchObject({
      title: 'Rows',
      grid: { x: 6, y: 0, w: 6, h: 6 },
      vis: { kind: 'text', options: { mode: 'code', language: 'sql' } },
    });
    expect(spec.panels[0]?.vis.options?.content).toContain('SELECT 1');
    expect(report.panels[0]).toMatchObject({ verdict: 'missing', queries: ['SELECT 1'] });
  });
});

describe('never exact when unsure', () => {
  const steps = (...xs: (readonly [number | null, string])[]) => ({
    fieldConfig: {
      defaults: {
        thresholds: { mode: 'absolute', steps: xs.map(([value, color]) => ({ value, color })) },
      },
      overrides: [],
    },
    options: { colorMode: 'value' },
  });
  const custom = (c: object, more: object = {}) => ({
    fieldConfig: { defaults: { custom: c, ...more }, overrides: [] },
  });
  const x = [target('A', 'sum(x)')];
  const table = { format: 'table', instant: true };
  /** One panel for each rule that approximates; `list` for its variables, `code` for the note that says why. */
  const rows: [string, string, object, object?][] = [
    ['another kind', 'otherKind', panel('acme', x)],
    ['its own time', 'panelTime', panel('stat', x, { ...steps([null, 'green']), timeFrom: '1d' })],
    ['a shifted time', 'panelTime', panel('timeseries', x, { timeShift: '1w' })],
    ['a status history', 'statusHistory', panel('status-history', x)],
    ['a heatmap of raw series', 'heatmapRaw', panel('heatmap', x)],
    ['states by thresholds', 'stateColours', panel('state-timeline', x)],
    ['histograms of each series', 'histogramOption', panel('histogram', x)],
    ['bars of each series', 'barsBySeries', panel('barchart', x)],
    [
      'small slices joined',
      'overrideValues',
      panel('acme-piechart-panel', x, { combine: { threshold: 0.1 } }),
    ],
    [
      'a calculation we lack',
      'reducer',
      panel('stat', x, {
        ...steps([null, 'green']),
        options: { colorMode: 'none', reduceOptions: { calcs: ['stdDev'] } },
      }),
    ],
    [
      'a sum over the points',
      'reducerPoints',
      panel('stat', x, { options: { colorMode: 'none', reduceOptions: { calcs: ['sum'] } } }),
    ],
    [
      'every row',
      'allValues',
      panel('stat', x, { options: { colorMode: 'none', reduceOptions: { values: true } } }),
    ],
    [
      'some fields',
      'fieldFilter',
      panel('stat', x, { options: { colorMode: 'none', reduceOptions: { fields: '/a/' } } }),
    ],
    ['no thresholds in the file', 'thresholdDefault', panel('stat', x)],
    [
      'colours without a state',
      'thresholdColours',
      panel('gauge', x, steps([null, 'blue'], [5, 'red'])),
    ],
    ['always red', 'thresholdsConstant', panel('stat', x, steps([null, 'red']))],
    [
      'up and down',
      'thresholdsDropped',
      panel('gauge', x, steps([null, 'green'], [1, 'red'], [2, 'green'])),
    ],
    ['an edge of 0', 'thresholdZero', panel('gauge', x, steps([null, 'red'], [0, 'green']))],
    [
      'a falling band',
      'thresholdBand',
      panel(
        'timeseries',
        x,
        custom(
          { thresholdsStyle: { mode: 'area' } },
          steps([null, 'red'], [5, 'green']).fieldConfig.defaults,
        ),
      ),
    ],
    [
      'a line coloured by state',
      'thresholdsUnread',
      panel(
        'timeseries',
        x,
        custom(
          {},
          {
            color: { mode: 'thresholds' },
            ...steps([null, 'green'], [5, 'red']).fieldConfig.defaults,
          },
        ),
      ),
    ],
    [
      'texts for values',
      'mappings',
      panel('gauge', x, {
        fieldConfig: {
          defaults: {
            mappings: [{ type: 'special', options: { match: 'nan', result: { text: 'none' } } }],
            thresholds: steps([null, 'green']).fieldConfig.defaults.thresholds,
          },
        },
      }),
    ],
    ['a date', 'unitTime', panel('timeseries', x, custom({}, { unit: 'dateTimeAsIso' }))],
    [
      'a series out of the shares of a stack',
      'overrideValues',
      panel('timeseries', x, {
        fieldConfig: {
          defaults: { custom: { stacking: { mode: 'percent' } } },
          overrides: [
            {
              matcher: { id: 'byName', options: 'a' },
              properties: [{ id: 'custom.stacking', value: {} }],
            },
          ],
        },
      }),
    ],
    [
      'an instant query over time',
      'instantOnLine',
      panel('timeseries', [target('A', 'sum(x)', { instant: true })]),
    ],
    [
      'instant and range',
      'instantMixed',
      panel('stat', [target('A', 'sum(x)', { instant: true }), target('B', 'sum(y)')], {
        options: { colorMode: 'none' },
      }),
    ],
    [
      'a minimum step between two of the ladder',
      'minStepUsed',
      panel('timeseries', [target('A', 'rate(x[$__rate_interval])', { interval: '45s' })]),
    ],
    [
      'a minimum step under a scrape',
      'minStepRange',
      panel('timeseries', [target('A', 'rate(x[$__interval])')], { interval: '10s' }),
    ],
    [
      'a step factor',
      'stepFactor',
      panel('timeseries', [target('A', 'rate(x[$__interval])', { intervalFactor: 2 })]),
    ],
    ['a macro we lack', 'macro', panel('timeseries', [target('A', 'sum(x) * $__interval_ms')])],
    [
      'a format',
      'format',
      panel('timeseries', [target('A', 'sum(x{a=~"${v:csv}"})')]),
      list({ name: 'v', type: 'custom', query: 'a' }),
    ],
    [
      'an unknown variable',
      'unknownVariable',
      panel('timeseries', [target('A', 'sum(x{a="$v"})')]),
    ],
    [
      'a value written in',
      'valueWritten',
      panel('timeseries', [target('A', 'sum by ($v) (x)')]),
      list({ name: 'v', type: 'custom', query: 'a,b' }),
    ],
    [
      'five queries',
      'split',
      panel(
        'timeseries',
        'ABCDE'.split('').map((r) => target(r, `sum(${r})`)),
      ),
    ],
    [
      'five queries with names',
      'packed',
      panel(
        'timeseries',
        'ABCDE'.split('').map((r) => target(r, `sum(${r})`, { legendFormat: r })),
      ),
    ],
    [
      'a stack in parts',
      'unstacked',
      panel(
        'timeseries',
        'ABCDE'.split('').map((r) => target(r, `sum(${r})`)),
        custom({ stacking: { mode: 'normal' } }),
      ),
    ],
    [
      'math',
      'expression',
      panel('timeseries', [
        ...x,
        { refId: 'B', datasource: { type: '__expr__' }, type: 'math', expression: '$A * 2' },
      ]),
    ],
    [
      'math that we lack',
      'expressionDropped',
      panel('timeseries', [
        ...x,
        { refId: 'B', datasource: { type: '__expr__' }, type: 'resample', expression: 'A' },
      ]),
    ],
    [
      'a query of another language',
      'queryDropped',
      panel('timeseries', [
        ...x,
        { refId: 'B', datasource: { type: 'mysql' }, rawSql: 'SELECT 1' },
      ]),
    ],
    [
      'a repeated panel',
      'repeat',
      panel('timeseries', [target('A', 'sum by (a) (x{a="$v"})')], { repeat: 'v' }),
      list({ name: 'v', type: 'custom', query: 'a,b', multi: true }),
    ],
    [
      'a total of a repeat',
      'repeatTotal',
      panel('timeseries', [target('A', 'sum(x{a="$v"})')], { repeat: 'v' }),
      list({ name: 'v', type: 'custom', query: 'a,b', multi: true }),
    ],
    [
      'a transformation',
      'transformation',
      panel('timeseries', x, { transformations: [{ id: 'calculateField', options: {} }] }),
    ],
    [
      'a join by more',
      'joinKey',
      panel(
        'table',
        [target('A', 'sum by (a, b) (x)', table), target('B', 'sum by (a, b) (y)', table)],
        { transformations: [{ id: 'joinByField', options: { byField: 'a' } }] },
      ),
    ],
    [
      'a join that merges',
      'joinMerged',
      panel('table', [target('A', 'sum by (a) (x)', table), target('B', 'y', table)], {
        transformations: [{ id: 'joinByField', options: { byField: 'a' } }],
      }),
    ],
    [
      'rows of two queries',
      'rowsAfter',
      panel('table', [target('A', 'sum(x)', table), target('B', 'sum(y)', table)]),
    ],
    [
      'units of rows that share a column',
      'columnUnits',
      panel('table', [target('A', 'sum by (a) (x)', table), target('B', 'sum by (a) (y)', table)], {
        fieldConfig: {
          defaults: {},
          overrides: [
            {
              matcher: { id: 'byName', options: 'Value #A' },
              properties: [{ id: 'unit', value: 's' }],
            },
          ],
        },
      }),
    ],
    [
      'an approximated variable',
      'variable',
      panel('timeseries', [target('A', 'sum(x{a="$v", b=~"$v"})')]),
      list({ name: 'v', type: 'textbox', query: 'a' }),
    ],
    [
      'a variable that was not checked',
      'variable',
      panel('timeseries', [target('A', 'sum(x{a="$v"})')]),
      list({ name: 'v', type: 'query', query: 'label_values(a)' }),
    ],
  ];
  it.each(rows)('%s', async (_name, code, p, more) => {
    const { report } = await convert(p, more);
    expect(codes(report)).toContain(code);
    expect(report.panels[0]?.verdict).toBe('approximated');
    expect(report.verdicts).toEqual({ exact: 0, approximated: 1, missing: 0 });
  });

  it('and exact when nothing does, a lost detail counted apart', async () => {
    const stat = panel('stat', x, {
      ...steps([null, 'green'], [5, 'red']),
      description: 'why <b>so</b>',
    });
    const { report } = await convert(stat);
    expect(report.panels[0]).toMatchObject({
      verdict: 'exact',
      notes: [{ code: 'descriptionHtml', level: 'look' }],
    });
    expect(report).toMatchObject({ verdicts: { exact: 1, approximated: 0, missing: 0 }, look: 1 });
  });
});

// unit:import-description (VIZ-152, board spec v40): what a panel shows, in words.
describe('descriptions', () => {
  const PLAIN = panel('timeseries', [target('A', 'sum(x)')]);
  const of = async (description: string, more: object = {}, vars: object[] = []) => {
    const got = await convert({ ...PLAIN, ...more, description }, list(...vars));
    return {
      text: got.spec.panels[0]?.description,
      // The notes that the panel has without one say nothing of it.
      codes: codes(got.report).filter((c) => /descr|text|link/i.test(c)),
      ...got,
    };
  };

  it('a text a board can hold comes over as it is, without a note', async () => {
    const md = 'The **95th** percentile, see [runbook](https://a.test/x).\n\n- one\n-\ttwo';
    const { text, report } = await of(md);
    expect(text).toBe(md);
    expect(report.panels[0]).toMatchObject({ verdict: 'exact', notes: [] });
    expect(await of('  \n ')).toMatchObject({ text: undefined, codes: [] });
    expect((await convert(PLAIN)).spec.panels[0]).not.toHaveProperty('description');
  });

  it('line ends and controls: nothing that makes the board invalid', async () => {
    const got = await of('a\r\nb\rc\u0007\u0000\u0085\td\ud800\n');
    expect(got).toMatchObject({ text: 'a\nb\nc\td\ufffd', codes: [] });
  });

  it('HTML stays as text and is said; an embedded page becomes a link', async () => {
    const html = 'Over <b>9</b> is bad';
    expect(await of(html)).toMatchObject({ text: html, codes: ['descriptionHtml'] });
    const page = await of('<iframe src="https://a.test/p"></iframe>');
    expect(page.text).toContain('](<https://a.test/p>)');
    expect(page.codes.sort()).toEqual(['descriptionHtml', 'textFrames']);
  });

  it('a credential goes, and is said', async () => {
    const got = await of('[a](https://me:pw@a.test/x?token=abc&b=1)');
    expect(got.text).toBe('[a](https://a.test/x?token=…&b=1)');
    expect(got.codes).toEqual(['linkCredentials']);
    expect(JSON.stringify(got.report)).not.toMatch(/abc|me:pw/);
  });

  it('over 2,000 characters: cut, and said', async () => {
    const whole = await of('🛎'.repeat(2000));
    expect(whole).toMatchObject({ text: '🛎'.repeat(2000), codes: [] });
    const cut = await of('🛎'.repeat(2001));
    expect(cut).toMatchObject({ text: `${'🛎'.repeat(1999)}…`, codes: ['descriptionCut'] });
  });

  it('a variable that the board has stays one; any other is what it has picked', async () => {
    const svc = { name: 'svc', type: 'custom', query: 'a,b', current: { value: 'a' } };
    const uses = { targets: [target('A', 'sum(x{s="$svc"})')] };
    const got = await of('Of $svc, ${svc:csv} and [[svc]], not $5 or $other', uses, [svc]);
    expect(got.spec.variables?.[0]?.name).toBe('svc');
    expect(got.text).toBe('Of $svc, ${svc} and ${svc}, not $5 or $other');
    // No query uses it: the board doesn't have it.
    const fixed = { name: 'env', type: 'constant', query: 'prod' };
    expect((await of('In $env', {}, [fixed])).text).toBe('In prod');
  });

  it('a split panel has it on its first part', async () => {
    const targets = Array.from({ length: 6 }, (_, i) =>
      target(String.fromCharCode(65 + i), `m${String(i)}`),
    );
    const { spec } = await of('Why', { targets });
    expect(spec.panels.length).toBeGreaterThan(1);
    expect(spec.panels.map((p) => p.description)).toEqual([
      'Why',
      ...spec.panels.slice(1).map(() => undefined),
    ]);
  });

  it('a text panel, a list of boards and a panel that can’t be converted have theirs too', async () => {
    const content = { options: { mode: 'markdown', content: 'x' }, targets: [] };
    expect((await of('Why', { type: 'text', ...content })).text).toBe('Why');
    expect((await of('Why', { type: 'dashlist', targets: [] })).text).toBe('Why');
    expect((await of('Why', { targets: [] })).text).toBe('Why');
  });
});

describe('data sources', () => {
  const run = async (datasource: unknown, expr: string, vars: object[] = []) => {
    const { spec, report } = await convert(
      { ...panel('timeseries', [target('A', expr)]), datasource },
      list(...vars),
    );
    return spec.panels[0]?.query?.lang ?? report.panels[0]?.verdict;
  };
  it('by type, by variable, by name, or by the query', async () => {
    const chosen = (query: string) => [{ name: 'ds', type: 'datasource', query }];
    expect(await run({ type: 'loki', uid: 'x' }, '{a="b"}')).toBe('logql');
    expect(await run('$ds', 'sum(rate({a="b"}[1m]))', chosen('loki'))).toBe('logql');
    expect(await run({ uid: '${ds}' }, 'up', chosen('prometheus'))).toBe('promql');
    expect(await run('Loki', 'sum(rate({a="b"}[1m]))')).toBe('logql');
    expect(await run(null, '{a="b"} |= "x"')).toBe('logql');
    expect(await run(null, 'up')).toBe('promql');
    expect(await run({ type: 'influxdb' }, 'x')).toBe('missing');
  });

  it('more than one of metrics is said of the board', async () => {
    const two = [
      panel('timeseries', [target('A', 'x')]),
      {
        ...panel('timeseries', [target('A', 'x')]),
        id: 2,
        datasource: { type: 'prometheus', uid: 'other' },
      },
    ];
    expect((await convert(two)).report.board.map((n) => n.code)).toEqual(['sources']);
  });
});

it('variables go when no query uses them, also through another; more than 32 are written in', async () => {
  const vs = [
    { name: 'a', type: 'custom', query: '1' },
    { name: 'b', type: 'query', query: 'label_values(x{a="$a"}, b)' },
    { name: 'c', type: 'query', query: 'label_values(x{b="$b"}, c)' },
    { name: 'd', type: 'custom', query: '1' },
  ];
  const got = await convert(
    panel('timeseries', [target('A', 'sum(x{b="$b", d="${d:csv}"})')], { title: '$d' }),
    list(...vs),
    new Map([
      ['b', ['1']],
      ['c', ['1']],
    ]),
  );
  expect(got.spec.variables?.map((v) => v.name)).toEqual(['a', 'b', 'd']);
  expect(got.report.variables.map((v) => [v.name, v.panels, v.notes.map((n) => n.code)])).toEqual([
    ['a', 0, []],
    ['b', 1, []],
    ['c', 0, ['varUnused']],
    ['d', 1, []],
  ]);
  const many = Array.from({ length: 40 }, (_, i) => ({
    name: `v${String(i)}`,
    type: 'custom',
    query: `x${String(i)}`,
  }));
  const all = await convert(
    panel('timeseries', [
      target('A', `sum(x{${many.map((v) => `${v.name}="$${v.name}"`).join(', ')}})`),
    ]),
    list(...many),
  );
  expect(all.spec.variables).toHaveLength(32);
  expect(all.spec.panels[0]).toMatchObject({
    query: { text: expect.stringContaining('v31="$v31", v32="x32"') as string },
  });
  expect(
    all.report.variables.filter((v) => v.notes.some((n) => n.code === 'varTooMany')),
  ).toHaveLength(8);
});

it('a file with more panels than a board holds becomes several boards', async () => {
  const many = Array.from({ length: 450 }, (_, i) => ({
    ...panel('timeseries', [target('A', 'sum(x)')]),
    id: i + 1,
    gridPos: { x: 0, y: i * 8, w: 24, h: 8 },
  }));
  const { boards } = await convert(many);
  expect(
    boards.map((b) => [
      b.spec.title,
      b.spec.panels.length + b.spec.sections.reduce((n, s) => n + s.panels.length, 0),
    ]),
  ).toEqual([
    ['T (1)', 200],
    ['T (2)', 200],
    ['T (3)', 50],
  ]);
  expect(boards.map((b) => b.report.panels.length)).toEqual([200, 200, 50]);
  const rows = Array.from({ length: 120 }, (_, i) => ({
    id: i + 1,
    type: 'row',
    title: `R${String(i)}`,
    gridPos: { x: 0, y: i, w: 24, h: 1 },
    panels: [],
  }));
  expect((await convert(rows)).boards.map((b) => b.spec.sections.length)).toEqual([50, 50, 20]);
});

it('a setting that nothing reads is named, and one that says nothing is not', async () => {
  const options = {
    colorMode: 'none',
    justifyMode: 'center',
    text: {},
    wideLayout: true,
    madeUp: 3,
  };
  const fieldConfig = { defaults: { custom: { axisGridShow: true, axisWidth: 5 } }, overrides: [] };
  const { report } = await convert(
    panel('stat', [target('A', 'sum(x)')], { options, fieldConfig }),
    { graphTooltip: 1, weekStart: 'monday' },
  );
  expect(report.panels[0]?.notes).toMatchObject([
    { code: 'settingValues', args: { what: 'madeUp 3' } },
    { code: 'lineOption', args: { what: 'justifyMode center' } },
  ]);
  expect(report.board).toMatchObject([
    { code: 'boardSettings', args: { what: 'graphTooltip, weekStart' } },
  ]);
});

it('old kinds: a label shown as a value, a limit that is no number, texts of a table', async () => {
  const x = [target('A', 'sum(x)')];
  const stat = await convert(
    panel('singlestat', x, { valueName: 'current', tableColumn: 'version' }),
  );
  expect(stat.report.panels[0]?.notes).toMatchObject([
    { code: 'fieldFilter', args: { fields: 'version' } },
  ]);
  const avg = await convert(panel('singlestat', x, { maxDataPoints: 1 }));
  expect(codes(avg.report)).toEqual(['reducerPoints']);
  const graph = await convert(
    panel('graph', x, {
      yaxes: [{ min: 'auto' }, { label: 'errors' }],
      seriesOverrides: [{ alias: 'e', yaxis: 2 }],
      fill: 0,
    }),
  );
  expect(graph.report.panels[0]?.notes).toMatchObject([
    { code: 'lineOption', args: { what: 'yaxes[1], min auto' } },
  ]);
  const table = await convert(
    panel('table-old', [target('A', 'sum by (a) (x)', { instant: true })], {
      styles: [
        {
          pattern: 'Value',
          type: 'string',
          mappingType: 1,
          valueMaps: [{ text: 'up', value: '1' }],
          link: true,
        },
      ],
    }),
  );
  expect(codes(table.report)).toEqual(['columnOption', 'columnOption']);
  expect((table.spec.panels[0] as DataPanelSpec).vis.fields?.overrides?.[0]?.set.mappings).toEqual([
    { match: { kind: 'value', value: 1 }, text: 'up' },
  ]);
});

// #565 part C (board spec v39): what the settings of single tiles and bars become, end to end.
describe('settings of single tiles and bars', () => {
  const own = (options: string, ...properties: object[]) => ({
    matcher: { id: 'byName', options },
    properties,
  });
  const steps = {
    mode: 'absolute',
    steps: [
      { value: null, color: 'green' },
      { value: 80, color: 'red' },
    ],
  };
  const gauge = (unit: string, more: object = {}) =>
    panel('gauge', [target('A', 'x', { legendFormat: '{{a}}' })], {
      fieldConfig: {
        defaults: { unit, decimals: 1, thresholds: steps, ...more },
        overrides: [own('mem', { id: 'unit', value: 'bytes' })],
      },
    });
  const said = (r: ImportReport) =>
    (r.panels[0]?.notes ?? [])
      .filter((n) => n.code.startsWith('override') || n.code === 'decimals')
      .map((n) => [n.code, n.args?.['what']]);

  it('a gauge keeps decimals and a unit of its own', async () => {
    const { spec, report } = await convert(gauge('short'));
    expect(spec.panels[0]?.vis.fields).toEqual({
      defaults: { decimals: 1 },
      overrides: [{ match: { by: 'name', name: 'mem' }, set: { unit: { id: 'bytes' } } }],
    });
    expect(said(report)).toEqual([]);
  });

  it('thresholds and limits that do not reach a tile of another unit are said', async () => {
    const { report } = await convert(gauge('percent', { max: 90 }));
    expect(said(report)).toEqual([
      ['overrideValues', 'thresholds of another unit'],
      ['overrideDropped', 'limits of another unit'],
    ]);
    expect(report.panels[0]?.verdict).toBe('approximated');
    expect(said((await convert(gauge('decbytes', { max: 90 }))).report)).toEqual([]);
  });

  it.each(['gauge', 'bargauge', 'stat'])(
    'thresholds in percent are of a series’ own limits on a %s too (code review C1, 1; T28-003)',
    async (type) => {
      const of = async (mode: string, ...properties: object[]) =>
        (
          await convert(
            panel(type, [target('A', 'x', { legendFormat: '{{a}}' })], {
              fieldConfig: {
                defaults: { unit: 'percent', min: 0, max: 100, thresholds: { ...steps, mode } },
                overrides: [own('b', ...properties)],
              },
            }),
          )
        ).report;
      const report = await of('percentage', { id: 'max', value: 1000 });
      expect(said(report)).toEqual([]);
      expect(report.panels[0]?.verdict).toBe('exact');
      expect(said(await of('percentage', { id: 'min', value: 10 }))).toEqual([]);
      // Of 200 to 100 there is no percent.
      expect(said(await of('percentage', { id: 'min', value: 200 }))).toEqual([
        ['overrideValues', 'thresholds in percent of its own limits'],
      ]);
      // Steps that are values, and a series without limits of its own, are kept as they are.
      expect(said(await of('absolute', { id: 'max', value: 1000 }))).toEqual([]);
      expect(said(await of('percentage', { id: 'decimals', value: 1 }))).toEqual([]);
    },
  );

  it('and on a line, where its thresholds are drawn (code review C2, 2)', async () => {
    const of = async (style: string, mode: string) =>
      (
        await convert(
          panel('timeseries', [target('A', 'x', { legendFormat: '{{a}}' })], {
            fieldConfig: {
              defaults: {
                unit: 'percent',
                min: 0,
                max: 100,
                thresholds: { ...steps, mode },
                custom: { thresholdsStyle: { mode: style } },
              },
              overrides: [own('b', { id: 'max', value: 1000 })],
            },
          }),
        )
      ).report;
    const lost = ['overrideValues', 'thresholds in percent of its own limits'];
    expect(said(await of('line', 'percentage'))).toEqual([lost]);
    expect((await of('line', 'percentage')).panels[0]?.verdict).toBe('approximated');
    expect(said(await of('line', 'absolute'))).toEqual([]);
    expect(said(await of('off', 'percentage'))).toEqual([]);
  });

  it('the bars of a table’s rows keep the decimals of all, and drop what is of a column', async () => {
    const { spec, report } = await convert(
      panel('barchart', [target('A', 'sum by (a) (x)', { format: 'table', instant: true })], {
        options: { xField: 'a' },
        fieldConfig: {
          defaults: { decimals: 2 },
          overrides: [own('Value', { id: 'displayName', value: 'Total' })],
        },
      }),
    );
    expect(spec.panels[0]?.vis.fields).toEqual({ defaults: { decimals: 2 } });
    expect(said(report)).toEqual([['overrideDropped', 'displayName']]);
  });
});

// #888 part D1: the series overrides of the old graph as styles that v34 holds.
describe('an old graph: the styles of its series', () => {
  const graph = async (more: object) => {
    const { spec, report } = await convert(panel('graph', [target('A', 'sum(x)')], more));
    const { fields, axes, options } = spec.panels[0]?.vis ?? {};
    return { fields, axes, options, notes: report.panels[0]?.notes ?? [] };
  };
  const own = async (o: object, more: object = {}) => {
    const got = await graph({ ...more, seriesOverrides: [{ alias: 'a', ...o }] });
    return [got.fields?.overrides?.[0]?.set.style, ...got.notes.map((n) => n.code)];
  };

  it.each<[object, object, object]>([
    [{ transform: 'negative-Y' }, {}, { transform: 'negativeY' }],
    [{ stack: false }, { stack: true }, { stack: 'none' }],
    [{ stack: 'B' }, {}, { stack: 'normal', stackGroup: 'B' }],
    [{ fill: 0 }, {}, { fillOpacity: 0 }],
    [{ fill: 3, linewidth: 2 }, {}, { fillOpacity: 30, lineWidth: 2 }],
    [{ dashes: true, spaceLength: 4 }, {}, { lineStyle: 'dash', dash: [10, 4] }],
    [{ dashes: false }, { dashes: true }, { lineStyle: 'solid' }],
    [{ points: true, pointradius: 3 }, {}, { showPoints: 'always', pointSize: 6 }],
    [{ bars: true, lines: false }, {}, { drawStyle: 'bars', fillOpacity: 100, lineWidth: 0 }],
    [{ lines: true }, { lines: false }, { drawStyle: 'line', lineWidth: 1 }],
    [{ linewidth: 4, lines: true }, { lines: false }, { drawStyle: 'line', lineWidth: 4 }],
  ])('%j', async (o, more, style) => {
    expect(await own(o, more)).toEqual([style]);
  });

  it('what the source has no place for stays named', async () => {
    expect(await own({ zindex: 3 })).toEqual([undefined, 'overrideDropped']);
    expect(await own({ transform: 'constant' })).toEqual([undefined, 'overrideValues']);
  });

  it('an override without a name is none', async () => {
    const got = await graph({ seriesOverrides: [{ alias: '', transform: 'negative-Y' }] });
    expect([got.fields?.overrides, got.notes]).toEqual([undefined, []]);
  });

  it('no series is stacked in a chart that was split', async () => {
    const { spec, report } = await convert(
      panel(
        'graph',
        'ABCDE'.split('').map((r) => target(r, `sum(${r})`)),
        { seriesOverrides: [{ alias: 'a', stack: true, transform: 'negative-Y' }] },
      ),
    );
    expect(spec.panels.map((p) => p.vis.fields?.overrides?.[0]?.set.style)).toEqual([
      { stack: 'none', transform: 'negativeY' },
      { stack: 'none', transform: 'negativeY' },
    ]);
    expect(codes(report)).toEqual(['split', 'unstacked']);
  });

  it('a series on the right axis loses the look of the others: said', async () => {
    const said = async (o: object, more: object = {}) =>
      (await graph({ ...more, seriesOverrides: [{ alias: 'a', yaxis: 2, ...o }] })).notes.map(
        (n) => n.code,
      );
    expect(await said({})).toEqual(['rightPlain']);
    expect(await said({ fill: 2 })).toEqual([]);
    expect(await said({}, { fill: 0 })).toEqual([]);
    expect(await said({ yaxis: 1 })).toEqual([]);
  });

  it('the points of a series are as large as the panel says', async () => {
    const got = await convert(
      panel('timeseries', [target('A', 'sum(x)')], {
        fieldConfig: {
          defaults: { custom: { pointSize: 9 } },
          overrides: [
            {
              matcher: { id: 'byName', options: 'a' },
              properties: [{ id: 'custom.showPoints', value: 'always' }],
            },
          ],
        },
      }),
    );
    expect(got.spec.panels[0]?.vis.options).toMatchObject({ pointSize: 9 });
  });

  it('dashes of the panel', async () => {
    const got = await graph({ dashes: true, dashLength: 5 });
    expect(got.options).toMatchObject({ lineStyle: 'dash', dash: [5, 10] });
    expect(got.notes).toEqual([]);
  });

  it('decimals of an axis: its own, and of the values where the panel has none', async () => {
    const yaxes = [
      { format: 'short', decimals: 0 },
      { format: 'short', decimals: 3 },
    ];
    const one = await graph({ yaxes });
    expect([one.axes, one.fields]).toEqual([
      { left: { decimals: 0 } },
      { defaults: { decimals: 0 } },
    ]);
    const two = await graph({ yaxes, decimals: 2, seriesOverrides: [{ alias: 'a', yaxis: 2 }] });
    expect(two.axes).toEqual({ left: { decimals: 0 }, right: { decimals: 3 } });
    // The values of both sides have the panel's.
    expect(two.fields?.defaults).toEqual({ decimals: 2 });
    const right = async (more: object) =>
      (await graph({ yaxes, seriesOverrides: [{ alias: 'a', yaxis: 2 }], ...more })).fields
        ?.overrides?.[0]?.set.decimals;
    expect([await right({ decimals: 2 }), await right({})]).toEqual([undefined, 3]);
  });
});

describe('the legend of a time chart (board spec v41)', () => {
  const PLAIN = [target('A', 'sum by (a) (x)', { legendFormat: '{{a}}' })];
  const now = async (legend: object, type = 'timeseries') => {
    const { spec, report } = await convert(panel(type, PLAIN, { options: { legend } }));
    return { legend: spec.panels[0]?.vis.legend, notes: codes(report), report };
  };
  const old = async (legend: object, more: object = {}) => {
    const { spec, report } = await convert(panel('graph', PLAIN, { legend, ...more }));
    return { legend: spec.panels[0]?.vis.legend, notes: codes(report), report };
  };
  const what = (r: ImportReport): unknown[] =>
    (r.panels[0]?.notes ?? []).map((n) => n.args?.['what']);

  it('a table beside the chart with its values and its sort, new and old', async () => {
    const right = {
      mode: 'table',
      placement: 'right',
      columns: ['min', 'mean', 'max'],
      sort: { by: 'max', order: 'desc' },
    };
    const calcs = ['mean', 'max', 'min'];
    const sorted = { sortBy: 'Max', sortDesc: true };
    expect(await now({ displayMode: 'table', placement: 'right', calcs, ...sorted })).toMatchObject(
      { legend: right, notes: [] },
    );
    expect(
      await old({
        show: true,
        alignAsTable: true,
        rightSide: true,
        values: true,
        min: true,
        max: true,
        avg: true,
        sort: 'max',
        sortDesc: true,
      }),
    ).toMatchObject({ legend: right, notes: [] });
  });

  it('sorted by the last value, whichever last it is; ours alone are not stored as columns', async () => {
    const calcs = ['lastNotNull', 'mean', 'max'];
    expect(await now({ displayMode: 'table', calcs, sortBy: 'Last *' })).toMatchObject({
      legend: { mode: 'table', sort: { by: 'last', order: 'asc' } },
      notes: [],
    });
    expect((await now({ displayMode: 'table', calcs })).legend).toEqual({ mode: 'table' });
    const table = { show: true, alignAsTable: true, values: true, current: true };
    expect((await old({ ...table, sort: 'current', sortDesc: true })).legend).toEqual({
      mode: 'table',
      columns: ['last'],
      sort: { by: 'last', order: 'desc' },
    });
    // By the name.
    const named = await now({ displayMode: 'table', calcs: ['max'], sortBy: 'Name' });
    expect(named.legend).toMatchObject({ sort: { by: 'series', order: 'asc' } });
  });

  it('a table without values is the list of its names at the same place', async () => {
    const list = { mode: 'list', placement: 'right', value: 'none' };
    expect(await now({ displayMode: 'table', placement: 'right', calcs: [] })).toMatchObject({
      legend: list,
      notes: [],
    });
    expect(
      await old({ show: true, alignAsTable: true, rightSide: true, values: false, max: true }),
    ).toMatchObject({ legend: list, notes: [] });
    expect((await now({ displayMode: 'table' })).legend).toMatchObject({ placement: 'bottom' });
  });

  it('says what has no place: a total, a sort by one, a sort of a list', async () => {
    const total = await now({ displayMode: 'table', calcs: ['max', 'sum'], sortBy: 'Total' });
    expect(total.legend).toEqual({ mode: 'table', columns: ['max'] });
    expect(total.notes.sort()).toEqual(['legendValues', 'lineOption']);
    expect(what(total.report)).toContain('legend.sortBy Total');
    const only = await now({ displayMode: 'table', calcs: ['sum'] });
    expect(only).toMatchObject({
      legend: { mode: 'list', value: 'none' },
      notes: ['legendValues'],
    });
    const list = await now({ displayMode: 'list', calcs: ['last'], sortBy: 'Last' });
    expect(list.legend).toEqual({ mode: 'list', placement: 'bottom', value: 'last' });
    expect(what(list.report)).toEqual(['legend.sortBy Last']);
    // By a column that the table doesn't show.
    const table = { show: true, alignAsTable: true, values: true, max: true };
    const hidden = await old({ ...table, sort: 'current', sortDesc: true });
    expect(hidden.legend).toEqual({ mode: 'table', columns: ['max'] });
    expect(what(hidden.report)).toEqual(['legend.sort current, legend.sortDesc']);
  });

  it('a sort that says nothing gets no note: no legend, or a direction alone', async () => {
    const table = { alignAsTable: true, values: true, max: true };
    const gone = await old({ ...table, show: false, sort: 'max', sortDesc: true });
    expect(gone).toMatchObject({ legend: { mode: 'hidden' }, notes: [] });
    const alone = await old({ ...table, show: true, sortDesc: true });
    expect(alone).toMatchObject({ legend: { mode: 'table', columns: ['max'] }, notes: [] });
  });

  it('a pie and bars keep a legend of their own', async () => {
    const right = { displayMode: 'table', placement: 'right', calcs: ['max', 'min'] };
    expect(await now(right, 'piechart')).toMatchObject({
      legend: { mode: 'table' },
      notes: ['legendValues'],
    });
    const bars = await now(right, 'histogram');
    expect(bars.legend).toEqual({ mode: 'table' });
    expect(bars.notes).toEqual(expect.arrayContaining(['legendValues', 'legendPlace']));
    // An old graph that draws its series as bars is one of them, and its sort is said.
    const old1 = await old(
      { show: true, alignAsTable: true, values: true, max: true, sort: 'max' },
      { xaxis: { mode: 'series', values: ['total'] } },
    );
    expect(old1.legend).toEqual({ mode: 'table' });
    expect(what(old1.report)).toContain('legend.sort max');
  });
});

describe('a table with more columns than overrides', () => {
  const labels = Array.from({ length: 33 }, (_, i) => `l${String(i)}`);
  const own = (name: string, value: string, result: object): object => ({
    matcher: { id: 'byName', options: name },
    properties: [{ id: 'mappings', value: [{ type: 'value', options: { [value]: result } }] }],
  });
  const wide = async (...overrides: object[]) => {
    const { spec, report } = await convert(
      panel(
        'table',
        [target('A', `sum by (${labels.join(', ')}) (x)`, { instant: true, format: 'table' })],
        {
          fieldConfig: {
            defaults: {
              custom: { cellOptions: { type: 'color-text' } },
              thresholds: {
                mode: 'absolute',
                steps: [{ color: 'green' }, { color: 'red', value: 50 }],
              },
              mappings: [{ type: 'value', options: { 1: { text: 'UP', color: 'green' } } }],
            },
            overrides,
          },
        },
      ),
    );
    return { vis: (spec.panels[0] as DataPanelSpec).vis, report };
  };
  const UP = labels.map((l) => own(l, 'up', { text: 'UP' }));

  it('texts of labels cost no thresholds', async () => {
    const { vis, report } = await wide(...UP);
    expect(vis.thresholds?.steps).toHaveLength(1);
    expect(vis.fields?.defaults?.mappings).toEqual([
      { match: { kind: 'value', value: 1 }, text: 'UP', colour: { role: 'state', state: 'ok' } },
    ]);
    expect(codes(report)).toContain('mappings');
  });

  it('a red of the values is Unknown, never healthy', async () => {
    const { vis, report } = await wide(...UP, own('Value', '5', { text: 'BAD', color: 'red' }));
    expect(vis.thresholds?.steps).toHaveLength(1);
    expect(vis.fields?.defaults?.mappings).toEqual([
      { match: { kind: 'value', value: 5 }, colour: { role: 'state', state: 'unknown' } },
    ]);
    expect(JSON.stringify(report)).toContain('5 “BAD”');
  });
});
