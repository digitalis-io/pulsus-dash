/**
 * The patterns view's pure parts (T26-044 to T26-050), in the lazy `PatternList` chunk: the sort
 * orders (Care, Count, A–Z), the sparkline path of a row's bins, the summary lines above the list
 * (the server source's and the loaded source's), the Other footer and the sentence a row reads as.
 */
import type { PatternBaseline, PatternStatus, PatternsResult } from '../api/types';
import { t, type MessageId } from '../i18n/t';
import type { PatternSort } from './patternMode';

const COUNT = new Intl.NumberFormat('en-GB');
const COLLATOR = new Intl.Collator('en-GB');

/** The sparkline's box (T26-046): 96 × 16 px, 60 bins of 1.6 px, the base at y 16. */
const BIN_PX = 1.6;
const BASE_Y = 15;
const RANGE_Y = 14;

/** Code-unit order (the tie-breaks; `<`, as `readContextSearch`). */
const byUnits = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

/**
 * `rows` in `sort` order, as a new array (T26-048): Care is `new` first, then total descending,
 * then the template in code units (`unverified` sorts as `seen`); Count is total descending, then
 * the template; A–Z is `Intl.Collator('en-GB')`, then code units.
 */
export function sortPatterns<T extends { template: string; total: number; status?: PatternStatus }>(
  rows: readonly T[],
  sort: PatternSort,
): T[] {
  const byCount = (a: T, b: T): number => b.total - a.total || byUnits(a.template, b.template);
  const cmp =
    sort === 'care'
      ? (a: T, b: T): number =>
          Number(b.status === 'new') - Number(a.status === 'new') || byCount(a, b)
      : sort === 'count'
        ? byCount
        : (a: T, b: T): number =>
            COLLATOR.compare(a.template, b.template) || byUnits(a.template, b.template);
  return [...rows].sort(cmp);
}

/** A coordinate written with at most one decimal. */
const coord = (v: number): string => String(Math.round(v * 10) / 10);

/**
 * The sparkline of `bins` (T26-046): the line through the bin centres at
 * `y = 15 − round(14 × c / cmax)`, and the area down to the base; null when every bin is 0.
 */
export function sparkPath(bins: ArrayLike<number>): { line: string; area: string } | null {
  let cmax = 0;
  for (let i = 0; i < bins.length; i++) {
    const c = bins[i] ?? 0;
    if (c > cmax) cmax = c;
  }
  if (cmax === 0) return null;
  let line = '';
  for (let i = 0; i < bins.length; i++) {
    const x = (i + 0.5) * BIN_PX;
    const y = BASE_Y - Math.round((RANGE_Y * (bins[i] ?? 0)) / cmax);
    line += `${i === 0 ? 'M' : 'L'}${coord(x)} ${coord(y)}`;
  }
  const last = coord((bins.length - 0.5) * BIN_PX);
  return { line, area: `${line}L${last} 16L${coord(0.5 * BIN_PX)} 16Z` };
}

const BASELINE_TEXT: Readonly<Record<PatternBaseline, MessageId>> = {
  prev: 'logs.patterns.summary.baseline.prev',
  '1d': 'logs.patterns.summary.baseline.1d',
  '7d': 'logs.patterns.summary.baseline.7d',
};

/** The rows of a server-source answer that are NEW (none with an empty baseline). */
export function newCount(r: Extract<PatternsResult, { kind: 'patterns' }>): number {
  if (r.baselineEmpty) return 0;
  let k = 0;
  for (const p of r.patterns) if (p.status === 'new') k += 1;
  return k;
}

/**
 * The summary line (T26-049): "142 patterns · 3 new · baseline 7 days earlier", then "· top 1,000
 * patterns" when truncated and "· n not checked" when the coverage has unverified candidates. No
 * rows and an empty baseline each have their own sentence.
 */
export function summaryText(
  r: Extract<PatternsResult, { kind: 'patterns' }>,
  b: PatternBaseline,
): string {
  const n = r.patterns.length;
  if (n === 0) return t('logs.patterns.summary.none');
  if (r.baselineEmpty) return t('logs.patterns.summary.baselineEmpty');
  const parts = [
    n === 1
      ? t('logs.patterns.summary.count.one')
      : t('logs.patterns.summary.count', { n: COUNT.format(n) }),
    t('logs.patterns.summary.new', { k: COUNT.format(newCount(r)) }),
    t(BASELINE_TEXT[b]),
  ];
  if (r.truncated) parts.push(t('logs.patterns.summary.top', { n: COUNT.format(1000) }));
  const unverified = r.coverage?.unverified ?? 0;
  if (unverified > 0) {
    parts.push(t('logs.patterns.summary.unchecked', { n: COUNT.format(unverified) }));
  }
  return parts.join(' · ');
}

/** A row of either source: the loaded source's bins are live and its status may not be known yet. */
export interface ListRow {
  readonly template: string;
  readonly total: number;
  readonly bins: ArrayLike<number>;
  readonly status?: PatternStatus;
}

/**
 * The loaded source's summary (T26-049, #377): "7 patterns · 1 new · baseline 7 days earlier · from
 * 14 loaded lines", then "· n not checked" (`unverified` statuses) and "· Checking the baseline…"
 * last while statuses are pending; no rows once the scan is done, and an empty baseline, each have
 * their own sentence. No "top 1,000 patterns": the list is not the route's.
 */
export function loadedSummaryText(
  v: {
    readonly n: number;
    readonly k: number;
    readonly lines: number;
    readonly unverified: number;
    readonly baselineEmpty: boolean;
    readonly checking: boolean;
    readonly scanning: boolean;
  },
  b: PatternBaseline,
): string {
  if (v.n === 0 && !v.scanning) return t('logs.patterns.summary.none');
  if (v.baselineEmpty) return t('logs.patterns.summary.baselineEmpty');
  const parts = [
    v.n === 1
      ? t('logs.patterns.summary.count.one')
      : t('logs.patterns.summary.count', { n: COUNT.format(v.n) }),
    t('logs.patterns.summary.new', { k: COUNT.format(v.k) }),
    t(BASELINE_TEXT[b]),
    v.lines === 1
      ? t('logs.patterns.summary.loaded.one')
      : t('logs.patterns.summary.loaded', { n: COUNT.format(v.lines) }),
  ];
  if (v.unverified > 0) {
    parts.push(t('logs.patterns.summary.unchecked', { n: COUNT.format(v.unverified) }));
  }
  if (v.checking) parts.push(t('logs.patterns.checking'));
  return parts.join(' · ');
}

/** The Other footer (T26-044): "1,234 lines in other patterns". */
export function otherText(n: number): string {
  return n === 1 ? t('logs.patterns.other.one') : t('logs.patterns.other', { n: COUNT.format(n) });
}

/** " lines." after a row's count, hidden (T26-050). */
export function linesSuffix(total: number): string {
  return total === 1 ? t('logs.patterns.lines.one') : t('logs.patterns.lines');
}

/** What a row reads as (T26-050): "NEW, absent from the baseline. 1,832 lines. ‹template›". */
export function rowText(p: ListRow): string {
  const badge =
    p.status === 'new' ? `${t('logs.patterns.new')}${t('logs.patterns.new.hidden')} ` : '';
  return `${badge}${COUNT.format(p.total)}${linesSuffix(p.total)} ${p.template}`;
}
