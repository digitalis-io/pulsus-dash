// unit:query-frame (SRF-093): what is chosen in the four lists, in a few words.
import { describe, expect, it } from 'vitest';
import { reading } from './asked';
import { chosenWords, rowName } from './chosenWords';
import { viewOf } from './view';

const said = (q: string) => {
  const r = reading(q);
  const w = chosenWords(
    r,
    r.selectors,
    (m) => m.replace(/_bucket$/, ''),
    viewOf(r, () => 'unknown').map(rowName),
  );
  return [w.metric, w.label, w.value, w.function];
};

describe('unit:query-frame the words of what is chosen', () => {
  for (const [q, want] of [
    ['', ['none yet', 'not grouped', 'any', 'none']],
    ['x_bucket', ['x', 'not grouped', 'any', 'none']],
    ['up', ['up', 'not grouped', 'any', 'none']],
    ['sum(up)', ['up', 'not grouped', 'any', 'sum']],
    ['topk(5, sum by (a, b) (rate(x[5m])))', ['x', 'by a, b', 'any', 'rate, sum, topk']],
    ['sum without (pod) (up)', ['up', 'by all but pod', 'any', 'sum']],
    ['{a="1"}', ['none yet', 'not grouped', 'a is 1', 'none']],
    ['up{a=~"1|2",b!="3"}', ['up', 'not grouped', 'a is 1 or 2, b is not 3', 'none']],
    ['up{a!~"1|2"}', ['up', 'not grouped', 'a is not 1 or 2', 'none']],
    [
      'up{a=~"x.*",b!~".*y.*"}',
      ['up', 'not grouped', 'a starts with x, b doesn’t contain y', 'none'],
    ],
    ['up{a!="",b=""}', ['up', 'not grouped', 'a is there, b is missing', 'none']],
    ['up{a=~"|1"}', ['up', 'not grouped', 'a is missing, 1', 'none']],
    ['a{x="1"} / b{x="1"}', ['a, b', 'not grouped', 'x is 1', '/']],
    // What can't be taken apart isn't "none".
    ['sum(up', ['written by hand', 'written by hand', 'written by hand', 'written by hand']],
    ['{__name__=~"http.*"}', ['written by hand', 'not grouped', 'any', 'none']],
  ] as const)
    it(q === '' ? 'nothing' : q, () => {
      expect(said(q)).toEqual(want);
    });
});
