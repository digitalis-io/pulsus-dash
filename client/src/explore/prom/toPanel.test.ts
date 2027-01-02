// unit:add-to-board (SRF-082): what of a query on the page goes into the panel, so that it draws the same.
import { describe, expect, it } from 'vitest';
import { checkBoardSpec } from '../../boards/spec';
import type { PlannedTop } from '../../data/decode';
import type { SeriesFrame } from '../../data/frames';
import type { Unit } from '../../i18n/format';
import { ser } from '../../test/exploreTestKit';
import { panelUnits, unitDimension } from '../../vis/units';
import type { ExploreResult, VisKind } from '../../vis/autovis';
import type { DrawnNow, DrawnQuery } from './nowDrawn';
import { nameOf, scalesOf } from './several';
import { panelOf, withFilters, type PageNow } from './toPanel';

const F = (key: string, value: string) => ({ key, value });

describe('unit:add-to-board the filters of the page', () => {
  it.each([
    ['up', 'up{env="prod"}'],
    ['{job="a"}', '{job="a",env="prod"}'],
    ['up{}', 'up{env="prod"}'],
    ['up{ a="1" , }', 'up{ a="1",env="prod" , }'],
    [
      'sum(rate(a_total{x="1"}[5m])) / b',
      'sum(rate(a_total{x="1",env="prod"}[5m])) / b{env="prod"}',
    ],
    ['a offset 1d # {b}', 'a{env="prod"} offset 1d # {b}'],
    // It stands there already.
    ['up{env="prod"}', 'up{env="prod"}'],
    // Both hold, as on the page.
    ['up{env=~"p.*"}', 'up{env=~"p.*",env="prod"}'],
    ['max_over_time((a / b)[1h:1m])', 'max_over_time((a{env="prod"} / b{env="prod"})[1h:1m])'],
  ])('%s', (text, want) => {
    expect(withFilters(text, [F('env', 'prod')])).toBe(want);
  });

  it('several, a name with a dot, and values that a board would read as a variable', () => {
    expect(withFilters('up', [F('a', 'x"y'), F('k.b', '$job')])).toBe(
      'up{a="x\\"y","k.b"="\\x24job"}',
    );
  });

  it.each([
    ['so many parts', Array.from({ length: 500 }, () => 'up').join(' or ')],
    ['so many shifts', Array.from({ length: 201 }, () => 'up offset 1m').join(' + ')],
  ])('not in a text with %s that it isn’t read', (_, text) => {
    expect(withFilters(text, [F('z', '1')])).toBeNull();
    expect(withFilters(text, [])).toBe(text);
  });

  it('not in a text that doesn’t parse', () => {
    expect(withFilters('up{', [F('a', 'b')])).toBeNull();
    expect(withFilters('up{', [])).toBeNull();
  });
});

const series = (...labels: Record<string, string>[]): SeriesFrame[] =>
  labels.map((l, i) => ser(i + 1, l, [1, 2]));

const NONE: Unit = { kind: 'none' };
const TOP = (by: PlannedTop['by'], partial = false): PlannedTop => ({
  k: 60,
  by,
  series: 412,
  partial,
});
interface Drawn {
  labels?: Record<string, string>[];
  vis?: 'line' | 'heatmap' | 'barchart' | 'stat' | 'bars';
  unit?: Unit;
  rateApplied?: boolean;
  rateCandidate?: boolean;
  top?: PlannedTop;
}
interface SeenQuery {
  readonly letter: string;
  readonly text: string;
  readonly rate: boolean;
  /** Its answer; null: none. */
  readonly drawn: {
    readonly planned: {
      readonly rateApplied: boolean;
      readonly rateCandidate: boolean;
      readonly top?: PlannedTop;
    };
    readonly result: ExploreResult;
    readonly vis: VisKind;
    readonly units: { readonly value: Unit; readonly count: Unit };
  } | null;
}
interface Seen extends SeenQuery, Omit<PageNow, 'line'> {
  readonly line?: number;
  readonly others?: readonly SeenQuery[];
}
/** What the page has when it shows that. */
function nowOf(s: Seen): DrawnNow {
  const all = [s, ...(s.others ?? [])];
  const answered = all.filter((q) => q.drawn !== null);
  const kind = answered[0]?.drawn?.vis ?? null;
  const { onRight } = scalesOf(
    answered.map((q) => ({ unit: q.drawn?.units.value ?? NONE, metric: nameOf(q.text) })),
    kind ?? 'line',
  );
  return {
    kind,
    queries: all.map(({ letter, text, rate, drawn: d }, at): DrawnQuery => {
      const nth = answered.findIndex((q) => q === all[at]);
      return {
        at,
        letter,
        text,
        rate,
        state: d === null ? 'failed' : 'answered',
        shown:
          d === null
            ? null
            : { text, planned: d.planned as never, result: d.result, durationMs: 1 },
        isOwn: d !== null,
        units: d?.units ?? null,
        side: nth < 0 ? null : onRight[nth] === true ? 'right' : 'left',
        takesLimit: false,
      };
    }),
  };
}
const panel = (s: Seen) => panelOf(nowOf(s), { ...s, line: s.line ?? null });

const drawn = (o: Drawn = {}): Seen['drawn'] => ({
  planned: {
    rateApplied: o.rateApplied ?? false,
    rateCandidate: o.rateCandidate ?? false,
    ...(o.top === undefined ? {} : { top: o.top }),
  },
  result: {
    kind: 'series',
    source: 'range',
    series: series(...(o.labels ?? [{ job: 'a' }])),
    stepMs: 15_000,
    completeness: { truncated: false } as never,
  },
  vis: o.vis ?? 'line',
  units: { value: o.unit ?? NONE, count: NONE },
});
const seen = (text: string, o: Partial<Seen> = {}): Seen => ({
  letter: 'A',
  text,
  filters: [],
  rate: true,
  vis: 'auto',
  rank: 'mean',
  sort: { column: 'last', direction: 'descending' },
  drawn: drawn(),
  ...o,
});
const made = (text: string, o?: Partial<Seen>) => {
  const p = panel(seen(text, o));
  if (p === null) throw new Error('no panel');
  // Whatever it is, a board takes it.
  const whole = { ...p, id: 'p-1', grid: { x: 0, y: 0, w: 6, h: 8 } };
  expect(checkBoardSpec({ title: 'x', panels: [whole], sections: [] })).toEqual([]);
  return p;
};

describe('unit:add-to-board the panel', () => {
  it('has the text with the filters, the kind drawn, the legend of the table and a title', () => {
    expect(
      made('sum by (route) (rate(a_total[$__rate_interval]))', {
        filters: [F('env', 'prod')],
        drawn: drawn({
          labels: [{ route: '/a' }, { route: '/b' }],
          unit: { kind: 'bytes', perSecond: true },
        }),
      }),
    ).toEqual({
      title: 'a_total by route',
      query: {
        lang: 'promql',
        text: 'sum by (route) (rate(a_total{env="prod"}[$__rate_interval]))',
      },
      vis: {
        kind: 'line',
        unit: { id: 'bytesPerSecond' },
        legend: { mode: 'table', placement: 'right', sort: { by: 'last', order: 'desc' } },
        legendFormat: '{{route}}',
      },
    });
  });

  it('there is none without an answer: its kind, unit and axis would be a guess', () => {
    expect(panel(seen('up', { drawn: null }))).toBeNull();
    const failed = { letter: 'B', text: 'b', rate: true, drawn: null };
    expect(panel(seen('up', { others: [failed] }))).toBeNull();
    expect(panel(seen('up', { drawn: null, others: [{ ...failed, drawn: drawn() }] }))).toBeNull();
  });

  it('null where the text doesn’t parse', () => {
    expect(panel(seen('sum(up'))).toBeNull();
    expect(panel(seen(''))).toBeNull();
  });

  it('keeps a counter that is drawn as it is from the rate of a board', () => {
    const bare = { rate: false, drawn: drawn({ rateCandidate: true }) };
    expect(made('a_total', bare).query?.text).toBe('(a_total)');
    expect(made('a_total # sum', { ...bare, filters: [F('x', '1')] }).query?.text).toBe(
      '(a_total{x="1"}) # sum',
    );
    // No rate would be drawn of these.
    expect(made('up', { rate: false }).query?.text).toBe('up');
    expect(made('sum(a_total)', bare).query?.text).toBe('sum(a_total)');
    // Drawn as a rate on both.
    expect(made('a_total', { drawn: drawn({ rateApplied: true }) }).query?.text).toBe('a_total');
  });

  it.each<[string, string, Drawn, Partial<Seen>, object]>([
    // Of a source that doesn't give all series.
    ['its lines', 'x', {}, {}, { text: 'topk(60, x)' }],
    [
      'the rate that the server draws',
      'a_total{x="1"} # why',
      { rateApplied: true },
      {},
      {
        text: 'topk(60, rate(a_total{x="1",env="p"}[$__rate_interval]))',
      },
    ],
    ['a comment behind it', 'x * 2 # why', {}, {}, { text: 'topk(60, x{env="p"} * 2 # why\n)' }],
    [
      'by what it was ranked',
      'x',
      { top: TOP('max', true) },
      { rank: 'max' },
      {
        text: 'topk(60, x)',
        rankBy: 'max',
      },
    ],
    [
      'by the latest of a kind that shows that',
      'x',
      { vis: 'stat', top: TOP('last') },
      { vis: 'stat' },
      {
        text: 'topk(60, x)',
        rankBy: 'last',
      },
    ],
    // Round another top it would be chosen at each moment.
    [
      'not one that chooses a top itself',
      'topk by (a) (5, x)',
      {},
      {},
      { text: 'topk by (a) (5, x)' },
    ],
  ])('has the cut of the page: %s', (_, text, d, o, want) => {
    const filters = JSON.stringify(want).includes('env') ? [F('env', 'p')] : [];
    const p = made(text, { drawn: drawn({ top: TOP('mean', true), ...d }), filters, ...o });
    expect(p.query).toEqual({ lang: 'promql', ...want });
  });

  // VIZ-153: the panel has all series, and shows as many of them as the page does.
  const PART = TOP('mean', true);
  it.each<[string, PlannedTop | null, Partial<Seen>, string | undefined]>([
    ['the usual of many', TOP('mean'), {}, 'top50'],
    ['another number', TOP('mean'), { shown: 'top20' }, 'top20'],
    ['a range, also where the source gives a part', PART, { shown: 'range' }, 'range'],
    ['what was chosen and isn’t needed yet', null, { shown: 'top10' }, 'top10'],
    ['nothing for all', TOP('mean'), { shown: 'all' }, undefined],
    ['nothing of few', null, {}, undefined],
    ['bars', TOP('mean'), { vis: 'bars', shown: 'top100' }, 'top100'],
    ['not a range of bars', TOP('mean'), { vis: 'bars', shown: 'range' }, 'top50'],
  ])('has as many series as the page: %s', (_, top, o, want) => {
    const vis = o.vis === 'bars' ? 'bars' : 'line';
    const p = made('topk(99, x)', {
      drawn: drawn({ vis, ...(top === null ? {} : { top }) }),
      ...o,
    });
    expect(p.vis.shown).toBe(want);
    expect(p.query?.text).toBe('topk(99, x)');
  });

  it.each<[string, Unit, boolean, 'line' | 'heatmap']>([
    ['bytes', { kind: 'bytes' }, false, 'line'],
    ['bytes a second', { kind: 'bytes', perSecond: true }, true, 'line'],
    ['bits', { kind: 'bits', prefix: 'si' }, false, 'line'],
    ['seconds', { kind: 'time', base: 's' }, false, 'line'],
    ['seconds of buckets', { kind: 'time', base: 's' }, true, 'heatmap'],
    ['ms/s', { kind: 'suffix', suffix: 'ms/s' }, true, 'line'],
    ['a second', { kind: 'suffix', suffix: '/s' }, true, 'line'],
    ['a second, written', { kind: 'suffix', suffix: '/s' }, false, 'line'],
    ['a share', { kind: 'percentunit' }, true, 'line'],
    ['none', { kind: 'none' }, false, 'line'],
    // Seconds of work for each second are a plain number.
    ['none of a rate', { kind: 'none' }, true, 'line'],
  ])('shows the same unit: %s', (_, unit, rateApplied, vis) => {
    const p = made('x_total', { drawn: drawn({ unit, rateApplied, vis }) });
    const { value } = panelUnits(p.vis, vis, rateApplied);
    expect(unitDimension(value)).toBe(unitDimension(unit));
    if (unit.kind !== 'none') expect(value).toEqual(unit);
  });

  it('names the lines by what they are grouped by, only if that tells them apart', () => {
    const format = (text: string, ...labels: Record<string, string>[]) =>
      made(text, { drawn: drawn({ labels }) }).vis.legendFormat;
    expect(format('sum by (a, b) (x)', { a: '1', b: '2' }, { a: '1', b: '3' })).toBe(
      'a: {{a}}, b: {{b}}',
    );
    expect(format('x', { a: '1' }, { a: '2' })).toBeUndefined();
    expect(format('sum(x)', {})).toBeUndefined();
    // Another label came in on the way.
    const values = 'count_values by (a) ("v", x)';
    expect(format(values, { a: '1', v: '1' }, { a: '1', v: '2' })).toBeUndefined();
  });

  it('a legend as the table was sorted, on kinds that have one', () => {
    const sort = { column: 'series', direction: 'ascending' } as const;
    expect(made('up', { sort }).vis.legend?.sort).toEqual({ by: 'series', order: 'asc' });
    expect(made('up', { drawn: drawn({ vis: 'heatmap' }) }).vis.legend).toBeUndefined();
  });

  it.each<[Seen['vis'], 'line' | 'barchart', Seen['rank'], string | undefined]>([
    ['auto', 'line', 'mean', undefined],
    ['line', 'line', 'max', 'max'],
    ['line', 'line', 'step', 'step'],
    // The page has ranked the range before Auto chose bars; a board would by their last value.
    ['auto', 'barchart', 'mean', 'mean'],
    // Chosen, they run as written there.
    ['barchart', 'barchart', 'mean', 'step'],
  ])('keeps the same lines of a top: %s as %s by %s', (vis, drawnAs, rank, want) => {
    const p = made('topk(3, up)', { vis, rank, drawn: drawn({ vis: drawnAs }) });
    expect(p.query?.rankBy).toBe(want);
    expect(made('up', { vis, rank, drawn: drawn({ vis: drawnAs }) }).query?.rankBy).toBeUndefined();
  });

  it('a title of the metrics, never too long', () => {
    expect(made('rate(a_total[5m]) / rate(b_total[5m])').title).toBe('a_total / b_total');
    expect(made('rate(a_total[5m]) / rate(a_total[5m] offset 1d)').title).toBe('a_total');
    expect(made('{job="a"}').title).toBe('');
    const long = Array.from({ length: 30 }, (_, i) => `metric_${String(i)}_total`).join(' + ');
    expect(Array.from(made(long).title).length).toBeLessThanOrEqual(200);
  });

  const BYTES: Unit = { kind: 'bytes' };
  it('of several queries has each with its own settings, by the letters of the page', () => {
    const p = made('sum by (route) (a_bytes)', {
      filters: [F('env', 'prod')],
      line: 90,
      drawn: drawn({ labels: [{ route: '/a' }], unit: BYTES }),
      others: [
        {
          letter: 'B',
          text: 'b_total',
          rate: false,
          drawn: drawn({ rateCandidate: true, unit: BYTES }),
        },
        { letter: 'C', text: 'topk(3, c)', rate: true, drawn: drawn() },
      ],
      rank: 'max',
    });
    expect(p.query).toBeUndefined();
    expect(p.queries).toEqual([
      {
        ref: 'A',
        lang: 'promql',
        text: 'sum by (route) (a_bytes{env="prod"})',
        legendFormat: '{{route}}',
      },
      { ref: 'B', lang: 'promql', text: '(b_total{env="prod"})' },
      { ref: 'C', lang: 'promql', text: 'topk(3, c{env="prod"})', rankBy: 'max' },
    ]);
    expect(p.title).toBe('a_bytes by route, b_total, c');
    expect(p.vis).toMatchObject({
      unit: { id: 'bytes' },
      thresholds: { direction: 'above', steps: [{ value: 90, state: 'degraded', label: 'Limit' }] },
      fields: {
        overrides: [
          {
            match: { by: 'query', ref: 'C' },
            set: { unit: { id: 'none' }, axisPlacement: 'right' },
          },
        ],
      },
    });
    expect(p.vis.legendFormat).toBeUndefined();
  });

  it('holds four queries; a limit only where a board draws one', () => {
    const of = (letter: string) => ({ letter, text: 'b', rate: true, drawn: drawn() });
    const other = of('B');
    expect(made('a', { others: [of('B'), of('C'), of('D')] }).queries).toHaveLength(4);
    expect(panel(seen('a', { others: [other, other, other, other] }))).toBeNull();
    expect(panel(seen('a', { others: [{ ...other, text: 'sum(b' }] }))).toBeNull();
    // By the letters of the page, unless a panel hasn't one of them.
    const refs = (...letters: [string, string]) =>
      made('a', { letter: letters[0], others: [of(letters[1])] }).queries?.map((q) => q.ref);
    expect([refs('B', 'D'), refs('B', 'E')]).toEqual([
      ['B', 'D'],
      ['A', 'B'],
    ]);
    const stat = drawn({ vis: 'stat' });
    expect(made('a', { line: 5, drawn: stat }).vis.thresholds).toBeUndefined();
    expect(made('a', { line: 5 }).vis.thresholds?.steps).toHaveLength(1);
  });

  const SECONDS: Unit = { kind: 'time', base: 's' };
  const b = (o: Drawn, text = 'avg(d_seconds)') => ({
    letter: 'B',
    text,
    rate: true,
    drawn: drawn(o),
  });
  const both = (vis: NonNullable<Drawn['vis']>, first: Unit, second: Unit) =>
    made('sum(m_bytes)', {
      drawn: drawn({ vis, unit: first }),
      others: [b({ vis, unit: second })],
    }).vis;

  it('two units on tiles: each query has its own', () => {
    const vis = both('stat', BYTES, SECONDS);
    expect(vis.unit).toEqual({ id: 'bytes' });
    expect(vis.fields?.overrides).toEqual([
      { match: { by: 'query', ref: 'B' }, set: { unit: { id: 'seconds' } } },
    ]);
  });

  it.each(['bars', 'barchart'] as const)(
    'two units on %s, which have one: plain numbers',
    (kind) => {
      const vis = both(kind, BYTES, SECONDS);
      expect([vis.unit, vis.fields]).toEqual([undefined, undefined]);
      expect(both(kind, BYTES, BYTES).unit).toEqual({ id: 'bytes' });
      // Else a board would say so many a second.
      const rated = made('a_total', {
        drawn: drawn({ vis: kind, unit: { kind: 'suffix', suffix: '/s' }, rateApplied: true }),
        others: [b({ vis: kind, unit: SECONDS })],
      }).vis;
      expect(panelUnits(rated, kind, true).value).toEqual({ kind: 'plain' });
    },
  );

  it('a query on the axis on the left in another unit says so: a board would put it on the right', () => {
    const { vis } = made('pool_memory_used_bytes', {
      drawn: drawn({ unit: BYTES }),
      others: [b({}, 'pool_memory_rss')],
    });
    expect(vis.fields?.overrides).toEqual([
      {
        match: { by: 'query', ref: 'B' },
        set: { unit: { id: 'none' }, axisPlacement: 'left' },
      },
    ]);
  });
});
