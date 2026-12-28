/**
 * The histogram's table and CSV (T21-015, T21-016, VIZ-066; #208 Part 2). Per source group, in name
 * order: one row per bin with count > 0 (group, shown as, from, to, count, share, group share,
 * cumulative), then its exclusion rows (`≤ 0 (log)`, `infinite`, `out of range`, count). "Shown as"
 * is the drawn group's name, `other (n)` for its members, and empty for a group that is not drawn.
 * The cumulative share is the source group's own: CDF Σ its counts ≤ the bin / its drawable, ECDF
 * `ecdfAt(f, [g], to)`. The table shows every number through `formatValue` (a collapsed bin reads
 * "≈ x"); the CSV keeps raw `String(v)` (T21-013). A notice result has one notice row, or, for
 * `noneShown`, each source group's exclusion rows.
 */
import type { HistogramFrame, SourceGroup } from '../../data/frames';
import { formatValue, type Unit } from '../../i18n/format';
import { tp } from '../../boards/t';
import { t } from '../../i18n/t';
import type { TableView } from '../reduce';
import { binLabels, ecdfAt, noneShownText, type HistogramResult } from './histogram';

export const HIST_TABLE_COLUMNS: readonly string[] = Object.freeze([
  'group',
  'shown as',
  'from',
  'to',
  'count',
  'share',
  'group share',
  'cumulative',
]);

const NONE: Unit = { kind: 'none' };
const PERCENT: Unit = { kind: 'percentunit' };
/** The issue that replaces the interim `buckets` notice (T21 I-G). */
const BUCKETS_ISSUE = 212;

type Row = TableView['rows'][number];

/** Counts per source group and bin (sourceGroups × k), summed from the contributions. */
export function sourceCounts(f: HistogramFrame): Float64Array {
  const k = f.edges.length - 1;
  const out = new Float64Array(f.sourceGroups.length * k);
  const { offsets, bins, counts } = f.contrib;
  f.series.forEach((s, si) => {
    const lo = offsets[si] ?? 0;
    const hi = offsets[si + 1] ?? lo;
    for (let e = lo; e < hi; e++) {
      const cell = s.sourceGroup * k + (bins[e] ?? 0);
      out[cell] = (out[cell] ?? 0) + (counts[e] ?? 0);
    }
  });
  return out;
}

/** A source group's exclusion rows, in T21-012 precedence order. */
function exclusionRows(sg: SourceGroup, shownAs: string): Row[] {
  const parts: readonly (readonly [string, number, string])[] = [
    ['nonPositive', sg.nonPositive, t('hist.table.nonPositive')],
    ['infinite', sg.infinite, t('hist.table.infinite')],
    ['outOfRange', sg.outOfRange, t('hist.table.outOfRange')],
  ];
  const rows: Row[] = [];
  for (const [kind, n, what] of parts) {
    if (n <= 0) continue;
    rows.push({
      key: `${sg.key}:x:${kind}`,
      drawn: false,
      cells: [sg.name, shownAs, what, '', formatValue(n, NONE), '', '', ''],
      csv: [sg.name, shownAs, what, '', String(n), '', '', ''],
    });
  }
  return rows;
}

export function histogramRows(
  f: HistogramFrame,
  o: { readonly unit: Unit; readonly cumulative: 'none' | 'cdf' | 'ecdf' },
): TableView {
  const k = f.edges.length - 1;
  const labels = binLabels(f.edges, o.unit);
  const by = sourceCounts(f);
  const drawable = f.coverage.drawable;
  const rows: Row[] = [];
  f.sourceGroups.forEach((sg, g) => {
    const shownAs = sg.drawnAs < 0 ? '' : (f.groups[sg.drawnAs]?.name ?? '');
    let below = 0;
    for (let i = 0; i < k; i++) {
      const n = by[g * k + i] ?? 0;
      below += n;
      if (n <= 0) continue;
      const share = drawable > 0 ? n / drawable : 0;
      const groupShare = sg.drawable > 0 ? n / sg.drawable : 0;
      const to = f.edges[i + 1] ?? NaN;
      let cum: number | null = null;
      if (o.cumulative === 'cdf') cum = sg.drawable > 0 ? below / sg.drawable : 0;
      else if (o.cumulative === 'ecdf') cum = ecdfAt(f, [g], to);
      const from = f.collapsed ? (labels[0] ?? '') : (labels[i] ?? '');
      const toText = f.collapsed ? (labels[0] ?? '') : (labels[i + 1] ?? '');
      rows.push({
        key: `${sg.key}:${String(i)}`,
        drawn: sg.drawnAs >= 0,
        cells: [
          sg.name,
          shownAs,
          from,
          toText,
          formatValue(n, NONE),
          formatValue(share, PERCENT),
          formatValue(groupShare, PERCENT),
          cum === null ? '' : formatValue(cum, PERCENT),
        ],
        csv: [
          sg.name,
          shownAs,
          String(f.edges[i] ?? NaN),
          String(to),
          String(n),
          String(share),
          String(groupShare),
          cum === null ? '' : String(cum),
        ],
      });
    }
    rows.push(...exclusionRows(sg, shownAs));
  });
  return { columns: HIST_TABLE_COLUMNS, rows };
}

/** The plot text of a notice result (T21-016). */
export function noticeText(r: Exclude<HistogramResult, { kind: 'frame' }>, unit: Unit): string {
  switch (r.kind) {
    case 'noneShown':
      return noneShownText(r.coverage, unit);
    case 'empty':
      return tp('panel.noData');
    case 'tooMany':
      return t('hist.notice.tooMany', { n: formatValue(r.samples, NONE) });
    case 'buckets':
      return t('hist.notice.buckets', { issue: BUCKETS_ISSUE });
  }
}

export function histogramNoticeRows(
  r: Exclude<HistogramResult, { kind: 'frame' }>,
  unit: Unit,
): TableView {
  if (r.kind === 'noneShown') {
    return {
      columns: HIST_TABLE_COLUMNS,
      rows: r.sourceGroups.flatMap((sg) => exclusionRows(sg, '')),
    };
  }
  const text = noticeText(r, unit);
  return {
    columns: HIST_TABLE_COLUMNS,
    rows: [{ key: 'notice', drawn: false, cells: [text, '', '', '', '', '', '', ''] }],
  };
}
