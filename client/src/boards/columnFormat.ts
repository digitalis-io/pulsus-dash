/**
 * A table column's own settings, set from the column itself (#888 A3b; T28 §4.2, VIZ-140): its header's
 * menu in the editor's preview and on a board being edited, and "Name and format…" beside it in the
 * Columns list. They are stored as any override is, matched by the column's id, so there is one
 * mechanism: `vis.fields.overrides`. What is set here is what shows: a value that a later override (a
 * pattern, a type) would replace goes after that one. Pure.
 */
import type {
  DataPanelSpec,
  FieldColour,
  FieldConfig,
  FieldMapping,
  FieldMatcher,
  FieldProps,
} from '../api/types';
import { normaliseName, type FieldInfo } from '../vis/fields';
import type { PanelUnit } from '../vis/units';
import {
  isDraft,
  matchedFields,
  matchError,
  newCard,
  overridesOf,
  reconcile,
  withFieldConfig,
  withoutProp,
  type FieldCard,
} from './fieldsEditor';
import { MAX_FIELD_OVERRIDES } from './fields';
import { moveHeld, type HeldFields } from './heldFields';
import { mapsElsewhere } from './mappingNotes';

type Vis = DataPanelSpec['vis'];

/** The settings of one column; null takes one away, absent leaves it. */
export interface ColumnPatch {
  readonly displayName?: string | null;
  readonly unit?: PanelUnit | null;
  readonly decimals?: number | null;
  readonly noValue?: string | null;
  /** What its values show (T28-005): in place of the table's, whole. */
  readonly mappings?: readonly FieldMapping[] | null;
  /** A series' own colour, set from its swatch in the legend (T28-004); a table's column has none. */
  readonly colour?: FieldColour | null;
}

/** How one field alone is matched: the names that are its own, and the one a new override of it has. */
export interface FieldTarget {
  readonly own: readonly string[];
  readonly name: string;
}

/** A column goes by its id; its built-in header names it as well. */
const columnTarget = (c: FieldInfo): FieldTarget => ({ own: [c.key, c.shownName], name: c.key });

/** Whether `m` names the field of `to` and nothing else: a column's id, or its built-in header. */
function names(m: FieldMatcher | null, to: FieldTarget): boolean {
  if (m?.by !== 'name' || m.name === undefined) return false;
  const name = normaliseName(m.name);
  return to.own.some((x) => normaliseName(x) === name);
}

/** What the overrides of column `c`, or of the field that `to` names, alone set, the last of each property. */
export const ownFormat = (
  fields: FieldConfig | undefined,
  c: FieldInfo,
  to: FieldTarget = columnTarget(c),
): FieldProps =>
  Object.assign(
    {},
    ...(fields?.overrides ?? []).filter((o) => names(o.match, to)).map((o) => o.set),
  ) as FieldProps;

/** Whether the table's mappings, or another override's, apply to column `c` while it has none of its own. */
export const mappedElsewhere = (vis: Vis, c: FieldInfo): boolean =>
  mapsElsewhere(
    vis,
    (vis.fields?.overrides ?? []).filter((o) => !names(o.match, columnTarget(c))),
    [c],
  );

/** The last card of `c` alone, the one its settings go to. */
export const cardOf = (cards: readonly FieldCard[], c: FieldInfo): FieldCard | undefined =>
  cards.findLast((x) => names(x.valid, columnTarget(c)));

/** A new card of column `c`; null when its id can't be a matcher (over 256 characters). */
export const columnCard = (vis: Vis, c: FieldInfo): FieldCard | null =>
  cardFor(vis, columnTarget(c));

function cardFor(vis: Vis, to: FieldTarget): FieldCard | null {
  const match: FieldMatcher = { by: 'name', name: to.name };
  return matchError(vis, match) === null ? newCard(match, match) : null;
}

/** `cards` with `patch` applied to column `c`, or to the field that `to` names; null when there is no room for its override. */
export function formatCards(
  vis: Vis,
  cards: readonly FieldCard[],
  c: FieldInfo,
  patch: ColumnPatch,
  to: FieldTarget = columnTarget(c),
): readonly FieldCard[] | null {
  let next = cards;
  for (const id of Object.keys(patch) as (keyof ColumnPatch)[]) {
    const value = patch[id];
    if (value === undefined) continue;
    const own = next.filter((x) => names(x.valid, to));
    const without = (x: FieldCard): FieldCard =>
      own.includes(x) && x.set[id] !== undefined ? { ...x, set: withoutProp(x.set, id) } : x;
    if (value === null) {
      next = next.map(without);
      continue;
    }
    // After the last other override that sets it on this column.
    const matched = matchedFields(vis, next, [c]);
    const over = next.findLastIndex(
      (x, i) => !own.includes(x) && x.set[id] !== undefined && (matched[i]?.length ?? 0) > 0,
    );
    const at = next.findLastIndex((x, i) => i > over && own.includes(x));
    if (at < 0) {
      const card = cardFor(vis, to);
      if (card === null) return null;
      next = [...next.map(without), { ...card, set: { [id]: value } }];
    } else {
      next = next.map((x, i) => (i === at ? { ...x, set: { ...x.set, [id]: value } } : without(x)));
    }
  }
  // An override of this column that set something and now sets nothing goes.
  const before = new Map(cards.map((x) => [x.id, x]));
  next = next.filter((x) => {
    const was = before.get(x.id);
    return was === undefined || was === x || !isDraft(x) || isDraft(was);
  });
  return next.length > MAX_FIELD_OVERRIDES ? null : next;
}

/** `vis` with the field configuration `fields` in place of its own; undefined: none. */
export function withFields(vis: Vis, fields: FieldConfig | undefined): Vis {
  const rest = { ...vis };
  delete rest.fields;
  return fields === undefined ? rest : { ...rest, fields };
}

const storedIds = (cards: readonly FieldCard[]): number[] =>
  cards.flatMap((c) => (isDraft(c) ? [] : [c.id]));

/** What `next` stores in place of `cards`; what is held of an override goes along with it. */
export function storeCards(
  vis: Vis,
  held: HeldFields | null,
  cards: readonly FieldCard[],
  next: readonly FieldCard[],
): { readonly vis: Vis; readonly held: HeldFields | null } {
  return {
    vis: withFieldConfig(vis, { overrides: [...overridesOf(next)] }),
    held: moveHeld(held, storedIds(cards), storedIds(next)),
  };
}

/** `vis` and `held` with `patch` applied to column `c`; null when there is no room for its override. */
export function formatColumn(
  vis: Vis,
  held: HeldFields | null,
  c: FieldInfo,
  patch: ColumnPatch,
  to: FieldTarget = columnTarget(c),
): { readonly vis: Vis; readonly held: HeldFields | null } | null {
  const cards = reconcile([], vis.fields?.overrides);
  const next = formatCards(vis, cards, c, patch, to);
  return next === null ? null : storeCards(vis, held, cards, next);
}
