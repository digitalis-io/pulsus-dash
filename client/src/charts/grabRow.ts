/** A series' row of the values as text (`C`): with its labels in the order in which the tooltip lists them. */
import { seriesName } from '../data/frames';
import type { FrameData, HoverRow, Unit } from '../engine/api';
import { unitLabel } from '../i18n/format';
import { METRIC } from '../vis/labelOrder';
import { seriesDetail } from './seriesDetail';
import type { GrabRow } from './valueGrab';

/** What the stored value is counted in, which the value shown may not be: 0.41 is no `%`. */
export function storedUnit(u: Unit): string {
  return u.kind === 'percentunit' ? 'ratio' : (unitLabel(u) ?? '');
}

export function grabRow(data: FrameData | null, row: HoverRow, shown: string, unit: Unit): GrabRow {
  const base = { name: row.name, value: row.value, shown, unit: storedUnit(unit) };
  const all = data?.kind === 'series' ? data.series.find((s) => s.key === row.key)?.labels : null;
  if (!all) return base;
  // The tooltip cuts long values; here they are whole.
  const listed = seriesDetail(data, row).labels.map((l) => l.key);
  // In the card's head it stands over the labels.
  const order = new Set(listed.includes(METRIC) ? listed : [METRIC, ...listed]);
  for (const n of Object.keys(all)) order.add(n);
  const labels = [...order].flatMap((n) => (all[n] ? [[n, all[n]] as const] : []));
  if (labels.length === 0) return base;
  // `A · {…} · 1d earlier` without the label set, which the labels are.
  const own = row.name.split(seriesName(all)).map((x) => x.replace(/^ · | · $/g, ''));
  return { ...base, labels, own: own.filter((x) => x !== '').join(' · ') };
}
