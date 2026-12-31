/** Facts of made-up metrics for the tests of PromQL edits. */
import type { Facts, MetricKind } from '../editor/lang/promql/facts';
import { readProm } from '../editor/lang/promql/read';

export interface MadeMetric {
  readonly type: MetricKind;
  readonly series?: number;
  /** Each label with its values. */
  readonly labels?: Readonly<Record<string, readonly string[]>>;
}

/** Facts for the selectors of `text`: every value has one series, and matchers of other labels don't matter. */
export function madeFacts(
  metrics: Readonly<Record<string, MadeMetric>>,
  text: string,
  more: Partial<Facts> = {},
): Facts {
  const { selectors } = readProm(text);
  const partOf = (name: string) => name.replace(/_(?:bucket|sum|count)$/, '');
  const find = (name: string): MadeMetric | undefined => metrics[name] ?? metrics[partOf(name)];
  const valuesAt = (at: number, label: string): readonly string[] | null => {
    const m = find(selectors[at]?.metric ?? '');
    if (label === 'le' && m?.type === 'histogram') return ['0.25', '0.5', '1', '+Inf'];
    return m === undefined ? null : (m.labels?.[label] ?? []);
  };
  return {
    typeOf: (name) => find(name)?.type ?? 'unknown',
    seriesOf: (name) => find(name)?.series ?? null,
    labelsOf: (name) => {
      const m = find(name);
      if (m === undefined) return null;
      const own = Object.keys(m.labels ?? {});
      return m.type === 'histogram' && name.endsWith('_bucket') ? [...own, 'le'] : own;
    },
    seriesWith: (at, label, value) => {
      const v = valuesAt(at, label);
      return v === null ? null : v.includes(value) ? 1 : 0;
    },
    seriesUnder: (at, label) => {
      const v = valuesAt(at, label);
      return v === null ? null : Math.max(1, v.length);
    },
    shared: (label, left, right) => {
      const [l, r] = [valuesAt(left, label), valuesAt(right, label)];
      if (l === null || r === null) return null;
      return { both: l.filter((v) => r.includes(v)).length, left: l.length, right: r.length };
    },
    oneValue: () => true,
    ...more,
  };
}
