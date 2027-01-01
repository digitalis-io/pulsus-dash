/** The stub's fields of log lines (T07-033): those of `queryLogs`' 30 made-up lines, and some that JSON lines would have. */
import type { LogField, LogFieldsApi, LogSample } from '../logFields';

const SAMPLE: LogSample = {
  lines: 1000,
  total: 48_210,
  exact: false,
  reads: 4,
  missed: 0,
  partial: 0,
};

/** Each stage leaves half of the lines, so that no two queries have the same numbers by accident. */
const sampleOf = (query: string): LogSample => ({
  ...SAMPLE,
  total: Math.round((SAMPLE.total ?? 0) / 2 ** (query.split('|').length - 1)),
});

const field = (
  name: string,
  source: LogField['source'],
  values: readonly (readonly [string, number])[],
  more: Partial<LogField> = {},
): LogField => ({
  name,
  source,
  parsers: source === 'line' ? ['json'] : [],
  type: 'string',
  lines: values.reduce((n, [, lines]) => n + lines, 0),
  distinct: values.length,
  values: values.map(([value, lines]) => ({ value, lines })),
  ...more,
});

const FIELDS: readonly LogField[] = [
  field('level', 'label', [
    ['info', 684],
    ['error', 190],
    ['warn', 126],
  ]),
  field(
    'status',
    'line',
    [
      ['200', 700],
      ['504', 120],
      ['404', 60],
      ['500', 20],
    ],
    { type: 'int', min: 200, max: 504 },
  ),
  field('upstream', 'line', [
    ['payments', 420],
    ['postgres', 80],
  ]),
  field('pod', 'label', [
    ['stub-0', 334],
    ['stub-1', 333],
    ['stub-2', 333],
  ]),
  field(
    'route',
    'line',
    [
      ['/checkout', 500],
      ['/cart', 200],
      ['/search', 100],
      ['/login', 50],
      ['/pay', 20],
    ],
    { distinct: 9, lines: 900 },
  ),
  field('duration_ms', 'line', [], {
    type: 'int',
    lines: 900,
    distinct: 412,
    min: 3,
    max: 5012,
  }),
  field('request_id', 'line', [], { lines: 900, distinct: 900 }),
  field('service_name', 'label', [['stub', 1000]]),
  field('retry', 'line', [['true', 12]], { type: 'boolean' }),
];

/** The one service that the stub has. */
const PLACES = new Map([
  ['stub', { name: 'stub', state: 'counted', lines: 48_210, errors: 9_160 } as const],
]);

export const stubLogFields: LogFieldsApi = {
  begin: (_tenant, _req, signal) => {
    signal?.throwIfAborted();
    return Promise.resolve({
      // One made-up service with too many streams to be read with the others.
      text: '{service_name=~".+", service_name!="edge"}',
      label: 'service_name',
      without: [{ value: 'edge', share: 0.4 }],
      covers: 'unknown',
      pending: false,
      reason: null,
    });
  },
  fields: (_tenant, req, signal) => {
    signal?.throwIfAborted();
    return Promise.resolve({
      sample: sampleOf(req.query),
      level: { field: 'level', source: 'label', parsers: [], lines: 1000 },
      fields: FIELDS,
      moreFields: false,
    });
  },
  values: (_tenant, req, signal) => {
    signal?.throwIfAborted();
    const sample = sampleOf(req.query);
    const values = (FIELDS.find((f) => f.name === req.field)?.values ?? []).map((v) => ({
      value: v.value,
      lines: Math.round((v.lines * (sample.total ?? 0)) / sample.lines),
    }));
    return Promise.resolve({
      values,
      exact: values.length > 0,
      reason: values.length > 0 ? null : 'many_values',
      sample,
      lines: values.length > 0 ? (sample.total ?? null) : sample.lines,
      more: false,
    });
  },
  places: (_tenant, req, signal) => {
    signal?.throwIfAborted();
    return Promise.resolve({
      places: req.label === 'service_name' ? PLACES : new Map(),
      complete: true,
      asOf: req.toMs,
    });
  },
};
