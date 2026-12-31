/** The numbers of several lines, a tile each, as a board draws them; `coverage` says how many of them there was room for. */
import type { FieldFormats } from '../../engine/api';
import type { Unit } from '../../i18n/format';
import type { ExploreResult } from '../../vis/autovis';
import { withDistinctTiles } from '../../vis/distinctColours';
import type { FramePlan } from '../../vis/framePlan';
import { statPlan } from '../../vis/stat';

/** Null for a line alone, which is one number whatever draws it. `formats`: of each line, where they are in several units. */
export function tilesPlan(
  r: ExploreResult,
  o: { readonly title: string; readonly unit: Unit; readonly formats: FieldFormats | null },
): FramePlan | null {
  if (r.kind !== 'series' || r.series.length < 2) return null;
  const { spec, data, all } = statPlan(r, {
    title: o.title,
    unit: o.unit,
    options: undefined,
    thresholds: null,
    legendFormat: null,
    base: null,
  });
  return {
    spec: o.formats === null ? spec : { ...spec, fieldFormat: o.formats },
    data: { ...data, tiles: withDistinctTiles(data.tiles, all, o.title) },
    notice: null,
  };
}
