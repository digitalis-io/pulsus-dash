import { describe, expect, it } from 'vitest';
import { ApiError } from '../api/types';
import type { RangeResult, VolumeResult } from '../data/decode';
import type { SeriesFrame } from '../data/frames';
import { VOLUME_STACK } from '../explore/logsRun';
import { LogPager, type LogPagerState } from '../logs/logPager';
import { EMPTY_COMPLETENESS as EC } from '../test/histogramFixtures';
import { logFrame, pageRows, seriesResult, streamsResult } from '../test/logFrames';
import { fromInstant, fromRange } from '../vis/autovis';
import { R_A, R_H1 } from '../test/rangeFixtures';
import { fromLogqlPlanned } from './logPanel';
import { BY_VERSION, instant, range as catRange } from '../test/categoryFixtures';
import { fitBarchart } from '../vis/barchart';
import type { ExploreResult } from '../vis/autovis';
import { atStepStart, statValue } from '../data/frames';
import { keyHash } from '../dev/keyHash';
import { valueText } from '../engine/canvas2d/barLayout';
import { formatValue } from '../i18n/format';
import {
  type Baseline,
  categoryView,
  legendRows,
  panelFrame,
  positionText,
  panelIdleKey,
  panelRunKey,
  panelView,
  PANEL_KEY_HEAD,
  sameExceptWindow,
  sameKey,
  implicitNulls,
  withAxes,
  withStyle,
} from './panelRun';
import { nullsOf as drawnNulls } from '../vis/interpolation';
import type { PanelRun } from './usePanelRun';

const W = { fromMs: 1, toMs: 2 };
const R = { text: 'up', vars: '[]' };

describe('panelRunKey and sameExceptWindow', () => {
  it('panelRunKey and sameExceptWindow', () => {
    const k = panelRunKey('demo', 'p-1', R, null, 'range', 5000, W, null);
    expect(k).toEqual([
      'data',
      'panel',
      'demo',
      'p-1',
      'up',
      '[]',
      null,
      'range',
      // The data interval (#888): null at 15 s.
      null,
      5000,
      1,
      2,
      null,
    ]);
    expect(PANEL_KEY_HEAD).toBe(9);
    expect(panelIdleKey('demo', 'p-1', 'up')).toEqual(['data', 'panel', 'demo', 'p-1', 'up', null]);
    const heads = [
      panelRunKey('other', 'p-1', R, null, 'range', 5000, W, null),
      panelRunKey('demo', 'p-2', R, null, 'range', 5000, W, null),
      panelRunKey('demo', 'p-1', { ...R, text: 'x' }, null, 'range', 5000, W, null),
      panelRunKey('demo', 'p-1', { ...R, vars: '[["a","b"]]' }, null, 'range', 5000, W, null),
      panelRunKey('demo', 'p-1', R, null, 'instant', 5000, W, null),
      // A stable top-k (#543): another rank is another head.
      panelRunKey('demo', 'p-1', R, 'mean', 'range', 5000, W, null),
      // Another data interval has other rate windows (#888): never the placeholder.
      panelRunKey('demo', 'p-1', { ...R, scrapeMs: 60_000 }, null, 'range', 5000, W, null),
    ];
    for (const h of heads) {
      expect(sameExceptWindow(k, h)).toBe(false);
      expect(sameKey(k, h)).toBe(false);
    }
    const windows = [
      panelRunKey('demo', 'p-1', R, null, 'range', 30000, W, null),
      panelRunKey('demo', 'p-1', R, null, 'range', 5000, { fromMs: 0, toMs: 2 }, null),
      panelRunKey('demo', 'p-1', R, null, 'range', 5000, { fromMs: 1, toMs: 3 }, null),
      // A ghost toggle (#173 Part 3b §4.2): the previous outcome is the placeholder.
      panelRunKey('demo', 'p-1', R, null, 'range', 5000, W, 86_400_000),
    ];
    for (const w of windows) {
      expect(sameExceptWindow(k, w)).toBe(true);
      expect(sameKey(k, w)).toBe(false);
    }
    const idle = panelIdleKey('demo', 'p-1', 'up');
    expect(sameExceptWindow(k, idle)).toBe(false);
    expect(sameExceptWindow(idle, idle)).toBe(false);
    expect(sameKey(k, panelRunKey('demo', 'p-1', R, null, 'range', 5000, W, null))).toBe(true);
    const ghost = panelRunKey('demo', 'p-1', R, null, 'range', 5000, W, 86_400_000);
    expect(ghost).toHaveLength(13);
    expect(ghost[12]).toBe(86_400_000);
  });
});

const BASE: PanelRun = {
  text: 'up{',
  blocked: null,
  missing: [],
  tooMany: null,
  refusal: null,
  ready: true,
  outcome: null,
  error: null,
  diagnostics: [],
  fetching: false,
  stepMs: 5000,
  expanded: null,
  stream: null,
  placeholder: false,
  retry: () => undefined,
  store: 'off',
  rank: null,
  stale: [],
};

function outcome(r: RangeResult, facts: { rateApplied?: boolean } = {}) {
  return {
    key: [],
    planned: { ...r.planned, ...facts },
    result: fromRange(r),
  };
}

describe('panelView', () => {
  // #857: the value of a query whose window covers its step is of the step before it; one of a moment goes on.
  it.each([
    ['a growing window', { perStep: true }, {}, true],
    ['a rate that the server applied', {}, { rateApplied: true }, true],
    ['a value of a moment', { perStep: false }, {}, false],
  ] as const)('a state timeline of %s: where its samples stand', (_n, run, facts, back) => {
    const v = panelView(
      { ...BASE, ...run, outcome: outcome(R_A, facts) },
      { kind: 'stateTimeline' },
      'T',
    );
    if (v.kind !== 'frame' || v.data.kind !== 'series') throw new Error('not a frame');
    const at = (d: typeof v.data) => d.series[0]?.timestamps[0];
    const own = R_A.series[0]?.timestamps[0] ?? NaN;
    expect(at(v.data)).toBe(back ? own - R_A.stepMs : own);
    const one = panelFrame(v, R_A.series[0]?.key ?? '').data;
    expect(one.kind === 'series' ? one.series[0]?.timestamps[0] : null).toBe(at(v.data));
  });

  it('a stat carries its graph mode none to the spec (#297); absent is a sparkline (#174)', () => {
    const run = { ...BASE, outcome: outcome(R_A) };
    const none = panelView(run, { kind: 'stat', options: { graphMode: 'none' } }, 'T');
    expect(none).toMatchObject({ kind: 'frame', vis: 'stat', spec: { graphMode: 'none' } });
    for (const vis of [
      { kind: 'stat' },
      { kind: 'stat', options: { graphMode: 'sparkline' } },
    ] as const) {
      const v = panelView(run, vis, 'T');
      if (v.kind !== 'frame') throw new Error('not a frame');
      expect(v.spec).toMatchObject({ graphMode: 'sparkline' });
    }
  });

  it('blocked states', () => {
    const msg = (run: Partial<PanelRun>) => panelView({ ...BASE, ...run }, { kind: 'auto' }, 'T');
    expect(msg({ blocked: 'logs' })).toEqual({
      kind: 'message',
      state: 'logs',
      text: 'A metric query has no log lines. Choose Auto or a chart.',
    });
    expect(msg({ blocked: 'empty' })).toEqual({
      kind: 'message',
      state: 'empty',
      text: 'Add a query',
    });
    expect(msg({ blocked: 'variable', missing: ['a', 'b'] })).toEqual({
      kind: 'message',
      state: 'variable',
      text: 'Set a value for $a, $b to run this panel',
    });
    expect(msg({ blocked: 'langFailed' })).toEqual({
      kind: 'message',
      state: 'langFailed',
      text: 'PromQL support could not be loaded. Reload the page.',
    });
    expect(msg({ blocked: 'refused', refusal: 'queryTooLarge' })).toMatchObject({
      kind: 'message',
      state: 'refused',
    });
    const big = msg({ blocked: 'refused', refusal: 'queryTooLarge' });
    const long = msg({ blocked: 'refused', refusal: 'tooLong' });
    expect(big).not.toEqual(long);
  });

  it('error, loading and results', () => {
    const e = new ApiError('queryInvalid', 'bad', { detail: { position: 3 } });
    expect(
      panelView(
        {
          ...BASE,
          error: e,
          diagnostics: [{ from: 2, to: 3, message: 'bad', positionKnown: true }],
        },
        { kind: 'auto' },
        'T',
      ),
    ).toEqual({ kind: 'error', text: 'bad', detail: 'bad (line 1, column 3)', narrow: false });
    const multi = panelView(
      {
        ...BASE,
        text: 'ab\ncd',
        error: e,
        diagnostics: [{ from: 4, to: 5, message: 'bad', positionKnown: true }],
      },
      { kind: 'auto' },
      'T',
    );
    // The diagnostics index the text the run had.
    expect(multi).toMatchObject({ kind: 'error', detail: 'bad (line 2, column 2)' });
    const broad = panelView(
      { ...BASE, error: new ApiError('tooBroad', 'wide') },
      { kind: 'auto' },
      'T',
    );
    expect(broad).toMatchObject({ kind: 'error', text: 'wide', narrow: true });
    expect(panelView(BASE, { kind: 'auto' }, 'T')).toEqual({ kind: 'loading' });

    const line = panelView({ ...BASE, outcome: outcome(R_A) }, { kind: 'auto' }, 'T');
    expect(line).toMatchObject({ kind: 'frame', vis: 'line', spec: { kind: 'line', title: 'T' } });
    const heat = panelView({ ...BASE, outcome: outcome(R_H1) }, { kind: 'auto' }, 'T');
    expect(heat).toMatchObject({ kind: 'frame', vis: 'heatmap' });
    const stat = panelView({ ...BASE, outcome: outcome(R_A) }, { kind: 'stat' }, 'T');
    expect(stat).toMatchObject({ kind: 'frame', vis: 'stat' });
    const rate = panelView(
      { ...BASE, outcome: outcome(R_A, { rateApplied: true }) },
      { kind: 'auto' },
      'T',
    );
    expect(rate).toMatchObject({ kind: 'frame', spec: { unit: { kind: 'suffix', suffix: '/s' } } });
    const noBuckets = panelView({ ...BASE, outcome: outcome(R_A) }, { kind: 'heatmap' }, 'T');
    expect(noBuckets).toMatchObject({ kind: 'message', state: 'noBuckets' });
    const str = panelView(
      {
        ...BASE,
        outcome: {
          key: [],
          planned: { ...R_A.planned, valueType: 'string' },
          result: fromInstant({
            planned: R_A.planned,
            kind: 'string',
            value: 'hi',
            timestampMs: 1,
            atMs: 1,
            completeness: R_A.completeness,
          }),
        },
      },
      { kind: 'auto' },
      'T',
    );
    expect(str).toEqual({ kind: 'message', state: 'string', text: 'String result: hi' });
  });

  it('position text in lines and code points', () => {
    expect(positionText('up{', [{ from: 2, to: 3, message: 'm', positionKnown: true }])).toBe(
      ' (line 1, column 3)',
    );
    expect(positionText('ab\ncd', [{ from: 4, to: 5, message: 'm', positionKnown: true }])).toBe(
      ' (line 2, column 2)',
    );
    expect(positionText('😀x', [{ from: 2, to: 3, message: 'm', positionKnown: true }])).toBe(
      ' (line 1, column 2)',
    );
    expect(positionText('x', [{ from: 0, to: 1, message: 'm', positionKnown: false }])).toBe('');
    expect(positionText('x', [])).toBe('');
  });
});

describe('panelView thresholds (#64 Part B §4.1)', () => {
  it('heatmap ignores thresholds', () => {
    const vis = {
      kind: 'heatmap' as const,
      thresholds: {
        direction: 'above' as const,
        steps: [{ value: 2, state: 'degraded' as const, label: '' }],
      },
    };
    const view = panelView({ ...BASE, outcome: outcome(R_H1) }, vis, 'T');
    expect(view).toMatchObject({ kind: 'frame', vis: 'heatmap' });
    if (view.kind !== 'frame') throw new Error('not a frame');
    expect('thresholds' in view.spec).toBe(false);
  });
});

// unit:panel-view (plan #67 §3.4): the LogQL rows.
const T0 = 1767225600000;
const T1 = 1767229200000;
const lvl = (l: string, v: number): SeriesFrame => ({
  key: l,
  labels: { level: l },
  timestamps: Float64Array.of(T0),
  values: Float64Array.of(v),
});
const STR = streamsResult(logFrame(pageRows(0, 1)), null);
const SER = { ...seriesResult(), series: [lvl('a', 1)] };
const VOL: VolumeResult = {
  startMs: T0,
  endMs: T1,
  stepMs: 1000,
  series: [lvl('error', 3), lvl('info', 5)],
  completeness: EC,
  planned: STR.planned,
};
const TH = {
  direction: 'above' as const,
  steps: [{ value: 2, state: 'degraded' as const, label: '' }],
};

function st(o: Partial<LogPagerState>): LogPagerState {
  return {
    version: 1,
    phase: 'pending',
    series: null,
    planned: null,
    completeness: null,
    head: { status: 'idle', error: null },
    tail: { status: 'idle', error: null },
    firstOrd: 0,
    endOrd: 0,
    atStart: true,
    atEnd: false,
    total: null,
    ...o,
  };
}

const PAGER = new LogPager(
  { queryLogs: () => Promise.reject(new Error('not called')) },
  {
    tenant: 'demo',
    query: '{app="x"}',
    fromMs: T0,
    toMs: T1,
    widthPx: 1000,
    direction: 'backward',
  },
);

function streamRun(pager: LogPager | null, state: LogPagerState | null): PanelRun {
  return {
    ...BASE,
    text: '{app="x"}',
    stream: {
      pager,
      state,
      wrap: false,
      rowLabels: [],
      level: 'tag',
      setWrap: () => undefined,
      minimap: true,
      setMinimap: () => undefined,
      prettify: false,
      setPrettify: () => undefined,
      dedupe: 'off',
      setDedupe: () => undefined,
      mode: 'lines',
      setMode: () => undefined,
      patternBaseline: '7d',
      setPatternBaseline: () => undefined,
      patternsApi: { queryPatterns: () => Promise.reject(new Error('no patterns')) },
      setDirection: () => undefined,
      rerun: () => undefined,
    },
  };
}

function frameRun(o: {
  logKind: 'streams' | 'series';
  result: ReturnType<typeof fromRange>;
  volume?: VolumeResult;
}): PanelRun {
  return {
    ...BASE,
    text: '{app="x"}',
    outcome: {
      key: [],
      planned: fromLogqlPlanned(o.logKind === 'series' ? SER.planned : STR.planned),
      result: o.result,
      logKind: o.logKind,
      ...(o.volume === undefined ? {} : { volume: o.volume }),
    },
  };
}

describe('unit:panel-view LogQL', () => {
  it('stream path', () => {
    expect(panelView(streamRun(null, null), { kind: 'auto' }, 'S')).toEqual({ kind: 'loading' });
    expect(panelView(streamRun(PAGER, st({})), { kind: 'auto' }, 'S')).toEqual({
      kind: 'loading',
    });
    const streams = streamRun(PAGER, st({ phase: 'streams', planned: STR.planned }));
    const v = panelView(streams, { kind: 'auto' }, 'S');
    expect(v.kind).toBe('stream');
    if (v.kind !== 'stream') throw new Error('not a stream');
    expect(v.stream.pager).toBe(PAGER);
    expect(panelView(streams, { kind: 'logs' }, 'S').kind).toBe('stream');

    const series = streamRun(PAGER, st({ phase: 'series', series: SER }));
    const line = panelView(series, { kind: 'auto' }, 'S');
    expect(line).toMatchObject({ kind: 'frame', vis: 'line', spec: { kind: 'line', title: 'S' } });
    // The same series state: the same result object (WeakMap-cached).
    const again = panelView(series, { kind: 'auto' }, 'S');
    if (line.kind !== 'frame' || again.kind !== 'frame') throw new Error('not a frame');
    expect(again.result).toBe(line.result);
    expect(line.result).toEqual(fromRange(SER));
    expect(panelView(series, { kind: 'logs' }, 'S')).toEqual({
      kind: 'message',
      state: 'logs',
      text: 'A metric query has no log lines. Choose Auto or a chart.',
    });
  });

  it('frame path', () => {
    expect(panelView({ ...BASE, text: '{app="x"}' }, { kind: 'bars' }, 'V')).toEqual({
      kind: 'loading',
    });
    const vol = frameRun({ logKind: 'streams', result: fromRange(VOL), volume: VOL });
    const bars = panelView(vol, { kind: 'bars', thresholds: TH }, 'V');
    expect(bars).toMatchObject({
      kind: 'frame',
      vis: 'bars',
      volume: true,
      legend: { mode: 'table' },
      thresholds: TH,
      spec: {
        kind: 'bars',
        categoryLabel: 'level',
        categoryOrder: VOLUME_STACK,
        unit: { kind: 'suffix', suffix: 'lines' },
      },
    });
    if (bars.kind !== 'frame') throw new Error('not a frame');
    expect(bars.spec.kind === 'bars' && bars.spec.thresholds?.length).toBe(1);
    // Drawn over the steps that end at the counts' times (#849).
    const drawn = atStepStart(VOL.series, VOL.stepMs);
    expect(bars.data).toEqual({ kind: 'series', series: drawn });
    const isolated = panelFrame(bars, 'error');
    expect(isolated.spec).toBe(bars.spec);
    expect(isolated.data).toEqual({
      kind: 'series',
      series: drawn.filter((x) => x.key === lvl('error', 3).key),
    });
    // Cached per data and key.
    expect(panelFrame(bars, 'error').data).toBe(isolated.data);
    expect(panelFrame(bars, null)).toBe(bars);

    const metric = frameRun({ logKind: 'series', result: fromRange(SER) });
    for (const vis of ['bars', 'line', 'stat'] as const) {
      const fv = panelView(metric, { kind: vis }, 'M');
      expect(fv, vis).toMatchObject({ kind: 'frame', vis, spec: { kind: vis } });
      expect(fv).not.toHaveProperty('volume');
    }

    const empty = { kind: 'series' as const, source: 'range' as const, series: [], stepMs: 1000 };
    const notMetric = frameRun({ logKind: 'streams', result: { ...empty, completeness: EC } });
    for (const vis of ['line', 'heatmap', 'stat'] as const) {
      expect(panelView(notMetric, { kind: vis }, 'N'), vis).toEqual({
        kind: 'message',
        state: 'notMetric',
        text: 'Line, Heatmap and Stat draw metric queries. Choose Auto, Logs or Bars for log lines.',
      });
    }
  });
});

describe('unit:panel-view LogQL counts (T27-002, owner decision 2026-12-01)', () => {
  const nullsOf = (v: ReturnType<typeof panelView>): unknown =>
    v.kind === 'frame' && v.spec.kind === 'line' ? v.spec.style?.nulls : 'not a line';

  it('a count of log lines draws a step with no sample as 0 unless the panel sets nulls', () => {
    const count = frameRun({ logKind: 'series', result: fromRange({ ...SER, countLike: true }) });
    expect(nullsOf(panelView(count, { kind: 'line' }, 'C'))).toEqual({ mode: 'zero' });
    expect(
      nullsOf(panelView(count, { kind: 'line', options: { drawStyle: 'bars' } }, 'C')),
    ).toEqual({ mode: 'zero' });
    expect(nullsOf(panelView(count, { kind: 'line', options: { nulls: 'gap' } }, 'C'))).toBe(
      undefined,
    );
    expect(nullsOf(panelView(count, { kind: 'line', options: { nulls: 'connect' } }, 'C'))).toEqual(
      { mode: 'connect', belowMs: null },
    );
    const series = streamRun(PAGER, st({ phase: 'series', series: { ...SER, countLike: true } }));
    expect(nullsOf(panelView(series, { kind: 'auto' }, 'S'))).toEqual({ mode: 'zero' });
    const other = frameRun({ logKind: 'series', result: fromRange(SER) });
    expect(nullsOf(panelView(other, { kind: 'line' }, 'C'))).toBe(undefined);
  });
});

describe('implicitNulls (plan #411 §4.2, U9)', () => {
  it('zero for a LogQL count of log lines, else gap; withStyle reads the same rule', () => {
    const count = fromRange({ ...SER, countLike: true });
    expect(implicitNulls(count)).toBe('zero');
    expect(implicitNulls(fromRange(SER))).toBe('gap');
    expect(implicitNulls(undefined)).toBe('gap');
    const line = { kind: 'line', title: 'T', unit: { kind: 'none' } } as const;
    const zero = withStyle(line, { kind: 'line' }, count);
    expect(zero.kind === 'line' && zero.style ? drawnNulls(zero.style) : null).toEqual({
      mode: 'zero',
    });
    const gap = withStyle(line, { kind: 'line', options: { nulls: 'gap' } }, count);
    expect(gap.kind === 'line' && gap.style ? drawnNulls(gap.style) : null).toEqual({
      mode: 'gap',
    });
  });
});

describe('barchart boundary (#173 Part 2)', () => {
  it('a board `auto` panel with a reducer over 5 range series stays a line', () => {
    const five: RangeResult = {
      ...R_A,
      series: [1, 2, 3, 4, 5].map((i) => ({
        key: i.toString(16).padStart(16, '0'),
        labels: { version: `2.${String(i)}` },
        timestamps: R_A.series[0]?.timestamps ?? new Float64Array(0),
        values: new Float64Array([i, i + 1, i + 2]),
      })),
    };
    const view = panelView(
      { ...BASE, outcome: outcome(five) },
      { kind: 'auto', options: { reducer: 'max' } },
      'T',
    );
    expect(view).toMatchObject({ kind: 'frame', vis: 'line', spec: { kind: 'line' } });
  });
});

/** `byVersion` on a range grid: each series constant at its value (T22 §10.2). */
const rangeByVersion = (scale = 1): ExploreResult =>
  catRange(
    BY_VERSION.map((v) => ({ labels: v.labels, values: [1, 2, 3].map(() => v.value * scale) })),
  );

function catOutcome(result: ExploreResult, baseline?: Baseline) {
  return {
    key: [],
    planned: { ...R_A.planned, rateApplied: false, histogram: false },
    result,
    ...(baseline === undefined ? {} : { baseline }),
  };
}

describe('unit:autovis-table (surfaces, #173 Part 3b)', () => {
  it('a board `auto` panel keeps the default set: never a category view', () => {
    const ranged = panelView(
      { ...BASE, outcome: catOutcome(rangeByVersion()) },
      { kind: 'auto', options: { reducer: 'max' } },
      'T',
    );
    expect(ranged).toMatchObject({ kind: 'frame', vis: 'line' });
    const inst = panelView(
      { ...BASE, outcome: catOutcome(instant(BY_VERSION)) },
      { kind: 'auto' },
      'T',
    );
    expect(inst).toMatchObject({ kind: 'frame', vis: 'line' });
  });
});

describe('unit:panel-view-category', () => {
  it('a saved bar chart is a category view, with its baseline', () => {
    const r = rangeByVersion();
    const v = panelView({ ...BASE, outcome: catOutcome(r) }, { kind: 'barchart' }, 'T');
    expect(v).toMatchObject({ kind: 'category', baselineFailed: false, lang: 'promql' });
    if (v.kind !== 'category') throw new Error('not a category view');
    expect(v.model.all.map((x) => x.name)).toEqual(['2.31', '2.29', '2.33', '2.30', '2.32']);
    expect(v.model.baseline).toBeNull();

    const half = rangeByVersion(0.5);
    const b = panelView({ ...BASE, outcome: catOutcome(r, half) }, { kind: 'barchart' }, 'T');
    if (b.kind !== 'category') throw new Error('not a category view');
    expect(b.model.all.find((x) => x.name === '2.31')?.baseline).toBe(60);
    expect(b.baselineFailed).toBe(false);

    const failed = panelView(
      { ...BASE, outcome: catOutcome(r, 'failed') },
      { kind: 'barchart' },
      'T',
    );
    expect(failed).toMatchObject({ kind: 'category', baselineFailed: true });
    if (failed.kind !== 'category') throw new Error('not a category view');
    expect(failed.model.all.every((x) => x.baseline === null)).toBe(true);
  });

  it('a value whose comparison is still out says neither that it failed nor that there is none', () => {
    const r = rangeByVersion();
    const o = { ...BASE, outcome: catOutcome(r, 'pending') };
    const bars = panelView(o, { kind: 'barchart' }, 'T');
    expect(bars).toMatchObject({ kind: 'category', baselineFailed: false });
    for (const kind of ['stat', 'gauge', 'bullet'] as const) {
      const vis = { kind, options: { baselineOffset: '1d' } } as const;
      const v = panelView(o, vis, 'T');
      expect(v).toMatchObject({
        kind: 'frame',
        spec: { baselineOffset: '1d', comparison: 'out' },
        stat: { baselineFailed: false },
      });
      const landed = panelView({ ...BASE, outcome: catOutcome(r, rangeByVersion(0.5)) }, vis, 'T');
      expect(landed).toMatchObject({ kind: 'frame', spec: { baselineOffset: '1d' } });
      expect(landed).not.toHaveProperty('spec.comparison');
      const failed = panelView({ ...BASE, outcome: catOutcome(r, 'failed') }, vis, 'T');
      expect(failed).toMatchObject({
        kind: 'frame',
        spec: { baselineOffset: '1d', comparison: 'failed' },
        stat: { baselineFailed: true },
      });
    }
  });

  it('LogQL: the series phase and a series answer are category views', () => {
    const series = streamRun(PAGER, st({ phase: 'series', series: SER }));
    expect(panelView(series, { kind: 'barchart' }, 'S')).toMatchObject({
      kind: 'category',
      lang: 'logql',
      baselineFailed: false,
    });
    const frame = frameRun({ logKind: 'series', result: fromRange(SER) });
    expect(panelView(frame, { kind: 'barchart' }, 'S')).toMatchObject({
      kind: 'category',
      lang: 'logql',
    });
  });

  it('a geomap panel (#234 Part 3 §4.7): the host view; blocked rows first; LogQL streams are not a metric', () => {
    const geo = { kind: 'geomap' } as const;
    const ready = { ...BASE, outcome: outcome(R_A) };
    expect(panelView(ready, geo, 'M')).toEqual({ kind: 'geomap' });
    // The host renders loading and the error itself.
    expect(panelView(BASE, geo, 'M')).toEqual({ kind: 'geomap' });
    expect(panelView({ ...BASE, error: new ApiError('network', 'x') }, geo, 'M')).toEqual({
      kind: 'geomap',
    });
    expect(panelView({ ...BASE, blocked: 'empty' }, geo, 'M')).toEqual({
      kind: 'message',
      state: 'empty',
      text: 'Add a query',
    });
    expect(
      panelView(frameRun({ logKind: 'streams', result: fromRange(SER) }), geo, 'M'),
    ).toMatchObject({
      kind: 'message',
      state: 'notMetric',
    });
    expect(panelView(frameRun({ logKind: 'series', result: fromRange(SER) }), geo, 'M')).toEqual({
      kind: 'geomap',
    });
  });

  it('a saved bar gauge is a bargauge view on its own model (#415)', () => {
    const r = rangeByVersion();
    const v = panelView(
      { ...BASE, outcome: catOutcome(r) },
      { kind: 'bargauge', options: { mode: 'lcd', sort: 'label' } },
      'T',
    );
    expect(v).toMatchObject({ kind: 'bargauge', lang: 'promql' });
    if (v.kind !== 'bargauge') return;
    expect(v.model.spec).toMatchObject({ kind: 'bargauge', mode: 'lcd', title: 'T' });
    expect(v.model.all.map((x) => x.name)).toEqual(['2.29', '2.30', '2.31', '2.32', '2.33']);
    // The same inputs reuse the model (a remount, full screen, the preview).
    const again = panelView(
      { ...BASE, outcome: catOutcome(r) },
      { kind: 'bargauge', options: { mode: 'lcd', sort: 'label' } },
      'T',
    );
    expect(again.kind === 'bargauge' && again.model).toBe(v.model);
    const series = streamRun(PAGER, st({ phase: 'series', series: SER }));
    expect(panelView(series, { kind: 'bargauge' }, 'S')).toMatchObject({
      kind: 'bargauge',
      lang: 'logql',
    });
  });

  it('a stored pie is drawn (#175): a pie view of its parts', () => {
    const v = panelView({ ...BASE, outcome: catOutcome(rangeByVersion()) }, { kind: 'pie' }, 'T');
    expect(v).toMatchObject({ kind: 'pie', lang: 'promql' });
    if (v.kind !== 'pie') throw new Error('not a pie view');
    expect(v.model.all.map((x) => x.name)).toEqual(['2.31', '2.29', '2.33', '2.30', '2.32']);
  });
});

describe('model cache (unit:panel-view-category)', () => {
  it('every model input is in the cache key', () => {
    const r = rangeByVersion() as Exclude<ExploreResult, { kind: 'string' }>;
    const o = {
      rateApplied: false,
      panelVis: { kind: 'barchart' } as const,
      lang: 'promql' as const,
      baseline: undefined,
    };
    const modelOf = (title: string, panelVis: Parameters<typeof categoryView>[1]['panelVis']) => {
      const v = categoryView(r, { ...o, title, panelVis });
      expect(v.kind).toBe('category');
      if (v.kind !== 'category') throw new Error('not a category view');
      return v.model;
    };
    const a = modelOf('A', o.panelVis);
    const b = modelOf('B', o.panelVis);
    expect(b).not.toBe(a);
    expect(b.spec.title).toBe('B');
    const fit = fitBarchart(b, { width: 600, height: 240 }, (x) => 6 * x.length);
    expect(fit.facts.subject).toBe('B');
    const th = {
      kind: 'barchart' as const,
      thresholds: {
        direction: 'above' as const,
        steps: [{ value: 50, state: 'watch' as const, label: '' }],
      },
    };
    const c = modelOf('B', th);
    expect(c).not.toBe(b);
    expect(modelOf('B', th)).toBe(c);
  });
});

// unit:panel-units (#290 §4.1; T22-015, T22-017): the stored unit on every frame of a panel.
describe('unit:panel-units', () => {
  const PER_S = { kind: 'suffix', suffix: '/s' } as const;
  const T0 = R_A.series[0]?.timestamps[0] ?? 0;
  const lineOf = (values: readonly number[], instanceName = 'a'): SeriesFrame => {
    const labels = { __name__: 'rx_bytes_rate', instance: instanceName };
    return {
      key: keyHash(labels),
      labels,
      timestamps: Float64Array.from(values.map((_, i) => T0 + i * 5_000)),
      values: Float64Array.from(values),
    };
  };
  const frameOf = (v: ReturnType<typeof panelView>) => {
    if (v.kind !== 'frame') throw new Error(`not a frame: ${v.kind}`);
    return v;
  };

  it('a heatmap, explicit and Auto: bounds in the unit, counts per second', () => {
    const run = { ...BASE, outcome: outcome(R_H1, { rateApplied: true }) };
    for (const kind of ['heatmap', 'auto'] as const) {
      const v = frameOf(panelView(run, { kind, unit: { id: 'bytes' } }, 'T'));
      expect(v.vis, kind).toBe('heatmap');
      expect(v.spec, kind).toMatchObject({ unit: { kind: 'bytes' }, countUnit: PER_S });
      expect(v.units, kind).toEqual({ value: { kind: 'bytes' }, count: PER_S });
    }
  });

  it('a stat in seconds', () => {
    const r = fromInstant({
      planned: R_A.planned,
      kind: 'scalar',
      scalar: { value: 671000, timestampMs: T0 },
      atMs: T0,
      completeness: R_A.completeness,
    });
    const v = frameOf(
      panelView(
        { ...BASE, outcome: { key: [], planned: R_A.planned, result: r } },
        { kind: 'stat', unit: { id: 'seconds' } },
        'T',
      ),
    );
    expect(v.spec.unit).toEqual({ kind: 'time', base: 's' });
    expect(formatValue(statValue(v.data), v.spec.unit)).toBe('7.77 d');
  });

  it('a line legend in bytes per second', () => {
    const r: RangeResult = { ...R_A, series: [lineOf([0, 1048576, 2097152, 3145728])] };
    const v = frameOf(
      panelView(
        { ...BASE, outcome: outcome(r) },
        { kind: 'line', unit: { id: 'bytesPerSecond' } },
        'T',
      ),
    );
    expect(v.spec.unit).toEqual({ kind: 'bytes', perSecond: true });
    const [row] = legendRows(v.result);
    const cell = (x: number | null | undefined): string => formatValue(x ?? NaN, v.spec.unit);
    expect([cell(row?.mean), cell(row?.max), cell(row?.last)]).toEqual([
      '1.5 MiB/s',
      '3 MiB/s',
      '3 MiB/s',
    ]);
  });

  it('isolation keeps the units', () => {
    const r: RangeResult = {
      ...R_A,
      planned: { ...R_A.planned, rateApplied: true },
      series: [lineOf([1, 2, 3], 'a'), lineOf([4, 5, 6], 'b')],
    };
    const line = frameOf(
      panelView({ ...BASE, outcome: outcome(r) }, { kind: 'line', unit: { id: 'bytes' } }, 'T'),
    );
    const key = r.series[1]?.key ?? '';
    const iso = panelFrame(line, key);
    expect(iso.spec.unit).toEqual({ kind: 'bytes', perSecond: true });
    expect(iso.data).toMatchObject({ kind: 'series', series: [{ key }] });
    const heat = frameOf(
      panelView(
        { ...BASE, outcome: outcome(R_H1, { rateApplied: true }) },
        { kind: 'heatmap', unit: { id: 'bytes' } },
        'T',
      ),
    );
    const isoHeat = panelFrame(heat, R_H1.series[1]?.key ?? '');
    expect(isoHeat.spec).toMatchObject({ unit: { kind: 'bytes' }, countUnit: PER_S });
    expect(isoHeat.spec).toMatchObject({ unit: heat.spec.unit });
    expect(isoHeat.spec).not.toBe(heat.spec);
  });

  it('the plan cache key holds the unit', () => {
    const r: RangeResult = { ...R_A, series: [lineOf([1, 2, 3], 'c')] };
    const run = { ...BASE, outcome: outcome(r) };
    const count = frameOf(panelView(run, { kind: 'line', unit: { id: 'count' } }, 'T'));
    const bytes = frameOf(panelView(run, { kind: 'line', unit: { id: 'bytes' } }, 'T'));
    expect(bytes.data).not.toBe(count.data);
    expect(bytes.spec.unit).toEqual({ kind: 'bytes' });
    const again = frameOf(panelView(run, { kind: 'line', unit: { id: 'bytes' } }, 'T'));
    expect(again.data).toBe(bytes.data);
  });

  it('the bar-chart model follows the unit', () => {
    const r = instant([{ labels: { version: '2.29' }, value: 0.38 }]) as Exclude<
      ExploreResult,
      { kind: 'string' }
    >;
    const o = { title: 'T', rateApplied: false, lang: 'promql' as const, baseline: undefined };
    const modelOf = (id: 'count' | 'percentUnit') => {
      const v = categoryView(r, { ...o, panelVis: { kind: 'barchart', unit: { id } } });
      if (v.kind !== 'category') throw new Error('not a category view');
      return v.model;
    };
    const count = modelOf('count');
    const pct = modelOf('percentUnit');
    expect(pct).not.toBe(count);
    expect(pct.spec.unit).toEqual({ kind: 'percentunit' });
    const [row] = pct.all;
    if (row === undefined) throw new Error('no row');
    expect(valueText(row, pct.spec)).toBe('38 %');
    expect(modelOf('percentUnit')).toBe(pct);
  });
});

// unit:panel-view-histogram (#208 Part 2, T21 §5): a saved histogram is a histogram view of the
// result's series with the panel's options, unit and query language; a scalar is the kind notice.
describe('unit:panel-view-histogram', () => {
  it('a saved histogram carries its series, options, unit and completeness', () => {
    const r = rangeByVersion();
    const panelVis = {
      kind: 'histogram',
      unit: { id: 'seconds' },
      options: { binMode: 'count', binCount: 40, scale: 'log', groupBy: 'version' },
    } as const;
    const v = panelView({ ...BASE, outcome: catOutcome(r) }, panelVis, 'Latency');
    expect(v).toMatchObject({
      kind: 'histogram',
      lang: 'promql',
      source: 'range',
      spec: {
        kind: 'histogram',
        title: 'Latency',
        unit: { kind: 'time', base: 's' },
        scale: 'log',
        groupMode: 'stack',
        cumulative: 'none',
      },
      options: {
        binMode: 'count',
        binCount: 40,
        binWidth: null,
        scale: 'log',
        groupBy: 'version',
        unit: { kind: 'time', base: 's' },
      },
    });
    if (v.kind !== 'histogram') throw new Error('not a histogram view');
    expect(v.series).toBe(r.kind === 'series' ? r.series : null);
    expect(v.query).toBe(r.completeness);
  });

  it('a scalar answer is not a histogram: the notice', () => {
    const r = fromInstant({
      kind: 'scalar',
      scalar: { value: 1, timestampMs: 0 },
      completeness: EC,
    } as Parameters<typeof fromInstant>[0]);
    const v = panelView({ ...BASE, outcome: catOutcome(r) }, { kind: 'histogram' }, 'T');
    expect(v).toMatchObject({ kind: 'message', state: 'notSeries' });
  });
});

// T27-006, VIZ-014 (#408): a line panel's stored axes, and a log axis when nothing is stored and
// the positive data span more than 3 decades.
describe('withAxes (T27-006, VIZ-014)', () => {
  const line = { kind: 'line', title: 'T', unit: { kind: 'none' } } as const;
  const data = (vs: number[]) =>
    ({
      kind: 'series',
      series: [
        {
          key: '0000000000000001',
          labels: {},
          timestamps: Float64Array.from(vs.map((_, k) => k)),
          values: Float64Array.from(vs),
        },
      ],
    }) as const;

  it('reads the stored axes', () => {
    const spec = withAxes(
      line,
      { kind: 'line', axes: { right: { scale: { kind: 'symlog' }, label: 'p99', decimals: 1 } } },
      data([1, 2]),
    );
    expect(spec.kind === 'line' ? spec.axes : null).toEqual([
      {
        side: 'right',
        scale: { kind: 'symlog', linearThreshold: 1 },
        softMin: null,
        softMax: null,
        min: null,
        max: null,
        label: 'p99',
        decimals: 1,
      },
    ]);
  });

  it('auto log over more than 3 decades of positive values, only with no left axis stored', () => {
    const auto = withAxes(line, { kind: 'line' }, data([1, 50, 2000]));
    expect(auto.kind === 'line' ? auto.axes?.[0]?.scale : null).toEqual({ kind: 'log', base: 10 });
    expect(withAxes(line, { kind: 'line' }, data([1, 50, 999]))).toBe(line);
    expect(withAxes(line, { kind: 'line' }, data([0, 50, 2000]))).toBe(line);
    const stored = withAxes(line, { kind: 'line', axes: { left: { min: 0 } } }, data([1, 2000]));
    expect(stored.kind === 'line' ? stored.axes?.[0]?.scale : null).toEqual({ kind: 'linear' });
  });

  it('U10: a stored linear left axis beats the auto log (plan #411 r2 #5)', () => {
    const spec = withAxes(
      line,
      { kind: 'line', axes: { left: { scale: { kind: 'linear' } } } },
      data([1, 50, 100_000]),
    );
    const axes = spec.kind === 'line' ? (spec.axes ?? []) : [];
    expect(axes).toHaveLength(1);
    expect(axes[0]?.scale).toEqual({ kind: 'linear' });
  });
});

// unit:panel-view-gauge (#431; T22-031 to T22-033): a saved gauge or bullet is a frame view on its
// plan; an auto panel with a threshold is a bullet in the editor's preview only.
describe('unit:panel-view-gauge', () => {
  const DISK = {
    direction: 'above' as const,
    steps: [
      { value: 80, state: 'watch' as const, label: '' },
      { value: 90, state: 'failing' as const, label: '' },
    ],
  };
  const one = () => instant([{ labels: { host: 'a' }, value: 87 }]);

  it('a saved gauge is a frame view of kind gauge, with its scale, bands and tiles', () => {
    const v = panelView(
      { ...BASE, outcome: catOutcome(one()) },
      { kind: 'gauge', thresholds: DISK, unit: { id: 'percent' } },
      'Disk',
    );
    expect(v).toMatchObject({ kind: 'frame', vis: 'gauge' });
    if (v.kind !== 'frame') throw new Error('not a frame view');
    expect(v.spec).toMatchObject({ kind: 'gauge', title: 'Disk', bands: true });
    if (v.spec.kind !== 'gauge') throw new Error('not a gauge spec');
    expect(v.spec.scale).toEqual({ min: 0, max: 100 });
    expect(v.spec.ranges.map((r) => r.state)).toEqual(['ok', 'watch', 'failing']);
    expect(v.data.kind === 'stats' && v.data.tiles.map((x) => x.state)).toEqual(['watch']);
    expect(v.stat?.rows.columns).toEqual([
      'name',
      'value',
      'target',
      'min',
      'max',
      'state',
      'baseline',
      'delta',
      'drawn',
    ]);
  });

  it('a saved bullet carries its target and orientation', () => {
    const v = panelView(
      { ...BASE, outcome: catOutcome(one()) },
      { kind: 'bullet', options: { target: 95, orientation: 'vertical' } },
      'Disk',
    );
    expect(v).toMatchObject({
      kind: 'frame',
      vis: 'bullet',
      spec: { kind: 'bullet', target: 95, orientation: 'vertical' },
    });
  });

  it('auto with a threshold: a stat on the board, a bullet in the editor preview', () => {
    const run = { ...BASE, outcome: catOutcome(one()) };
    const vis = { kind: 'auto' as const, thresholds: DISK };
    expect(panelView(run, vis, 'T')).toMatchObject({ kind: 'frame', vis: 'stat' });
    expect(panelView(run, vis, 'T', 'preview')).toMatchObject({ kind: 'frame', vis: 'bullet' });
    // Only a target: a bullet in the preview too; neither: a stat.
    expect(panelView(run, { kind: 'auto', options: { target: 90 } }, 'T', 'preview')).toMatchObject(
      { kind: 'frame', vis: 'bullet' },
    );
    expect(panelView(run, { kind: 'auto' }, 'T', 'preview')).toMatchObject({
      kind: 'frame',
      vis: 'stat',
    });
  });
});

// unit:tooltip-options (#583, T27-016): the stored tooltip on the line spec, kept on isolation.
describe('withStyle carries tooltip; isolation keeps it', () => {
  it('sets the resolved tooltip when stored, nothing when unset', () => {
    const line = { kind: 'line', title: 'T', unit: { kind: 'none' } } as const;
    const set = withStyle(line, { kind: 'line', options: { tooltip: { mode: 'single' } } });
    expect(set.kind === 'line' ? set.tooltip : null).toEqual({ mode: 'single', sort: 'desc' });
    const unset = withStyle(line, { kind: 'line' });
    expect(unset).not.toHaveProperty('tooltip');
  });

  it('isolation keeps the tooltip', () => {
    const T0 = R_A.series[0]?.timestamps[0] ?? 0;
    const lineOf = (values: readonly number[], instance: string): SeriesFrame => {
      const labels = { __name__: 'up', instance };
      return {
        key: keyHash(labels),
        labels,
        timestamps: Float64Array.from(values.map((_, i) => T0 + i * 5_000)),
        values: Float64Array.from(values),
      };
    };
    const frameOf = (v: ReturnType<typeof panelView>) => {
      if (v.kind !== 'frame') throw new Error(`not a frame: ${v.kind}`);
      return v;
    };
    const r: RangeResult = { ...R_A, series: [lineOf([1, 2, 3], 'a'), lineOf([4, 5, 6], 'b')] };
    const line = frameOf(
      panelView(
        { ...BASE, outcome: outcome(r) },
        { kind: 'line', options: { tooltip: { mode: 'single', sort: 'asc' } } },
        'T',
      ),
    );
    expect(line.spec.kind === 'line' ? line.spec.tooltip : null).toEqual({
      mode: 'single',
      sort: 'asc',
    });
    const iso = panelFrame(line, r.series[1]?.key ?? '');
    expect(iso.spec.kind === 'line' ? iso.spec.tooltip : null).toEqual({
      mode: 'single',
      sort: 'asc',
    });
  });
});

// #888 A3a (VIZ-151): what a complete answer with nothing to draw shows, and what doesn't.
describe('no data (#888)', () => {
  const NO = { kind: 'message', state: 'noData', text: 'No data' } as const;
  const SERIES = { ...NO, detail: 'Nothing in this time range' };
  const VALUES = { ...NO, detail: 'The series have no values in this time range' };
  const planned = R_A.planned;
  const EMPTY_RANGE = fromRange({ ...R_A, series: [] });
  const EMPTY_INSTANT = fromInstant({
    planned,
    kind: 'series',
    resultType: 'vector',
    series: [],
    atMs: 1,
    completeness: EC,
  });
  const nan = (...values: number[]): ExploreResult =>
    fromRange({
      ...R_A,
      series: R_A.series.map((s) => ({ ...s, values: Float64Array.from(values) })),
    });
  const show = (
    result: ExploreResult,
    vis: Parameters<typeof panelView>[1],
    run: Partial<PanelRun> = {},
    more: Partial<NonNullable<PanelRun['outcome']>> = {},
  ) => panelView({ ...BASE, ...run, outcome: { key: [], planned, result, ...more } }, vis, 'T');

  const KINDS = [
    'auto',
    'line',
    'bars',
    'heatmap',
    'stat',
    'gauge',
    'bullet',
    'barchart',
    'bargauge',
    'pie',
    'histogram',
    'stateTimeline',
  ] as const;

  it('no series is no data on every kind', () => {
    for (const kind of KINDS) {
      for (const result of [EMPTY_RANGE, EMPTY_INSTANT]) {
        expect(show(result, { kind }), kind).toEqual(SERIES);
        expect(show(result, { kind }, {}, { logKind: 'series' }), `${kind} LogQL`).toEqual(SERIES);
      }
    }
    // A map keeps its basemap and a table its body: they say it themselves.
    for (const kind of ['geomap', 'table'] as const) {
      expect(show(EMPTY_RANGE, { kind }), kind).toEqual({ kind, noData: true });
      expect(show(EMPTY_RANGE, { kind }, { moved: true }), kind).toEqual({ kind });
      expect(show(fromRange(R_A), { kind }), kind).toEqual({ kind });
    }
    // With series it does need buckets.
    expect(show(fromRange(R_A), { kind: 'heatmap' })).toMatchObject({ state: 'noBuckets' });
  });

  it('a LogQL metric answer without series on the stream path, and an empty log volume', () => {
    const state = { phase: 'series', series: { ...seriesResult(), series: [] } };
    const stream = { pager: {}, state } as unknown as NonNullable<PanelRun['stream']>;
    for (const kind of ['auto', 'barchart', 'pie', 'bargauge'] as const) {
      expect(panelView({ ...BASE, stream }, { kind }, 'T'), kind).toEqual(SERIES);
    }
    const volume = (values: number[]): VolumeResult => ({
      ...R_A,
      planned: { language: 'logql' } as unknown as VolumeResult['planned'],
      series:
        values.length === 0
          ? []
          : [{ ...(R_A.series[0] as SeriesFrame), values: Float64Array.from(values) }],
    });
    for (const v of [volume([]), volume([0, 0, NaN])]) {
      const o = { logKind: 'streams', volume: v } as const;
      expect(show(EMPTY_RANGE, { kind: 'bars' }, {}, o)).toEqual(SERIES);
      expect(show(EMPTY_RANGE, { kind: 'bars' }, { moved: true }, o)).toEqual({ kind: 'loading' });
    }
    // Not told as "no data": log lines on a kind that draws metrics.
    expect(show(EMPTY_RANGE, { kind: 'line' }, {}, { logKind: 'streams' })).toMatchObject({
      state: 'notMetric',
    });
  });

  it('only NaN; the no-value text', () => {
    const none = nan(NaN, NaN, Infinity);
    for (const kind of ['auto', 'line', 'bars'] as const) {
      expect(show(none, { kind }), kind).toEqual(VALUES);
      // Finite values beside the window only: the window's axes would be bare.
      expect(show(none, { kind }, {}, { held: fromRange(R_A) }), kind).toEqual(VALUES);
    }
    for (const kind of ['stat', 'gauge', 'stateTimeline'] as const) {
      expect(show(none, { kind }), kind).toMatchObject({ kind: 'frame', vis: kind });
    }
    expect(show(nan(NaN, 1, NaN), { kind: 'line' })).toMatchObject({ kind: 'frame' });
    const fields = { defaults: { noValue: '0' }, overrides: [] };
    expect(show(EMPTY_RANGE, { kind: 'stat', fields })).toEqual({
      kind: 'message',
      state: 'noData',
      text: '0',
      large: true,
    });
    expect(show(EMPTY_RANGE, { kind: 'line', fields })).toEqual({
      kind: 'message',
      state: 'noData',
      text: '0',
    });
    expect(show(none, { kind: 'line', fields })).toEqual(VALUES);
  });

  it('a histogram without a number bins nothing: as a line, and Loading over another question', () => {
    const none = nan(NaN, NaN, NaN);
    expect(show(none, { kind: 'histogram' })).toEqual(VALUES);
    expect(show(none, { kind: 'histogram' }, { moved: true })).toEqual({ kind: 'loading' });
    // It counts what it can't place: that is not nothing.
    expect(show(nan(NaN, Infinity, NaN), { kind: 'histogram' })).toMatchObject({
      kind: 'histogram',
    });
  });

  it('a string is an answer: a table shows it as the other kinds do', () => {
    const text = fromInstant({
      planned,
      kind: 'string',
      value: 'hello',
      timestampMs: 1,
      atMs: 1,
      completeness: EC,
    });
    for (const kind of ['table', 'line', 'stat'] as const) {
      expect(show(text, { kind }), kind).toEqual({
        kind: 'message',
        state: 'string',
        text: 'String result: hello',
      });
    }
  });

  it('a partial answer, or one to another question, is Loading; an error stays an error', () => {
    for (const kind of KINDS) {
      expect(show(EMPTY_RANGE, { kind }, {}, { partial: true }), kind).toEqual({ kind: 'loading' });
      expect(show(EMPTY_RANGE, { kind }, { moved: true }), kind).toEqual({ kind: 'loading' });
    }
    expect(show(nan(NaN), { kind: 'line' }, {}, { partial: true })).toEqual({ kind: 'loading' });
    // Older data that still stand are drawn.
    expect(show(fromRange(R_A), { kind: 'line' }, { moved: true })).toMatchObject({
      kind: 'frame',
    });
    const error = new ApiError('network', 'x');
    expect(show(EMPTY_RANGE, { kind: 'line' }, { error })).toMatchObject({ kind: 'error' });
    expect(
      show(EMPTY_RANGE, { kind: 'line' }, { blocked: 'variable', missing: ['x'] }),
    ).toMatchObject({ state: 'variable' });
  });
});
