/** The TS twin of `unseen_test.go`: an alert that fired is over only when a value was seen that is fine. */
import { describe, expect, it } from 'vitest';
import { coreRule, T0 } from '../../test/backtestSynth';
import { newInstance, step } from './step';
import type { CoreRule, Result, State, Transition } from './types';

const MIN = 60_000;
const RESULTS: Record<string, Result> = {
  b: { kind: 'value', value: 1 },
  f: { kind: 'value', value: 0 },
  n: { kind: 'noSeries', value: 0 },
  e: { kind: 'error', value: 0 },
  p: { kind: 'paused', value: 0 },
};
const ACTIVE = new Set<State>(['firing', 'nodata', 'error', 'paused']);
const toldOver = (r: Transition): boolean => r.outbox && r.gone !== true && !ACTIVE.has(r.to);

const ALERT = { noDataAlert: true };
const FOR = { forMs: 5 * MIN };
const N = 'n';
const FLAPPING = 'bfbfbfbbb';

const CASES: readonly [string, Partial<CoreRule>, string, State][] = [
  ['failed, then one check without data', {}, 'been', 'error'],
  ['the same, alert', ALERT, 'been', 'error'],
  ['failed, then without data for its for', { ...ALERT, ...FOR }, `bbbbbbee${N.repeat(6)}`, 'nodata'],
  ['failed, without data, and bad again', {}, 'beennb', 'firing'],
  ['with a for: failed, and bad again', FOR, 'bbbbbbeeb', 'firing'],
  ['with a for: NoData, and bad again', { ...ALERT, ...FOR }, `bbbbbb${N.repeat(7)}b`, 'firing'],
  ['with a for: paused, and bad again', FOR, 'bbbbbbppb', 'firing'],
  ['paused, then two checks without data', {}, 'bpnn', 'firing'],
  ['paused, then a failed query', {}, 'bpe', 'firing'],
  ['NoData paused, then one check without data', ALERT, 'nnnpn', 'nodata'],
  ['NoData failed, then one without data', ALERT, 'nnneen', 'nodata'],
  ['failed, then an hour without data', {}, `bee${N.repeat(61)}`, 'normal'],
  ['flapping and damped, paused', { damping: true }, `${FLAPPING}pnn`, 'firing'],
  ['flapping and damped, an hour', { damping: true }, `${FLAPPING}p${N.repeat(62)}`, 'normal'],
];

describe('an end that nobody saw (T16-003)', () => {
  it.each(CASES)('unseen: %s', (_name, over, run, want) => {
    const rule: CoreRule = { ...coreRule({ value: 0 }), noDataAlert: false, forMs: 0, ...over };
    let s = newInstance();
    let fired = false;
    [...run].forEach((c, i) => {
      const result = RESULTS[c];
      if (result === undefined) throw new Error(c);
      const input = { t: T0 + i * MIN, result, silenced: false, maintenance: false };
      const [next, recs] = step(s, input, rule);
      const over = recs.filter(
        (r) => toldOver(r) && c !== 'f' && (fired || r.from === 'nodata' || r.from === 'paused'),
      );
      expect(over, `minute ${String(i)}, ${c}`).toEqual([]);
      s = next;
      fired ||= s.state === 'firing';
    });
    expect(s.state).toBe(want);
  });
});
