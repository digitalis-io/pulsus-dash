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

export const stubLogFields: LogFieldsApi = {
  fields: (_tenant, _req, signal) => {
    signal?.throwIfAborted();
    return Promise.resolve({
      sample: SAMPLE,
      level: { field: 'level', source: 'label', parsers: [], lines: 1000 },
      fields: FIELDS,
      moreFields: false,
    });
  },
  values: (_tenant, req, signal) => {
    signal?.throwIfAborted();
    const values = (FIELDS.find((f) => f.name === req.field)?.values ?? []).map((v) => ({
      value: v.value,
      lines: v.lines * 48,
    }));
    return Promise.resolve({
      values,
      exact: values.length > 0,
      reason: values.length > 0 ? null : 'many_values',
      lines: values.length > 0 ? 48_210 : SAMPLE.lines,
      more: false,
    });
  },
};
