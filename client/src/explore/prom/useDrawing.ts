/**
 * What the page draws of its queries (T09 §4.9): the kind of chart, the units, the lines of all of them in one plan, those of
 * an earlier time beside them and a line at a limit. One query without either is drawn as it always was.
 */
import { useMemo } from 'react';
import type { LabelFilter } from '../../api/types';
import { perStep } from '../../data/perStep';
import type { FieldFormats, TimeWindow, VisSpec } from '../../engine/api';
import { formatValue, type Unit } from '../../i18n/format';
import { tq } from '../../i18n/messages.promPage';
import { t } from '../../i18n/t';
import { agoMs, type PromAsks } from '../../state/promParams';
import {
  autoVis,
  chooseVis,
  EXPLORE_VIS,
  type AutoVis,
  type VisKind,
  type VisParam,
} from '../../vis/autovis';
import { distinctPlan } from '../../vis/distinctColours';
import type { FramePlan } from '../../vis/framePlan';
import type { PanelUnits } from '../../vis/units';
import { STRING_PLAN, type ExploreRun } from '../useExploreRun';
import { reading } from './asked';
import {
  coverageOf,
  highestLast,
  mergedPlan,
  scalesOf,
  seriesOf,
  withEarlier,
  withLimit,
  type Merged,
} from './several';
import { useEarlier, useMerged, useWhole, type EarlierLines, type Runs } from './useSeveral';
import { drawnUnits } from './valueUnit';

export interface DrawingInput extends PromAsks {
  readonly tenant: string;
  /** The run of each query. */
  readonly each: Runs;
  /** The one that the chart is about where it needs one (`mainOf`). */
  readonly main: number;
  readonly vis: VisParam;
  /** The unit that the source gives a metric; empty: none. */
  readonly saidUnit: (metric: string) => string;
  readonly isolatedKey: string | null;
  readonly window: TimeWindow;
  /** The label filters of the page. */
  readonly filters: readonly LabelFilter[];
}

export interface Drawing {
  /** The lines of several queries; null: there is one. */
  readonly merged: Merged | null;
  /** The run of the chart. */
  readonly whole: ExploreRun;
  readonly auto: AutoVis | null;
  readonly vis: VisKind | null;
  readonly units: PanelUnits;
  /** Of each query alone. */
  readonly lineUnits: readonly PanelUnits[];
  /** Of each line, when they aren't all in one unit. */
  readonly formats: FieldFormats | null;
  readonly plan: FramePlan | null;
  /** The highest last value on the axis on the left, where a limit begins. */
  readonly highest: number | null;
  readonly earlier: EarlierLines;
  /** Lines that one of the two times hasn't; null: not known, or not asked. */
  readonly missing: ReturnType<typeof coverageOf> | null;
}

const NO_UNIT: Unit = { kind: 'none' };
const axisUnit = (spec: VisSpec, all: Unit): Unit => (spec.kind === 'line' ? spec.unit : all);

export function useDrawing(p: DrawingInput): Drawing {
  const { tenant, queries, each, main, saidUnit, isolatedKey, cmp, line } = p;
  // Of each query the unit of its numbers: of the metric, by the source or its name.
  const lineUnits = useMemo(
    () =>
      each.map((r) =>
        drawnUnits(
          reading(r.shown?.text ?? ''),
          saidUnit,
          'line',
          r.shown?.planned.rateApplied === true,
        ),
      ),
    [each, saidUnit],
  );
  const merged = useMerged(queries, each, lineUnits);
  const whole = useWhole(queries, each, merged, main);
  const { shown } = whole;
  const auto = useMemo((): AutoVis | null => {
    if (shown === null) return null;
    // Lines of several queries, or their numbers when each is one.
    if (merged !== null)
      return shown.result.kind === 'series' && shown.result.source === 'instant'
        ? { vis: 'stat', rule: 7 }
        : { vis: 'line', rule: 14 };
    return autoVis({
      histogram: shown.planned.histogram,
      rateApplied: shown.planned.rateApplied,
      result: shown.result,
      // Row 11 can fire here: Explore stores nothing (#173 Part 3b §4.4); a partition is a
      // whole, so up to 6 parts are a pie (#175).
      available: EXPLORE_VIS,
      partition: shown.planned.partition === true,
    });
  }, [shown, merged]);
  // Null only for a string result: autoVis gives a null vis only then.
  const vis =
    auto === null ? null : chooseVis(merged !== null && p.vis === 'heatmap' ? 'auto' : p.vis, auto);
  // Without the other queries: the unit of the one.
  const ownUnits = useMemo(
    () =>
      drawnUnits(
        reading(shown?.text ?? ''),
        saidUnit,
        vis ?? 'line',
        shown?.planned.rateApplied === true,
      ),
    [saidUnit, shown, vis],
  );
  const drawing = useMemo(() => {
    if (shown === null) return null;
    if (shown.result.kind === 'string')
      return { plan: STRING_PLAN, formats: null, units: ownUnits };
    if (vis === null) return null;
    const o = {
      isolatedKey,
      title: t('explore.result.title'),
      perStep: shown.planned.rateApplied || perStep(shown.text, 'promql'),
    };
    if (merged === null)
      return {
        plan: distinctPlan(vis, shown.result, { ...o, units: ownUnits }),
        formats: null,
        units: ownUnits,
      };
    const { plan, formats, scales } = mergedPlan(vis, merged, o);
    const value = scales.isOne ? scales.left : NO_UNIT;
    return { plan, formats, units: { value, count: NO_UNIT } };
  }, [shown, vis, isolatedKey, ownUnits, merged]);
  const units = drawing?.units ?? ownUnits;

  // --- an earlier time, and a limit ---

  const ago = cmp === null || vis !== 'line' ? null : agoMs(cmp);
  const filters = useMemo(() => JSON.stringify(p.filters), [p.filters]);
  const earlier = useEarlier(queries, each, { tenant, filters, ...p.window, agoMs: ago });
  const present = shown?.result.kind === 'series' ? shown.result.series : null;
  const plan = useMemo(() => {
    if (drawing === null) return null;
    let out = drawing.plan;
    if (cmp !== null && ago !== null && earlier.series.length > 0)
      out = withEarlier(
        out,
        { cmp, agoMs: ago, series: earlier.series },
        tq('earlier.suffix', { cmp }),
      );
    if (line !== null && out.spec !== null) {
      const at = formatValue(line, axisUnit(out.spec, drawing.units.value));
      out = withLimit(out, line, tq('limit.label', { value: at }));
    }
    return out;
  }, [drawing, cmp, ago, earlier.series, line]);
  const missing = useMemo(
    () =>
      ago === null || !earlier.settled || present === null
        ? null
        : coverageOf(present, earlier.series),
    [ago, earlier.settled, earlier.series, present],
  );
  const formats = drawing?.formats ?? null;
  const highest = useMemo(() => {
    if (merged === null) return shown === null ? null : highestLast(seriesOf(shown.result));
    const { onRight } = scalesOf(merged.measures);
    const left = new Set(merged.measures.filter((_, i) => onRight[i] !== true).map((m) => m.at));
    return highestLast(
      merged.result.series.filter((s) => left.has(merged.lines.get(s.key)?.at ?? -1)),
    );
  }, [merged, shown]);
  return { merged, whole, auto, vis, units, lineUnits, formats, plan, highest, earlier, missing };
}
