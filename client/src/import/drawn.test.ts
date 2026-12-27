/**
 * What the converter writes is drawn (#888): each panel of each converted source is given to the board's own rule,
 * `panelView`, with an answer of the kind that its queries have. A message or an error instead of data is a fault.
 */
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import type { DataPanelSpec, PanelSpec, PlannedQuery } from '../api/types';
import { logPanelPath } from '../boards/logPanel';
import { panelQueries } from '../boards/panelQueries';
import { panelView } from '../boards/panelRun';
import type { PanelRun, PanelStream } from '../boards/usePanelRun';
import type { ExploreResult } from '../vis/autovis';
import { convertBoard, type Answers } from './convert';
import { promShape } from './promShape';
import { readSource } from './read';

const completeness = {
  truncated: false,
  warnings: [],
  infos: [],
  queryId: null,
  dataAgeMs: null,
  readCache: null,
  readCacheThroughMs: null,
};
const planned: PlannedQuery = {
  query: '',
  expanded: '',
  bytes: 0,
  stepMs: 15_000,
  valueType: 'unknown',
  rateCandidate: false,
  rateApplied: false,
  histogram: false,
};
const BASE: PanelRun = {
  text: '',
  blocked: null,
  missing: [],
  tooMany: null,
  refusal: null,
  ready: true,
  outcome: null,
  error: null,
  diagnostics: [],
  fetching: false,
  stepMs: 15_000,
  expanded: null,
  stream: null,
  placeholder: false,
  retry: () => undefined,
  store: 'off',
  rank: null,
  stale: [],
};

/** The answer that the server gives to `text`: two series with its labels, or a scalar. */
function answer(text: string, instant: boolean): ExploreResult {
  const shape = promShape(text.replace(/\$\{?__\w+\}?/g, '1m'));
  if (shape.scalar)
    return { kind: 'scalar', scalar: { timestampMs: 0, value: 1 }, completeness } as ExploreResult;
  const labels = shape.labels ?? (/_bucket\b/.test(text) ? ['le'] : ['a']);
  const n = instant ? 1 : 3;
  const series = [1, 2].map((k) => ({
    key: `s${String(k)}`,
    labels: Object.fromEntries(labels.map((l) => [l, String(k)])),
    timestamps: Float64Array.from({ length: n }, (_, i) => i * 15_000),
    values: Float64Array.from({ length: n }, (_, i) => i + k),
  }));
  return {
    kind: 'series',
    source: instant ? 'instant' : 'range',
    series: labels.length === 0 ? series.slice(0, 1) : series,
    stepMs: instant ? null : 15_000,
    completeness,
  } as ExploreResult;
}

/** A log query answers with lines when it is no more than a selector and its pipeline. */
const lines = (text: string): boolean => /^[\s(]*\{/.test(text);

function shown(p: DataPanelSpec): string {
  const kind = p.vis.kind;
  const instant = p.vis.options?.queryType === 'instant';
  for (const q of panelQueries(p)) {
    if (q.lang === 'expression') continue;
    let run: PanelRun = { ...BASE, text: q.text };
    if (q.lang === 'promql') {
      run = { ...run, blocked: kind === 'logs' ? 'logs' : null };
      run = { ...run, outcome: { key: [], planned, result: answer(q.text, instant) } };
    } else if (logPanelPath(kind) === 'stream') {
      const phase = lines(q.text) ? 'streams' : 'series';
      const state = { phase, series: { frames: [], planned: { stepMs: 1 }, completeness } };
      const stream = { pager: {}, state } as unknown as PanelStream;
      run = { ...run, stream };
    } else {
      const none = { kind: 'series', source: 'range', series: [], stepMs: 1000, completeness };
      run = {
        ...run,
        outcome: {
          key: [],
          planned,
          logKind: lines(q.text) ? 'streams' : 'series',
          result: lines(q.text) ? (none as unknown as ExploreResult) : answer(q.text, false),
        },
      };
    }
    const view = panelView(run, p.vis, p.title ?? '');
    if (view.kind === 'message' || view.kind === 'error') return `${kind}: ${view.text}`;
  }
  return 'drawn';
}

async function panels(source: unknown, answers: Answers = new Map()) {
  const r = await readSource(JSON.stringify(source));
  if (!r.ok) throw new Error(r.code);
  return convertBoard(r.board, answers).flatMap((b) =>
    [...b.spec.panels, ...b.spec.sections.flatMap((s) => s.panels)].map((p) => ({
      p,
      report: b.report.panels.find((x) => x.target.includes(p.id)),
    })),
  );
}
const isData = (p: PanelSpec): boolean => !['text', 'boardList', 'clock'].includes(p.vis.kind);

const DIR = join(import.meta.dirname, '../../../api/fixtures/dashboard-import');
it.each(readdirSync(DIR))('%s: every panel is drawn', async (name) => {
  const f = JSON.parse(readFileSync(join(DIR, name), 'utf8')) as {
    source: unknown;
    answers?: Record<string, readonly string[] | null>;
  };
  for (const { p } of await panels(f.source, new Map(Object.entries(f.answers ?? {}))))
    if (isData(p)) expect(shown(p as DataPanelSpec), p.id).toBe('drawn');
});

const KINDS =
  'timeseries stat gauge bargauge barchart histogram piechart table logs heatmap state-timeline status-history graph singlestat table-old acme-panel'.split(
    ' ',
  );
const QUERIES: readonly (readonly [string, string, string])[] = [
  ['log lines', 'loki', '{a="b"} |= "x" | json'],
  ['log lines after a comment', 'loki', '# all\n{a="b"}'],
  ['a metric of logs', 'loki', 'sum by (a) (count_over_time({a="b"}[5m]))'],
  ['series', 'prometheus', 'sum by (a) (x)'],
  ['a scalar', 'prometheus', '1 + 1'],
  ['buckets', 'prometheus', 'sum by (le) (rate(x_bucket[5m]))'],
];

describe('every kind of the source with every kind of answer', () => {
  for (const [what, type, expr] of QUERIES) {
    it.each(KINDS)(`${what} on %s`, async (kind) => {
      for (const more of [{}, { format: 'table', instant: true }]) {
        const targets = [{ refId: 'A', expr, ...more }];
        const panel = { id: 1, title: 'P', type: kind, datasource: { type }, targets };
        for (const { p, report } of await panels({
          title: 'T',
          schemaVersion: 39,
          panels: [panel],
        })) {
          expect(isData(p)).toBe(true);
          expect(shown(p as DataPanelSpec), report?.verdict).toBe('drawn');
        }
      }
    });
  }

  it('lines and a metric in one panel become panels of their own', async () => {
    const targets = [
      { refId: 'A', expr: '{a="b"}' },
      { refId: 'B', expr: 'sum(count_over_time({a="b"}[5m]))' },
    ];
    const got = await panels({
      title: 'T',
      schemaVersion: 39,
      panels: [{ id: 1, title: 'P', type: 'timeseries', datasource: { type: 'loki' }, targets }],
    });
    expect(got.map((x) => x.p.vis.kind)).toEqual(['logs', 'line']);
    expect(got[0]?.report?.verdict).toBe('approximated');
  });

  it('a table of fields out of log lines is a logs panel, approximated', async () => {
    const [got] = await panels({
      title: 'T',
      schemaVersion: 39,
      panels: [
        {
          id: 1,
          title: 'P',
          type: 'table',
          datasource: { type: 'loki' },
          targets: [{ refId: 'A', expr: '{a="b"}' }],
          transformations: [{ id: 'extractFields', options: { source: 'labels' } }],
        },
      ],
    });
    expect(got?.p.vis.kind).toBe('logs');
    expect(got?.report?.verdict).toBe('approximated');
    expect(got?.report?.notes.map((n) => n.code)).toContain('kindChanged');
  });
});
