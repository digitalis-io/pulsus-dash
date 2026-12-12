/** fromSpec against Go's TestFromSpec table (#578 §5; T16-001). */
import { describe, expect, it } from 'vitest';
import standaloneRaw from '../../../../wire/fixtures/alert-rule-spec/valid-standalone.json?raw';
import linkedRaw from '../../../../wire/fixtures/alert-rule-spec/valid-linked.json?raw';
import type { AlertRuleSpec, RuleCondition } from '../spec';
import { CoreError, fromSpec, type CoreRuleSpec } from './rule';
import type { CoreRule } from './types';

const standalone = JSON.parse(standaloneRaw) as AlertRuleSpec;

function codeOf(r: CoreRuleSpec): string {
  try {
    fromSpec(r);
    return 'ok';
  } catch (e) {
    return e instanceof CoreError ? e.code : 'thrown';
  }
}

const cond = (c: RuleCondition): CoreRuleSpec => ({ ...standalone, condition: c });

describe('fromSpec (T16-001)', () => {
  it('fromSpec mirrors FromSpec', () => {
    const want: CoreRule = {
      kind: 'threshold',
      cond: {
        type: 'threshold',
        op: 'above',
        value: 0.02,
        low: 0,
        high: 0,
        by: 0,
        percent: false,
        overMs: 0,
      },
      intervalMs: 60_000,
      forMs: 300_000,
      keepFiringMs: 0,
      severity: 'SEV2',
      noData: 'alert',
      error: 'alert',
      damping: false,
    };
    expect(fromSpec(standalone)).toEqual(want);

    expect(
      fromSpec({
        ...standalone,
        keepFiringFor: '2m',
        noData: 'keepLast',
        error: 'ok',
        damping: true,
        condition: {
          type: 'change',
          ref: 'C',
          op: 'decrease',
          by: 50,
          byMode: 'percent',
          over: '1h',
        },
      }),
    ).toEqual({
      ...want,
      cond: {
        type: 'change',
        op: 'decrease',
        value: 0,
        low: 0,
        high: 0,
        by: 50,
        percent: true,
        overMs: 3_600_000,
      },
      keepFiringMs: 120_000,
      noData: 'keepLast',
      error: 'ok',
      damping: true,
    });

    expect(fromSpec(cond({ type: 'range', ref: 'C', op: 'inside', low: 1, high: 5 })).cond).toEqual(
      {
        type: 'range',
        op: 'inside',
        value: 0,
        low: 1,
        high: 5,
        by: 0,
        percent: false,
        overMs: 0,
      },
    );

    const abs = fromSpec({
      ...standalone,
      kind: 'absence',
      for: '0',
      condition: { type: 'noData', ref: 'A', over: '10m' },
    });
    expect(abs.kind).toBe('absence');
    expect(abs.cond).toEqual({
      type: 'noData',
      op: '',
      value: 0,
      low: 0,
      high: 0,
      by: 0,
      percent: false,
      overMs: 600_000,
    });
    expect(abs.forMs).toBe(0);

    const unsupported: Record<string, CoreRuleSpec> = {
      'kind anomaly': { ...standalone, kind: 'anomaly' },
      'kind composite': { ...standalone, kind: 'composite' },
      'condition anomaly': cond({ type: 'anomaly', ref: 'C', minScore: 0.5 }),
      'condition sloBurn': cond({ type: 'sloBurn' }),
    };
    for (const [name, r] of Object.entries(unsupported))
      expect(codeOf(r), name).toBe('unsupported');

    const invalid: Record<string, CoreRuleSpec> = {
      'threshold kind, noData condition': cond({ type: 'noData', ref: 'A', over: '5m' }),
      'absence kind, threshold condition': {
        ...standalone,
        kind: 'absence',
        for: '0',
        condition: { type: 'threshold', ref: 'A', op: 'above', value: 1 },
      },
      'no value': cond({ type: 'threshold', ref: 'C', op: 'above' }),
      'wrong op': cond({ type: 'threshold', ref: 'C', op: 'inside', value: 1 }),
      'no high': cond({ type: 'range', ref: 'C', op: 'inside', low: 1 }),
      'no over': cond({ type: 'change', ref: 'C', op: 'increase', by: 1, byMode: 'absolute' }),
      'unknown condition': cond({ type: 'bogus' }),
      'no for': { ...standalone, for: '' },
      'bad severity': { ...standalone, severity: 'SEV9' },
      'bad policy': { ...standalone, noData: 'never' },
    };
    for (const [name, r] of Object.entries(invalid)) expect(codeOf(r), name).toBe('invalid');

    // Links are not evaluation input (ADR-0069 §6, T16-030).
    const linked = JSON.parse(linkedRaw) as AlertRuleSpec;
    expect(linked.links?.length).toBeGreaterThan(0);
    const unlinked: AlertRuleSpec = { ...linked, links: [] };
    expect(fromSpec(linked)).toEqual(fromSpec(unlinked));
  });
});
