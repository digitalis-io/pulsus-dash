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
import { withColours } from '../../vis/distinctColours';
import { framePlan, type FramePlan } from '../../vis/framePlan';
import { settleColours } from '../../vis/settleColours';
import type { PanelUnits } from '../../vis/units';
import { shownNumber } from '../../charts/ShownMenu';
import { SIDES, sideKey } from '../../vis/madeUp';
import { tp } from '../../boards/t';
import { withOther } from '../cut';
import { seriesCounts } from '../statusText';
import { STRING_PLAN, type ExploreRun, type RunOutcome } from '../useExploreRun';
import { reading } from './asked';
import { drawnNow, queriesNow, type DrawnNow } from './nowDrawn';
import {
  coverageOf,
  highestLast,
  keptOn,
  keyOf,
  mergedPlan,
  seriesOf,
  withEarlier,
  withLimit,
  withOneInTooltip,
  withRanges,
  type Merged,
} from './several';
import { useKeptColours } from './useKeptColours';
import { useEarlier, useMerged, useWhole, type EarlierLines, type Runs } from './useSeveral';
import { tilesPlan } from './tiles';
import { drawnUnits } from './valueUnit';

export interface DrawingInput extends PromAsks {
  readonly tenant: string;
  /** The run of each query. */
  readonly each: Runs;
  /** Whether each is run. */
  readonly runs: readonly boolean[];
  /** The one that the chart is about where it needs one (`mainOf`). */
  readonly main: number;
  readonly vis: VisParam;
  /** The unit that the source gives a metric; empty: none. */
  readonly saidUnit: (metric: string) => string;
  readonly isolatedKey: string | null;
  readonly window: TimeWindow;
  /** The range as it is written, which a refresh keeps. */
  readonly range: string;
  /** The label filters of the page. */
  readonly filters: readonly LabelFilter[];
}

export interface Drawing {
  /** The lines of several queries; null: there is one. */
  readonly merged: Merged | null;
  /** The run of the chart. */
  readonly whole: ExploreRun;
  /** What the chart is of: the answer of the run, and what the series left out add up to where its parts are all there is. */
  readonly shown: RunOutcome | null;
  readonly auto: AutoVis | null;
  readonly vis: VisKind | null;
  readonly units: PanelUnits;
  /** What is drawn of each query, and where: whatever is said or done about one goes by this. */
  readonly now: DrawnNow;
  /** Of each line, when they aren't all in one unit. */
  readonly formats: FieldFormats | null;
  readonly plan: FramePlan | null;
  /** Of the lines of one query, by key; null: there are several, or none. */
  readonly colours: ReadonlyMap<string, number> | null;
  /** The highest last value on the axis on the left, where a limit begins. */
  readonly highest: number | null;
  readonly earlier: EarlierLines;
  /** Lines that one of the two times hasn't, as far as the earlier one was read, of `all` that are drawn; null: not known, or not asked. */
  readonly missing: (ReturnType<typeof coverageOf> & { readonly all: number }) | null;
}

const NO_UNIT: Unit = { kind: 'none' };
const axisUnit = (spec: VisSpec, all: Unit): Unit => (spec.kind === 'line' ? spec.unit : all);

export function useDrawing(p: DrawingInput): Drawing {
  const { tenant, queries, each, runs, main, saidUnit, isolatedKey, cmp, line } = p;
  const mine = useMemo(
    () => queriesNow(queries, each, runs, saidUnit),
    [queries, each, runs, saidUnit],
  );
  // A line has its colour for as long as the queries stay, whatever comes and goes beside it.
  const question = useMemo(
    () => JSON.stringify(queries.map((q) => [q.letter, q.text, q.raw])),
    [queries],
  );
  const [kept, keep] = useKeptColours(question);
  // The parts of a stack or a pie are all there is: what was left out is one more.
  const isWhole = p.vis === 'bars' || p.vis === 'pie';
  const parts = useMemo(
    () =>
      isWhole
        ? mine.map((q) => (q.shown === null ? q : { ...q, shown: withOther(q.shown) }))
        : mine,
    [mine, isWhole],
  );
  const merged = useMerged(queries, parts, kept);
  const whole = useWhole(queries, each, merged, main);
  const shown = useMemo(
    () =>
      whole.shown !== null && merged === null && isWhole ? withOther(whole.shown) : whole.shown,
    [whole.shown, merged, isWhole],
  );
  const colours = useMemo(
    () =>
      merged !== null || shown?.result.kind !== 'series'
        ? null
        : settleColours(keptOn(shown.result.series, kept)),
    [merged, shown, kept],
  );
  const settled = merged?.colours ?? colours;
  if (settled !== null && mine.every((q) => q.shown === null || q.isOwn)) keep(settled);
  const auto = useMemo((): AutoVis | null => {
    if (shown === null) return null;
    // Lines of several queries, or their numbers when each is one.
    if (merged !== null)
      return shown.result.kind === 'series' && shown.result.source === 'instant'
        ? { vis: 'stat', rule: 7 }
        : { vis: 'line', rule: 14 };
    // The sides of a range are lines, whatever their numbers are.
    if (shown.planned.top?.rest === 'range') return { vis: 'line', rule: 14 };
    return autoVis({
      // Some of its buckets are no picture of a histogram.
      histogram: shown.planned.histogram && shown.planned.top === undefined,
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
      return { plan: STRING_PLAN, formats: null, units: ownUnits, scales: null };
    if (vis === null) return null;
    const o = {
      isolatedKey,
      title: t('explore.result.title'),
      perStep: shown.planned.rateApplied || perStep(shown.text, 'promql'),
    };
    // One of them shown alone is one number, while it is there: its query may have been hidden since.
    const isOne =
      shown.result.kind === 'series' && shown.result.series.some((s) => s.key === isolatedKey);
    const tiles = (unit: Unit, formats: FieldFormats | null) =>
      vis === 'stat' && !isOne ? tilesPlan(shown.result, { title: o.title, unit, formats }) : null;
    if (merged === null) {
      const plan =
        tiles(ownUnits.value, null) ?? framePlan(vis, shown.result, { ...o, units: ownUnits });
      return {
        plan:
          plan.data === null || colours === null || shown.result.kind !== 'series'
            ? plan
            : { ...plan, spec: withColours(plan.spec, shown.result.series, colours) },
        formats: null,
        units: ownUnits,
        scales: null,
      };
    }
    const { plan, formats, scales } = mergedPlan(vis, merged, o);
    const value = scales.isOne ? scales.left : NO_UNIT;
    return {
      plan: tiles(value, formats) ?? plan,
      formats,
      units: { value, count: NO_UNIT },
      scales,
    };
  }, [shown, vis, isolatedKey, ownUnits, merged, colours]);
  const units = drawing?.units ?? ownUnits;
  const scales = drawing?.scales ?? null;
  const now = useMemo(
    () =>
      drawnNow(mine, vis, ownUnits, merged === null || scales === null ? null : { merged, scales }),
    [mine, vis, ownUnits, merged, scales],
  );

  // --- an earlier time, and a limit ---

  const ago = cmp === null || vis !== 'line' ? null : agoMs(cmp);
  const filters = useMemo(() => JSON.stringify(p.filters), [p.filters]);
  const earlier = useEarlier(queries, each, {
    tenant,
    filters,
    ...p.window,
    range: p.range,
    agoMs: ago,
  });
  const present = shown?.result.kind === 'series' ? shown.result.series : null;
  const ranges = useMemo(
    () =>
      mine.flatMap((q) =>
        q.shown?.planned.top?.rest === 'range'
          ? [SIDES.map((side) => keyOf(merged === null ? '' : q.letter, sideKey(side)))]
          : [],
      ),
    [mine, merged],
  );
  const counts = useMemo(() => seriesCounts(mine.flatMap((q) => q.shown ?? [])), [mine]);
  const ofRange =
    ranges.length === 0 ? null : tp('range.of', { n: shownNumber({ ...counts, drawn: 0 }) });
  const plan = useMemo(() => {
    if (drawing === null) return null;
    let out = withRanges(drawing.plan, ranges);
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
    return withOneInTooltip(out, ofRange);
  }, [drawing, cmp, ago, earlier.series, line, ranges, ofRange]);
  const missing = useMemo(() => {
    const { of, series } = earlier.read;
    if (ago === null || !earlier.settled || present === null || of.length === 0) return null;
    const lines =
      merged === null
        ? present
        : present.filter((s) => of.includes(merged.lines.get(s.key)?.at ?? -1));
    // Of all that are drawn: one whose earlier time isn't read leaves it open whether there was any data.
    return { ...coverageOf(lines, series), all: present.length };
  }, [ago, earlier.settled, earlier.read, present, merged]);
  const formats = drawing?.formats ?? null;
  const highest = useMemo(() => {
    if (merged === null) return shown === null ? null : highestLast(seriesOf(shown.result));
    const left = new Set(now.queries.flatMap((q) => (q.side === 'left' ? [q.at] : [])));
    return highestLast(
      merged.result.series.filter((s) => left.has(merged.lines.get(s.key)?.at ?? -1)),
    );
  }, [merged, shown, now]);
  return {
    merged,
    whole,
    shown,
    auto,
    vis,
    units,
    now,
    formats,
    plan,
    colours,
    highest,
    earlier,
    missing,
  };
}
