/**
 * The one threshold evaluator of the client (plan #64 Part B §3.3; T02 §4.5, T02-018 in the
 * interim client): every value gets one state for the legend highlight, the stat chip and the
 * threshold labels. Thresholds are steps, worse `above` or `below` their value: absolute ones, or (board spec v44)
 * percents of a field's limits. `stepsInForce` is the one way from what a board stores to what judges a value;
 * only the editor's field of them, the rules and `boards/newer.ts` read the stored form.
 */
import type { PanelSpec, PanelVis } from '../api/types';
import type { ThresholdLine, ThresholdState, ValueRange } from '../engine/api';
import { formatValue, type Unit } from '../i18n/format';
import type { State } from '../theme/stateColours';
import type { ResolvedField } from './fields';
import { appliesTo, panelUnits } from './units';

export type Thresholds = NonNullable<PanelSpec['vis']['thresholds']>;
export type ThresholdStep = Thresholds['steps'][number];
/** watch 1 < degraded 2 < failing 3. */
export const SEVERITY: Readonly<Record<ThresholdState, number>> = Object.freeze({
  watch: 1,
  degraded: 2,
  failing: 3,
});

/** A state's rank. One that this version doesn't know (`boards/newer.ts`) is over ok and under those it knows. */
const rankOf = (s: string): number =>
  Object.hasOwn(SEVERITY, s) ? SEVERITY[s as ThresholdState] : 0.5;

/** Whether this version knows the state of every step. */
export const knowsStates = (t: Thresholds): boolean =>
  t.steps.every((s) => Object.hasOwn(SEVERITY, s.state));

/** What of a field its thresholds go by: its own unit, limits and thresholds. */
export type JudgedField = Pick<ResolvedField, 'unit' | 'min' | 'max' | 'thresholds'>;
type JudgedVis = Pick<PanelVis, 'kind' | 'thresholds' | 'unit' | 'options'>;

/** The kinds with one scale in the panel's unit: what the panel sets isn't about a field of another one (T28-003). */
const SCALED: readonly string[] = ['gauge', 'bullet', 'bargauge'];
/** Whether the panel's settings are about `field`, of a query that was rated or not. */
const applies = (vis: JudgedVis, field: JudgedField | undefined, rate: boolean): boolean =>
  field === undefined || !SCALED.includes(vis.kind) || appliesTo(vis.unit, field.unit, rate);

/**
 * What a percent of `field`, or of the panel, is of (T28-003): its own limits, else the panel's, a missing one from
 * its unit. Never the values: a state would change with its neighbours. `limits`: one isn't known; `order`: the
 * lower isn't under the upper.
 */
export function percentOf(
  vis: JudgedVis,
  field?: JudgedField,
  rate = false,
): ValueRange | 'limits' | 'order' {
  const o = applies(vis, field, rate) ? vis.options : undefined;
  const unit = (field?.unit ?? panelUnits(vis, 'stat', rate).value).kind;
  const top = unit === 'percent' ? 100 : unit === 'percentunit' ? 1 : undefined;
  const min = field?.min ?? o?.min ?? (top === undefined ? undefined : 0);
  const max = field?.max ?? o?.max ?? top;
  if (min === undefined || max === undefined) return 'limits';
  return min < max ? { min, max } : 'order';
}

/** `percent` of min to max, as a person writes the number: 99.9 % of 0 to 1 is 0.999, not a little over it. */
export function percentAt(percent: number, min: number, max: number): number {
  // To 15 digits of the larger limit: what is left of −50 + 49.1 has the error of the 50.
  const places = 14 - Math.floor(Math.log10(Math.max(Math.abs(min), Math.abs(max))));
  const v = min + (percent * (max - min)) / 100;
  return Number(v.toFixed(Math.min(Math.max(places, 0), 100)));
}

/** `t` with each percent as its value of `of`. */
export const inValues = ({ direction, steps }: Thresholds, of: ValueRange): Thresholds => ({
  direction,
  steps: steps.map((s) => ({ ...s, value: percentAt(s.value, of.min, of.max) })),
});

/**
 * The thresholds that judge the values of `field`, or of the panel, as values (T28-003): its own, which are in its
 * unit, else the panel's. Null: nothing does, since there are none, the panel's are in another unit, or they are
 * percents of limits that nobody knows. `rate`: its query was rated (T22-017).
 */
export function stepsInForce(vis: JudgedVis, field?: JudgedField, rate = false): Thresholds | null {
  const t = field?.thresholds ?? vis.thresholds;
  if (t === undefined) return null;
  if (t.mode === undefined)
    return field?.thresholds !== undefined || applies(vis, field, rate) ? t : null;
  const of = percentOf(vis, field, rate);
  return typeof of === 'string' ? null : inValues(t, of);
}

/**
 * Whether thresholds are set for the values of `field`, or of the panel, in force or not. Where they are and
 * `stepsInForce` has none, a value is unjudged (T22-032): someone asked for a judgement that can't be made, so its mark
 * must not look healthy.
 */
export const hasThresholds = (
  vis: Pick<JudgedVis, 'thresholds'>,
  field?: Pick<JudgedField, 'thresholds'>,
): boolean => ((field?.thresholds ?? vis.thresholds)?.steps.length ?? 0) > 0;

/** Above: v ≥ s.value; below: v ≤ s.value. False when v or s.value is NaN; ±Inf compare normally. */
export function crosses(t: Thresholds, s: ThresholdStep, v: number): boolean {
  return t.direction === 'above' ? v >= s.value : v <= s.value;
}

/** Further along the direction: above, the larger value; below, the smaller. */
const further = (t: Thresholds, a: ThresholdStep, b: ThresholdStep): boolean =>
  t.direction === 'above' ? a.value > b.value : a.value < b.value;

/** The most severe step v crosses; ties go to the furthest (above: largest value; below: smallest). */
export function crossed(t: Thresholds, v: number): ThresholdStep | null {
  let best: ThresholdStep | null = null;
  for (const s of t.steps) {
    if (!crosses(t, s, v)) continue;
    if (
      best === null ||
      rankOf(s.state) > rankOf(best.state) ||
      (rankOf(s.state) === rankOf(best.state) && further(t, s, best))
    ) {
      best = s;
    }
  }
  return best;
}

/**
 * null without thresholds; 'unknown' for null/NaN and for a state that this version doesn't know; 'ok' when nothing
 * is crossed; else its state.
 */
export function stateOf(t: Thresholds | null, v: number | null): State | null {
  if (t === null) return null;
  if (v === null || Number.isNaN(v)) return 'unknown';
  const hit = crossed(t, v);
  if (hit === null) return 'ok';
  return Object.hasOwn(SEVERITY, hit.state) ? hit.state : 'unknown';
}

/**
 * The step v reaches next: above, the smallest value > v; below, the largest value < v. For a
 * null or NaN v: above, the smallest value; below, the largest. null when every step is crossed.
 */
export function nextStep(t: Thresholds, v: number | null): ThresholdStep | null {
  const known = v !== null && !Number.isNaN(v);
  let best: ThresholdStep | null = null;
  for (const s of t.steps) {
    if (Number.isNaN(s.value)) continue;
    if (known && (t.direction === 'above' ? !(s.value > v) : !(s.value < v))) continue;
    // The nearest ahead: above, the smaller value; below, the larger.
    if (best === null || further(t, best, s)) best = s;
  }
  return best;
}

/** The label if it has a non-space character; else `≥ ${formatValue(value, unit)}` (above) / `≤ …`. */
export function displayText(t: Thresholds, s: ThresholdStep, unit: Unit): string {
  if (s.label.trim() !== '') return s.label;
  return `${t.direction === 'above' ? '≥' : '≤'} ${formatValue(s.value, unit)}`;
}

/**
 * Seam lines for line and bars: steps with a finite value and a state that this version knows, in spec order,
 * label = displayText.
 */
export function thresholdLines(t: Thresholds | null, unit: Unit): readonly ThresholdLine[] {
  if (t === null) return [];
  return t.steps
    .filter((s) => Number.isFinite(s.value) && Object.hasOwn(SEVERITY, s.state))
    .map((s) => ({ value: s.value, state: s.state, label: displayText(t, s, unit) }));
}
