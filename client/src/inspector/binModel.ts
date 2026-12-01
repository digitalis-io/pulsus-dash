/**
 * A histogram bin's Inspector body (T21-015, T25-003; #208): "Bin <range>" under the panel title,
 * the count as the value, its shares, cumulative share, group and count basis as details, and the
 * group's label as the labels section. An absent group label reads "(no value)" and offers no
 * filter; `other (n)` and no groupBy have no labels. The pivots read `pivotLabels`, the raw group
 * labels, never the "(no value)" line.
 */
import { formatValue, type Unit } from '../i18n/format';
import { t } from '../i18n/t';
import type { BinInspectorTarget } from '../vis/transforms/binTarget';
import type { InspectorFact, InspectorModel } from './types';

const NONE: Unit = { kind: 'none' };
const PERCENT: Unit = { kind: 'percentunit' };

type Body = Omit<InspectorModel, 'heading' | 'members' | 'pivots' | 'query' | 'actions' | 'accent'>;

const byKey = (l: Readonly<Record<string, string>>): (readonly [string, string])[] =>
  Object.keys(l)
    .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))
    .map((k) => [k, l[k] ?? ''] as const);

/** The group's raw labels: the chips' pairs (T25-009); none for `other` and no groupBy. */
export function pivotLabels(b: BinInspectorTarget): (readonly [string, string])[] {
  return b.group === null || b.group.other ? [] : byKey(b.group.labels);
}

export function binBody(b: BinInspectorTarget, title: string): Body {
  const count = formatValue(b.count, NONE);
  const facts: InspectorFact[] = [
    { label: t('inspector.fact.share'), value: formatValue(b.share, PERCENT) },
  ];
  if (b.group !== null) {
    facts.push({
      label: t('inspector.fact.groupShare'),
      value: formatValue(b.groupShare, PERCENT),
    });
    facts.push({ label: t('inspector.fact.group'), value: b.group.name });
  }
  if (b.cumulative !== null) {
    facts.push({
      label: t('inspector.fact.cumulative'),
      value: formatValue(b.cumulative, PERCENT),
    });
  }
  facts.push({ label: t('inspector.fact.rawRange'), value: `${String(b.from)} – ${String(b.to)}` });
  facts.push({
    label: t('inspector.fact.countBasis'),
    value: t(b.countBasis === 'series' ? 'inspector.basis.series' : 'inspector.basis.samples'),
  });
  const labels = pivotLabels(b);
  const absent =
    b.group !== null && !b.group.other && b.groupBy !== null && labels.length === 0
      ? [[b.groupBy, t('inspector.bin.noValue')] as const]
      : [];
  return {
    subheading: t('inspector.bin.heading', { range: b.range }),
    primary: count,
    primaryKind: 'value',
    primaryState: null,
    facts,
    labels: [...labels, ...absent],
    extraLabels: [],
    announce: t('inspector.announceBin', { title, value: count, range: b.range }),
    copyValue: String(b.count),
  };
}
