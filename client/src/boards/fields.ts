/**
 * A panel's field configuration in the board spec (board spec v31, the field-config version, #421;
 * T28 §6, T28-008): the rules the client's validator shares with the server's
 * (`server/internal/spec/fields.go` `fieldConfig`, same order, pointers and keys), and the
 * properties each kind takes (`kindChange.ts` has what a kind keeps on a kind change).
 */
import { listed } from './listed';
import type {
  FieldColour,
  FieldDefaults,
  FieldMapping,
  FieldMatcher,
  FieldProps,
  LineStyleOptions,
  PanelVis,
  PanelVisKind,
} from '../api/types';
import { CALM_SERIES } from '../engine/canvas2d/seriesColour';
import { portableRegexIssue } from '../vis/portableRegex';
import type { Thresholds } from '../vis/thresholds';
import type { PanelUnit } from '../vis/units';
import { BLANK, HEALTH_STATES, MAX_MAPPING_TEXT, MAX_MAPPINGS } from '../vis/valueMappings';

/** At most this many overrides; each sets 1 to this many properties (T28-008). */
export const MAX_FIELD_OVERRIDES = 32;
export const MAX_FIELD_PROPS = 24;
/** A name matcher and a display name: 1 to this many code points. */
export const MAX_FIELD_NAME = 256;
/** A no-value text: at most this many code points. */
export const MAX_NO_VALUE = 64;
/** |min|, |max| and a mapping's numbers at most this (T28-003). */
export const FIELD_LIMIT = 1e15;

const MATCHERS: readonly string[] = ['name', 'regex', 'type', 'query'];
const TYPES: readonly string[] = ['number', 'string', 'time', 'boolean'];
const REFS: readonly string[] = ['A', 'B', 'C', 'D'];
const PLACEMENTS: readonly string[] = ['left', 'right', 'hidden'];
const COLOUR_MODES: readonly string[] = ['fixed'];
/** A bar gauge's (v45): each bar has a scale, on which its value has a colour (T30-002). */
const BAR_COLOUR_MODES: readonly string[] = ['fixed', 'value'];
/** The modes that a colour of `kind` can have (v45, T28-004). */
export const colourModes = (kind: PanelVisKind): readonly string[] =>
  kind === 'bargauge' ? BAR_COLOUR_MODES : COLOUR_MODES;
export type ColourToken = NonNullable<FieldColour['token']>;
/** The colours a series, a bar or a slice can have of its own (board spec v42, T28-004), in the palette's order. */
export const COLOUR_TOKENS = Array.from(
  { length: 8 },
  (_, i) => `series-${String(i + 1)}` as ColourToken,
) as readonly ColourToken[];
/** At most this many thresholds. */
export const MAX_THRESHOLD_STEPS = 8;
/** A stat's tile takes these: the ground of the others would read as a warning or a failure (T22-023). */
const CALM_TOKENS = COLOUR_TOKENS.filter((_, i) => CALM_SERIES.includes(i));
/** The colours that `kind` takes. */
export const tokensOf = (kind: PanelVisKind): readonly ColourToken[] =>
  kind === 'stat' ? CALM_TOKENS : COLOUR_TOKENS;

/** The field properties one kind takes: in its defaults, and in an override's `set`. */
export interface KindProps {
  readonly defaults: readonly (keyof FieldDefaults)[];
  readonly set: readonly (keyof FieldProps)[];
}
const EVERY: KindProps = {
  defaults: ['decimals', 'noValue', 'mappings'],
  set: ['unit', 'decimals', 'noValue', 'displayName', 'mappings'],
};
/** A table's: thresholds of its own (v44), but no limits, so none in percent. */
const COLUMN_PROPS: KindProps = { ...EVERY, set: [...EVERY.set, 'thresholds'] };
const TILE_PROPS: KindProps = { ...EVERY, set: [...COLUMN_PROPS.set, 'min', 'max'] };
/** A stat's, and a bar gauge's: one colour for all as well (v42, v45). */
const COLOUR_PROPS: KindProps = {
  defaults: [...EVERY.defaults, 'colour'],
  set: [...TILE_PROPS.set, 'colour'],
};
const CATEGORY_PROPS: KindProps = {
  defaults: EVERY.defaults,
  set: ['decimals', 'noValue', 'displayName', 'colour', 'mappings'],
};
const LINE_PROPS: KindProps = {
  defaults: [...EVERY.defaults, 'min', 'max'],
  set: [...EVERY.set, 'min', 'max', 'colour', 'axisPlacement', 'style'],
};
/**
 * The kinds that take `vis.fields`, and what each takes of it (Go `fieldKindProps`). A stat's min and
 * max live in its options (T28-003), as a gauge's, a bullet's and a bar gauge's do (v39); a table's
 * fields are its columns (v36); the bars of a bar chart and the slices of a pie share one unit (v39).
 * A colour of its own (v42) is for what has no state as its colour: not a gauge, a bullet or a table.
 * Every one of them takes value mappings (v43), as it does decimals and a no-value text. Thresholds of its own (v44) are
 * for a tile, a bar of a bar gauge and a table's column: a line's are lines across one axis, and bars and slices share
 * one unit; those of every field are the panel's.
 * Any other property is an unknown key at its place, as `vis.fields` is on any other kind (T28 §6 says why).
 */
export const FIELD_KIND_PROPS: Readonly<Partial<Record<PanelVisKind, KindProps>>> = {
  line: LINE_PROPS,
  stat: COLOUR_PROPS,
  gauge: TILE_PROPS,
  bullet: TILE_PROPS,
  bargauge: COLOUR_PROPS,
  barchart: CATEGORY_PROPS,
  pie: CATEGORY_PROPS,
  table: COLUMN_PROPS,
};
/** The kinds whose thresholds can be in percent (v44, Go `percentKinds`): their values have limits. */
export const PERCENT_KINDS: readonly PanelVisKind[] = ['stat', 'gauge', 'bullet', 'bargauge'];
export const FIELD_KINDS = Object.keys(FIELD_KIND_PROPS) as readonly PanelVisKind[];

/** What `checkFields` reports through (the validator's collector and rules, `spec.ts`). */
export interface FieldRules {
  readonly add: (pointer: string, key: string) => void;
  readonly str: (pointer: string, s: string, rule: (s: string) => string | null) => void;
  /** `vis.unit`'s rules (board spec v8) at `pointer`; `dates`: a date unit is one too (v36). */
  readonly unit: (pointer: string, u: PanelUnit, dates: boolean) => void;
  /** A line's style rules (board spec v34, #565) at `pointer`. */
  readonly style: (pointer: string, s: LineStyleOptions) => void;
  /** The rules of a panel's thresholds at `pointer` (board spec v44, T28-003). */
  readonly thresholds: (pointer: string, t: Thresholds) => void;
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

/** A colour of its own, where the kind takes one: mode fixed and one of its tokens, or on a bar gauge by value, with none. */
function colour(
  r: FieldRules,
  pointer: string,
  takes: readonly string[],
  kind: PanelVisKind,
  c: FieldColour | undefined,
): void {
  if (c === undefined) return;
  if (!takes.includes('colour')) {
    r.add(pointer, 'board.json.unknownKey');
    return;
  }
  const one = (values: readonly string[]) => (x: string) =>
    listed(values, x) ? null : 'board.fields.colour.invalid';
  const modes = colourModes(kind);
  r.str(`${pointer}/mode`, c.mode, one(modes));
  if (c.mode === 'value' && modes.includes('value')) {
    if (c.token !== undefined) r.add(`${pointer}/token`, 'board.json.unknownKey');
  } else if (c.token !== undefined) r.str(`${pointer}/token`, c.token, one(tokensOf(kind)));
  else if (COLOUR_MODES.includes(c.mode)) r.add(`${pointer}/token`, 'board.json.required');
}

const MATCH_KINDS: readonly string[] = ['value', 'range', 'text', 'regex'];
const COLOUR_ROLES: readonly string[] = ['state', 'series'];
/** Each kind of match with the members it takes, in the order of their names: a range one or two of its four. */
const MATCHES = /^(value value|range (gte?|lte?|gte? lte?)|text text|regex pattern)$/;

/** Go `fieldMatchValid`: a listed kind with its own members only, and what each kind asks of them. */
function matchValid({ kind, ...m }: FieldMapping['match']): boolean {
  const lo = m.gt ?? m.gte;
  const hi = m.lt ?? m.lte;
  return (
    listed(MATCH_KINDS, kind) &&
    MATCHES.test([kind, ...Object.keys(m).sort()].join(' ')) &&
    ![m.value, lo, hi].some((v) => Math.abs(v ?? 0) > FIELD_LIMIT) &&
    !((lo ?? -Infinity) >= (hi ?? Infinity)) &&
    runes(m.text ?? '') <= MAX_FIELD_NAME &&
    (m.pattern === undefined || !portableRegexIssue(m.pattern))
  );
}

/** Go `mappedColourValid`: a health state, or a series colour that nobody reads as a warning, on every kind (T22-023). */
const mappedColourValid = ({ role, state, index }: NonNullable<FieldMapping['colour']>): boolean =>
  listed(COLOUR_ROLES, role) &&
  (role === 'state'
    ? listed(HEALTH_STATES, state) && index === undefined
    : CALM_SERIES.includes(index ?? NaN) && state === undefined);

/** Go `fieldMappings`: at most 32, and of each the first member at fault: match, text, then colour. */
function mappings(r: FieldRules, pointer: string, ms: readonly FieldMapping[] = []): void {
  const bad = 'board.fields.mappings.invalid';
  if (ms.length > MAX_MAPPINGS) r.add(pointer, 'board.fields.mappings.count');
  else
    ms.forEach(({ match, text, colour: c }, i) => {
      const fault = (member: string, invalid: boolean, s = ''): boolean => {
        const p = `${pointer}/${String(i)}/${member}`;
        if (invalid) r.add(p, bad);
        else if (s.includes('\u0000')) r.add(p, 'board.string.nul');
        else return false;
        return true;
      };
      if (fault('match', !matchValid(match), match.text ?? match.pattern)) return;
      const long = text !== undefined && (BLANK.test(text) || runes(text) > MAX_MAPPING_TEXT);
      if (fault('text', long, text)) return;
      fault('colour', c === undefined ? text === undefined : !mappedColourValid(c));
    });
}

function defaults(
  r: FieldRules,
  dp: string,
  d: FieldDefaults,
  takes: readonly string[],
  kind: PanelVisKind,
): void {
  if (d.decimals !== undefined && !decimalsValid(d.decimals)) {
    r.add(`${dp}/decimals`, 'board.fields.decimals.invalid');
  }
  limits(r, dp, takes, d);
  if (d.noValue !== undefined) {
    r.str(`${dp}/noValue`, d.noValue, within('board.fields.noValue.invalid', 0, MAX_NO_VALUE));
  }
  colour(r, `${dp}/colour`, takes, kind, d.colour);
  mappings(r, `${dp}/mappings`, d.mappings);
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
  kind: PanelVisKind,
): void {
  const { unit, decimals, min, max, noValue, displayName, axisPlacement, style, colour: own } = s;
  const all = [unit, decimals, min, max, noValue, displayName, axisPlacement, style, own];
  const n = [...all, s.mappings, s.thresholds].filter((x) => x !== undefined).length;
  if (n === 0 || n > MAX_FIELD_PROPS) r.add(sp, 'board.fields.set.count');
  if (s.unit !== undefined) {
    if (takes.includes('unit')) r.unit(`${sp}/unit`, s.unit, kind === 'table');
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
  colour(r, `${sp}/colour`, takes, kind, own);
  mappings(r, `${sp}/mappings`, s.mappings);
  if (s.thresholds === undefined) return;
  if (takes.includes('thresholds')) r.thresholds(`${sp}/thresholds`, s.thresholds);
  else r.add(`${sp}/thresholds`, 'board.json.unknownKey');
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
  if (f.defaults !== undefined)
    defaults(r, `${pointer}/defaults`, f.defaults, takes.defaults, vis.kind);
  const overrides = f.overrides ?? [];
  if (overrides.length > MAX_FIELD_OVERRIDES) {
    r.add(`${pointer}/overrides`, 'board.fields.overrides.count');
  }
  overrides.forEach((o, i) => {
    const op = `${pointer}/overrides/${String(i)}`;
    matcher(r, `${op}/match`, o.match);
    props(r, `${op}/set`, o.set, takes.set, vis.kind);
  });
}
