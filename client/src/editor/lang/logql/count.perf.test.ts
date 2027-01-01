/** bench:logql-count (T09-027): reading and editing a count of 64,000 characters in under 50 ms, whatever it is. */
import { describe, expect, it } from 'vitest';
import { editCount, type CountEdit } from './countEdit';
import { readCount } from './counting';

const LONG = 64_000;
const fill = (head: string, piece: string, tail = '') =>
  head + piece.repeat(Math.floor((LONG - head.length - tail.length) / piece.length)) + tail;

const TEXTS: Readonly<Record<string, string>> = {
  'many filters': fill('sum(rate({a="b"}', ' | c="1"', ' [5m]))'),
  'many labels': `sum by (${Array.from({ length: 9000 }, (_, k) => `l${k}`).join()}) (rate({a="b"} | json [5m]))`,
  'many lists of lines': fill('sum(rate({a="b"}[5m]))', '+sum(rate({a="b"}[5m]))'),
  'brackets round it':
    '('.repeat(LONG / 2 - 20) + 'sum(rate({a="b"}[5m]))' + ')'.repeat(LONG / 2 - 20),
  'functions round it': fill('', 'sum('),
  'groups never closed': fill('', 'sum by (a)'),
  'open curly brackets': fill('sum(', '{'),
  'lists with nothing between them': fill('sum(', '{a="b"}', ')'),
  'brackets in the lines': fill('sum(rate({a="b"} | ', '(a=1) ', '[5m]))'),
  variables: fill('sum(', '${a}', ')'),
  ranges: fill('sum(rate({a="b"}', '[5m]', '))'),
  'words in a range': fill('sum(rate({a="b"}[', 'a ', ']))'),
  commas: fill('topk(', ',', ')'),
};
const field = { name: 'c', source: 'line', parsers: ['json'] } as const;
const EDITS: readonly CountEdit[] = [
  { do: 'only', field, values: ['2'] },
  { do: 'group', field, many: true },
  { do: 'measure', measure: { of: 'avg', field: 'c', as: 'number' }, field },
  { do: 'measure', measure: null },
];

/** The best of a few rounds: what the work takes when nothing else runs. */
function best(run: () => unknown): number {
  let ms = Infinity;
  for (let k = 0; k < 8 && (k < 3 || ms > 25); k++) {
    const t = performance.now();
    run();
    ms = Math.min(ms, performance.now() - t);
  }
  return ms;
}

describe('bench:logql-count', () => {
  it.each(Object.entries(TEXTS))('%s', (_name, text) => {
    const ms = {
      read: best(() => readCount(text)),
      ...Object.fromEntries(EDITS.map((e, k) => [`${k} ${e.do}`, best(() => editCount(text, e))])),
    };
    expect(Object.entries(ms).filter(([, t]) => t >= 50)).toEqual([]);
  });
});
