/**
 * A table column's own settings, set from the column itself (#888 A3b; T28 §4.2, VIZ-140): its header's
 * menu in the editor's preview and on a board being edited, and "Name and format…" beside it in the
 * Columns list. They are stored as any override is, matched by the column's id, so there is one
 * mechanism: `vis.fields.overrides`. What is set here is what shows: a value that a later override (a
 * pattern, a type) would replace goes after that one. Pure.
 */
import type { DataPanelSpec, FieldConfig, FieldMatcher, FieldProps } from '../api/types';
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

type Vis = DataPanelSpec['vis'];

/** The settings of one column; null takes one away, absent leaves it. */
export interface ColumnPatch {
  readonly displayName?: string | null;
  readonly unit?: PanelUnit | null;
  readonly decimals?: number | null;
  readonly noValue?: string | null;
}

/** Whether `m` names column `c` and nothing else: its id, or its built-in header. */
function names(m: FieldMatcher | null, c: FieldInfo): boolean {
  if (m?.by !== 'name' || m.name === undefined) return false;
  const name = normaliseName(m.name);
  return name === normaliseName(c.key) || name === normaliseName(c.shownName);
}

/** What the overrides of column `c` alone set, the last of each property. */
export const ownFormat = (fields: FieldConfig | undefined, c: FieldInfo): FieldProps =>
  Object.assign(
    {},
    ...(fields?.overrides ?? []).filter((o) => names(o.match, c)).map((o) => o.set),
  ) as FieldProps;

/** The last card of `c` alone, the one its settings go to. */
export const cardOf = (cards: readonly FieldCard[], c: FieldInfo): FieldCard | undefined =>
  cards.findLast((x) => names(x.valid, c));

/** A new card of column `c`; null when its id can't be a matcher (over 256 characters). */
export function columnCard(vis: Vis, c: FieldInfo): FieldCard | null {
  const match: FieldMatcher = { by: 'name', name: c.key };
  return matchError(vis, match) === null ? newCard(match, match) : null;
}

/** `cards` with `patch` applied to column `c`; null when there is no room for its override. */
export function formatCards(
  vis: Vis,
  cards: readonly FieldCard[],
  c: FieldInfo,
  patch: ColumnPatch,
): readonly FieldCard[] | null {
  let next = cards;
  for (const id of Object.keys(patch) as (keyof ColumnPatch)[]) {
    const value = patch[id];
    if (value === undefined) continue;
    const own = next.filter((x) => names(x.valid, c));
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
      const card = columnCard(vis, c);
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
): { readonly vis: Vis; readonly held: HeldFields | null } | null {
  const cards = reconcile([], vis.fields?.overrides);
  const next = formatCards(vis, cards, c, patch);
  return next === null ? null : storeCards(vis, held, cards, next);
}
