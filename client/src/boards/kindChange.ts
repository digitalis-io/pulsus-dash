/**
 * What a panel keeps on a change of kind (#421, #565, #888; T28 §4.7): its options, axes and field configuration as the
 * new kind takes them, and what it refuses of the last, by its members and by their values, held for the way back
 * (`heldFields.ts`). Apart from the rules, so that a page that only reads boards doesn't load it.
 */
import type {
  DataPanelSpec,
  DataVisKind,
  FieldConfig,
  FieldDefaults,
  FieldOverride,
  FieldProps,
  PanelVisKind,
} from '../api/types';
import { dateOf } from '../vis/units';
import { keepAxes } from './axes';
import type { Thresholds } from '../vis/thresholds';
import { colourModes, FIELD_KIND_PROPS, PERCENT_KINDS, tokensOf, type KindProps } from './fields';
import { keepOptions } from './options';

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
  /** The panel's thresholds in percent, on a kind whose values have no limits (T28-003). */
  readonly thresholds?: Thresholds;
  /** The panel's limits that percents held here are of, those or an override's. */
  readonly limits?: { readonly min?: number; readonly max?: number };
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

/** Every member that some kind takes: what a kind may refuse. A newer version's key is no one's to refuse. */
const ALL_PROPS = Object.values(FIELD_KIND_PROPS);
const refusedDefaults = (taken: KindProps): (keyof FieldDefaults)[] =>
  [...new Set(ALL_PROPS.flatMap((p) => p.defaults))].filter((k) => !taken.defaults.includes(k));
const refusedSet = (taken: KindProps): (keyof FieldProps)[] =>
  [...new Set(ALL_PROPS.flatMap((p) => p.set))].filter((k) => !taken.set.includes(k));

/** Whether `kind` can't have `t`: it is in percent, and of the kind's values nobody knows the limits. */
export const refusesPercent = (kind: PanelVisKind, t: Thresholds | undefined): boolean =>
  t?.mode !== undefined && !PERCENT_KINDS.includes(kind);

/**
 * The members of `s` that `kind` takes, but not with this value: a date but on a table, a warm colour on a stat, a colour by
 * value but on a bar gauge,
 * percent on a table.
 */
export const refusedValues = (
  kind: PanelVisKind,
  s: FieldProps,
): ('unit' | 'colour' | 'thresholds')[] => [
  ...(kind !== 'table' && dateOf(s.unit) !== null ? (['unit'] as const) : []),
  ...refusedColour(kind, s),
  ...(refusesPercent(kind, s.thresholds) ? (['thresholds'] as const) : []),
];
const refusedColour = (kind: PanelVisKind, { colour }: Pick<FieldProps, 'colour'>): 'colour'[] =>
  colour === undefined ||
  (colour.token === undefined
    ? // A mode that no version of ours has is no kind's to refuse.
      colour.mode !== 'value' || colourModes(kind).includes('value')
    : tokensOf(kind).includes(colour.token))
    ? []
    : ['colour'];

/**
 * A field configuration for `kind` (#421, #565): `kept`, what the kind takes (`FIELD_KIND_PROPS`), and
 * `held`, the rest: the members it refuses, a value it refuses (`refusedValues`), and an override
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
  const d = cut(defaults, [...refusedDefaults(takes), ...refusedColour(kind, defaults ?? {})]);
  const refused = refusedSet(takes);
  const left: FieldOverride[] = [];
  const held: HeldOverride[] = [];
  overrides.forEach((o) => {
    const set = cut<FieldProps>(o.set, [...refused, ...refusedValues(kind, o.set)]);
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

/**
 * `vis` with `kind`: thresholds (not on a state timeline, nor in percent where the kind has no limits) and legend kept, options reduced to the
 * keys the new kind allows (`keepOptions`), the axes to the ones it keeps (`keepAxes`, board spec
 * v24), and the `options` and `axes` members omitted when none is left.
 */
export function withKind(vis: DataPanelSpec['vis'], kind: DataVisKind): DataPanelSpec['vis'] {
  // A state timeline has no thresholds (its states are its mappings'), nor a histogram (its
  // value axis holds bins); they are dropped on the change to either (T21 §5).
  const { options, axes, fields, ...all } = vis;
  const { thresholds, ...unthresholded } = all;
  const rest =
    kind === 'stateTimeline' ||
    kind === 'histogram' ||
    thresholds === undefined ||
    refusesPercent(kind, thresholds)
      ? unthresholded
      : all;
  const kept = keepOptions(kind, options);
  const keptAxes = keepAxes(kind, axes);
  // Board spec v31 (#421): line and stat keep their field configuration, minus what a stat refuses.
  const keptFields = keepFields(kind, fields);
  return {
    ...rest,
    kind,
    ...(kept === undefined ? {} : { options: kept }),
    ...(keptAxes === undefined ? {} : { axes: keptAxes }),
    ...(keptFields === undefined ? {} : { fields: keptFields }),
  };
}
