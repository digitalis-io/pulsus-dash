/** The TS twin of `unseen_test.go`: an alert that fired is over only when a value was seen that is fine. */
import { describe, expect, it } from 'vitest';
import { coreRule, T0 } from '../../test/backtestSynth';
import { newInstance, step } from './step';
import type { CoreRule, InstanceState, Result, State, Transition } from './types';

const MIN = 60_000;
const RESULTS: Record<string, Result> = {
  b: { kind: 'value', value: 9 },
  f: { kind: 'value', value: 0 },
  q: { kind: 'value', value: NaN },
  n: { kind: 'noSeries', value: 0 },
  e: { kind: 'error', value: 0 },
  p: { kind: 'paused', value: 0 },
};
const ACTIVE = new Set<State>(['firing', 'nodata', 'error', 'paused']);
const toldOver = (r: Transition): boolean =>
  r.outbox && r.unseen === undefined && !ACTIVE.has(r.to);

const ALERT = { noDataAlert: true };
const FOR = { forMs: 5 * MIN };
const N = 'n';
const FLAPPING = 'bfbfbfbbb';

const CASES: readonly [string, Partial<CoreRule>, string, State][] = [
  ['failed, then one check without data', {}, 'been', 'error'],
  ['the same, alert', ALERT, 'been', 'error'],
  [
    'failed, then without data for its for',
    { ...ALERT, ...FOR },
    `bbbbbbee${N.repeat(6)}`,
    'nodata',
  ],
  ['failed, without data, and bad again', {}, 'beennb', 'firing'],
  ['with a for: failed, and bad again', FOR, 'bbbbbbeeb', 'firing'],
  ['with a for: NoData, and bad again', { ...ALERT, ...FOR }, `bbbbbb${N.repeat(7)}b`, 'firing'],
  ['with a for: paused, and bad again', FOR, 'bbbbbbppb', 'firing'],
  ['paused, then two checks without data', {}, 'bpnn', 'firing'],
  ['paused, then a failed query', {}, 'bpe', 'firing'],
  ['NoData paused, then one check without data', ALERT, 'nnnpn', 'nodata'],
  ['NoData failed, then one without data', ALERT, 'nnneen', 'nodata'],
  ['failed, then an hour without data', {}, `bee${N.repeat(61)}`, 'normal'],
  ['one check that answers NaN', {}, 'bq', 'firing'],
  ['NaN and no data by turns, for an hour', {}, `b${'qn'.repeat(31)}`, 'normal'],
  ['ended unseen, then NaN', {}, `b${N.repeat(61)}qqq`, 'normal'],
  ['failed, then NaN', {}, 'beeq', 'error'],
  ['paused, then NaN', {}, 'bpq', 'firing'],
  ['NaN for its for, alert', { ...ALERT, ...FOR }, `bbbbbb${'q'.repeat(6)}`, 'nodata'],
  ['flapping and damped, paused', { damping: true }, `${FLAPPING}pnn`, 'firing'],
  ['damped, paused, seen fine, paused', { damping: true }, 'bfbfbfbbppfpn', 'normal'],
  ['flapping and damped, an hour', { damping: true }, `${FLAPPING}p${N.repeat(62)}`, 'normal'],
];

describe('an end that nobody saw (T16-003)', () => {
  it.each(CASES)('unseen: %s', (_name, over, run, want) => {
    const rule: CoreRule = { ...coreRule({}), ...over };
    let s = newInstance();
    let fired = false;
    Array.from(run).forEach((c, i) => {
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

describe('a value that says nothing (T16-003)', () => {
  const change = (op: string, percent: boolean): CoreRule => {
    const rule = coreRule({});
    return { ...rule, cond: { ...rule.cond, type: 'change', op, percent, by: 5 } };
  };
  const up = change('increase', false);
  const upPct = change('increase', true);
  const downPct = change('decrease', true);
  it.each<[string, CoreRule, number, number | undefined, boolean]>([
    ['NaN', coreRule({}), NaN, undefined, true],
    ['-Inf is below', coreRule({}), -Infinity, undefined, false],
    ['no older value', up, 3, undefined, true],
    ['an older value of NaN', up, 3, NaN, true],
    ['no change', up, 3, 3, false],
    ['Inf since Inf', up, Infinity, Infinity, true],
    ['down from Inf, by percent', downPct, 3, Infinity, true],
    ['down from Inf, looking for more', upPct, 5, Infinity, false],
    ['up from -Inf, by percent', upPct, 5, -Infinity, true],
    ['up from -Inf, looking for less', downPct, 5, -Infinity, false],
    ['nothing since nothing', upPct, 0, 0, false],
    ['up from nothing, looking for less', downPct, 3, 0, false],
  ])('%s', (_name, rule, value, past, unknown) => {
    const result: Result =
      past === undefined ? { kind: 'value', value } : { kind: 'value', value, past };
    const input = { t: T0, result, silenced: false, maintenance: false };
    const [fresh, none] = step(newInstance(), input, rule);
    expect([fresh.state, fresh.data, none]).toEqual(['normal', 'ok', []]);
    const firing: InstanceState = { ...newInstance(), state: 'firing', notified: 'firing' };
    const [s] = step({ ...firing, activeAt: 1, firedAt: 1 }, input, rule);
    expect([s.state, s.data, s.unseen]).toEqual(
      unknown ? ['firing', 'noData', 'firing'] : ['resolved', 'ok', ''],
    );
  });

  it.each([
    ['increase', 3],
    ['decrease', -3],
  ] as const)('by percent from 0, %s: met, with data, for an alert that fired', (op, value) => {
    const rule: CoreRule = { ...change(op, true), noDataAlert: true };
    const result: Result = { kind: 'value', value, past: 0 };
    const at = (t: number) => ({ t, result, silenced: false, maintenance: false });
    expect(step(newInstance(), at(T0), rule)[0].state).toBe('normal');
    let s: InstanceState = { ...newInstance(), state: 'firing', notified: 'firing', activeAt: 1 };
    for (let i = 0; i < 5; i++) {
      [s] = step(s, at(T0 + i * MIN), rule);
      expect([s.state, s.data, s.missed]).toEqual(['firing', 'ok', 0]);
    }
  });
});
