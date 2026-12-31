/**
 * The fields beside the log lines (SRF-035): which come first, how each is shown, and what the query asks of its values
 * already. Counts are those of the server's sample; `shownCount` makes them numbers about all lines, rounded, as they are
 * estimates then.
 */
import type { LogField, LogFieldsResult, LogSample } from '../../api/logFields';
import { levelValues } from '../../editor/lang/logql/box';
import type { Chip } from '../../editor/lang/logql/chips';
import type { Bound } from '../../editor/lang/logql/edit';
import { readQuery, unitsOf } from '../../editor/lang/logql/read';

/** Fields in fewer of the lines, or with one value only, come last. */
const LEAST_SHARE = 0.2;
/** Fields that are open before anybody opens or closes one. */
const OPEN_FIRST = 4;
/** A number with more values than this is a range, a text with more has no list. */
const RANGE_FROM = 12;
const MANY_FROM = 50;
/** Values that are asked for and that no line has. */
const MOST_MISSING = 5;

export type Asked = 'only' | 'not' | null;

export interface RailValue {
  readonly value: string;
  /** Lines of the sample; null when none of them has it. */
  readonly lines: number | null;
  readonly asked: Asked;
}

export interface RailField {
  readonly key: string;
  readonly field: LogField;
  /** `level` for the field that holds it, whatever its name. */
  readonly name: string;
  readonly isLevel: boolean;
  /** It is called `level`, but another field holds the level. */
  readonly twin: boolean;
  /** `many`: nearly each line has its own value, so none are listed. */
  readonly view: 'values' | 'range' | 'many';
  readonly values: readonly RailValue[];
  /** The query asks something of the field. */
  readonly asked: boolean;
}

/** A field of the line stays the same one when a click adds its parser to the query. */
export const fieldKey = (f: Pick<LogField, 'name' | 'source'>): string =>
  `${f.source === 'query' ? 'line' : f.source} ${f.name}`;

const NUMBERS: ReadonlySet<LogField['type']> = new Set(['int', 'float', 'duration', 'bytes']);

/** What the chips of a field ask of a value. */
export function askedOf(chips: readonly Chip[], value: string): Asked {
  for (const c of chips) {
    if (c.values === null) continue;
    // A pattern in any case says so in its words only: a level is written in several ways.
    const has = c.values.some((v) => v === value || (c.anyCase && same(v, value)));
    if (has) return c.not ? 'not' : 'only';
  }
  return null;
}

/** The query takes in some values of the field, and no others. */
export const takesIn = (chips: readonly Chip[]): boolean =>
  chips.some((c) => !c.not && c.values !== null);

/** `listed`, and after them the values that `chips` ask for and that aren't among them. */
export function withAsked(
  listed: readonly RailValue[],
  chips: readonly Chip[],
  isLevel: boolean,
): readonly RailValue[] {
  const missing = chips
    .flatMap((c) => c.values ?? [])
    .filter((v, k, them) => them.indexOf(v) === k && !listed.some((l) => same(l.value, v)))
    // A level is asked for in all its spellings: one that is listed is enough.
    .filter((v) => !isLevel || !listed.some((l) => levelValues(v).includes(l.value.toLowerCase())))
    .slice(0, MOST_MISSING)
    .map((value) => ({ value, lines: null, asked: askedOf(chips, value) }));
  return missing.length === 0 ? listed : [...listed, ...missing];
}

/** `first`, each as `now` has it, then what else is in `now`: nothing changes its place. */
export function inPlace(
  first: readonly Pick<RailValue, 'value'>[],
  now: readonly RailValue[],
  chips: readonly Chip[],
): readonly RailValue[] {
  const by = new Map(now.map((v) => [v.value, v]));
  const there = new Set(first.map((v) => v.value));
  return [
    ...first.map(
      ({ value }) => by.get(value) ?? { value, lines: null, asked: askedOf(chips, value) },
    ),
    ...now.filter((v) => !there.has(v.value)),
  ];
}

/** The first `most` values, and all that are asked for. */
export const firstOf = (values: readonly RailValue[], most: number): readonly RailValue[] =>
  values.filter((v, k) => k < most || v.asked !== null);

const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();

function viewOf(f: LogField): RailField['view'] {
  if (NUMBERS.has(f.type) && f.distinct > RANGE_FROM) return 'range';
  return f.distinct > MANY_FROM || f.values.length === 0 ? 'many' : 'values';
}

/** All fields: the level, those the query asks something of, those most useful to narrow by, the rest. */
export function railOf(answer: LogFieldsResult, chips: readonly Chip[]): readonly RailField[] {
  const { sample, level } = answer;
  const asked = new Map<string, Chip[]>();
  for (const c of chips) {
    if (c.field === null) continue;
    const list = asked.get(c.field);
    if (list === undefined) asked.set(c.field, [c]);
    else list.push(c);
  }
  const all = answer.fields.map((field): RailField => {
    const own = asked.get(field.name) ?? [];
    const isLevel = level?.field === field.name && level.source === field.source;
    const listed = field.values.map((v) => ({
      value: v.value,
      lines: v.lines,
      asked: askedOf(own, v.value),
    }));
    return {
      key: fieldKey(field),
      field,
      name: isLevel ? 'level' : field.name,
      isLevel,
      twin: !isLevel && level !== null && field.name === 'level',
      view: viewOf(field),
      // What the query leaves out has no lines any more; it is listed all the same, to take it back.
      values: withAsked(listed, own, isLevel),
      asked: own.length > 0,
    };
  });
  const isUseful = (f: RailField) =>
    !f.twin && f.field.distinct > 1 && f.field.lines >= LEAST_SHARE * Math.max(1, sample.lines);
  const rank = (f: RailField) => (f.isLevel ? 0 : f.asked ? 1 : isUseful(f) ? 2 : 3);
  return all.sort((a, b) => rank(a) - rank(b));
}

/** The order of the fields, and which are open at first. */
export interface Shown {
  readonly order: readonly string[];
  readonly open: ReadonlySet<string>;
}

/**
 * How the fields of an answer are shown after those `before`: a field keeps its place and stays open or closed, so nothing
 * moves under the pointer; new ones follow. When none that was open is left, it begins anew.
 */
export function shownAs(rail: readonly RailField[], before: Shown | null): Shown {
  if (before !== null && rail.some((f) => !f.isLevel && before.open.has(f.key))) {
    const there = new Set(before.order);
    const added = rail.map((f) => f.key).filter((k) => !there.has(k));
    return added.length === 0 ? before : { ...before, order: [...before.order, ...added] };
  }
  const listed = rail.filter((f) => f.view === 'values' || f.asked);
  return {
    order: rail.map((f) => f.key),
    open: new Set(listed.slice(0, OPEN_FIRST).map((f) => f.key)),
  };
}

/** The fields in the places they were first shown in. */
export function inOrder(rail: readonly RailField[], order: readonly string[]): RailField[] {
  const at = new Map(order.map((k, i) => [k, i]));
  const of = (f: RailField) => at.get(f.key) ?? order.length;
  return [...rail].sort((a, b) => of(a) - of(b));
}

/** The fields with `typed` in their names, those that begin with it first. */
export function findFields(rail: readonly RailField[], typed: string): readonly RailField[] {
  const t = typed.trim().toLowerCase();
  const at = (f: RailField) => {
    const [a, b] = [f.name.toLowerCase().indexOf(t), f.field.name.toLowerCase().indexOf(t)];
    return a < 0 ? b : b < 0 ? a : Math.min(a, b);
  };
  return rail.filter((f) => at(f) >= 0).sort((a, b) => Number(at(a) > 0) - Number(at(b) > 0));
}

const COUNT = new Intl.NumberFormat('en-GB');
const PERCENT = new Intl.NumberFormat('en-GB', { style: 'percent', maximumFractionDigits: 0 });
const SHORT = new Intl.NumberFormat('en-GB', { notation: 'compact', maximumFractionDigits: 1 });

export const countText = (n: number): string => COUNT.format(n);
/** `816`, `7,464`, `48.2k`. */
export const shortCount = (n: number): string =>
  n < 10_000 ? COUNT.format(n) : SHORT.format(n).toLowerCase().replace('m', 'M').replace('bn', 'B');

/** Two digits: more would say more than an estimate knows. */
function rounded(n: number): number {
  if (n < 10) return Math.max(1, Math.round(n));
  const unit = 10 ** (Math.floor(Math.log10(n)) - 1);
  return Math.round(n / unit) * unit;
}

/** The ends that a query asks of a number, as it writes them: the first of each side. */
export interface Ends {
  readonly from: Bound | null;
  readonly to: Bound | null;
}

export function endsOf(text: string, name: string): Ends {
  const { selector, stages } = readQuery(text);
  const filters = [
    ...(selector?.items ?? []).filter((m) => m.kind === 'condition'),
    ...stages.flatMap((s) => (s.kind === 'filter' ? [s.filter] : [])),
  ];
  const end = (side: '>' | '<'): Bound | null => {
    for (const u of filters.flatMap(unitsOf)) {
      const c = u.condition;
      if (u.name === name && c?.op.startsWith(side) === true) {
        return { op: c.op as Bound['op'], value: c.value.text };
      }
    }
    return null;
  };
  return { from: end('>'), to: end('<') };
}

/** Values from here on are cut in the middle where there is no room: names of pods and files differ at their ends. */
const LONG = 16;
const END = 8;
/** An end that is longer would leave nothing of the beginning. */
const LONGEST_END = 20;
/** Of what differs before the end that others have too. */
const TELLS_APART = 5;

/** How many letters two texts have in common at their ends. */
function commonEnd(a: readonly string[], b: readonly string[]): number {
  let n = 0;
  while (n < Math.min(a.length, b.length) && a.at(-1 - n) === b.at(-1 - n)) n++;
  return n;
}

/**
 * A long value in two, the second to stay in sight; null for a short one. Where `others` end the same, as `…-x2k9p:web` and
 * `…-7bzqd:web` do, the second part begins before that.
 */
export function inTwo(
  value: string,
  others: readonly string[] = [],
): readonly [string, string] | null {
  const all = Array.from(value);
  if (all.length <= LONG) return null;
  const same = Math.max(
    0,
    ...others.filter((o) => o !== value).map((o) => commonEnd(all, Array.from(o))),
  );
  const end = Math.max(END, Math.min(LONGEST_END, same + TELLS_APART));
  return [all.slice(0, -end).join(''), all.slice(-end).join('')];
}

/** What `lines` of the sample are of all lines: counted, estimated, or only a share when nobody knows how many there are. */
export function shownCount(
  lines: number,
  sample: LogSample,
): { readonly kind: 'exact' | 'about' | 'share'; readonly text: string } {
  if (sample.exact) return { kind: 'exact', text: shortCount(lines) };
  if (sample.total === undefined) {
    const share = lines / Math.max(1, sample.lines);
    return { kind: 'share', text: share < 0.01 ? '<1%' : PERCENT.format(share) };
  }
  const all = rounded((lines * sample.total) / Math.max(1, sample.lines));
  return { kind: 'about', text: shortCount(all) };
}
