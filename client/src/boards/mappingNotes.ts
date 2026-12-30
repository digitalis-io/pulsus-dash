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
import { withoutProp } from './fieldsEditor';
import type { Holds } from './mappingText';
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

/** Where a list of numbers changes: the ends of its values and ranges, */
const endsOf = (list: readonly FieldMapping[]): number[] =>
  list.flatMap(({ match: m }) =>
    [m.value, m.gt, m.gte, m.lt, m.lte].filter((x) => x !== undefined),
  );

/**
 * The value that `t` calls worst of those that row `i` shows as healthy; null when it calls none bad. What a row before
 * it takes is not its own. Between two ends of the rows and steps nothing changes, so one value of each part tells all.
 */
export function healthyOver(
  list: readonly FieldMapping[],
  i: number,
  t: Thresholds | null,
): { readonly value: number; readonly state: ThresholdState } | null {
  const m = list[i];
  if (t === null || m?.colour?.role !== 'state' || m.colour.state !== 'ok' || aboutText(m.match))
    return null;
  const rows = list.slice(0, i + 1);
  const steps = t.steps.map((s) => s.value).filter(Number.isFinite);
  const ends = [...new Set([...endsOf(rows), ...steps])].sort((a, b) => a - b);
  const near = ends.flatMap((x, k) => [x, x - 1, x + 1, (x + (ends[k + 1] ?? x)) / 2]);
  // The first of equally bad ones is named: a step's own number, or the one that is easiest to read.
  const tried = [...steps, ...near.sort((a, b) => Math.abs(a) - Math.abs(b))];
  let worst: { readonly value: number; readonly state: ThresholdState } | null = null;
  for (const value of tried) {
    if (mappingAt(value, rows) !== i) continue;
    const state = stateOf(t, value);
    if (state === null || state === 'ok' || state === 'unknown') continue;
    if (worst === null || SEVERITY[state] > SEVERITY[worst.state]) worst = { value, state };
  }
  return worst;
}

/** `healthyOver` for the worst of `all`, which judge different fields. */
export const healthyOverAny = (
  list: readonly FieldMapping[],
  i: number,
  all: readonly Thresholds[],
): ReturnType<typeof healthyOver> =>
  all
    .flatMap((t) => healthyOver(list, i, t) ?? [])
    .reduce<ReturnType<typeof healthyOver>>(
      (a, b) => (a === null || SEVERITY[b.state] > SEVERITY[a.state] ? b : a),
      null,
    );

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

/**
 * The first hole between two ranges, which no value in it fills: its two ends, the same one twice where only that number
 * is left out; null for none.
 */
export function rangeGap(list: readonly FieldMapping[]): Gap | null {
  const parts = list
    .map((x) => x.match)
    .filter((m) => m.kind === 'range' || m.kind === 'value')
    .map((m) => ({
      range: m.kind === 'range',
      lo: m.value ?? low(m),
      hi: m.value ?? high(m),
      from: m.gt === undefined,
      to: m.lt === undefined,
    }))
    .sort((a, b) => (a.lo === b.lo ? Number(b.from) - Number(a.from) : a.lo < b.lo ? -1 : 1));
  const lastRange = parts.findLastIndex((x) => x.range);
  let end: { readonly at: number; readonly in: boolean } | null = null;
  for (const [i, x] of parts.entries()) {
    if (i > lastRange) break;
    if (end === null) {
      // Before the first range nothing is between two.
      if (!x.range) continue;
    } else if (x.lo > end.at || (x.lo === end.at && !end.in && !x.from)) return [end.at, x.lo];
    if (end === null || x.hi > end.at || (x.hi === end.at && x.to)) end = { at: x.hi, in: x.to };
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
export const UNSEEN: FieldInfo = {
  key: '',
  shownName: '',
  labelText: '',
  labels: {},
  type: 'number',
  source: { ref: null, rateApplied: false },
};

/**
 * How a number of `field` (absent: any) reads without a mapping, by every override that is about it; without a field, by
 * `set` of the override that waits for one. Null for a date, which is no amount to read.
 */
export function readsOf(
  vis: DataPanelSpec['vis'],
  field?: FieldInfo,
  set: FieldProps = {},
): FieldFormat | null {
  const plain = (o: FieldProps): FieldProps => withoutProp(withoutProp(o, 'mappings'), 'noValue');
  const { decimals } = vis.fields?.defaults ?? {};
  const overrides: FieldOverride[] =
    field === undefined
      ? [{ match: { by: 'type', type: 'number' }, set: plain(set) }]
      : (vis.fields?.overrides ?? []).map((o) => ({ ...o, set: plain(o.set) }));
  const cfg: FieldConfig = {
    ...(decimals === undefined ? {} : { defaults: { decimals } }),
    overrides,
  };
  const [r] = resolveFields({ ...vis, fields: cfg }, fieldsKindOf(vis.kind), [field ?? UNSEEN]);
  return r === undefined || r.date !== undefined
    ? null
    : { unit: r.unit, decimals: r.decimals, noValue: null };
}

/** What the values of `fields` can be; none known on a table: anything. */
export function holdsOf(kind: DataPanelSpec['vis']['kind'], fields: readonly FieldInfo[]): Holds {
  if (kind !== 'table') return 'numbers';
  const texts = fields.filter((f) => f.type === 'string').length;
  return texts === 0 && fields.length > 0
    ? 'numbers'
    : texts < fields.length || texts === 0
      ? 'both'
      : 'texts';
}

/**
 * Whether the defaults of `vis` or one of `overrides` have mappings that apply to one of `fields`. Of none that is
 * there, any may: they come back with the series.
 */
export function mapsElsewhere(
  vis: DataPanelSpec['vis'],
  overrides: readonly FieldOverride[],
  fields: readonly FieldInfo[],
): boolean {
  if (fields.length === 0)
    return [vis.fields?.defaults, ...overrides.map((o) => o.set)].some(
      (s) => (s?.mappings?.length ?? 0) > 0,
    );
  return resolveFields(
    { ...vis, fields: { ...vis.fields, overrides: [...overrides] } },
    fieldsKindOf(vis.kind),
    fields,
  ).some((f) => f.mappings !== undefined);
}
