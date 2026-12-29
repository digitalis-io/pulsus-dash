/**
 * What a change of kind sets aside of a panel's field configuration (#565; T28 §4.7, T27-010): the
 * members the new kind refuses are held beside the unsaved draft, by panel, and come back with a
 * kind that takes them. Only what the kind keeps is saved; the board page drops the rest when the
 * draft is saved or discarded. Pure: no React.
 *
 * A held part goes by its place, never by its matcher: two overrides may have the same one, and an
 * override's matcher may change meanwhile. The part of an override that stayed comes back into it where
 * that has no newer value; one that was held whole comes back as an override of its own, between the
 * same neighbours. So the order, and with it which override wins, is as before. The editor's changes
 * of the list move the places along (`moveHeld`); removing the override removes its part.
 */
import type {
  DataPanelSpec,
  DataVisKind,
  FieldConfig,
  FieldDefaults,
  FieldOverride,
  FieldProps,
} from '../api/types';
import {
  refusesPercent,
  splitFields,
  withKind,
  type HeldFields,
  type HeldOverride,
} from './kindChange';

export type { HeldFields, HeldOverride } from './kindChange';

type Vis = DataPanelSpec['vis'];

/** `fields` with what `held` holds put back. */
export function joinFields(
  fields: FieldConfig | undefined,
  held: HeldFields | null,
): FieldConfig | undefined {
  if (held === null) return fields;
  const out: FieldConfig = { ...fields };
  const defaults: FieldDefaults = { ...held.defaults, ...fields?.defaults };
  if (Object.keys(defaults).length > 0) out.defaults = defaults;
  const stayed = fields?.overrides ?? [];
  const overrides: FieldOverride[] = [];
  for (let at = 0; at <= stayed.length; at++) {
    const last = at === stayed.length;
    const old = stayed[at];
    // The last place takes any part past the end too, so none is lost.
    const here = held.overrides.filter((h) => h.at === at || (last && h.at > at));
    const part = old === undefined ? undefined : here.find((h) => h.kept)?.override;
    for (const h of here) if (h.override !== part) overrides.push(h.override);
    if (old !== undefined) {
      overrides.push(
        part === undefined ? old : { ...part, ...old, set: { ...part.set, ...old.set } },
      );
    }
  }
  if (overrides.length > 0) out.overrides = overrides;
  return Object.keys(out).length === 0 ? undefined : out;
}

/**
 * The change of `vis` to `kind`: its configuration with `held` back in, split for the new kind. Thresholds in percent
 * wait beside it as well, until a kind takes them or the panel has others.
 */
export function changeKind(
  vis: Vis,
  held: HeldFields | null,
  kind: DataVisKind,
): { readonly vis: Vis; readonly held: HeldFields | null } {
  const { fields, ...other } = vis;
  const thresholds = vis.thresholds ?? held?.thresholds;
  // The limits come back with the percents that are of them, the panel's or a field's, where the panel has none since.
  const ofPanel = vis.thresholds === undefined && held?.thresholds !== undefined;
  const back = ofPanel || held?.overrides.some(inPercent) === true ? held.limits : undefined;
  const { min, max } = { ...back, ...vis.options };
  const limits = {
    ...(min === undefined ? {} : { min }),
    ...(max === undefined ? {} : { max }),
  };
  const rest = {
    ...other,
    ...(thresholds === undefined ? {} : { thresholds }),
    ...(back === undefined ? {} : { options: { ...vis.options, ...limits } }),
  };
  const all = joinFields(fields, held);
  const split = splitFields(kind, all).held;
  const waits = refusesPercent(kind, thresholds) ? thresholds : undefined;
  const some = waits !== undefined || split?.overrides.some(inPercent) === true;
  return {
    vis: withKind(all === undefined ? rest : { ...rest, fields: all }, kind),
    held: some
      ? {
          overrides: [],
          ...split,
          ...(waits === undefined ? {} : { thresholds: waits }),
          ...(Object.keys(limits).length === 0 ? {} : { limits }),
        }
      : split,
  };
}

/** Whether a part has thresholds in percent, which are of the panel's limits too. */
const inPercent = ({ override }: HeldOverride): boolean =>
  override.set.thresholds?.mode !== undefined;

/** `held` without the part of the override at `at` (null: it stores nothing) on `card`, and that part. */
export function takeHeld(
  held: HeldFields | null,
  at: number | null,
  card: number,
): { readonly held: HeldFields | null; readonly part: HeldOverride | null } {
  const part =
    held?.overrides.find((h) => (h.kept ? h.at === at : h.card !== undefined && h.card === card)) ??
    null;
  if (held === null || part === null) return { held, part };
  return { held: filled({ ...held, overrides: held.overrides.filter((h) => h !== part) }), part };
}

/** `held` with `part` back, at the place `at` of its override. */
export function putHeld(held: HeldFields | null, part: HeldOverride, at: number): HeldFields {
  return { ...held, overrides: [...(held?.overrides ?? []), { ...part, at }] };
}

/**
 * `held` after an edit of the overrides that stayed: `before` and `after` are the cards that store
 * one, by id. A part follows its card; one held whole follows the card before it. A card that stores
 * nothing for a moment gets its part back when it does again. `held` itself when no place changes.
 */
export function moveHeld(
  held: HeldFields | null,
  before: readonly number[],
  after: readonly number[],
): HeldFields | null {
  if (held === null) return null;
  const indexOf = (id: number | undefined): number => (id === undefined ? -1 : after.indexOf(id));
  const placeOf = (at: number): number => {
    for (let k = Math.min(at, before.length) - 1; k >= 0; k--) {
      const i = indexOf(before[k]);
      if (i >= 0) return i + 1;
    }
    return 0;
  };
  const overrides = held.overrides.map((h): HeldOverride => {
    const card = h.kept ? before[h.at] : h.card;
    const i = indexOf(card);
    const next: HeldOverride =
      i >= 0
        ? { at: i, kept: true, override: h.override }
        : {
            at: placeOf(h.at),
            kept: false,
            override: h.override,
            ...(card === undefined ? {} : { card }),
          };
    return next.at === h.at && next.kept === h.kept ? h : next;
  });
  return overrides.some((h, i) => h !== held.overrides[i]) ? { ...held, overrides } : held;
}

const filled = (h: HeldFields): HeldFields | null =>
  h.overrides.length === 0 && h.defaults === undefined && h.thresholds === undefined ? null : h;

/** The properties `held` holds, each once, in the order of the editor's menu (`order`). */
export function heldProps(
  held: HeldFields,
  order: readonly (keyof FieldProps)[],
): readonly (keyof FieldProps)[] {
  const some = new Set([
    ...Object.keys(held.defaults ?? {}),
    ...(held.thresholds === undefined ? [] : ['thresholds']),
    ...held.overrides.flatMap((h) => Object.keys(h.override.set)),
  ]);
  return order.filter((id) => some.has(id));
}
