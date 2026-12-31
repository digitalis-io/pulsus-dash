import { describe, expect, it } from 'vitest';
import type { SilenceScope } from '../../api/silences';
import {
  ALL,
  choose,
  chooseStart,
  isEmpty,
  linesOf,
  namesOf,
  removeToken,
  RULE_LINE,
  scopeOfTicks,
  SELF_LINE,
  tokensOf,
  turn,
  type Target,
} from './scope';

const RULE = { uid: 'r-1', title: 'Host is down' };
const alert: Target = { rule: RULE, instance: 'i1', labels: { region: 'eu', host: 'web-1' } };
const region = { kind: 'label', label: 'region' } as const;

describe('unit:silence-choice', () => {
  it('with every line it is this very alert, with fewer all that are alike', () => {
    expect(linesOf(alert)).toEqual([RULE_LINE, 'host', 'region']);
    expect(scopeOfTicks(alert, new Set(linesOf(alert)))).toEqual({
      alerts: [{ rule: 'r-1', instance: 'i1' }],
    });
    expect(scopeOfTicks(alert, new Set([RULE_LINE, 'region']))).toEqual({
      rules: ['r-1'],
      conditions: [{ label: 'region', op: 'is', values: ['eu'] }],
    });
    expect(scopeOfTicks(alert, new Set([RULE_LINE]))).toEqual({ rules: ['r-1'] });
    expect(scopeOfTicks(alert, new Set())).toEqual(ALL);
  });

  it('an alert without labels is never taken for its rule or for all', () => {
    const bare: Target = { rule: RULE, instance: 'i1', labels: {} };
    const one = { alerts: [{ rule: 'r-1', instance: 'i1' }] };
    expect(linesOf(bare)).toEqual([RULE_LINE, SELF_LINE]);
    expect(scopeOfTicks(bare, new Set([RULE_LINE, SELF_LINE]))).toEqual(one);
    expect(scopeOfTicks(bare, new Set([SELF_LINE]))).toEqual(one);
    expect(scopeOfTicks(bare, new Set([RULE_LINE]))).toEqual({ rules: ['r-1'] });
  });

  it('a rule is its rule', () => {
    const rule: Target = { rule: RULE, labels: {} };
    expect(scopeOfTicks(rule, new Set(linesOf(rule)))).toEqual({ rules: ['r-1'] });
  });

  it('chooses and takes back; nothing left is nothing, not all', () => {
    let s: SilenceScope = choose({}, { kind: 'rule' }, 'r-1');
    s = choose(s, region, 'eu');
    s = choose(s, region, 'us');
    expect(s).toEqual({
      rules: ['r-1'],
      conditions: [{ label: 'region', op: 'is', values: ['eu', 'us'] }],
    });
    s = turn(s, 0);
    expect(s.conditions?.[0]?.op).toBe('isNot');
    s = chooseStart(choose(choose(s, region, 'eu'), region, 'us'), 'host', 'web-');
    expect(s).toEqual({
      rules: ['r-1'],
      conditions: [{ label: 'host', op: 'startsWith', values: ['web-'] }],
    });
    s = removeToken(removeToken(s, 0), 'rules');
    expect(s).toEqual({});
    expect(isEmpty(s)).toBe(true);
    expect(isEmpty(ALL)).toBe(false);
    expect(choose(ALL, { kind: 'folder' }, 'f')).toEqual({ folders: ['f'] });
  });

  it('names what it covers, and says what is gone', () => {
    const refs = [
      {
        kind: 'alert' as const,
        uid: 'r-1',
        instance: 'i1',
        title: 'Host is down',
        labels: { host: 'web-1' },
      },
      { kind: 'board' as const, uid: 'b', missing: true as const },
      { kind: 'rule' as const, uid: 'r-2', title: 'Disk' },
    ];
    const s = {
      alerts: [{ rule: 'r-1', instance: 'i1' }],
      boards: ['b'],
      rules: ['r-2'],
      conditions: [{ label: 'x', op: 'isNot' as const, values: ['y'] }],
    };
    expect(tokensOf(s, refs, namesOf(refs))).toEqual([
      { at: 'alerts', kind: 'alert', name: 'Host is down', values: ['web-1'] },
      { at: 'rules', kind: 'rule', values: ['Disk'] },
      { at: 'boards', kind: 'board', values: [null] },
      { at: 0, kind: 'label', name: 'x', op: 'isNot', values: ['y'] },
    ]);
  });
});
