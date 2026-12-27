/**
 * A panel's field configuration in the board spec (board spec v31, the field-config version, #421;
 * T28 §6, T28-008): the rules the client's validator shares with the server's
 * (`server/internal/spec/fields.go` `fieldConfig`, same order, pointers and keys), and the
 * configuration a kind keeps on a kind change.
 */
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
import type { PanelUnit } from '../vis/units';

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
/** The kinds that take `vis.fields` in this part (F-1); the others wait for F-1b. */
export const FIELD_KINDS: readonly PanelVisKind[] = ['line', 'stat'];

/** What `checkFields` reports through (the validator's collector and rules, `spec.ts`). */
export interface FieldRules {
  readonly add: (pointer: string, key: string) => void;
  readonly str: (pointer: string, s: string, rule: (s: string) => string | null) => void;
  /** `vis.unit`'s rules (board spec v8) at `pointer`. */
  readonly unit: (pointer: string, u: PanelUnit) => void;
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

function defaults(r: FieldRules, dp: string, d: FieldDefaults, stat: boolean): void {
  if (d.decimals !== undefined && !decimalsValid(d.decimals)) {
    r.add(`${dp}/decimals`, 'board.fields.decimals.invalid');
  }
  if (stat) {
    // A stat's min and max live in options.min and max (T28-003).
    if (d.min !== undefined) r.add(`${dp}/min`, 'board.json.unknownKey');
    if (d.max !== undefined) r.add(`${dp}/max`, 'board.json.unknownKey');
  } else bounds(r, dp, d.min, d.max);
  if (d.noValue !== undefined) {
    r.str(`${dp}/noValue`, d.noValue, within('board.fields.noValue.invalid', 0, MAX_NO_VALUE));
  }
}

function matcher(r: FieldRules, mp: string, m: FieldMatcher): void {
  const bad = 'board.fields.match.invalid';
  if (!MATCHERS.includes(m.by)) {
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
      r.str(p, own, (s) => (TYPES.includes(s) ? null : bad));
      return;
    case 'query':
      r.str(p, own, (s) => (REFS.includes(s) ? null : bad));
  }
}

function props(r: FieldRules, sp: string, s: FieldProps, stat: boolean): void {
  const { unit, decimals, min, max, noValue, displayName, axisPlacement, style } = s;
  const n = [unit, decimals, min, max, noValue, displayName, axisPlacement, style].filter(
    (x) => x !== undefined,
  ).length;
  if (n === 0 || n > MAX_FIELD_PROPS) r.add(sp, 'board.fields.set.count');
  if (s.unit !== undefined) r.unit(`${sp}/unit`, s.unit);
  if (s.decimals !== undefined && !decimalsValid(s.decimals)) {
    r.add(`${sp}/decimals`, 'board.fields.decimals.invalid');
  }
  bounds(r, sp, s.min, s.max);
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
    if (stat) r.add(`${sp}/axisPlacement`, 'board.json.unknownKey');
    else {
      r.str(`${sp}/axisPlacement`, s.axisPlacement, (x) =>
        PLACEMENTS.includes(x) ? null : 'board.fields.axisPlacement.invalid',
      );
    }
  }
  // Last: a line's style (board spec v34, #565), at least one key, each by its option's rule.
  if (style !== undefined) {
    if (stat) r.add(`${sp}/style`, 'board.json.unknownKey');
    else if (Object.keys(style).length === 0) r.add(`${sp}/style`, 'board.fields.style.invalid');
    else r.style(`${sp}/style`, style);
  }
}

/**
 * The rules of a panel's `vis.fields` at `pointer` (`fields.go` `fieldConfig`), after its axes:
 * only a line or stat takes one; the defaults, then the override count, then each override's
 * matcher and properties in member order.
 */
export function checkFields(r: FieldRules, pointer: string, vis: PanelVis): void {
  const f = vis.fields;
  if (f === undefined) return;
  if (!FIELD_KINDS.includes(vis.kind)) {
    r.add(pointer, 'board.json.unknownKey');
    return;
  }
  const stat = vis.kind === 'stat';
  if (f.defaults !== undefined) defaults(r, `${pointer}/defaults`, f.defaults, stat);
  const overrides = f.overrides ?? [];
  if (overrides.length > MAX_FIELD_OVERRIDES) {
    r.add(`${pointer}/overrides`, 'board.fields.overrides.count');
  }
  overrides.forEach((o, i) => {
    const op = `${pointer}/overrides/${String(i)}`;
    matcher(r, `${op}/match`, o.match);
    props(r, `${op}/set`, o.set, stat);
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

/**
 * A field configuration for `kind` (#421, #565): `kept`, what the kind takes, and `held`, the rest.
 * A line takes all; a stat not `axisPlacement`, `style`, `defaults.min` and `max`, nor an override
 * left with nothing to set; any other kind nothing. Undefined and null when there is none.
 */
export function splitFields(
  kind: PanelVisKind,
  fields: FieldConfig | undefined,
): { readonly kept: FieldConfig | undefined; readonly held: HeldFields | null } {
  if (fields === undefined || kind === 'line') return { kept: fields, held: null };
  const { defaults, overrides = [], ...other } = fields;
  if (kind !== 'stat') {
    const held = overrides.map((override) => ({ at: 0, kept: false, override }));
    if (defaults === undefined && held.length === 0) return { kept: undefined, held: null };
    return {
      kept: undefined,
      held: { ...(defaults === undefined ? {} : { defaults }), overrides: held },
    };
  }
  const d = cut(defaults, ['min', 'max']);
  const left: FieldOverride[] = [];
  const held: HeldOverride[] = [];
  overrides.forEach((o) => {
    const set = cut<FieldProps>(o.set, ['axisPlacement', 'style']);
    const kept = set.kept !== undefined;
    if (set.held !== undefined) {
      held.push({ at: left.length, kept, override: { ...o, set: set.held } });
    }
    if (set.kept !== undefined) left.push({ ...o, set: set.kept });
  });
  const kept: FieldConfig = {
    ...other,
    ...(d.kept === undefined ? {} : { defaults: d.kept }),
    ...(left.length === 0 ? {} : { overrides: left }),
  };
  const none = d.held === undefined && held.length === 0;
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
