// unit:prom-page-press: steps and sides found again in the text that other presses left (T09 §4.9).
import { describe, expect, it } from 'vitest';
import { carryOf, type Change } from './carry';

/** A change that puts `insert` in place of the first `old`. */
const change = (before: string, old: string, insert: string): Change => {
  const from = before.indexOf(old);
  const to = from + old.length;
  return {
    before,
    after: before.slice(0, from) + insert + before.slice(to),
    splices: [{ from, to, insert }],
  };
};

describe('unit:prom-page-press carry', () => {
  it('a step by where it stands', () => {
    const c = change('max(max(up))', 'up', 'rate(a_total[5m])');
    const to = carryOf([c], c.before, c.after);
    expect([to.step(0), to.step(1), to.step(7)]).toEqual([1, 2, null]);
  });
  it('through several changes, and none when it went', () => {
    const one = change('sum(rate(a_total[5m]))', 'rate(a_total[5m])', 'up');
    const two = change(one.after, 'up', 'abs(up)');
    const to = carryOf([one, two], one.before, two.after);
    expect([to.step(0), to.step(1)]).toEqual([null, 1]);
    // From the middle on.
    expect(carryOf([one, two], one.after, two.after).step(0)).toBe(1);
  });
  it('one that was written anew, when there is no other like it', () => {
    const c = change('sum(rate(a[5m]))', 'rate(a[5m])', 'rate(b[1m])');
    expect(carryOf([c], c.before, c.after).step(0)).toBe(0);
    const word = change('max(up)', 'max', 'min');
    expect(carryOf([word], word.before, word.after).step(0)).toBeNull();
  });
  it('a side, also when one before it went', () => {
    const c = change('up / a - b', 'up / ', '');
    const to = carryOf([c], c.before, c.after);
    expect([to.side(0), to.side(1), to.side(2)]).toEqual([null, 0, 1]);
    const other = change('up / a', 'up', 'b');
    expect(carryOf([other], other.before, other.after).side(1)).toBe(1);
  });
  it('nothing of a text that nobody knows how it changed; all of one that is the same', () => {
    expect(carryOf([], 'max(up)', 'min(up)').step(0)).toBeNull();
    expect(carryOf([], 'max(up)', 'max(up)').step(0)).toBe(0);
  });
});
