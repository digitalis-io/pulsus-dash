/**
 * Thresholds of a file that are an override's own (#422; T28-003, T28 §4.3): which of them are ours, and what of them is
 * lost. In the source a field is coloured by its thresholds only where the last override that says something of its
 * colour says so, or the panel; its steps are the last override's that has some, whatever that says of the colour. Pure.
 */
import type { DataVisKind, FieldOverride, FieldProps } from '../api/types';
import { AXIS_LIMIT } from '../boards/axes';
import { PERCENT_KINDS, FIELD_KIND_PROPS } from '../boards/fields';
import { stepsInForce, type Thresholds } from '../vis/thresholds';
import { panelApplies, unitOf } from '../vis/units';
import { mayMeet, surelyCovers, type Clear } from './colours';
import { list, number, own, text, type Rec } from './json';
import { ANY_STEPS, troubleIn, type Entry, type Judges } from './mappings';
import type { NoteCode } from './report';
import { colourSteps, fieldThresholds, isTrouble, type ColourStep } from './thresholds';
import { importUnit } from './units';

/** The kinds that the source colours by thresholds where the file says nothing. */
const JUDGED: readonly DataVisKind[] = ['stat', 'gauge', 'bargauge'];

/** Whether the thresholds of `defaults` give some value a state. */
function givesStates(defaults: Rec): boolean {
  const got = fieldThresholds(defaults, false);
  return got.thresholds !== undefined || got.codes.some((c) => c !== 'fixedColour');
}

/** Whether an override's properties colour its fields by thresholds that give a state, where the panel's don't. */
export function backOnStates(
  props: readonly unknown[],
  colour: unknown,
  d: Rec,
  kind: DataVisKind,
): boolean {
  const mode = text(d, 'color', 'mode');
  const judged = mode === 'thresholds' || (mode === '' && JUDGED.includes(kind));
  if (judged || text(colour, 'mode') !== 'thresholds') return false;
  const mine = props.find((p) => text(p, 'id') === 'thresholds');
  return givesStates(mine === undefined ? d : { ...d, thresholds: own(mine, 'value') });
}
/** An override of the file: whose fields it is of, and what it sets. */
interface Source {
  readonly match: Clear | 'elsewhere';
  readonly props: readonly unknown[];
}

export interface OwnSteps {
  /** The thresholds that are its own here. */
  readonly thresholds?: Thresholds;
  /** The steps of its fields in the source. */
  readonly steps: readonly ColourStep[];
  readonly codes: readonly NoteCode[];
  /** Of thresholds that aren't ours, or in part: the values that they may call bad. */
  readonly gaps: readonly Entry[];
  /** `gaps` are of every field. */
  readonly ofAll?: true;
  /** Something of them isn't here, which nothing else says. */
  readonly lost: boolean;
}

const has = (props: readonly unknown[], id: string): boolean =>
  props.some((p) => text(p, 'id') === id);
const last = (props: readonly unknown[], id: string): unknown =>
  own(
    props.findLast((p) => text(p, 'id') === id),
    'value',
  );
/** Whether a colour of the source leaves a field to its thresholds. */
const byState = (colour: unknown): boolean => ['', 'thresholds'].includes(text(colour, 'mode'));

/** What the last of `xs` that is of the fields of `m` says, else `base`; null where they may differ. */
function settled<T>(
  xs: readonly { readonly match: Clear; readonly is: T }[],
  m: Clear,
  base: T,
): T | null {
  const said: T[] = [];
  let whole = false;
  for (const x of [...xs].reverse()) {
    if (whole || !mayMeet(x.match, m)) continue;
    said.push(x.is);
    whole = x.match !== null && m !== null && surelyCovers(x.match, m);
  }
  if (!whole) said.push(base);
  const [first] = said;
  return said.every((x) => x === first) ? (first ?? null) : null;
}

const LIMITS = ['unit', 'min', 'max'] as const;

/**
 * The defaults `d` with the unit and the limits that the fields of `m` have by all of `xs`, whichever sets them; `sure`
 * false where some of those fields may have others.
 */
function limitsOf(
  xs: readonly Source[],
  m: Clear,
  d: Rec,
): { readonly all: Rec; readonly sure: boolean } {
  let sure = true;
  const all: Record<string, unknown> = { ...d };
  for (const id of LIMITS) {
    const said = xs.flatMap(({ match, props }) =>
      match !== 'elsewhere' && has(props, id) ? [{ match, is: { v: last(props, id) } }] : [],
    );
    const its = settled<{ readonly v: unknown } | 'panel'>(said, m, 'panel');
    if (its === null) sure = false;
    else if (its !== 'panel') all[id] = its.v;
  }
  return { all, sure };
}

/** The values that the thresholds `t` of a field with the settings `all` may call bad: any, where their scale isn't known. */
function troubles(all: Rec, t: unknown, known: boolean): readonly Entry[] {
  const steps = colourSteps({ ...all, thresholds: t });
  if (steps.length > 0 && (known || text(t, 'mode') !== 'percentage')) return troubleIn(steps);
  // Wherever they are: one that the next step covers is nowhere.
  const some = colourSteps({ thresholds: { steps: list(t, 'steps') } });
  return some.some((s) => isTrouble(s.colour)) ? [ANY_STEPS] : [];
}

/**
 * What the thresholds `t` of a field with the settings `all` call bad and ours, which gave the notes `codes`, may leave
 * out: ours have one direction.
 */
export const leftOut = (
  codes: readonly NoteCode[],
  all: Rec,
  t: unknown,
  known = true,
): readonly Entry[] => (codes.includes('thresholdsMixed') ? troubles(all, t, known) : []);

/** Whether `props` set limits that aren't all kept: no pair, or one that a board can't have. */
function crossed(props: readonly unknown[]): boolean {
  const [min, max] = (['min', 'max'] as const).map((id) => number({ v: last(props, id) }, 'v'));
  if ([min, max].some((v) => v != null && Math.abs(v) > AXIS_LIMIT)) return true;
  return min != null && max != null && min >= max;
}

/**
 * Whether a percent of the fields of `m` is of the same limits here. In the source the panel's are of a field in any
 * unit; here they aren't about a dial or a bar in another one than the panel's, which then needs both of its own. Every
 * override that may be of the fields counts, whichever sets the unit.
 */
function sameLimits(xs: readonly Source[], m: Clear, d: Rec): boolean {
  const panel = importUnit(text(d, 'unit')).unit;
  const apart = (id: unknown): boolean => {
    const mine = typeof id === 'string' ? importUnit(id).unit : undefined;
    return mine !== undefined && !panelApplies(panel, mine);
  };
  const { all, sure } = limitsOf(xs, m, {});
  if (sure)
    return !apart(all['unit']) || (number(all, 'min') !== null && number(all, 'max') !== null);
  return !xs.some(
    (x) => x.match !== 'elsewhere' && mayMeet(x.match, m) && apart(last(x.props, 'unit')),
  );
}

/**
 * `xs` without the units and limits of overrides that nobody can place where they say what the panel does, `d`, and none
 * before them says another: whichever fields they are of, they change nothing.
 */
function withoutIdle(xs: readonly Source[], d: Rec): readonly Source[] {
  return xs.map((x, i) => {
    if (x.match !== null) return x;
    const idle = LIMITS.filter(
      (id) =>
        has(x.props, id) &&
        xs
          .slice(0, i + 1)
          .every(
            (y) => y.match === 'elsewhere' || !has(y.props, id) || last(y.props, id) === own(d, id),
          ),
    );
    return { ...x, props: x.props.filter((p) => !idle.some((id) => id === text(p, 'id'))) };
  });
}

/** The most overrides of which each is compared with every other. A panel has room for 32. */
const MAX_COMPARED = 200;

/** What each override of a panel with the defaults `d` says of the thresholds of its fields; undefined: nothing. */
export function overrideSteps(
  all: readonly Source[],
  d: Rec,
  kind: DataVisKind,
  colouring: { readonly plain?: boolean; readonly thresholds?: Thresholds | undefined },
  /** The panel's limits here: without those of the file that aren't a pair. */
  limits: { readonly min?: number; readonly max?: number },
): readonly (OwnSteps | undefined)[] {
  // Figures in the text's colour show no state, and a kind without thresholds of a field's own none of these.
  if (FIELD_KIND_PROPS[kind]?.set.includes('thresholds') !== true || colouring.plain === true)
    return all.map(() => undefined);
  const xs = all.length > MAX_COMPARED ? all : withoutIdle(all, d);
  if (xs.length > MAX_COMPARED) {
    // Too many to say whose each is: any value may be bad.
    const first = xs.findIndex((x) => x.match !== 'elsewhere' && has(x.props, 'thresholds'));
    return xs.map(({ match, props }, i) =>
      match !== 'elsewhere' && has(props, 'thresholds')
        ? { steps: [], codes: [], gaps: i === first ? [ANY_STEPS] : [], ofAll: true, lost: true }
        : undefined,
    );
  }
  const mode = text(d, 'color', 'mode');
  const judged = mode === 'thresholds' || (mode === '' && JUDGED.includes(kind));
  const colours: { readonly match: Clear; readonly is: boolean }[] = [];
  const steps: { readonly match: Clear; readonly is: unknown }[] = [];
  const panels = own(d, 'thresholds');
  const shares = text(panels, 'mode') === 'percentage';
  /** Whose thresholds are their own here so far. */
  const given: Clear[] = [];
  const painted = xs.map(
    ({ match, props }) =>
      match !== 'elsewhere' && has(props, 'color') && !byState(last(props, 'color')),
  );
  return xs.map(({ match, props }, i): OwnSteps | undefined => {
    if (match === 'elsewhere') return undefined;
    const [colour, mine] = [has(props, 'color'), has(props, 'thresholds')];
    const before = settled(colours, match, judged);
    if (colour) colours.push({ match, is: byState(last(props, 'color')) });
    if (mine) steps.push({ match, is: last(props, 'thresholds') });
    const on = settled(colours, match, judged);
    // It says nothing new of a state: the thresholds of before are in force, or none are.
    const its = mine ? last(props, 'thresholds') : settled(steps, match, panels);
    const same = kind === 'stat' || sameLimits(xs, match, d);
    // But the panel's percents are values of its own limits where they can't stay percents. The limits of an override
    // that nobody can place are nowhere here.
    const moved =
      !mine &&
      shares &&
      on !== false &&
      (its === null || its === panels) &&
      LIMITS.some((id) => has(props, id)) &&
      (colouring.thresholds?.mode !== 'percent' ||
        !same ||
        (match === null && (has(props, 'min') || has(props, 'max'))));
    if (!mine && !moved && (!colour || on === false || before === true)) return undefined;
    const { all: whole, sure: known } = limitsOf(xs, match, d);
    // Percents stay ones where ours are of the same limits.
    const percent =
      PERCENT_KINDS.includes(kind) &&
      !xs.some((x) => x.match !== 'elsewhere' && mayMeet(x.match, match) && crossed(x.props)) &&
      limits.min === (number(d, 'min') ?? undefined) &&
      limits.max === (number(d, 'max') ?? undefined) &&
      same;
    const later = painted.some(
      (p, k) => p && k > i && mayMeet((xs[k]?.match ?? null) as Clear, match),
    );
    const got =
      its === null ? null : fieldThresholds({ ...whole, thresholds: its }, false, percent);
    const sure = on === true && match !== null && !later;
    // As values they are of these limits, whatever another override says of some of the fields.
    const right =
      known || got?.thresholds?.mode === 'percent' || text(its, 'mode') !== 'percentage';
    if (sure && right && got?.thresholds !== undefined) {
      given.push(match);
      return {
        thresholds: got.thresholds,
        steps: colourSteps({ ...whole, thresholds: its }),
        codes: got.codes,
        gaps: leftOut(got.codes, whole, its, known),
        lost: false,
      };
    }
    // What may be in force there: each of the steps that its fields may have.
    const may = [
      ...(moved ? [] : steps.filter((x) => mayMeet(x.match, match)).map((x) => x.is)),
      panels,
    ];
    const gaps =
      on === false ? [] : (its === null ? may : [its]).flatMap((t) => troubles(whole, t, known));
    // Green whatever its value, over nothing that would say otherwise.
    const fine =
      sure &&
      got !== null &&
      got.codes.length === 0 &&
      colouring.thresholds === undefined &&
      !given.some((x) => mayMeet(x, match));
    return { steps: [], codes: [], gaps, lost: (mine || moved) && !fine };
  });
}

/** The most overrides of one field whose every combination is looked at. */
const MAX_TOGETHER = 5;
/** The settings that say what judges a field. */
const JUDGING = ['unit', 'min', 'max', 'thresholds'] as const;

/**
 * What the fields of the override at `i` can have together: its settings with those of any others that may be of them
 * and say what judges them; `all`: those are all that they can have.
 */
function together(
  overrides: readonly FieldOverride[],
  i: number,
): { readonly sets: readonly FieldProps[]; readonly all: boolean } {
  const others = overrides.flatMap((o, k) =>
    k !== i &&
    JUDGING.some((id) => o.set[id] !== undefined) &&
    mayMeet(o.match, overrides[i]?.match ?? null)
      ? [k]
      : [],
  );
  const all = others.length <= MAX_TOGETHER;
  const picks: (readonly number[])[] = all
    ? Array.from({ length: 2 ** others.length }, (_, bits) =>
        others.filter((_k, b) => ((bits >> b) & 1) === 1),
      )
    : [[], others, ...others.map((k) => [k])];
  const sets = picks.map((ks) =>
    overrides.reduce<FieldProps>(
      (set, o, k) => (k === i || ks.includes(k) ? { ...set, ...o.set } : set),
      {},
    ),
  );
  return { sets, all };
}

/** What may judge the fields of the panel's list of mappings, and of each override's in `overrides` (`paintMappings`). */
export function judgesOfLists(
  vis: Parameters<typeof stepsInForce>[0],
  overrides: readonly FieldOverride[],
  panels: readonly ColourStep[],
  /** The panel's steps are percents in the source. */
  shares: boolean,
  stepsOf: (set: FieldProps) => readonly ColourStep[],
): readonly Judges[] {
  const inForce = ({ unit, min, max, thresholds }: FieldProps): Thresholds | null =>
    stepsInForce(vis, {
      unit: unitOf(unit ?? vis.unit ?? { id: 'none' }),
      min: min ?? null,
      max: max ?? null,
      ...(thresholds === undefined ? {} : { thresholds }),
    });
  const distinct = <T>(all: readonly T[]): T[] => [
    ...new Map(all.map((x) => [JSON.stringify(x), x])).values(),
  ];
  /** Whether what `set` sets can make other thresholds of the panel's. */
  const other = (set: FieldProps): boolean =>
    set.thresholds !== undefined ||
    (vis.thresholds !== undefined && [set.unit, set.min, set.max].some((x) => x !== undefined));
  // Of values the last of a field's thresholds is in force, which is one of the single ones. A percent is of what
  // several can say together.
  const percents =
    shares ||
    vis.thresholds?.mode !== undefined ||
    overrides.some((o) => o.set.thresholds?.mode !== undefined);
  const judges = (sets: readonly FieldProps[], all: boolean): Judges => ({
    thresholds: distinct(sets.flatMap((x) => inForce(x) ?? [])),
    steps: distinct(sets.map((x) => (other(x) ? stepsOf(x) : panels))),
    ...(all || !percents ? {} : { others: true as const }),
  });
  const each = overrides.map((_o, i) => together(overrides, i));
  const theirs = each.filter((_x, i) => overrides[i]?.set.mappings === undefined);
  return [
    judges(
      [
        {},
        ...theirs.flatMap(({ sets }) => sets.filter((x) => x.mappings === undefined && other(x))),
      ],
      theirs.every((x) => x.all),
    ),
    ...each.map(({ sets, all }) => judges(sets, all)),
  ];
}
