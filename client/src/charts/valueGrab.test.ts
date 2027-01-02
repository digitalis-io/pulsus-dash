import { describe, expect, it } from 'vitest';
import { grabText, grabTime, type Grab, type GrabRow } from './valueGrab';

const G: Grab = {
  title: 'CPU by namespace',
  tMs: Date.UTC(2026, 11, 22, 13, 5, 10),
  timeZone: 'Europe/Paris',
  rows: [
    { name: 'monitoring', value: 0.41351234567, shown: '0.414 cores' },
    { name: 'a, "b"', value: NaN, shown: 'no value' },
  ],
  lines: [],
};

describe('unit:value-grab', () => {
  it('text: the title, the time with its offset, then aligned columns with the full value', () => {
    expect(grabText(G, 'text')).toBe(
      [
        'CPU by namespace',
        '2026-12-22 14:05:10.000 +01:00',
        '',
        'series              value        shown',
        'monitoring  0.41351234567  0.414 cores',
        'a, "b"                        no value',
      ].join('\n'),
    );
  });

  it('CSV: the time in UTC on every row, names quoted, no value left empty', () => {
    expect(grabText(G, 'csv')).toBe(
      [
        'time,series,value,shown',
        '2026-12-22T13:05:10.000Z,monitoring,0.41351234567,0.414 cores',
        '2026-12-22T13:05:10.000Z,"a, ""b""",,no value',
      ].join('\n'),
    );
  });

  it('a mark without a time or rows: its lines as they are, in either format', () => {
    const g: Grab = {
      ...G,
      title: '',
      tMs: null,
      rows: [],
      lines: ['10 % – 15 %', '7,210 (24 %)'],
    };
    expect(grabText(g, 'text')).toBe('10 % – 15 %\n7,210 (24 %)');
    expect(grabText(g, 'csv')).toBe('10 % – 15 %\n7,210 (24 %)');
  });

  it('the offset west of Greenwich and in UTC', () => {
    expect(grabTime(0, 'America/New_York')).toBe('1969-12-31 19:00:00.000 -05:00');
    expect(grabTime(0, 'UTC')).toBe('1970-01-01 00:00:00.000 +00:00');
  });

  const LABELS = [
    ['__name__', 'cpu'],
    ['pod', 'web-1'],
    ['7', 'a "b"\\\n'],
    ['näme', '日本'],
    ['__proto__', 'x'],
  ] as const;
  const row = (value: number, more: Partial<GrabRow> = {}): GrabRow => ({
    name: 'cpu{…}',
    own: '',
    value,
    shown: 's',
    unit: 'cores',
    labels: LABELS,
    ...more,
  });

  it('JSON of one series: a label a line, in the order given, whatever they are called', () => {
    const text = grabText({ ...G, rows: [row(0.41351234567)] }, 'json');
    expect(text).toBe(
      [
        '{',
        '  "time": "2026-12-22T13:05:10.000Z",',
        '  "value": 0.41351234567,',
        '  "unit": "cores",',
        '  "labels": {',
        '    "__name__": "cpu",',
        '    "pod": "web-1",',
        '    "7": "a \\"b\\"\\\\\\n",',
        '    "näme": "日本",',
        '    "__proto__": "x"',
        '  }',
        '}',
      ].join('\n'),
    );
    const labels = (JSON.parse(text) as { labels: object }).labels;
    expect(Object.entries(labels).sort()).toEqual([...LABELS].map((l) => [...l]).sort());
  });

  it('JSON of several: the time once; no value is null, an infinity its name', () => {
    const rows = [row(NaN), row(Infinity), row(-Infinity), row(1e21, { own: 'B' }), ...G.rows];
    const read = JSON.parse(grabText({ ...G, rows, lines: ['x'] }, 'json')) as {
      series: { value: unknown; series?: string }[];
    };
    expect(read).toMatchObject({ time: '2026-12-22T13:05:10.000Z', notes: ['x'] });
    expect(read.series.map((s) => s.value)).toEqual([
      null,
      '+Inf',
      '-Inf',
      1e21,
      0.41351234567,
      null,
    ]);
    expect(read.series.map((s) => s.series)).toEqual([
      undefined,
      undefined,
      undefined,
      'B',
      'monitoring',
      'a, "b"',
    ]);
  });

  it('text of one series: a label a line, aligned', () => {
    const labels = [
      ['__name__', 'cpu'],
      ['pod', 'web-1'],
    ] as const;
    expect(grabText({ ...G, rows: [row(1.25, { labels, own: '1d earlier' })] }, 'text')).toBe(
      [
        'CPU by namespace',
        '2026-12-22 14:05:10.000 +01:00',
        '',
        'series    1d earlier',
        'value     1.25',
        'shown     s',
        '',
        '__name__  cpu',
        'pod       web-1',
      ].join('\n'),
    );
  });

  const several = (pods: readonly string[]): string =>
    grabText(
      {
        ...G,
        title: '',
        tMs: null,
        rows: pods.map((pod, i) =>
          row(i, {
            labels: [
              ['__name__', 'cpu'],
              ['pod', pod],
            ],
          }),
        ),
      },
      'text',
    );

  it('text of several: what all share once, then a table of what tells them apart', () => {
    expect(several(['a', 'b'])).toBe(
      ['__name__  cpu', '', 'pod  value  shown', 'a        0      s', 'b        1      s'].join(
        '\n',
      ),
    );
  });

  it('text of several whose table would be too wide: a block for each', () => {
    const long = 'x'.repeat(90);
    expect(several([long, 'b'])).toBe(
      [
        '__name__  cpu',
        '',
        `pod    ${long}`,
        'value  0',
        'shown  s',
        '',
        'pod    b',
        'value  1',
        'shown  s',
      ].join('\n'),
    );
  });

  const bare = { ...G, title: '', tMs: null };

  it('labels named as the columns are told from them', () => {
    const labels = (v: string) =>
      [
        ['series', 's'],
        ['value', v],
        ['shown', 'a\nb'],
      ] as const;
    const rows = [row(1, { labels: labels('x'), own: 'B' }), row(2, { labels: labels('y') })];
    expect(grabText({ ...bare, rows }, 'text')).toBe(
      [
        'series (label)  s',
        'shown (label)   a\\nb',
        '',
        'series  value (label)  value  shown',
        'B       x                  1      s',
        '        y                  2      s',
      ].join('\n'),
    );
    expect(grabText({ ...bare, rows: rows.slice(0, 1) }, 'text')).toContain('\nvalue (label)   x');
  });

  it('text in a narrow window: a block for each, also where only names tell them apart', () => {
    expect(grabText({ ...bare, rows: G.rows }, 'text', 34)).toBe(
      [
        'series  monitoring',
        'value   0.41351234567',
        'shown   0.414 cores',
        '',
        'series  a, "b"',
        'shown   no value',
      ].join('\n'),
    );
  });

  it('a total is no series: apart from them in JSON and in text', () => {
    const labels = (pod: string) => [['pod', pod]] as const;
    const total: GrabRow = { name: 'Stacked total', value: 3, shown: '3 s', isTotal: true };
    const rows = [row(1, { labels: labels('a') }), row(2, { labels: labels('b') }), total];
    const read = JSON.parse(grabText({ ...bare, rows }, 'json')) as Record<string, unknown[]>;
    expect(read['series']).toHaveLength(2);
    expect(read['totals']).toEqual([{ name: 'Stacked total', value: 3 }]);
    expect(grabText({ ...bare, rows }, 'text')).toBe(
      [
        'pod  value  shown',
        'a        1      s',
        'b        2      s',
        '',
        'Stacked total  3  3 s',
      ].join('\n'),
    );
    expect(grabText({ ...bare, rows }, 'text', 12)).toMatch(
      /\n\ntotal {2}Stacked total\nvalue {2}3\nshown {2}3 s$/,
    );
  });
});
