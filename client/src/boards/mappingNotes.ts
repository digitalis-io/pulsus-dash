/**
 * What there is to say about a list of value mappings before anybody is misled by it (#423; VIZ-141, T28-005): a row
 * that nothing reaches, a value that the thresholds call bad and its row healthy, the numbers between two mapped ones
 * that a mean can have, and a hole between two ranges; and how the values read without them. Pure.
 */
import type {
  DataPanelSpec,
  FieldConfig,
  FieldMapping,
  FieldOverride,
  FieldProps,
} from '../api/types';
import type { FieldFormat, ThresholdState } from '../engine/api';
import { fieldsKindOf, resolveFields, type FieldInfo } from '../vis/fields';
import { mappingAt } from '../vis/mappings';
import { textLooks } from '../vis/table/textMappings';
import { SEVERITY, stateOf, type Thresholds } from '../vis/thresholds';

type Match = FieldMapping['match'];

const aboutText = ({ kind }: Match): boolean => kind === 'text' || kind === 'regex';
const low = (m: Match): number => m.gt ?? m.gte ?? -Infinity;
const high = (m: Match): number => m.lt ?? m.lte ?? Infinity;

/** Whether `a` takes everything that the range `b` does. */
const holds = (a: Match, b: Match): boolean =>
  a.kind === 'range' &&
  (low(a) < low(b) || (low(a) === low(b) && (a.gt === undefined || b.gt !== undefined))) &&
  (high(a) > high(b) || (high(a) === high(b) && (a.lt === undefined || b.lt !== undefined)));

/**
 * The first row before row `i` that takes all that row does, so that it is never reached; −1 for none. `apart`: the
 * numbers are for other columns than the texts (all columns of a table), so one never takes the other's.
 */
export function takenBy(list: readonly FieldMapping[], i: number, apart: boolean): number {
  const m = list[i]?.match;
  if (m === undefined) return -1;
  return list.slice(0, i).findIndex((x) => {
    switch (m.kind) {
      case 'value':
        return mappingAt(m.value ?? NaN, [x]) === 0;
      case 'range':
        return holds(x.match, m);
      case 'text':
        return (!apart || aboutText(x.match)) && textLooks([m.text ?? ''], [x])[0] !== null;
      case 'regex':
        return x.match.kind === 'regex' && x.match.pattern === m.pattern;
      default:
        return false;
    }
  });
}

/** The value that `t` calls worst of those that `m` shows as healthy; null when it calls none bad. */
export function healthyOver(
  m: FieldMapping,
  t: Thresholds | null,
): { readonly value: number; readonly state: ThresholdState } | null {
  if (t === null || m.colour?.role !== 'state' || m.colour.state !== 'ok' || aboutText(m.match))
    return null;
  const lo = low(m.match);
  const hi = high(m.match);
  const tried =
    m.match.kind === 'value'
      ? [m.match.value ?? NaN]
      : [lo, hi, ...t.steps.map((s) => s.value), lo + 1, hi - 1, (lo + hi) / 2];
  let worst: { readonly value: number; readonly state: ThresholdState } | null = null;
  for (const value of tried) {
    if (mappingAt(value, [m]) < 0) continue;
    const state = stateOf(t, value);
    if (state === null || state === 'ok' || state === 'unknown') continue;
    if (worst === null || SEVERITY[state] > SEVERITY[worst.state]) worst = { value, state };
  }
  return worst;
}

type Gap = readonly [number, number];

/** Two mapped values next to each other with nothing for the numbers between; null for none. */
export function meanGap(list: readonly FieldMapping[]): Gap | null {
  const values = list
    .flatMap(({ match: m }) => (m.kind === 'value' && m.value !== undefined ? [m.value] : []))
    .sort((a, b) => a - b);
  const between = (a: number, b: number): boolean =>
    list.some(({ match: m }) => m.kind === 'range' && low(m) < b && high(m) > a);
  for (let i = 1; i < values.length; i++) {
    const a = values[i - 1] ?? 0;
    const b = values[i] ?? 0;
    if (a < b && !between(a, b)) return [a, b];
  }
  return null;
}

/** The first hole between two ranges; null for none. */
export function rangeGap(list: readonly FieldMapping[]): Gap | null {
  const ranges = list
    .map((x) => x.match)
    .filter((m) => m.kind === 'range')
    .sort((a, b) => (low(a) === low(b) ? 0 : low(a) - low(b)));
  let end = -Infinity;
  for (const [i, m] of ranges.entries()) {
    if (i > 0 && low(m) > end) return [end, low(m)];
    end = Math.max(end, high(m));
  }
  return null;
}

/** Whether the values of `vis` are means over the time shown: all of a table's, or those of its column `id`. */
export function showsMean(vis: DataPanelSpec['vis'], id?: string): boolean {
  const o = vis.options;
  if (o?.queryType === 'instant') return false;
  if (vis.kind !== 'table') return o?.reducer === 'mean';
  if (o?.rows === 'time') return false;
  return id === undefined
    ? o?.reducers?.length === 1 && o.reducers[0] === 'mean'
    : /^Mean( #[A-D])?$/.test(id);
}

/** A field that no result has named. */
const UNSEEN: FieldInfo = {
  key: '',
  shownName: '',
  labelText: '',
  labels: {},
  type: 'number',
  source: { ref: null, rateApplied: false },
};

/**
 * How a number of `field` (absent: any) reads without a mapping, with `set` of an override; null for a date, which is
 * no amount to read.
 */
export function readsOf(
  vis: DataPanelSpec['vis'],
  set: FieldProps | null,
  field: FieldInfo = UNSEEN,
): FieldFormat | null {
  const { decimals } = vis.fields?.defaults ?? {};
  const cfg: FieldConfig = {
    ...(decimals === undefined ? {} : { defaults: { decimals } }),
    ...(set === null ? {} : { overrides: [{ match: { by: 'type', type: 'number' }, set }] }),
  };
  const number = { ...field, type: 'number' as const };
  const [r] = resolveFields({ ...vis, fields: cfg }, fieldsKindOf(vis.kind), [number]);
  return r === undefined || r.date !== undefined
    ? null
    : { unit: r.unit, decimals: r.decimals, noValue: null };
}

/** Whether the defaults of `vis` or one of `overrides` have mappings that apply to one of `fields`. */
export const mapsElsewhere = (
  vis: DataPanelSpec['vis'],
  overrides: readonly FieldOverride[],
  fields: readonly FieldInfo[],
): boolean =>
  resolveFields(
    { ...vis, fields: { ...vis.fields, overrides: [...overrides] } },
    fieldsKindOf(vis.kind),
    fields,
  ).some((f) => f.mappings !== undefined);
