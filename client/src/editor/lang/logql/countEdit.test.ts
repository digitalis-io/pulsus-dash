/** unit:logql-count (T09-027): what each press writes in a query that counts, and when it is refused. */
import { describe, expect, it } from 'vitest';
import { counted, OF_BOARDS } from '../../../test/logqlCounts';
import type { MadeLine } from '../../../test/logqlMeaning';
import { editCount, type CountEdit, type CountEditOptions, type CountWritten } from './countEdit';
import type { Measure } from './counting';
import { readCount } from './counting';
import { unreadWords, whyNotCounted } from './countWords';
import { lineRows, type LineAsk } from './lineTexts';
import { editQuery, type FieldRef } from './edit';

const app: FieldRef = { name: 'app', source: 'label', parsers: [] };
const pod: FieldRef = { name: 'pod', source: 'label', parsers: [] };
const level: FieldRef = { name: 'level', source: 'metadata', parsers: [] };
const status: FieldRef = { name: 'status', source: 'line', parsers: ['json'] };
const took: FieldRef = { name: 'took', source: 'line', parsers: ['json'] };
const options: CountEditOptions = { labels: ['app', 'pod', 'level'] };

const LINES = '{app="shop"}';
const DROP = '| drop __error__, __error_details__';
const count: CountEdit = { do: 'measure', measure: { of: 'lines' } };
const rate: CountEdit = { do: 'measure', measure: { of: 'rate' } };
const back: CountEdit = { do: 'measure', measure: null };
const number = (
  of: 'avg' | 'min' | 'max' | 'sum',
  as: 'number' | 'duration' = 'number',
): CountEdit => ({
  do: 'measure',
  measure: { of, field: 'took', as },
  field: took,
});
const p95: CountEdit = {
  do: 'measure',
  measure: { of: 'quantile', at: 0.95, field: 'took', as: 'number' },
  field: took,
};
const by = (field: FieldRef, many?: boolean): CountEdit => ({
  do: 'group',
  field,
  ...(many === undefined ? {} : { many }),
});
const top = (n: number, which: 'top' | 'bottom' = 'top'): CountEdit => ({
  do: 'top',
  top: { which, n },
});

/** Presses one after another, each given the answer before; the text after each, or the reason. */
function press(text: string, ...edits: CountEdit[]): string[] {
  let q: string | CountWritten = text;
  return edits.map((e) => {
    const r = editCount(q, e, options);
    if (!r.ok) return r.reason;
    q = r;
    return r.text;
  });
}
const last = (text: string, ...edits: CountEdit[]) => press(text, ...edits).at(-1);

describe('unit:logql-count from lines to a count and back', () => {
  it.each<[string, string, CountEdit[], string]>([
    ['lines in each step', LINES, [count], `sum(count_over_time(${LINES} [$__interval]))`],
    ['lines a second', LINES, [rate], `sum(rate(${LINES} [$__interval]))`],
    [
      'lines behind a parser: those that can’t be read count too',
      `${LINES} | json`,
      [count],
      `sum(count_over_time(${LINES} | json ${DROP} | keep pulsus_dash_field [$__interval]))`,
    ],
    [
      'the average of a number in the line',
      LINES,
      [number('avg')],
      `avg_over_time(${LINES} | json ${DROP} | keep took | unwrap took | __error__="" [$__interval])`,
    ],
    [
      'the sum of a duration, grouped',
      LINES,
      [number('sum', 'duration'), by(level)],
      `sum by (level) (sum_over_time(${LINES} | json ${DROP} | keep took, level | unwrap duration(took) | __error__="" [$__interval]))`,
    ],
    [
      'what most stay under, grouped',
      LINES,
      [p95, by(status)],
      `quantile_over_time(0.95, ${LINES} | json ${DROP} | keep took, status | unwrap took | __error__="" [$__interval]) by (status)`,
    ],
    ['grouped by itself: by rate', LINES, [by(pod)], `sum by (pod) (rate(${LINES} [$__interval]))`],
    [
      'grouped by a field of the line',
      LINES,
      [by(status)],
      `sum by (status) (rate(${LINES} | json ${DROP} | keep status [$__interval]))`,
    ],
    [
      'grouped by a label with many values: the ten highest',
      LINES,
      [by(pod, true)],
      `topk(10, sum by (pod) (rate(${LINES} [$__interval])))`,
    ],
    [
      'the lowest three',
      LINES,
      [count, by(pod), top(3, 'bottom')],
      `bottomk(3, sum by (pod) (count_over_time(${LINES} [$__interval])))`,
    ],
  ])('%s', (_what, text, edits, want) => {
    expect(last(text, ...edits)).toBe(want);
    // And the lines again, without what presses added.
    expect(last(text, ...edits, back)).toBe(text);
    expect(readCount(want).kind).toBe('count');
  });

  it('takes the range that it is given, and keeps the one that is there', () => {
    const r = editCount(LINES, count, { range: '5m' });
    expect(r.ok && r.text).toBe(`sum(count_over_time(${LINES} [5m]))`);
    expect(r.ok && last(r.text, number('max'))).toContain('| __error__="" [5m])');
    expect(editCount(LINES, count, { range: '5' })).toEqual({ ok: false, reason: 'number' });
  });
});

describe('unit:logql-count one stretch', () => {
  const typed = `topk( 5, sum by(pod)(\n  rate( {app="shop", a!="b"}\n  |= "x" [ 5m ] ) ))  `;
  it.each<[string, CountEdit, string, string]>([
    ['the function', count, 'rate(', 'count_over_time('],
    ['one more label', by(app), '(pod)', '(pod, app)'],
    ['how many', top(7), ' 5,', ' 7,'],
    ['lowest', top(5, 'bottom'), 'topk', 'bottomk'],
    ['no top', { do: 'top', top: null }, typed.trim(), typed.trim().slice(9, -1)],
    ['no group', { do: 'ungroup', name: 'pod' }, 'sum by(pod)(', 'sum('],
    ['a word', { do: 'text', values: ['y'] }, '|= "x"', '|= "x"\n  |= "y"'],
    ['a label', { do: 'not', field: pod, values: ['p'] }, 'a!="b"', 'a!="b", pod!="p"'],
  ])('%s', (_what, edit, from, to) => {
    const r = editCount(typed, edit, options);
    expect(r.ok && r.text).toBe(typed.replace(from, () => to));
  });

  it('a field of the line brings its parser, and what a count then needs; the parser goes with it', () => {
    const text = `sum by (app) (rate(${LINES}[5m]))`;
    const only: CountEdit = { do: 'only', field: status, values: ['500'] };
    const none: CountEdit = { ...only, values: [] };
    expect(press(text, only, none)).toEqual([
      `sum by (app) (rate(${LINES} | json | status="500" ${DROP} | keep app[5m]))`,
      `sum by (app) (rate(${LINES} ${DROP} | keep app[5m]))`,
    ]);
    // A parser stays as long as something reads what it finds.
    expect(press(text, by(status), only, none, { do: 'ungroup', name: 'status' })).toEqual([
      `sum by (app, status) (rate(${LINES} | json ${DROP} | keep app, status[5m]))`,
      `sum by (app, status) (rate(${LINES} | json | status="500" ${DROP} | keep app, status[5m]))`,
      `sum by (app, status) (rate(${LINES} | json ${DROP} | keep app, status[5m]))`,
      `sum by (app) (rate(${LINES} ${DROP} | keep app[5m]))`,
    ]);
  });

  it('what a person wrote stays as it is', () => {
    const text = `sum(rate(${LINES} | json [5m]))`;
    expect(last(text, { do: 'text', values: ['x'] })).toBe(
      `sum(rate(${LINES} |= "x" | json [5m]))`,
    );
  });

  it('a `keep` with more than the count needs is a person’s, and stays', () => {
    const text = `avg_over_time(${LINES} | json | keep pod, took | unwrap took [5m])`;
    expect(last(text, back)).toBe(`${LINES} | json | keep pod, took`);
    expect(last(text, by(app))).toBe('taken-away');
    expect(last(text, by(pod))).toBe(`${text} by (pod)`);
  });

  it('a number in another way', () => {
    const text = `avg_over_time(${LINES} | unwrap took | __error__="" [5m]) by (pod)`;
    const as = (measure: Measure): CountEdit => ({ do: 'measure', measure });
    expect(last(text, as({ of: 'max', field: 'took', as: 'number' }))).toBe(
      text.replace('avg', 'max'),
    );
    expect(last(text, p95)).toBe(text.replace('avg_over_time(', 'quantile_over_time(0.95, '));
    expect(last(text, p95, number('avg'))).toBe(text);
    expect(last(text, number('sum'))).toBe(
      `sum by (pod) (sum_over_time(${LINES} | json ${DROP} | keep pod, took | unwrap took | __error__="" [5m]))`,
    );
    // Without a label: one curve, not one for each set of labels.
    expect(last(text, { do: 'ungroup', name: 'pod' })).toBe(
      `avg_over_time(${LINES} | keep took | unwrap took | __error__="" [5m])`,
    );
  });
});

describe('unit:logql-count set for you', () => {
  it('the ten highest and their label go with each other', () => {
    for (const out of [
      { do: 'top', top: null },
      { do: 'ungroup', name: 'pod' },
    ] as const) {
      expect(last(LINES, by(pod, true), out)).toBe(LINES);
      expect(last(LINES, count, by(pod, true), out)).toBe(last(LINES, count));
    }
  });

  it('what a person has taken up stays', () => {
    const grouped = `sum by (pod) (rate(${LINES} [$__interval]))`;
    expect(last(LINES, by(pod, true), top(5), { do: 'top', top: null })).toBe(grouped);
    expect(last(LINES, by(pod), rate, { do: 'ungroup', name: 'pod' })).toBe(
      `sum(rate(${LINES} [$__interval]))`,
    );
    // Typed, nobody knows that it was set.
    expect(last(`topk(10, ${grouped})`, { do: 'top', top: null })).toBe(grouped);
  });

  it('says what it set', () => {
    const r = editCount(LINES, by(pod, true), options);
    expect(r.ok && r.set).toEqual({ rate: true, top: ['pod'] });
  });
});

describe('unit:logql-count keeps what a person typed', () => {
  it.each([
    '| json | drop __error__',
    '| json | drop __error__, __error_details__ | keep pod',
    '| json | drop __error__, __error_details__ | keep pod, level',
  ])('%s comes back', (stages) => {
    const text = `${LINES} ${stages}`;
    for (const e of [count, by(pod)]) {
      expect(last(text, e, back)).toBe(text);
      expect(last(text, e, { do: 'text', values: ['x'] }, back)).toBe(
        text.replace(LINES, `${LINES} |= "x"`),
      );
    }
  });

  it('a count that is given as a text alone keeps stages that may be a person’s', () => {
    const text = `${LINES} | json ${DROP} | keep pod`;
    expect(last(`sum by (pod) (rate(${text} [5m]))`, back)).toBe(text);
    // This one is never a person's.
    expect(last(last(`${LINES} | json`, count) ?? '', back)).toBe(`${LINES} | json`);
  });

  it('a look at the lines that can’t be read can be counted', () => {
    expect(last(`${LINES} | json | __error__!=""`, count)).toBe(
      `sum(count_over_time(${LINES} | json | __error__!="" ${DROP} | keep pulsus_dash_field [$__interval]))`,
    );
  });
});

describe('unit:logql-count text in the lines', () => {
  const filters = [
    '|= "a" or `b"c`',
    '!~ "(?i)x\\\\.y"',
    '|~ `took (\\d+)ms`',
    '|= ip("10.0.0.0/8")',
    '!= ip("10.0.0.1-10.0.0.9") or "x"',
    '|> "<_> x"',
    '|= word("a", "b")',
    '|= "$who"',
  ];
  const lines = `${LINES} ${filters.join('\n  ')}\n  | json`;
  const sources = (text: string) =>
    readCount(text).parts.flatMap((p) => lineRows(p.lines).map((l) => l.source));

  it('every row stays as it is written, through each press', () => {
    for (const text of press(lines, count, by(pod, true), number('avg'), by(status), p95, back)) {
      expect(sources(text)).toEqual(filters);
    }
  });

  it('a row is changed in a count as in the lines', () => {
    const ask: LineAsk = { kind: 'pattern', not: true, anyCase: true, texts: [{ text: 'p`q' }] };
    const counts = last(lines, count) ?? '';
    for (const [k] of [...filters, 'a new one'].entries()) {
      const at = (text: string) => {
        const row = readCount(text).parts.flatMap((p) => lineRows(p.lines))[k];
        return { do: 'line', at: row ? { from: row.from, to: row.to } : null, ask } as const;
      };
      const alone = editQuery(lines, at(lines));
      if (!alone.ok) throw new Error(alone.reason);
      expect(last(counts, at(counts))).toBe(counts.replace(lines, () => alone.text));
    }
  });
});

describe('unit:logql-count what is round the function', () => {
  it('lines that a typed count left out stay out', () => {
    const typed = `max_over_time(${LINES} | json | status>=500 | unwrap took | __error__="" [5m]) by (pod)`;
    const filter: CountEdit = { do: 'range', field: took, bounds: [{ op: '>=', value: 1 }] };
    expect(last(typed, filter)).toBe(typed.replace('>=500', '>=500 | took>=1'));
    expect(last(typed, number('sum'))).toBe(
      `sum by (pod) (sum_over_time(${LINES} | json | status>=500 | keep pod, took | unwrap took | __error__="" [5m]))`,
    );
  });

  it('a sum isn’t grouped by its own number, which the source forgets', () => {
    const own = { name: 'took', source: 'line', parsers: ['json'] } as const;
    const reason = 'own-number';
    expect(press(LINES, number('sum'), by(own)).at(-1)).toBe(reason);
    expect(press(LINES, by(own), number('sum')).at(-1)).toBe(reason);
    expect(last(LINES, by(own), number('avg'))).toContain('by (took)');
  });

  it('another function is written anew where the sum round it is wrong for it', () => {
    const text = `sum(rate(${LINES} | json | unwrap took [5m]))`;
    const avg = `avg_over_time(${LINES} | json ${DROP} | keep took | unwrap took | __error__="" [5m])`;
    expect(last(text, number('avg'))).toBe(avg);
    expect(last(avg.replace('avg', 'sum(avg') + ')', number('avg'))).toBe(avg);
    expect(last(text, number('sum'))).toBe(text.replace('rate', 'sum_over_time'));
  });

  it('a rate of a number is grouped from outside', () => {
    const text = `rate(${LINES} | unwrap bytes(size) [5m])`;
    expect(last(text, by(pod))).toBe(`sum by (pod) (${text})`);
  });

  it('the parser of the group stays, also when a label somewhere has the same name', () => {
    const own: FieldRef = { name: 'level', source: 'line', parsers: ['json'] };
    const only: CountEdit = { do: 'only', field: status, values: ['5'] };
    expect(last(LINES, by(own), only, { ...only, values: [] })).toBe(
      `sum by (level) (rate(${LINES} | json ${DROP} | keep level [$__interval]))`,
    );
  });

  it('a parser whose field is read after the number stays', () => {
    const text = `avg_over_time(${LINES} | json | unwrap dur | status="5" [5m]) by (app)`;
    const json = { from: text.indexOf('| json'), to: text.indexOf(' | unwrap') };
    expect(editCount(text, { do: 'remove', at: json }, { labels: ['app', 'dur'] })).toEqual({
      ok: false,
      reason: 'no-part',
    });
  });

  it('the ten highest stay with the last label of many values', () => {
    const trace: FieldRef = { name: 'trace', source: 'label', parsers: [] };
    const both = [by(pod, true), by(trace, true)];
    expect(
      press(LINES, ...both, { do: 'ungroup', name: 'pod' }, { do: 'ungroup', name: 'trace' }).slice(
        2,
      ),
    ).toEqual([`topk(10, sum by (trace) (rate(${LINES} [$__interval])))`, LINES]);
    expect(last(LINES, ...both, { do: 'top', top: null })).toBe(LINES);
  });

  it('a label that stands twice goes twice', () => {
    expect(
      last(`sum by (pod, pod, app) (rate(${LINES}[5m]))`, { do: 'ungroup', name: 'pod' }),
    ).toBe(`sum by (app) (rate(${LINES}[5m]))`);
  });
});

describe('unit:logql-count refuses', () => {
  const two = `sum(rate(${LINES}[5m])) / sum(rate(${LINES}[5m]))`;
  const around = `sum(rate(${LINES}[5m])) * 60`;
  it.each<[string, CountEdit, string]>([
    [two, count, 'several'],
    [two, back, 'several'],
    [two, by(pod), 'several'],
    [two, { do: 'text', values: ['x'] }, 'several'],
    [around, count, 'by-hand'],
    [around, by(pod), 'by-hand'],
    [around, top(3), 'by-hand'],
    [`sum(rate(${LINES}[5m])`, { do: 'text', values: ['x'] }, 'by-hand'],
    [`sum without (pod) (rate(${LINES}[5m]))`, by(app), 'by-hand'],
    [`max by (pod) (rate(${LINES}[5m]))`, number('avg'), 'by-hand'],
    [`rate(${LINES}[5m])`, { do: 'only', field: status, values: ['1'] }, 'ungrouped'],
    [`rate(${LINES}[5m])`, by(status), 'ungrouped'],
    [`count(rate(${LINES}[5m]))`, count, 'by-hand'],
    [`count(rate(${LINES}[5m]))`, { do: 'only', field: status, values: ['1'] }, 'by-hand'],
    [`max by (path) (max_over_time(${LINES} | unwrap took [5m]))`, number('avg'), 'by-hand'],
    [
      `max by (pod) (avg_over_time(${LINES} | unwrap took [5m]))`,
      { do: 'only', field: status, values: ['1'] },
      'by-hand',
    ],
    [`absent_over_time(${LINES}[5m])`, by(pod), 'by-hand'],
    [
      `avg_over_time(${LINES} | json | unwrap took | status="5" [5m]) by (pod)`,
      { do: 'ungroup', name: 'pod' },
      'by-hand',
    ],
    [
      `avg_over_time(${LINES} | json ${DROP} | keep took, pod | unwrap took | pod="5" [5m]) by (pod)`,
      { do: 'ungroup', name: 'pod' },
      'by-hand',
    ],
    [`rate(${LINES}[5m] offset 1h)`, { do: 'only', field: status, values: ['1'] }, 'by-hand'],
    [`avg_over_time(${LINES} | unwrap took | took > 5 [5m])`, back, 'by-hand'],
    [
      `avg_over_time(${LINES} | unwrap took | pod="x" [5m])`,
      { do: 'only', field: pod, values: ['1'] },
      'by-hand',
    ],
    [LINES, top(3), 'no-count'],
    [`sum(rate(${LINES}[5m]))`, top(0), 'top'],
    [`sum(rate(${LINES}[5m]))`, top(2.5), 'top'],
    [`sum(rate(${LINES}[5m]))`, { do: 'only', field: app, values: [] }, 'needs-label'],
    [`sum(rate(${LINES} | json | drop status[5m]))`, by(status), 'taken-away'],
    [`${LINES} | foo`, count, 'unfinished'],
    [`${LINES} | json | unwrap took`, count, 'by-hand'],
    ['', by(pod), 'needs-label'],
    [LINES, { do: 'measure', measure: { of: 'avg', field: 'took', as: 'number' } }, 'name'],
  ])('%s', (text, edit, reason) => {
    expect(editCount(text, edit, options)).toEqual({ ok: false, reason });
  });

  it('with words for each reason of its own', () => {
    for (const why of [
      'several',
      'by-hand',
      'no-count',
      'ungrouped',
      'own-number',
      'top',
    ] as const) {
      expect(whyNotCounted(why)).toMatch(/^[A-Z].*\.$/);
    }
    expect(whyNotCounted('taken-away')).toBeNull();
  });

  it('but what is round the lines can go as a whole, and the lines keep their controls', () => {
    expect(last(around, back)).toBe(LINES);
    expect(last(around, { do: 'text', values: ['x'] })).toBe(`sum(rate(${LINES} |= "x"[5m])) * 60`);
    const text = `avg_over_time(${LINES} | unwrap took | took > 5 [5m])`;
    const [hand] = readCount(text).parts[0]?.after ?? [];
    expect(hand && last(text, { do: 'remove', at: hand })).toBe(text.replace(' | took > 5', ''));
  });

  it('every query of boards: a press on it is done, or nothing has changed', () => {
    const edits = [count, rate, back, number('avg'), p95, by(pod), by(status), top(4)];
    for (const { said, text } of OF_BOARDS) {
      for (const e of edits) {
        const r = editCount(text, e, options);
        if (!r.ok) continue;
        expect([text, r.text, ['several', 'hand', 'empty'].includes(said)]).toEqual([
          text,
          r.text,
          false,
        ]);
        expect([text, r.text, readCount(r.text).kind]).toEqual([
          text,
          r.text,
          e === back || (said.startsWith('lines') && readCount(r.text).kind === 'lines')
            ? 'lines'
            : 'count',
        ]);
      }
    }
  });
});

describe('unit:logql-count ten lines, three unreadable, two without the number', () => {
  const line = (json: Record<string, string> | null): MadeLine => ({
    labels: { app: 'shop' },
    metadata: { level: 'info' },
    json,
    text: json === null ? 'words' : JSON.stringify(json),
  });
  const lines = [
    ...['10', '20', '30', '40', '55'].map((took) => line({ took })),
    line({ msg: 'x' }),
    line({ took: 'long' }),
    line(null),
    line(null),
    line(null),
  ];
  const gives = (...edits: CountEdit[]) => {
    const text = last(`${LINES} | json`, ...edits) ?? '';
    const [part] = readCount(text).parts;
    return [counted(text, lines), part && unreadWords(part)];
  };

  it('counts all ten, and says so', () => {
    expect(gives(count)).toEqual([
      new Map([['', 10]]),
      'Lines that can’t be read are counted too.',
    ]);
    expect(gives(count, by(level))[0]).toEqual(new Map([['level=info', 10]]));
  });

  it('takes the average of the other five, exactly, and says so', () => {
    expect(gives(number('avg'))).toEqual([
      new Map([['', 31]]),
      'Lines without a number in took are left out.',
    ]);
  });

  it('would be refused without that', () => {
    expect(counted(`sum(count_over_time(${LINES} | json [5m]))`, lines)).toBe('refused');
    expect(counted(`avg_over_time(${LINES} | json ${DROP} | unwrap took [5m])`, lines)).toBe(
      'refused',
    );
  });
});
