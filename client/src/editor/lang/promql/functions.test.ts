/** `unit:prom-functions`: everything on the list writes a query that reads, by its own name (T09 §4.9). */
import { parser } from '@prometheus-io/lezer-promql';
import { describe, expect, it } from 'vitest';
import { add, presser } from '../../../test/promPress';
import { METRICS } from '../../../test/promTexts';
import { promFunctionMessages, tf } from '../../../i18n/messages.promFunctions';
import type { FnArg, Join } from './edit';
import { fitsKind, FN_IDS, functionOf, type FnId } from './functions';

const press = presser(METRICS);
const JOIN: Join = {
  metric: 'b_info',
  on: ['p', 'q'],
  dropped: [],
  left: 4,
  paired: 3,
  many: 'left',
};
const ARGS: Partial<Record<FnId, FnArg>> = {
  label_replace: { replace: { from: 'p', pattern: '(.*)', to: 'r', with: '$1' } },
  label_join: { join: { from: ['p', 'q'], separator: '-', to: 'r' } },
  label_from: { labels: ['n'], metric: 'b_info' },
};

function first(id: FnId): string {
  const { fits, group } = functionOf(id);
  const metric = fits === 'histogram' ? 'h_bucket' : fits === 'gauge' ? 'g' : 'a_total';
  const arg = ARGS[id] ?? (group === 'twoMetrics' ? { metric: 'b_info' } : undefined);
  return press(metric, [add(id, arg, group === 'twoMetrics' ? JOIN : undefined)]).text;
}

describe('unit:prom-functions', () => {
  it.each(FN_IDS)('%s', (id) => {
    const text = first(id);
    expect(text).not.toMatch(/^!/);
    let errors = 0;
    parser.parse(text.replaceAll('[w]', '[5m]')).iterate({
      enter: (n) => {
        if (n.type.isError) errors++;
      },
    });
    expect(errors, text).toBe(0);
    // What the list shows is what the text then has.
    for (const word of functionOf(id).name.split(/\s*…\s*|\s+/)) expect(text).toContain(word);
  });

  it('offers nothing that the database refuses or that has no use', () => {
    const names = FN_IDS.map((id) => functionOf(id).name);
    for (const no of [
      'first_over_time',
      'mad_over_time',
      'ts_of_max_over_time',
      'double_exponential_smoothing',
      'sort_by_label',
      'info',
      'limitk',
      'limit_ratio',
      'sort',
      'sort_desc',
      'scalar',
      'vector',
      'pi',
      'atan2',
      'histogram_avg',
      'histogram_fraction',
    ])
      expect(names).not.toContain(no);
  });

  it('fits by type, and an unknown type fits everything', () => {
    expect(FN_IDS.filter((id) => !fitsKind(id, 'unknown'))).toEqual([]);
    expect(fitsKind('rate', 'gauge')).toBe(false);
    expect(fitsKind('rate', 'histogram')).toBe(true);
    expect(fitsKind('histogram_quantile', 'counter')).toBe(false);
    expect(fitsKind('max_over_time', 'summary')).toBe(true);
    expect(fitsKind('sum', 'gauge')).toBe(true);
  });

  it('has words for each', () => {
    expect(Object.keys(promFunctionMessages).sort()).toEqual([...FN_IDS].sort());
    for (const id of FN_IDS) expect(tf(id).words).not.toBe('');
  });
});
