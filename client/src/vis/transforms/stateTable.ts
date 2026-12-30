/**
 * The state timeline's table, CSV (T21 §4.2, VIZ-066) and legend (T21-003). The table has one row
 * per part: series, run index, from, to, value, text (the original, "(in other)" for a member of
 * "other (n)"), display text and state. The legend lists every state mapping, no data, every
 * category with its pattern ("other (n)" with its member texts) and the reduction mark.
 */
import type { SeriesFrame } from '../../data/frames';
import { shownSeriesName } from '../legendFormat';
import type { DisplayColour, HealthState, TimeWindow, Unit, ValueMapping } from '../../engine/api';
import { CATEGORY_PATTERNS } from '../../engine/patterns';
import { t } from '../../i18n/t';
import type { TableView } from '../reduce';
import { categoriesOf, otherCount, rowRuns, type Pattern } from './stateRuns';

export const STATE_TABLE_COLUMNS: readonly string[] = Object.freeze([
  'series',
  'run',
  'from',
  'to',
  'value',
  'text',
  'display text',
  'state',
]);

const iso = (ms: number): string => new Date(ms).toISOString();

/** Every part of every series over `w`, in series then time order. */
export function stateTable(
  panelId: string,
  series: readonly SeriesFrame[],
  m: readonly ValueMapping[],
  stepMs: number,
  w: TimeWindow,
  unit: Unit,
  newestMs?: number,
  name: (s: SeriesFrame) => string = (s) => s.name ?? shownSeriesName(s.labels),
): TableView {
  const cats = categoriesOf(series, m, unit);
  const rows: { key: string; drawn: boolean; cells: string[] }[] = [];
  series.forEach((s, i) => {
    const n = name(s);
    rowRuns(panelId, s, i, m, stepMs, w, unit, cats, newestMs).forEach((r, k) => {
      r.parts.forEach((p, j) => {
        rows.push({
          key: `${s.key}:${String(k)}:${String(j)}`,
          drawn: true,
          cells: [
            n,
            String(k),
            iso(p.fromMs),
            iso(p.toMs),
            p.value === null ? '' : String(p.value),
            p.inOther ? t('inspector.state.inOther', { text: p.text }) : p.text,
            p.displayText,
            p.state ?? '',
          ],
        });
      });
    });
  });
  return { columns: STATE_TABLE_COLUMNS, rows };
}

export type LegendEntry =
  | { readonly kind: 'state'; readonly text: string; readonly state: HealthState }
  | {
      readonly kind: 'category';
      readonly text: string;
      readonly colour: DisplayColour;
      readonly pattern: Pattern;
    }
  | { readonly kind: 'other'; readonly text: string; readonly members: readonly string[] }
  | { readonly kind: 'reduced'; readonly text: string };

/** The legend of `series` under `m` (T21-003): states, no data, categories, other, reduction. */
export function stateLegend(
  series: readonly SeriesFrame[],
  m: readonly ValueMapping[],
  unit: Unit,
): LegendEntry[] {
  const out: LegendEntry[] = [];
  const seen = new Set<string>();
  let noDataText = t('state.noData');
  for (const x of m) {
    if (x.colour.role !== 'state') continue;
    if (x.match.kind === 'nan') {
      noDataText = x.text;
      continue;
    }
    const k = `${x.text}\u0000${x.colour.state}`;
    if (seen.has(k)) continue;
    seen.add(k);
    out.push({ kind: 'state', text: x.text, state: x.colour.state });
  }
  out.push({ kind: 'state', text: noDataText, state: 'unknown' });
  const cats = categoriesOf(series, m, unit);
  const own = CATEGORY_PATTERNS.length;
  cats.texts.slice(0, own).forEach((text, j) => {
    let colour: DisplayColour = { role: 'series', index: j % 8 };
    for (const [mi, cj] of cats.byMapping) {
      const c = m[mi]?.colour;
      if (cj === j && c?.role === 'series') colour = c;
    }
    out.push({ kind: 'category', text, colour, pattern: CATEGORY_PATTERNS[j] ?? 'grid' });
  });
  const n = otherCount(cats);
  if (n > 0) {
    out.push({ kind: 'other', text: t('state.other', { n }), members: cats.texts.slice(own) });
  }
  out.push({ kind: 'reduced', text: t('state.legend.reduced') });
  return out;
}
