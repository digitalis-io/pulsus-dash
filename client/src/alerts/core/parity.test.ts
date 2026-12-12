/**
 * The TS core against the reference capture (prop:alert-core-prometheus-parity, ALR-006; #578 §5):
 * each case's per-tick state projected to I/P/F equals the captured reference.
 */
import { describe, expect, it } from 'vitest';
import raw from '../../../../wire/fixtures/alert-core/parity.json?raw';
import { fromSpec } from './rule';
import { newInstance, step } from './step';
import type { State } from './types';

interface Capture {
  readonly version: number;
  readonly start: string;
  readonly cases: readonly {
    readonly name: string;
    readonly interval: string;
    readonly for: string;
    readonly keepFiringFor: string;
    readonly cond: string;
    readonly ref: string;
  }[];
}

const project = (s: State): string => (s === 'pending' ? 'P' : s === 'firing' ? 'F' : 'I');

describe('parity capture (ALR-006)', () => {
  it('parity capture', () => {
    const cap = JSON.parse(raw) as Capture;
    expect(cap.cases).toHaveLength(168);
    const start = Date.parse(cap.start);
    for (const c of cap.cases) {
      const rule = fromSpec({
        kind: 'threshold',
        condition: { type: 'threshold', op: 'above', value: 0.5 },
        interval: c.interval,
        for: c.for,
        keepFiringFor: c.keepFiringFor,
        severity: 'SEV1',
      });
      let st = newInstance();
      let got = '';
      for (let k = 0; k < c.cond.length; k++) {
        [st] = step(
          st,
          {
            t: start + k * rule.intervalMs,
            result: { kind: 'value', value: c.cond[k] === '1' ? 1 : 0 },
            silenced: false,
            maintenance: false,
          },
          rule,
        );
        got += project(st.state);
      }
      expect(got, c.name).toBe(c.ref);
    }
  });
});
