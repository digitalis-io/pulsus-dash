/**
 * The panel editor's Overrides section model (#565 part A; T28 §4.2, VIZ-140, VIZ-144): the cards
 * the section edits and the `vis.fields` they store. A card is what the user sees of one override:
 * its matcher as it is typed (`match`) beside the last valid one (`valid`), its values (`set`) and
 * the properties shown that have no value yet (`rows`). An override needs a matcher and at least
 * one property (T28-008), so a card without either is a *draft*: shown, kept in its place, never
 * stored. Values are checked by the board validator. Pure: no React.
 */
import type {
  DataPanelSpec,
  FieldConfig,
  FieldMapping,
  FieldMatcher,
  FieldOverride,
  FieldProps,
  PanelVisKind,
  VisOptions,
} from '../api/types';
import { t } from '../i18n/t';
import { fieldsKindOf, normaliseName, resolveFields, type FieldInfo } from '../vis/fields';
import { overStyle } from '../vis/overStyle';
import { plainOptions } from '../vis/style';
import { panelApplies } from '../vis/units';
import { fieldMessage } from './fieldMessages';
import { FIELD_KIND_PROPS } from './fields';
import { refusedValues } from './kindChange';
import { lineSides } from './panelFields';
import { canonicalJson } from './spec';
import { GROUP_KEYS, OWN_GROUPS, visErrors } from './styleEditor';

type Vis = DataPanelSpec['vis'];

export type FieldPropId = keyof FieldProps;

/** The properties in the menu's order. */
export const FIELD_PROPS: readonly FieldPropId[] = [
  'unit',
  'decimals',
  'min',
  'max',
  'noValue',
  'displayName',
  'axisPlacement',
  'colour',
  'thresholds',
  'mappings',
  'style',
];

/** `defaults` in the order shown: what a value looks like, then its limits. */
const DEFAULT_PROPS = ['decimals', 'noValue', 'min', 'max', 'colour', 'mappings'] as const;

/** The properties a panel of `kind` takes in its defaults or in an override, in order. */
export function propsOf(kind: PanelVisKind, at: 'defaults' | 'override'): readonly FieldPropId[] {
  const takes = FIELD_KIND_PROPS[kind];
  if (takes === undefined) return [];
  return at === 'defaults'
    ? DEFAULT_PROPS.filter((id) => takes.defaults.includes(id))
    : FIELD_PROPS.filter((id) => takes.set.includes(id));
}

export interface FieldCard {
  /** Its identity on screen, across moves. */
  readonly id: number;
  /** The matcher as shown; its member is absent until something is chosen. */
  readonly match: FieldMatcher;
  /** The matcher the card stores: the last valid one, or null. */
  readonly valid: FieldMatcher | null;
  readonly set: FieldProps;
  /** Properties shown with no value yet: they store nothing. */
  readonly rows: readonly FieldPropId[];
  /** Members of the stored override that this client does not know: stored again as they were. */
  readonly other?: Readonly<Record<string, unknown>>;
}

let lastId = 0;

/** A card of `match`, stored once it has a property. */
export function newCard(match: FieldMatcher, valid: FieldMatcher | null = null): FieldCard {
  lastId += 1;
  return { id: lastId, match, valid, set: {}, rows: [] };
}

/** Whether `c` is not stored yet: no valid matcher, or no property with a value. */
export const isDraft = (c: FieldCard): boolean =>
  c.valid === null || Object.keys(c.set).length === 0;

/** The overrides the cards store, in order. */
export function overridesOf(cards: readonly FieldCard[]): readonly FieldOverride[] {
  return cards.flatMap((c) =>
    c.valid === null || isDraft(c) ? [] : [{ ...c.other, match: c.valid, set: c.set }],
  );
}

/** `set` without property `id`. */
export const withoutProp = (set: FieldProps, id: FieldPropId): FieldProps =>
  Object.fromEntries(Object.entries(set).filter(([k]) => k !== id));

/** Whether this client knows property `k`; any other key is a newer version's, and is kept. */
const isKnown = (k: string): boolean => (FIELD_PROPS as readonly string[]).includes(k);

/** The keys of a style that this client knows. */
const STYLE_KEYS: ReadonlySet<string> = new Set(OWN_GROUPS.flatMap((g) => GROUP_KEYS[g]));

/** Whether this client knows matchers of kind `by`. */
export const knownMatcher = (by: string): boolean =>
  by === 'name' || by === 'regex' || by === 'type' || by === 'query';

/** The pointers, under an override, of what only a newer version knows in `c`. */
export const newerIn = (c: FieldCard): readonly string[] => [
  ...(knownMatcher(c.match.by) ? [] : ['/match/by']),
  ...newerProps(c.set).map((k) => `/set/${k}`),
  ...Object.keys(c.set.style ?? {})
    .filter((k) => !STYLE_KEYS.has(k))
    .map((k) => `/set/style/${k}`),
  ...Object.keys(c.other ?? {}).map((k) => `/${k}`),
];

/** The properties of `set` that only a newer version knows. */
export const newerProps = (set: FieldProps): readonly string[] =>
  Object.keys(set).filter((k) => !isKnown(k));

/**
 * `c` without the known values a panel of `kind` refuses (a draft moved from a line to a stat). A key
 * of another version stays, so an edit never deletes what this client cannot show.
 */
export function fitCard(c: FieldCard, kind: PanelVisKind): FieldCard {
  const taken = propsOf(kind, 'override');
  const refused: readonly string[] = refusedValues(kind, c.set);
  const kept = Object.entries(c.set).filter(
    ([k]) => !isKnown(k) || (taken.includes(k as FieldPropId) && !refused.includes(k)),
  );
  if (kept.length === Object.keys(c.set).length) return c;
  // Without its value a property is offered again.
  const rows = c.rows.filter((id) => c.set[id] === undefined || kept.some(([k]) => k === id));
  return { ...c, set: Object.fromEntries(kept), rows };
}

/** Whether two lists store the same overrides (whatever the order of their members). */
export function sameOverrides(a: readonly FieldOverride[], b: readonly FieldOverride[]): boolean {
  const key = ({ match, set, ...other }: FieldOverride): string =>
    canonicalJson([match, set, other]);
  return a.length === b.length && a.every((o, i) => key(o) === key(b[i] ?? o));
}

const withId = (id: number | undefined): Partial<FieldCard> => (id === undefined ? {} : { id });

/**
 * The cards of the stored `overrides`: `cards` itself while it stores them; else (a kind change, a
 * discard) one card per override, with every draft of `cards` kept at its place.
 */
export function reconcile(
  cards: readonly FieldCard[],
  overrides: readonly FieldOverride[] | undefined,
): readonly FieldCard[] {
  const stored = overrides ?? [];
  if (sameOverrides(overridesOf(cards), stored)) return cards;
  // An override that is still there keeps its card's identity, and so what is typed on it.
  const before = cards.filter((c) => !isDraft(c));
  const idOf = (match: FieldMatcher): number | undefined => {
    const at = before.findIndex((c) => canonicalJson(c.valid) === canonicalJson(match));
    return at < 0 ? undefined : before.splice(at, 1)[0]?.id;
  };
  const next = stored.map(({ match, set, ...other }): FieldCard => ({
    ...newCard(match, match),
    ...withId(idOf(match)),
    set,
    ...(Object.keys(other).length === 0 ? {} : { other }),
  }));
  cards.forEach((c, i) => {
    if (isDraft(c)) next.splice(i, 0, c);
  });
  return next;
}

/** `cards` with card `i` one place up or down (at either end, as it is). */
export function moveCard(cards: readonly FieldCard[], i: number, by: -1 | 1): readonly FieldCard[] {
  const card = cards[i];
  const to = i + by;
  if (card === undefined || to < 0 || to >= cards.length) return cards;
  const rest = cards.filter((_, k) => k !== i);
  return [...rest.slice(0, to), card, ...rest.slice(to)];
}

/** `o` without its undefined and empty members; undefined when none is left. */
function filled<T extends object>(o: T): T | undefined {
  const kept = Object.entries(o as Record<string, unknown>).filter(
    ([, v]) => v !== undefined && !(typeof v === 'object' && Object.keys(v ?? {}).length === 0),
  );
  return kept.length === 0 ? undefined : (Object.fromEntries(kept) as T);
}

/** `vis` with `patch` in its field configuration; nothing set leaves no `fields` key. */
export function withFieldConfig(vis: Vis, patch: Partial<FieldConfig>): Vis {
  const { fields, ...rest } = vis;
  const next = filled<FieldConfig>({ ...fields, ...patch });
  return next === undefined ? rest : { ...rest, fields: next };
}

/** The value a matcher selects by, as text; empty until one is chosen. */
export const matchText = (m: FieldMatcher): string => m.name ?? m.pattern ?? m.type ?? m.ref ?? '';

/**
 * The matcher of kind `by` in place of `prev`: the card's last valid one (`valid`) when it is of
 * that kind; a name becomes the pattern of exactly that name; otherwise nothing is chosen, so the
 * card keeps applying its last matcher until something is.
 */
export function matcherOf(
  by: FieldMatcher['by'],
  prev: FieldMatcher,
  valid: FieldMatcher | null = null,
): FieldMatcher {
  if (valid?.by === by) return valid;
  return by === 'regex' && prev.name !== undefined && prev.name !== ''
    ? { by, pattern: normaliseName(prev.name).replace(/[\^$\\.*+?()[\]{}|]/g, '\\$&') }
    : { by };
}

const MATCH_KINDS: readonly string[] = ['value', 'range', 'text', 'regex'];
const COLOUR_ROLES: readonly string[] = ['state', 'series'];

/** Whether only a newer version knows what `m` takes or the sort of its colour. */
export const isNewer = ({ match, colour }: FieldMapping): boolean =>
  !MATCH_KINDS.includes(match.kind) ||
  (colour !== undefined && !COLOUR_ROLES.includes(colour.role));

/** The first message of `fields` under `vis`, by the board validator; null when it is valid. */
function firstError(vis: Vis, fields: FieldConfig): string | null {
  const e = visErrors({ ...vis, fields }).find((x) => x.suffix.startsWith('/vis/fields'));
  return e === undefined ? null : fieldMessage(e.messageKey);
}

/** The matcher's field message, or null when it is valid. */
export const matchError = (vis: Vis, match: FieldMatcher): string | null =>
  firstError(vis, { overrides: [{ match, set: { decimals: 0 } }] });

/**
 * The field message of the properties `all` in the defaults or an override, or null. Another
 * version's keys are not this client's to judge.
 */
export function propError(vis: Vis, at: 'defaults' | 'override', all: FieldProps): string | null {
  const set: FieldProps = Object.fromEntries(Object.entries(all).filter(([k]) => isKnown(k)));
  if (set.style !== undefined) {
    const known = Object.entries(set.style).filter(([k]) => STYLE_KEYS.has(k));
    if (known.length > 0) set.style = Object.fromEntries(known);
    else delete set.style;
  }
  if (set.mappings !== undefined) set.mappings = set.mappings.filter((m) => !isNewer(m));
  if (Object.keys(set).length === 0) return null;
  if (set.min !== undefined && set.max !== undefined && set.min >= set.max) {
    return t('editor.fields.minMax');
  }
  return firstError(
    vis,
    at === 'defaults'
      ? { defaults: set }
      : { overrides: [{ match: { by: 'name', name: 'x' }, set }] },
  );
}

/** What a panel sets for its values, that a tile of another unit is without (#565). */
export type PanelSetting = 'thresholds' | 'target' | 'limits';

/**
 * The settings of the panel that do not apply to a card's tiles, as `set` gives them another unit: to a tile
 * of a query that was rated when `rate`.
 */
export function apartFrom(vis: Vis, set: FieldProps, rate: boolean): readonly PanelSetting[] {
  const tiles = vis.kind === 'gauge' || vis.kind === 'bullet' || vis.kind === 'bargauge';
  if (!tiles || set.unit === undefined || panelApplies(vis.unit, set.unit, rate)) return [];
  const o = vis.options;
  // A limit that the card sets itself is not missed.
  const limits = (['min', 'max'] as const).some(
    (k) => o?.[k] !== undefined && set[k] === undefined,
  );
  return [
    // Those in percent are of any limits, and its own go before the panel's.
    ...((vis.thresholds?.steps.length ?? 0) > 0 &&
    vis.thresholds?.mode === undefined &&
    set.thresholds === undefined
      ? (['thresholds'] as const)
      : []),
    ...(vis.kind === 'bullet' && typeof o?.target === 'number' ? (['target'] as const) : []),
    ...(limits ? (['limits'] as const) : []),
  ];
}

/** The fields each card's stored matcher selects (a draft's too), in card order. */
export function matchedFields(
  vis: Vis,
  cards: readonly FieldCard[],
  fields: readonly FieldInfo[],
): readonly (readonly FieldInfo[])[] {
  const out: FieldInfo[][] = cards.map(() => []);
  // A matcher without its member selects nothing.
  const overrides = cards.map((c) => ({ match: c.valid ?? { by: 'name' as const }, set: {} }));
  resolveFields({ ...vis, fields: { overrides } }, fieldsKindOf(vis.kind), fields).forEach(
    (r, i) => {
      const f = fields[i];
      if (f !== undefined) for (const k of r.matchedBy) out[k]?.push(f);
    },
  );
  return out;
}

/**
 * What each card's series are drawn with without that card (T28-001, #565), as options: the panel's,
 * or a plain line's for a series on the right beside left ones, and the styles of the cards before
 * it. One entry for each that differs; the panel's options for a card without a series.
 */
export function inheritedStyles(
  vis: Vis,
  cards: readonly FieldCard[],
  fields: readonly FieldInfo[] | null,
): readonly (readonly VisOptions[])[] {
  const panel = vis.options ?? {};
  if (fields === null || !cards.some((c) => c.set.style !== undefined || c.rows.includes('style')))
    return cards.map(() => [panel]);
  const plain = plainOptions(vis.options);
  const right = lineSides(vis, resolveFields(vis, 'line', fields));
  const matched = matchedFields(vis, cards, fields).map((of) => new Set(of));
  const out = cards.map(() => new Map<string, VisOptions>());
  fields.forEach((f, i) => {
    let now = right[i] === true ? plain : panel;
    let id = right[i] === true ? 'r' : 'l';
    cards.forEach((c, k) => {
      if (matched[k]?.has(f) !== true) return;
      if (out[k]?.has(id) === false) out[k].set(id, now);
      if (c.valid === null || c.set.style === undefined) return;
      now = overStyle(now, c.set.style);
      id += `,${String(k)}`;
    });
  });
  return out.map((of) => (of.size === 0 ? [panel] : [...of.values()]));
}
