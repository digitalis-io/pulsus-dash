/**
 * The TS core against the shared corpus (T16-001; #578 §5): every case of
 * `wire/fixtures/alert-core/`, the random corpus Go writes, and the invalid fixtures.
 */
import { describe, expect, it } from 'vitest';
import { decodeCase, type CorpusCase } from './corpusCase';
import { instanceHealth } from './health';
import { step } from './step';
import type { Transition } from './types';

const CORPUS = import.meta.glob<string>('../../../../wire/fixtures/alert-core/*.json', {
  query: '?raw',
  import: 'default',
  eager: true,
});
const RANDOM = import.meta.glob<string>('../../../../wire/fixtures/alert-core-random/cases.json', {
  query: '?raw',
  import: 'default',
  eager: true,
});
const INVALID = import.meta.glob<string>('../../../../wire/fixtures/alert-core-invalid/*/*.json', {
  query: '?raw',
  import: 'default',
  eager: true,
});

/** Go's corpusCaseNames (plan #567 §5). */
const CASE_NAMES: readonly string[] = (() => {
  const names = [
    'threshold-for-keep',
    'threshold-short-crossing',
    'for-zero',
    'keep-firing-retrigger',
    'resolved-retrigger-and-hold',
    'restore-pending',
    'rerun-same-tick',
    'nodata-alert',
    'nodata-alert-for',
    'nodata-alert-missed-ticks',
    'nodata-alert-error-between',
    'resolved-nodata-alert',
    'nodata-off-gaps',
    'nodata-off-pending',
    'nodata-off-pending-gone',
    'firing-error-nodata',
    'firing-error-nodata-alert',
    'firing-error-nodata-for',
    'firing-error-gone',
    'firing-gone-back-bad',
    'firing-gone-error',
    'firing-gone-pending-nodata',
    'firing-paused-nodata',
    'firing-paused-for',
    'firing-damped-paused-nodata',
    'nodata-paused-nodata',
    'nodata-alert-single-failures',
    'nodata-alert-failure-in-for',
    'absence-firing-error',
    'absence-firing-error-alert',
    'nodata-off-firing-gone',
    'nodata-off-firing-back',
    'nodata-off-firing-gone-slow',
    'nodata-off-firing-gone-long-for',
    'nodata-off-firing-gone-held',
    'normal-nodata-off',
    'resolved-nodata-off',
    'nodata-turned-off',
    'nodata-turned-off-error',
    'nodata-after-error',
    'ignore-freezes-for',
    'firing-marks-fired-count',
    'ignore-flap-window-expires',
    'ignore-silence-maintenance',
    'error-alert',
    'error-keeplast',
    'error-ok',
    'absence',
    'range',
    'change',
    'flags-silence-maintenance',
    'paused',
    'pause-resume-window',
    'resume-nodata-off',
    'resume-error-ignore',
    'resume-error-first',
    'flapping-8m',
    'flapping-8m-damped',
    'flapping-1m-damped',
    'flapping-damped-flip-back',
    'flapping-damped-skip',
    'flapping-clears',
    'slo-burn',
    'count-gone',
    'count-gone-below',
    'count-gone-nodata-alert',
    'count-gone-change',
  ];
  for (const at of ['normal', 'firing']) {
    for (const p of ['ignore', 'keeplast', 'ok']) names.push(`${at}-error-${p}`);
  }
  for (const p of ['alert', 'ignore', 'keeplast', 'ok']) names.push(`resolved-error-${p}`);
  for (const p of ['alert', 'keeplast', 'ok', 'ignore']) names.push(`absence-errors-${p}`);
  return names;
})();

const INVALID_SCHEMA = [
  'interval-zero',
  'interval-days',
  'for-bad-unit',
  'keep-6-digits',
  'over-zero',
  'ms-negative',
  'ms-over-2-53',
  'errors-3',
  'missed-4',
  'nodata-keeplast',
  'flaps-17',
  'name-upper',
  'value-string',
  'minscore-2',
  'bymode-other',
  'health-other',
  'past-on-error',
  'about-empty',
];
const INVALID_CORE = [
  'slo-burn-no-windows',
  'absence-with-threshold',
  'threshold-no-op',
  'range-no-high',
  'change-no-over',
  'time-not-increasing',
  'flags-out-of-order',
];

const base = (p: string): string => p.slice(p.lastIndexOf('/') + 1);

/** Steps every tick: the records and the health mismatches. */
function run(c: CorpusCase): { records: Transition[]; bad: string[] } {
  let st = c.initial;
  const records: Transition[] = [];
  const bad: string[] = [];
  c.ticks.forEach((tick, i) => {
    const [next, recs] = step(st, tick, c.rule);
    st = next;
    records.push(...recs);
    const want = c.health[i];
    if (want !== null && want !== undefined) {
      const h = instanceHealth(st, c.rule);
      if (h !== want) bad.push(`${new Date(tick.t).toISOString()}: health ${h}, want ${want}`);
    }
  });
  return { records, bad };
}

describe('alert core corpus (T16-001, #578)', () => {
  it('corpus: every case', () => {
    const names: string[] = [];
    for (const [path, raw] of Object.entries(CORPUS)) {
      if (base(path) === 'parity.json') continue;
      const c = decodeCase(path, raw);
      names.push(c.name);
      expect(c.ticks.length, c.name).toBeGreaterThan(0);
      const { records, bad } = run(c);
      expect(records, c.name).toEqual(c.expect);
      expect(bad, c.name).toEqual([]);
      if (c.name === 'firing-marks-fired-count') {
        const fired = records.filter((r) => r.history && r.to === 'firing' && r.from !== 'firing');
        expect(fired).toHaveLength(1);
      }
    }
    for (const n of CASE_NAMES) expect(names, n).toContain(n);
  });

  it('random corpus', () => {
    const raw = Object.values(RANDOM)[0];
    expect(raw, 'wire/fixtures/alert-core-random/cases.json').toBeDefined();
    const doc = JSON.parse(raw ?? '{"cases":[]}') as { seed: number; cases: { name: string }[] };
    expect(doc.cases).toHaveLength(200);
    for (const rc of doc.cases) {
      const c = decodeCase(`${rc.name}.json`, JSON.stringify(rc));
      expect(c.ticks, c.name).toHaveLength(120);
      const { records, bad } = run(c);
      expect(records, c.name).toEqual(c.expect);
      expect(bad, c.name).toEqual([]);
    }
  });

  it('invalid fixtures', () => {
    const got: Record<string, string[]> = { schema: [], core: [] };
    for (const [path, raw] of Object.entries(INVALID)) {
      const dir = path.split('/').at(-2) ?? '';
      got[dir]?.push(base(path).replace(/\.json$/, ''));
      expect(() => decodeCase(path, raw), path).toThrow();
    }
    expect(got['schema']?.sort()).toEqual([...INVALID_SCHEMA].sort());
    expect(got['core']?.sort()).toEqual([...INVALID_CORE].sort());
  });
});
