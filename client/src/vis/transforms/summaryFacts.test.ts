/** unit:summary-facts (T21-010). */
import { describe, expect, it } from 'vitest';
import { stateRuns } from './stateRuns';
import { summaryFacts } from './summaryFacts';

const AT = Date.UTC(2026, 10, 29, 12, 22);
const MIN = 60_000;

describe('summaryFacts', () => {
  it('summary facts name the latest transition', () => {
    const ts = Float64Array.from([AT - 2 * MIN, AT - MIN, AT, AT + MIN]);
    const runs = stateRuns(
      'P',
      [
        {
          key: '00000000000000a1',
          labels: { job: 'api' },
          timestamps: ts,
          values: Float64Array.from([0, 0, 1, 1]),
        },
      ],
      [
        { match: { kind: 'value', value: 0 }, text: 'ok', colour: { role: 'state', state: 'ok' } },
        {
          match: { kind: 'value', value: 1 },
          text: 'failing',
          colour: { role: 'state', state: 'failing' },
        },
      ],
      MIN,
      { fromMs: AT - 2 * MIN, toMs: AT + 2 * MIN },
    );
    const f = summaryFacts(
      'Health',
      runs,
      { fromMs: AT - 2 * MIN, toMs: AT + 2 * MIN },
      () => 'api',
    );
    expect(f.subject).toBe('Health');
    expect(f.current).toEqual({ text: 'failing', series: 'api' });
    expect(f.change).toEqual({ series: 'api', from: 'ok', to: 'failing', atMs: AT });
    expect(f.extent).toBeNull();
    expect(f.baselineRatio).toBeNull();
  });
});
