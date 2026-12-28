/**
 * A panel's field configuration in the board spec (board spec v31, the field-config version, #421;
 * T28 §6, T28-008): the rules the client's validator shares with the server's
 * (`server/internal/spec/fields.go` `fieldConfig`, same order, pointers and keys), and the
 * configuration a kind keeps on a kind change.
 */
import { listed } from './listed';
import type {
  FieldConfig,
  FieldDefaults,
  FieldMatcher,
  FieldOverride,
  FieldProps,
  LineStyleOptions,
  PanelVis,
  PanelVisKind,
} from '../api/types';
import { portableRegexIssue } from '../vis/fields';
import { dateOf, type PanelUnit } from '../vis/units';

/** At most this many overrides; each sets 1 to this many properties (T28-008). */
export const MAX_FIELD_OVERRIDES = 32;
export const MAX_FIELD_PROPS = 24;
/** A name matcher and a display name: 1 to this many code points. */
export const MAX_FIELD_NAME = 256;
/** A no-value text: at most this many code points. */
export const MAX_NO_VALUE = 64;
/** |min| and |max| at most this (T28-003). */
const FIELD_LIMIT = 1e15;

const MATCHERS: readonly string[] = ['name', 'regex', 'type', 'query'];
const TYPES: readonly string[] = ['number', 'string', 'time', 'boolean'];
const REFS: readonly string[] = ['A', 'B', 'C', 'D'];
const PLACEMENTS: readonly string[] = ['left', 'right', 'hidden'];

/** The field properties one kind takes: in its defaults, and in an override's `set`. */
export interface KindProps {
  readonly defaults: readonly (keyof FieldDefaults)[];
  readonly set: readonly (keyof FieldProps)[];
}
const EVERY: KindProps = {
  defaults: ['decimals', 'noValue'],
  set: ['unit', 'decimals', 'noValue', 'displayName'],
};
const STAT_PROPS: KindProps = { ...EVERY, set: [...EVERY.set, 'min', 'max'] };
const CATEGORY_PROPS: KindProps = {
  defaults: EVERY.defaults,
  set: ['decimals', 'noValue', 'displayName'],
};
const LINE_PROPS: KindProps = {
  defaults: [...EVERY.defaults, 'min', 'max'],
  set: [...STAT_PROPS.set, 'axisPlacement', 'style'],
};
/**
 * The kinds that take `vis.fields`, and what each takes of it (Go `fieldKindProps`). A stat's min and
 * max live in its options (T28-003), as a gauge's, a bullet's and a bar gauge's do (v39); a table's
 * fields are its columns (v36); the bars of a bar chart and the slices of a pie share one unit (v39).
 * Any other property is an unknown key at its place, as `vis.fields` is on any other kind (T28 §6 says why).
 */
export const FIELD_KIND_PROPS: Readonly<Partial<Record<PanelVisKind, KindProps>>> = {
  line: LINE_PROPS,
  stat: STAT_PROPS,
  gauge: STAT_PROPS,
  bullet: STAT_PROPS,
  bargauge: STAT_PROPS,
  barchart: CATEGORY_PROPS,
  pie: CATEGORY_PROPS,
  table: EVERY,
};
export const FIELD_KINDS = Object.keys(FIELD_KIND_PROPS) as readonly PanelVisKind[];

/** What `checkFields` reports through (the validator's collector and rules, `spec.ts`). */
export interface FieldRules {
  readonly add: (pointer: string, key: string) => void;
  readonly str: (pointer: string, s: string, rule: (s: string) => string | null) => void;
  /** `vis.unit`'s rules (board spec v8) at `pointer`; `dates`: a date unit is one too (v36). */
  readonly unit: (pointer: string, u: PanelUnit, dates: boolean) => void;
  /** A line's style rules (board spec v34, #565) at `pointer`. */
  readonly style: (pointer: string, s: LineStyleOptions) => void;
}

const runes = (s: string): number => Array.from(s).length;
const within =
  (key: string, lo: number, hi: number) =>
  (s: string): string | null => {
    const n = runes(s);
    return n < lo || n > hi ? key : null;
  };
const decimalsValid = (d: number): boolean => Number.isInteger(d) && d >= 0 && d <= 10;

/** min and max of one object: each |v| ≤ 1e15, and min < max (else max is invalid). */
function bounds(r: FieldRules, pointer: string, lo?: number, hi?: number): void {
  const ok = (v: number | undefined): boolean => v === undefined || Math.abs(v) <= FIELD_LIMIT;
  if (!ok(lo)) r.add(`${pointer}/min`, 'board.fields.min.invalid');
  if (!ok(hi)) r.add(`${pointer}/max`, 'board.fields.max.invalid');
  else if (lo !== undefined && hi !== undefined && ok(lo) && !(lo < hi)) {
    r.add(`${pointer}/max`, 'board.fields.max.invalid');
  }
}

/** min and max where the kind takes them (`bounds`); else each is an unknown key. */
function limits(
  r: FieldRules,
  pointer: string,
  takes: readonly string[],
  o: { readonly min?: number; readonly max?: number },
): void {
  if (takes.includes('min')) bounds(r, pointer, o.min, o.max);
  else {
    for (const k of ['min', 'max'] as const)
      if (o[k] !== undefined) r.add(`${pointer}/${k}`, 'board.json.unknownKey');
  }
}

function defaults(r: FieldRules, dp: string, d: FieldDefaults, takes: readonly string[]): void {
  if (d.decimals !== undefined && !decimalsValid(d.decimals)) {
    r.add(`${dp}/decimals`, 'board.fields.decimals.invalid');
  }
  limits(r, dp, takes, d);
  if (d.noValue !== undefined) {
    r.str(`${dp}/noValue`, d.noValue, within('board.fields.noValue.invalid', 0, MAX_NO_VALUE));
  }
}

function matcher(r: FieldRules, mp: string, m: FieldMatcher): void {
  const bad = 'board.fields.match.invalid';
  if (!listed(MATCHERS, m.by)) {
    r.str(`${mp}/by`, m.by, () => bad);
    return;
  }
  const members = [
    ['name', 'name', m.name],
    ['pattern', 'regex', m.pattern],
    ['type', 'type', m.type],
    ['ref', 'query', m.ref],
  ] as const;
  let own: string | undefined;
  let ownName = '';
  for (const [name, by, value] of members) {
    if (by === m.by) {
      own = value;
      ownName = name;
    } else if (value !== undefined) r.add(`${mp}/${name}`, 'board.json.unknownKey');
  }
  if (own === undefined) {
    r.add(mp, bad);
    return;
  }
  const p = `${mp}/${ownName}`;
  switch (m.by) {
    case 'name':
      r.str(p, own, within(bad, 1, MAX_FIELD_NAME));
      return;
    case 'regex':
      r.str(p, own, (s) => (portableRegexIssue(s) ? 'board.fields.regex.invalid' : null));
      return;
    case 'type':
      r.str(p, own, (s) => (listed(TYPES, s) ? null : bad));
      return;
    case 'query':
      r.str(p, own, (s) => (listed(REFS, s) ? null : bad));
  }
}

function props(
  r: FieldRules,
  sp: string,
  s: FieldProps,
  takes: readonly string[],
  dates: boolean,
): void {
  const { unit, decimals, min, max, noValue, displayName, axisPlacement, style } = s;
  const n = [unit, decimals, min, max, noValue, displayName, axisPlacement, style].filter(
    (x) => x !== undefined,
  ).length;
  if (n === 0 || n > MAX_FIELD_PROPS) r.add(sp, 'board.fields.set.count');
  if (s.unit !== undefined) {
    if (takes.includes('unit')) r.unit(`${sp}/unit`, s.unit, dates);
    else r.add(`${sp}/unit`, 'board.json.unknownKey');
  }
  if (s.decimals !== undefined && !decimalsValid(s.decimals)) {
    r.add(`${sp}/decimals`, 'board.fields.decimals.invalid');
  }
  limits(r, sp, takes, s);
  if (s.noValue !== undefined) {
    r.str(`${sp}/noValue`, s.noValue, within('board.fields.noValue.invalid', 0, MAX_NO_VALUE));
  }
  if (s.displayName !== undefined) {
    r.str(
      `${sp}/displayName`,
      s.displayName,
      within('board.fields.displayName.invalid', 1, MAX_FIELD_NAME),
    );
  }
  if (s.axisPlacement !== undefined) {
    if (!takes.includes('axisPlacement')) r.add(`${sp}/axisPlacement`, 'board.json.unknownKey');
    else {
      r.str(`${sp}/axisPlacement`, s.axisPlacement, (x) =>
        listed(PLACEMENTS, x) ? null : 'board.fields.axisPlacement.invalid',
      );
    }
  }
  // Last: a line's style (board spec v34, #565), at least one key, each by its option's rule.
  if (style !== undefined) {
    if (!takes.includes('style')) r.add(`${sp}/style`, 'board.json.unknownKey');
    else if (Object.keys(style).length === 0) r.add(`${sp}/style`, 'board.fields.style.invalid');
    else r.style(`${sp}/style`, style);
  }
}

/**
 * The rules of a panel's `vis.fields` at `pointer` (`fields.go` `fieldConfig`), after its axes:
 * only the kinds of `FIELD_KIND_PROPS` take one; the defaults, then the override count, then each
 * override's matcher and properties in member order.
 */
export function checkFields(r: FieldRules, pointer: string, vis: PanelVis): void {
  const f = vis.fields;
  if (f === undefined) return;
  const takes = FIELD_KIND_PROPS[vis.kind];
  if (takes === undefined) {
    r.add(pointer, 'board.json.unknownKey');
    return;
  }
  if (f.defaults !== undefined) defaults(r, `${pointer}/defaults`, f.defaults, takes.defaults);
  const overrides = f.overrides ?? [];
  if (overrides.length > MAX_FIELD_OVERRIDES) {
    r.add(`${pointer}/overrides`, 'board.fields.overrides.count');
  }
  overrides.forEach((o, i) => {
    const op = `${pointer}/overrides/${String(i)}`;
    matcher(r, `${op}/match`, o.match);
    props(r, `${op}/set`, o.set, takes.set, vis.kind === 'table');
  });
}

/**
 * One override's part that a kind refuses, and its place, counted in the overrides the kind keeps:
 * with `kept` the rest of the override is the one at `at`; without, all of it is held, and `at` of
 * the kept ones come before it. Several at one place are in their order.
 */
export interface HeldOverride {
  readonly at: number;
  readonly kept: boolean;
  /** The editor's card it belongs to, while that stores nothing (a draft, its value being typed). */
  readonly card?: number;
  readonly override: FieldOverride;
}

/** What a kind refuses of a field configuration (#565): held beside the draft, never saved. */
export interface HeldFields {
  readonly defaults?: FieldDefaults;
  readonly overrides: readonly HeldOverride[];
}

/** `o` cut in two: the members of `refused`, and the others; each undefined when empty. */
function cut<T extends object>(o: T | undefined, refused: readonly (keyof T)[]) {
  const all = Object.entries(o ?? {});
  const part = (take: boolean): T | undefined => {
    const some = all.filter(([k]) => refused.includes(k as keyof T) === take);
    return some.length === 0 ? undefined : (Object.fromEntries(some) as T);
  };
  return { kept: part(false), held: part(true) };
}

/** The known members of `all` that `taken` leaves out; a newer version's key is no one's to refuse. */
const refusedOf = <K extends string>(all: readonly K[], taken: readonly K[]): readonly K[] =>
  all.filter((k) => !taken.includes(k));

/**
 * A field configuration for `kind` (#421, #565): `kept`, what the kind takes (`FIELD_KIND_PROPS`), and
 * `held`, the rest: the members it refuses, a table's date unit on any other kind, and an override
 * left with nothing to set. A kind without fields keeps nothing. Undefined and null when there is none.
 */
export function splitFields(
  kind: PanelVisKind,
  fields: FieldConfig | undefined,
): { readonly kept: FieldConfig | undefined; readonly held: HeldFields | null } {
  if (fields === undefined) return { kept: undefined, held: null };
  const { defaults, overrides = [], ...other } = fields;
  const takes = FIELD_KIND_PROPS[kind];
  if (takes === undefined) {
    const held = overrides.map((override) => ({ at: 0, kept: false, override }));
    if (defaults === undefined && held.length === 0) return { kept: undefined, held: null };
    return {
      kept: undefined,
      held: { ...(defaults === undefined ? {} : { defaults }), overrides: held },
    };
  }
  const d = cut(defaults, refusedOf(LINE_PROPS.defaults, takes.defaults));
  const refused = refusedOf(LINE_PROPS.set, takes.set);
  const left: FieldOverride[] = [];
  const held: HeldOverride[] = [];
  overrides.forEach((o) => {
    const dated = kind !== 'table' && dateOf(o.set.unit) !== null;
    const set = cut<FieldProps>(o.set, dated ? [...refused, 'unit'] : refused);
    const kept = set.kept !== undefined;
    if (set.held !== undefined) {
      held.push({ at: left.length, kept, override: { ...o, set: set.held } });
    }
    if (set.kept !== undefined) left.push({ ...o, set: set.kept });
  });
  const none = d.held === undefined && held.length === 0;
  if (none && kind === 'line') return { kept: fields, held: null };
  const kept: FieldConfig = {
    ...other,
    ...(d.kept === undefined ? {} : { defaults: d.kept }),
    ...(left.length === 0 ? {} : { overrides: left }),
  };
  return {
    kept: Object.keys(kept).length === 0 ? undefined : kept,
    held: none ? null : { ...(d.held === undefined ? {} : { defaults: d.held }), overrides: held },
  };
}

/** The field configuration `kind` keeps (`splitFields`). */
export const keepFields = (
  kind: PanelVisKind,
  fields: FieldConfig | undefined,
): FieldConfig | undefined => splitFields(kind, fields).kept;
