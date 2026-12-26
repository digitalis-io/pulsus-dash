/**
 * What a change of kind sets aside of a panel's field configuration (#565; T28 §4.7, T27-010): the
 * members the new kind refuses are held beside the unsaved draft, by panel, and come back with a
 * kind that takes them. Only what the kind keeps is saved; the board page drops the rest when the
 * draft is saved or discarded. Pure: no React.
 *
 * A held part belongs to the override of the same matcher. It comes back into it where that has no
 * newer value, or as an override of its own at its old place. Removing the override in the editor
 * removes it too.
 */
import type {
  DataPanelSpec,
  DataVisKind,
  FieldConfig,
  FieldDefaults,
  FieldMatcher,
  FieldOverride,
  FieldProps,
} from '../api/types';
import { splitFields, type HeldFields, type HeldOverride } from './fields';
import { withKind } from './options';
import { canonicalJson } from './spec';

export type { HeldFields, HeldOverride } from './fields';

type Vis = DataPanelSpec['vis'];

const sameMatch = (a: FieldMatcher, b: FieldMatcher): boolean =>
  canonicalJson(a) === canonicalJson(b);

/** `fields` with what `held` holds put back. */
export function joinFields(
  fields: FieldConfig | undefined,
  held: HeldFields | null,
): FieldConfig | undefined {
  if (held === null) return fields;
  const out: FieldConfig = { ...fields };
  const defaults: FieldDefaults = { ...held.defaults, ...fields?.defaults };
  if (Object.keys(defaults).length > 0) out.defaults = defaults;
  const overrides: FieldOverride[] = [...(fields?.overrides ?? [])];
  // Each override takes one held part: two of one matcher take theirs in order.
  const taken = new Set<FieldOverride>();
  for (const { at, override: h } of held.overrides) {
    const i = overrides.findIndex((o) => !taken.has(o) && sameMatch(o.match, h.match));
    const old = overrides[i];
    const next: FieldOverride =
      old === undefined ? h : { ...h, ...old, set: { ...h.set, ...old.set } };
    if (old === undefined) overrides.splice(at, 0, next);
    else overrides[i] = next;
    taken.add(next);
  }
  if (overrides.length > 0) out.overrides = overrides;
  return Object.keys(out).length === 0 ? undefined : out;
}

/** The change of `vis` to `kind`: its configuration with `held` back in, split for the new kind. */
export function changeKind(
  vis: Vis,
  held: HeldFields | null,
  kind: DataVisKind,
): { readonly vis: Vis; readonly held: HeldFields | null } {
  const { fields, ...rest } = vis;
  const all = joinFields(fields, held);
  return {
    vis: withKind(all === undefined ? rest : { ...rest, fields: all }, kind),
    held: splitFields(kind, all).held,
  };
}

/** `held` without the part of the override of `match`, and that part (null: it has none). */
export function takeHeld(
  held: HeldFields | null,
  match: FieldMatcher,
): { readonly held: HeldFields | null; readonly part: HeldOverride | null } {
  const part = held?.overrides.find((h) => sameMatch(h.override.match, match)) ?? null;
  if (held === null || part === null) return { held, part };
  return { held: filled({ ...held, overrides: held.overrides.filter((h) => h !== part) }), part };
}

/** `held` with `part` back at its place. */
export function putHeld(held: HeldFields | null, part: HeldOverride): HeldFields {
  const overrides = [...(held?.overrides ?? []), part].sort((a, b) => a.at - b.at);
  return { ...held, overrides };
}

const filled = (h: HeldFields): HeldFields | null =>
  h.overrides.length === 0 && h.defaults === undefined ? null : h;

/** The properties `held` holds, each once, in the order of the editor's menu (`order`). */
export function heldProps(
  held: HeldFields,
  order: readonly (keyof FieldProps)[],
): readonly (keyof FieldProps)[] {
  const some = new Set([
    ...Object.keys(held.defaults ?? {}),
    ...held.overrides.flatMap((h) => Object.keys(h.override.set)),
  ]);
  return order.filter((id) => some.has(id));
}
