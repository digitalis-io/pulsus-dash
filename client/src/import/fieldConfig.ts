/**
 * A source's field configuration (#888; T28-009, T28 §4.3, VIZ-142): units, limits, no-value text and overrides,
 * with a note for each member that is dropped, approximated or clamped. Pure.
 */
import type {
  DataVisKind,
  FieldConfig,
  FieldDefaults,
  FieldMapping,
  FieldMatcher,
  FieldOverride,
  FieldProps,
  PanelAxes,
  PanelAxis,
  PanelVis,
} from '../api/types';
import { AXIS_LABEL_MAX, AXIS_LIMIT } from '../boards/axes';
import {
  colourModes,
  FIELD_KIND_PROPS,
  MAX_FIELD_NAME,
  MAX_FIELD_OVERRIDES,
  MAX_NO_VALUE,
} from '../boards/fields';
import { at as path, flag, line, list, number, own, rec, text, type Rec } from './json';
import { changesValues, isStyle, ownStyle, settle, type Styled } from './lineStyle';
import {
  cutOverrides,
  apartColours,
  fixedColourOf,
  isScheme,
  joinColours,
  mayMeet,
  surelyCovers,
  nearColour,
  ownColour,
  sharedColours,
  uncoloured,
  type Clear,
  type Read,
} from './colours';
import {
  entryName,
  gapsOf,
  lostArgs,
  mappingsIn,
  mappingsOf,
  mapsColour,
  NO_MAPPINGS,
  numberMappings,
  paintMappings,
  real,
  textMappings,
  troubleIn,
  type Ends,
  type Entry,
  type Judges,
  type MappingList,
  type ReadOptions,
} from './mappings';
import { portable } from './regex';
import { note, type Note, type NoteCode } from './report';
import { backOnStates, judgesOfLists, overrideSteps } from './ownSteps';
import { colourState, colourSteps, type ColourStep } from './thresholds';
import type { Thresholds } from '../vis/thresholds';
import { importUnit } from './units';

/** Where a source's query went: a ref here, or a name or pattern in a packed one; null when it is not in this panel. */
export type RefPlace = (sourceRef: string) => FieldMatcher | null;

export interface FieldResult {
  readonly vis: Pick<PanelVis, 'unit' | 'axes' | 'fields' | 'legendFormat'>;
  readonly notes: readonly Note[];
  /** The panel's steps are written as mappings, so it has no thresholds. */
  readonly ranged: boolean;
}

export const cps = (s: string, max: number): string => Array.from(s).slice(0, max).join('');
const within = (v: number): boolean => Math.abs(v) <= AXIS_LIMIT;

/** A display name's field variables as a legend template; null when it uses another one. */
export function displayTemplate(s: string): string | null {
  const out = s.replace(
    /\$\{__field\.labels(?:\.([A-Za-z_][A-Za-z0-9_]*)|\["([A-Za-z_][A-Za-z0-9_]*)"\])\}/g,
    (_w, a?: string, b?: string) => `{{${a ?? b ?? ''}}}`,
  );
  return out.includes('${__') || out === '' ? null : cps(out, MAX_FIELD_NAME);
}

/** min and max as a pair that the board takes. */
export function limits(o: Rec): { min?: number; max?: number } {
  const min = number(o, 'min');
  const max = number(o, 'max');
  const lo = min !== null && within(min) ? { min } : {};
  if (max === null || !within(max) || (min !== null && min >= max)) return lo;
  return { ...lo, max };
}

export const decimalsOf = (o: Rec): number | null => {
  const d = number(o, 'decimals');
  return d === null ? null : Math.min(Math.max(Math.round(d), 0), 10);
};

const NUMBERS: FieldMatcher = { by: 'type', type: 'number' };
const CUSTOM = 'custom.';
/** The members of `custom` that put something else on the chart, not only another look. */
const VALUE_STYLES = new Set(['custom.stacking', 'custom.transform', 'custom.hideFrom']);

/**
 * One override's properties as ours, for a panel of `kind` with the `custom` members `panel`, and what of them has
 * no place there.
 */
function propsOf(
  xs: readonly unknown[],
  kind: DataVisKind,
  panel: Rec,
  notes: Note[],
  at: string,
  how: ReadOptions,
) {
  const takes = FIELD_KIND_PROPS[kind]?.set ?? [];
  const set: FieldProps = {};
  const lost = { look: [] as string[], values: [] as string[] };
  const mine: Record<string, unknown> = {};
  let colour: unknown;
  let source: string | undefined;
  let maps: MappingList | null = null;
  /** What its mappings, and it itself, say of no data; null where they don't. */
  let nulls: string | null = null;
  let noValue: string | null = null;
  /** Its own thresholds, as the file has them. */
  let steps: unknown;
  for (const p of xs) {
    const id = text(p, 'id');
    const v = own(p, 'value');
    if (takes.includes('style') && id.startsWith(CUSTOM) && isStyle(id.slice(CUSTOM.length))) {
      mine[id.slice(CUSTOM.length)] = v;
      continue;
    }
    const holder = { v };
    // Bars on one axis and slices of one whole have the panel's unit and limits.
    if ((id === 'unit' || id === 'min' || id === 'max') && !takes.includes(id)) {
      (id === 'unit' ? lost.values : lost.look).push(id);
      continue;
    }
    switch (id) {
      case 'unit': {
        const u = importUnit(typeof v === 'string' ? v : '');
        if (u.unit !== undefined) set.unit = u.unit;
        if (u.note !== undefined) notes.push(note(u.note.code, at, u.note.args));
        break;
      }
      case 'decimals': {
        const d = decimalsOf({ decimals: v });
        if (d !== null) set.decimals = d;
        break;
      }
      case 'min':
      case 'max': {
        const n = number(holder, 'v');
        if (n !== null && within(n)) set[id] = n;
        break;
      }
      case 'noValue':
        if (typeof v === 'string') noValue = v;
        break;
      case 'displayName': {
        const t = displayTemplate(typeof v === 'string' ? v : '');
        if (t === null) lost.look.push(id);
        else set.displayName = t;
        break;
      }
      case 'custom.axisPlacement':
        if (!takes.includes('axisPlacement')) {
          // A stat has no axis in the source either.
          if (kind !== 'stat') lost.look.push(id);
        } else if (v === 'left' || v === 'right' || v === 'hidden') set.axisPlacement = v;
        break;
      case 'custom.hideFrom':
        // Hidden in the legend or tooltip only: a look. Hidden in the chart: here it is drawn.
        (flag(v, 'viz') || flag(v, 'graph') ? lost.values : lost.look).push(id);
        break;
      case 'color': {
        colour = v;
        if (isScheme(v) && colourModes(kind).includes('value')) {
          set.colour = { mode: 'value' };
          source = text(v, 'mode');
          break;
        }
        const named = fixedColourOf(v);
        const got = named === null || !takes.includes('colour') ? null : ownColour(named, kind);
        if (named === null || got === null) break;
        set.colour = got;
        source = named;
        break;
      }
      case 'mappings': {
        const all = Array.isArray(v) ? (v as unknown[]) : [];
        nulls = mappingsOf(all).noValue;
        maps = numberMappings(all, how);
        break;
      }
      case 'thresholds':
        if (takes.includes('thresholds')) steps = v;
        else lost.values.push(id);
        break;
      default:
        (VALUE_STYLES.has(id) ? lost.values : lost.look).push(id);
    }
  }
  if (set.min !== undefined && set.max !== undefined && set.min >= set.max) delete set.max;
  // A mapping goes before the text for no value.
  const none = nulls ?? noValue;
  if (none !== null) set.noValue = cps(none, MAX_NO_VALUE);
  if (maps !== null) {
    if (maps.lost.length > 0) lost.values.push('mappings');
    lost.look.push(...maps.look);
  }
  const got = ownStyle(mine, panel);
  lost.look.push(...got.look.map((k) => `${CUSTOM}${k}`));
  lost.values.push(...got.values.map((k) => `${CUSTOM}${k}`));
  if (Object.keys(got.style).length > 0) set.style = got.style;
  return { set, lost, mine, colour, source, maps, nulls, steps };
}

const heldIn = (held: Held, { mappings }: FieldProps): readonly Entry[] | undefined =>
  mappings === undefined ? undefined : held.get(mappings);
/** `r` without its mappings. */
function unmapped<T extends { readonly set: FieldProps }>(r: T): T {
  if (r.set.mappings === undefined) return r;
  const set = { ...r.set };
  delete set.mappings;
  return { ...r, set };
}

function matcherOf(m: unknown, refOf: RefPlace): FieldMatcher | 'elsewhere' | null {
  const o = path(m, 'options');
  switch (text(m, 'id')) {
    case 'byName': {
      const name = cps(typeof o === 'string' ? o : '', MAX_FIELD_NAME);
      return name === '' ? null : { by: 'name', name };
    }
    case 'byRegexp': {
      const pattern = portable(typeof o === 'string' ? o : '');
      return pattern === null ? null : { by: 'regex', pattern };
    }
    case 'byType':
      return o === 'number' || o === 'string' || o === 'time' || o === 'boolean'
        ? { by: 'type', type: o }
        : null;
    case 'byFrameRefID':
      return typeof o === 'string' ? (refOf(o) ?? 'elsewhere') : null;
    default:
      return null;
  }
}

const count = (xs: readonly string[]): string =>
  [...new Set(xs)]
    .map((x) => {
      const n = xs.filter((y) => y === x).length;
      return n === 1 ? x : `${x} (${String(n)})`;
    })
    .join(', ');

/** What an import knows of a panel's colours before it reads its overrides. */
export interface Colouring {
  /** Its thresholds colour the tiles here, or its figures have the text's colour: no colour of its own would show. */
  readonly none: boolean;
  /** The colour of its only step, where that is no state: it stands for one of the panel's own. */
  readonly step?: string | null;
  /** Its series have the names here that they have in the source, so names can be joined into a pattern. */
  readonly named: boolean;
  /** Its figures have the text's colour in the source, whatever a mapping says. */
  readonly plain?: boolean;
  /** The panel's thresholds here, as they are stored. */
  readonly thresholds?: Thresholds | undefined;
  /** The steps that colour it in the source. */
  readonly steps?: readonly ColourStep[];
  /** Ours can't say the steps, so they are written as ranges after the mappings, if they can be. */
  readonly ranges?: boolean;
  /** What an open end of a range is in the file. */
  readonly ends?: Ends;
}

/** The mappings of overrides until they have their colours: an empty list stands in `set`, and here is what it holds. */
type Held = Map<readonly FieldMapping[], readonly Entry[]>;

/** Whether an override or a mapping of `source` can give a value a colour or a state of its own. */
export const coloursSome = (source: unknown): boolean =>
  mapsColour(list(source, 'defaults', 'mappings')) ||
  list(source, 'overrides').some((o) => {
    const props = list(o, 'properties');
    return (
      props.some((p) => ['color', 'thresholds'].includes(text(p, 'id'))) ||
      mapsColour(mappingsIn(props) ?? [])
    );
  });

/** What such an override loses here, in the report. */
const STATES = 'color thresholds';

/**
 * The overrides of a kind with fields but a table, all of them: the caller cuts them to what a panel holds.
 * `d`: its defaults; `all`: the override that gives every series the panel's one colour, or null.
 *
 * A field that the source can show in a state's colour never gets one of its own here, the panel's neither, since no
 * override can take it back: under thresholds, a scale by value, a red that has no place here, or a mapping with a
 * colour, whatever may be such a field counts. Another colour without a place here, or a scheme, only takes away what it surely
 * covers.
 */
function importOverrides(
  xs: readonly unknown[],
  kind: DataVisKind,
  d: Rec,
  refOf: RefPlace,
  at: string,
  all: Read | null,
  colouring: Colouring,
  common: MappingList,
  /** The panel's text for no data, where a mapping says it. */
  nullText: string,
) {
  const panel = rec(d, 'custom');
  const notes: Note[] = [];
  const reads: Read[] = all === null ? [] : [all];
  const look: string[] = [];
  const values: string[] = [];
  const styles: Styled[] = [];
  /** The values that thresholds call bad which aren't ours, and the place of their override. */
  const unsaid: { readonly match: Clear; readonly at: number; readonly gaps: readonly Entry[] }[] =
    [];
  /** The steps in the source of each override that has them here. */
  const sources = new Map<Thresholds, readonly ColourStep[]>();
  const stepped = overrideSteps(
    xs.map((o) => ({
      match: matcherOf(own(o, 'matcher'), refOf),
      props: list(o, 'properties'),
    })),
    d,
    kind,
    colouring,
    limits(d),
  );
  /** The states that overrides bring back, until a later one takes them away. */
  let states: Clear[] = [];
  /** Whose values have a colour by a mapping that is lost, which goes before every other in the source. */
  let mapped: Clear[] = common.lostColour ? [NUMBERS] : [];
  /** The panel's own mappings, until an override that nobody can place may replace them. */
  let entries = common.entries;
  /** Takes away the mappings so far, which may be of fields that have others in the source. */
  const held: Held = new Map();
  const isMapped = (): boolean =>
    entries.length > 0 || reads.some((r) => (heldIn(held, r.set)?.length ?? 0) > 0);
  /** `by`: what may be in their place. */
  const unmap = (by: readonly Entry[]): void => {
    if (isMapped()) values.push('mappings');
    const gone = [...entries, ...by];
    if (entries.some((e) => e.colour !== '')) mapped.push(NUMBERS);
    reads.forEach((r, i) => {
      const its = heldIn(held, r.set) ?? [];
      gone.push(...its);
      if (its.some((e) => e.colour !== '')) mapped.push(r.match);
      reads[i] = unmapped(r);
    });
    entries = gapsOf(gone);
  };
  /** The overrides whose text for no data is a mapping's: a later list takes it away. */
  const nulled: Clear[] = [];
  /** Those with a text of their own. */
  const texted: FieldMatcher[] = [];
  const differs = (said: string): void => {
    notes.push(note('mappedNull', at, { text: said }));
  };
  /** The text for no data of an override's fields, where mappings say one, which goes before `noValue` in the source. */
  const settleNull = (match: Clear, set: FieldProps, own1: boolean, its: string | null): void => {
    const fallback = text(d, 'noValue');
    const meets = (xs: readonly Clear[]): boolean => xs.some((x) => mayMeet(match, x));
    if (!own1) {
      // The panel's mapping, or an earlier override's, is still in force over this text.
      if (set.noValue === undefined) return;
      if (meets(nulled)) differs(set.noValue);
      else if (nullText !== '') {
        if (mappedAny) differs(set.noValue);
        else delete set.noValue;
      }
    } else if (set.noValue === undefined) {
      if (meets(nulled)) differs(nullText || 'its own');
      else if (nullText !== '') {
        const before = texted.filter((x) => mayMeet(match, x));
        if (before.length > 0) {
          // An earlier override's own text is in force again, if it is surely of them.
          if (match === null || !before.every((x) => surelyCovers(x, match))) differs(nullText);
        } else if (fallback === '') differs(nullText);
        else set.noValue = cps(fallback, MAX_NO_VALUE);
      }
    }
    if (its !== null) nulled.push(match);
    else if (set.noValue !== undefined && match !== null) texted.push(match);
  };
  const mappedAny = xs.some((o) => mappingsIn(list(o, 'properties')) !== null);
  /** Takes away the colours so far of what `takes` says. */
  const clear = (takes: (of: FieldMatcher) => boolean): void => {
    reads.forEach((r, i) => {
      if (r.set.colour === undefined || !takes(r.match)) return;
      reads[i] = uncoloured(r);
      if (r !== all) look.push('color');
    });
  };
  for (const [k, o] of xs.entries()) {
    const props = list(o, 'properties');
    if (props.length === 0) continue;
    const here: Note[] = [];
    const { set, lost, mine, colour, source, maps, nulls, steps } = propsOf(
      props,
      kind,
      panel,
      here,
      at,
      {
        coloured: colouring.plain !== true,
        ends: colouring.ends ?? 'unsure',
      },
    );
    const match = matcherOf(own(o, 'matcher'), refOf);
    if (match === 'elsewhere') continue;
    // By value of nobody knows which bars: as on a kind without it.
    if (match === null && set.colour?.mode === 'value') delete set.colour;
    // A colour that means trouble; `unknown`: of the fields with some values, as thresholds are.
    const named = fixedColourOf(colour);
    const bad = named !== null && nearColour(named) !== 'none' && colourState(named).state !== 'ok';
    const unknown = bad && text(o, 'matcher', 'id') === 'byValue';
    const its = stepped[k];
    if (its?.thresholds !== undefined) {
      set.thresholds = its.thresholds;
      sources.set(its.thresholds, its.steps);
      for (const code of its.codes) here.push(note(code, at));
    }
    if (its !== undefined && its.gaps.length > 0)
      unsaid.push(
        match === null || its.ofAll === true
          ? { match: null, at: -1, gaps: its.gaps }
          : { match, at: reads.length, gaps: its.gaps },
      );
    // Without a word of them here, the figures have no states there either, or the kind has none.
    if (its?.lost ?? steps !== undefined) values.push('thresholds');
    /** It brings its fields' states back, and has them. */
    const said = set.thresholds !== undefined && text(colour, 'mode') === 'thresholds';
    if (colour !== undefined) {
      const same = JSON.stringify(match);
      if (match !== null) states = states.filter((x) => JSON.stringify(x) !== same);
      if (set.colour === undefined && !said) {
        const judged = backOnStates(props, colour, d, kind);
        if (judged || bad || isScheme(colour)) clear((of) => mayMeet(match, of));
        else if (match !== null) clear((of) => surelyCovers(match, of));
        if (judged) states.push(match);
        else if (!unknown) look.push('color');
      } else if (unknown) clear(() => true);
      if (unknown) values.push('color');
    }
    // Steps of its own go before the panel's one step, which is read as a colour: `lost` says them.
    if (
      reads[0] !== undefined &&
      all !== null &&
      typeof colouring.step === 'string' &&
      ['', 'thresholds'].includes(text(colour, 'mode')) &&
      steps !== undefined &&
      set.thresholds === undefined
    )
      reads[0] = uncoloured(reads[0]);
    if (maps !== null) {
      const same = JSON.stringify(match);
      if (match !== null) mapped = mapped.filter((x) => JSON.stringify(x) !== same);
      else unmap(maps.entries);
      if (maps.lostColour || (match === null && maps.entries.some((e) => e.colour !== '')))
        mapped.push(match);
    }
    look.push(...lost.look);
    values.push(...lost.values);
    notes.push(...here);
    settleNull(match, set, maps !== null, nulls);
    if (maps !== null) {
      if (maps.unsure.length > 0)
        notes.push(note('mappedReleases', at, { what: maps.unsure.join(', ') }));
    }
    // An empty list says something only where it takes others away.
    if (maps !== null && (maps.entries.length > 0 || isMapped())) {
      set.mappings = [];
      held.set(set.mappings, maps.entries);
    }
    // Its place, for what stands for thresholds that are lost.
    if (Object.keys(set).length === 0 && unsaid.at(-1)?.at === reads.length && match !== null) {
      reads.push({ match, set, source });
      continue;
    }
    if (Object.keys(set).length === 0) continue;
    const { style, colour: mineToo, ...rest } = set;
    // Which series it is of isn't known: a look is lost, no more.
    if (
      match === null &&
      Object.keys(rest).length === 0 &&
      (style === undefined || !changesValues(style))
    ) {
      look.push(...Object.keys(mine).map((k) => `${CUSTOM}${k}`));
      if (mineToo !== undefined && !unknown) look.push('color');
      continue;
    }
    if (match === null) {
      const m = path(o, 'matcher', 'options');
      notes.push(
        note('overrideMatcher', at, {
          matcher: `${text(o, 'matcher', 'id')} ${typeof m === 'string' ? m : ''}`.trim(),
        }),
      );
      continue;
    }
    reads.push({ match, set, source });
    if (style !== undefined && styles.length < MAX_FIELD_OVERRIDES)
      styles.push({ match, mine, style });
  }
  values.push(...states.map(() => STATES));
  const done = settle(styles, panel);
  reads.push(...done.after.map(({ match, style }): Read => ({ match, set: { style } })));
  if (done.unsure.stack) notes.push(note('stackUnsure', at));
  if (done.unsure.gradient) notes.push(note('gradientUnsure', at));
  if (colouring.none) clear(() => true);
  clear((of) => mapped.some((m) => mayMeet(m, of)));
  // What thresholds that are lost call bad is Unknown wherever those in force would call it healthy.
  for (const { match, at: place, gaps } of unsaid) {
    const mine = place < 0 ? undefined : reads[place];
    const others1 = reads.flatMap((r, i) =>
      i !== place && r.set.mappings !== undefined && mayMeet(match, r.match) ? [i] : [],
    );
    const add = (r: Read): void => {
      if (r.set.mappings !== undefined)
        held.set(r.set.mappings, [...(held.get(r.set.mappings) ?? []), ...gaps]);
    };
    if (mine === undefined) entries = [...entries, ...gaps];
    else if (mine.set.mappings !== undefined) add(mine);
    else if (others1.some((i) => i < place)) entries = [...entries, ...gaps];
    else {
      // The panel's list, and these.
      const mappings: FieldMapping[] = [];
      held.set(mappings, [...entries, ...gaps]);
      reads[place] = { ...mine, set: { ...mine.set, mappings } };
    }
    for (const i of others1) if (reads[i] !== undefined) add(reads[i]);
  }
  return {
    reads: reads.filter((r) => Object.keys(r.set).length > 0),
    entries,
    held,
    sources,
    /** Whether the panel's one colour stays. */
    all: all !== null && reads[0]?.set.colour !== undefined,
    look,
    values,
    notes,
  };
}

/** The left or right axis of a line's `custom` members; null when nothing is set. */
function axisOf(custom: Rec, notes: Note[], at: string): PanelAxis | null {
  const axis: PanelAxis = {};
  const scale = rec(custom, 'scaleDistribution');
  const base = number(scale, 'log') ?? 10;
  if (text(scale, 'type') === 'log') {
    if (base === 2 || base === 10) axis.scale = { kind: 'log', base };
    else notes.push(note('axisOption', at, { what: `log ${String(base)}` }));
  } else if (text(scale, 'type') === 'symlog') {
    const t = number(scale, 'linearThreshold');
    axis.scale = {
      kind: 'symlog',
      base: 10,
      ...(t !== null && t > 0 && within(t) ? { linearThreshold: t } : {}),
    };
  }
  const log = axis.scale?.kind === 'log';
  const soft = (k: string): number | null => {
    const v = number(custom, k);
    return v !== null && within(v) && (!log || v > 0) ? v : null;
  };
  const lo = soft('axisSoftMin');
  const hi = soft('axisSoftMax');
  if (lo !== null) axis.softMin = lo;
  if (hi !== null && (lo === null || lo < hi)) axis.softMax = hi;
  for (const [k, set] of [
    ['axisSoftMin', axis.softMin],
    ['axisSoftMax', axis.softMax],
  ] as const) {
    if (number(custom, k) !== null && set === undefined)
      notes.push(note('axisOption', at, { what: `${k} ${String(number(custom, k))}` }));
  }
  const label = line(text(custom, 'axisLabel'), AXIS_LABEL_MAX);
  if (label !== '') axis.label = label;
  // Of an old graph, whose axes have decimals of their own.
  const decimals = decimalsOf({ decimals: own(custom, 'axisDecimals') });
  if (decimals !== null) axis.decimals = decimals;
  if (flag(custom, 'axisCenteredZero'))
    notes.push(note('axisOption', at, { what: 'axisCenteredZero' }));
  return Object.keys(axis).length === 0 ? null : axis;
}

/**
 * A panel's field configuration as one of `kind`: what the kind takes of it (`FIELD_KIND_PROPS`), and a note
 * for the rest. A table's overrides are its columns', which `tables.ts` reads. `rows`: the bars are the rows of
 * a table, whose fields are its columns: an override or a name of one is of no bar.
 */
export function importFieldConfig(
  source: unknown,
  kind: DataVisKind,
  refOf: RefPlace,
  at: string,
  rows = false,
  colouring: Colouring = { none: false, named: false },
): FieldResult {
  const notes: Note[] = [];
  const say = (code: NoteCode, args?: Record<string, string | number>): void => {
    notes.push(note(code, at, args));
  };
  const d = rec(source, 'defaults');
  const custom = rec(d, 'custom');
  const vis: { -readonly [K in keyof FieldResult['vis']]: FieldResult['vis'][K] } = {};
  const isLine = kind === 'line';
  const table = kind === 'table';
  const some = FIELD_KIND_PROPS[kind] !== undefined;
  const takes = some && !table && !rows;

  const u = importUnit(text(d, 'unit'));
  if (u.unit !== undefined) vis.unit = u.unit;
  if (u.note !== undefined) say(u.note.code, u.note.args);

  const defaults: FieldDefaults = {};
  const first: FieldOverride[] = [];
  const decimals = decimalsOf(d);
  const mapped = mappingsOf(list(d, 'mappings'));
  const noValue = mapped.noValue ?? text(d, 'noValue');
  if (some) {
    if (decimals !== null) defaults.decimals = decimals;
    if (noValue !== '') defaults.noValue = cps(noValue, MAX_NO_VALUE);
  } else {
    if (decimals !== null) say('decimals', { decimals });
    // A state timeline has a mapping of its own for no data.
    const said = kind === 'stateTimeline' ? text(d, 'noValue') : noValue;
    if (said !== '') say('noValue', { text: said });
  }
  // A table's are its plan's to say, by its columns.
  const xs = list(source, 'overrides');
  if (!some && kind !== 'stateTimeline' && mapped.others > 0)
    say('mappings', { count: mapped.others });
  const how: ReadOptions = {
    coloured: colouring.plain !== true,
    ends: colouring.ends ?? 'unsure',
  };
  let common = NO_MAPPINGS;
  const leftOut: string[] = [];
  if (some && !table) {
    const all = list(d, 'mappings');
    common = numberMappings(all, how);
    leftOut.push(...common.lost);
    if (rows) {
      // The names of the bars are texts of a column of the same table, and a column can have mappings of its own.
      const names = textMappings(all, { ...how, all: true });
      leftOut.push(...names.entries.map(entryName), ...names.lost);
      if (names.labels.length > 0) say('mappedLabels', { what: names.labels.join(', ') });
      if (xs.some((o) => mappingsIn(list(o, 'properties')) !== null)) {
        leftOut.push(...real(common.entries).map(entryName));
        common = {
          ...common,
          entries: [],
          lostColour: common.lostColour || common.entries.some((e) => e.colour !== ''),
        };
      }
    }
    if (common.unsure.length > 0) say('mappedReleases', { what: common.unsure.join(', ') });
    if (common.look.length > 0) say('mappedLook', { what: count(common.look) });
  }
  if (isLine) {
    const axis = axisOf(custom, notes, at);
    const right = text(custom, 'axisPlacement') === 'right';
    const lim = limits(d);
    const log = axis?.scale?.kind === 'log';
    if (log && (lim.min ?? 1) <= 0) delete lim.min;
    for (const k of ['min', 'max'] as const) {
      if (number(d, k) !== null && lim[k] === undefined)
        say('axisOption', { what: `${k} ${String(number(d, k))}` });
    }
    Object.assign(defaults, lim);
    const second = decimalsOf({ decimals: own(custom, 'axisDecimalsRight') });
    const axes: PanelAxes = {
      ...(axis === null ? {} : right ? { right: axis } : { left: axis }),
      ...(second === null || right ? {} : { right: { decimals: second } }),
    };
    if (Object.keys(axes).length > 0) vis.axes = axes;
    if (right || text(custom, 'axisPlacement') === 'hidden') {
      first.push({ match: NUMBERS, set: { axisPlacement: right ? 'right' : 'hidden' } });
    }
  }
  const name = text(d, 'displayName');
  if (name !== '') {
    const t = displayTemplate(name);
    // A column of a table has no labels to name it by.
    if (t === null || !(takes || (table && !t.includes('{{')))) say('legendName', { name });
    else first.push({ match: NUMBERS, set: { displayName: t } });
  }
  const mode = text(d, 'color', 'mode');
  const fixed = colouring.step ?? fixedColourOf(own(d, 'color'));
  const kindTakes = FIELD_KIND_PROPS[kind];
  // Every bar that is a row of a table has the one colour as well, unless a column has colours of another kind.
  const mixed =
    rows &&
    xs.some((o) => {
      const props = list(o, 'properties');
      return props.some((p) => text(p, 'id') === 'color') || mapsColour(mappingsIn(props) ?? []);
    });
  const byValue = isScheme(own(d, 'color'));
  const one =
    byValue &&
    kindTakes?.defaults.includes('colour') === true &&
    colourModes(kind).includes('value')
      ? ({ mode: 'value' } as const)
      : fixed === null || mixed || kindTakes?.set.includes('colour') !== true
        ? null
        : ownColour(fixed, kind);
  const got = importOverrides(
    takes ? xs : [],
    kind,
    d,
    refOf,
    at,
    one === null ? null : { match: NUMBERS, set: { colour: one }, source: fixed ?? mode },
    colouring,
    common,
    some && !rows ? (mapped.noValue ?? '') : '',
  );
  // One line of series has one kind of name; a tile's can be shorter than its labels.
  // A stat's one colour, and a bar gauge's, is a default, and takes no room.
  const free = got.all && kindTakes?.defaults.includes('colour') === true;
  const head = (rows ? [] : first).map((override) => ({ override, colours: 0, painted: [] }));
  const fitted = (reads: readonly Read[]): ReturnType<typeof cutOverrides> => {
    const joined = joinColours(reads, isLine || colouring.named);
    const n = got.all ? 1 : 0;
    return cutOverrides(
      [...joined.slice(0, n), ...head, ...joined.slice(n)],
      MAX_FIELD_OVERRIDES,
      free,
    );
  };
  let cut = fitted(apartColours(got.reads, kind));
  // More colours are more overrides: where that leaves something out, the names of one colour of ours share it.
  if (cut.cut > 0) {
    const shared = fitted(got.reads);
    if (shared.cut < cut.cut) cut = shared;
  }
  const allStay = got.all && cut.first;
  if (byValue && !allStay) say('colourByValue', { mode });
  else if (allStay) {
    // There every series has a shade of its own.
    if (mode === 'shades') say('lineOption', { what: `color ${mode} ${fixed ?? ''}` });
  } else if (kind === 'stat' && fixed !== null && nearColour(fixed) === 'none') {
    // `panels.ts` writes its figures in the text's colour, and says what that doesn't cover.
  } else if (mode === 'fixed' || mode === 'shades')
    say('lineOption', { what: `color ${mode} ${text(d, 'color', 'fixedColor')}`.trim() });
  else if (mode !== '' && mode !== 'thresholds' && mode !== 'palette-classic')
    say('lineOption', { what: `color ${mode}` });
  const links = list(d, 'links').length;
  if (links > 0)
    say('panelLinks', {
      titles: list(d, 'links')
        .map((l) => text(l, 'title'))
        .join(', '),
    });

  let overrides: FieldOverride[] = [];
  let ranged = false;
  const look = [...got.look];
  let alike: ReturnType<typeof sharedColours> = null;
  const values = [...got.values];
  notes.push(...got.notes);
  if (table) overrides = first;
  else if (some) {
    const one1 = free && allStay ? cut.kept[0]?.override.set.colour : undefined;
    if (one1 !== undefined) defaults.colour = one1;
    overrides = (one1 === undefined ? cut.kept : cut.kept.slice(1)).map((x) => x.override);
    // The panel's own is said by its name.
    const lost = cut.colours - (got.all && !cut.first ? 1 : 0);
    look.push(...Array.from({ length: lost }, () => 'color'));
    if (cut.cut > 0) say('overridesCut', { count: cut.cut });
    let entries = got.entries;
    const mapping = (xs: readonly { readonly set: FieldProps }[]): number =>
      xs.filter((x) => x.set.mappings !== undefined).length;
    // Thresholds of its own of an override that is left out are no longer in force: nothing they call bad is healthy.
    const kept = new Set(overrides.map((o) => o.set.thresholds));
    const gone = [...got.sources].flatMap(([t, steps]) => (kept.has(t) ? [] : troubleIn(steps)));
    if (gone.length > 0) {
      entries = [...entries, ...gone];
      for (const o of overrides)
        if (o.set.mappings !== undefined)
          got.held.set(o.set.mappings, [...(heldIn(got.held, o.set) ?? []), ...gone]);
    }
    if (mapping(overrides) < mapping(got.reads)) {
      // The values of those left out would read as an earlier list says, or have the colour of the panel.
      const all = [entries, ...got.reads.map((r) => heldIn(got.held, r.set) ?? [])];
      leftOut.push(
        ...real(entries).map(entryName),
        ...overrides.flatMap((o) => real(heldIn(got.held, o.set) ?? []).map(entryName)),
      );
      entries = gapsOf(all.flat());
      overrides = overrides.map(unmapped);
      if (all.flat().some((e) => e.colour !== '')) {
        const had = overrides.filter((o) => o.set.colour !== undefined).length;
        look.push(...Array.from({ length: had }, () => 'color'));
        delete defaults.colour;
        overrides = overrides.map(({ match, set }) => uncoloured({ match, set }));
      }
      overrides = overrides.filter((o) => Object.keys(o.set).length > 0);
    }
    const painted = cut.kept.flatMap((x) => x.painted);
    const lists = [entries, ...overrides.map((o) => heldIn(got.held, o.set) ?? [])];
    // Ranges are of the panel's steps, and of its limits where those are percents: they would hide what is a field's own.
    const theirs = ['color', 'thresholds'];
    if (text(d, 'thresholds', 'mode') === 'percentage') theirs.push('min', 'max', 'unit');
    const owns = xs.some((o) => list(o, 'properties').some((p) => theirs.includes(text(p, 'id'))));
    const { sources } = got;
    const input = { lists, kind, painted };
    const only: Judges = { thresholds: [], steps: [colouring.steps ?? []] };
    const asRanges =
      colouring.ranges === true && !owns
        ? paintMappings({ ...input, judges: lists.map(() => only), ranges: true })
        : null;
    ranged = asRanges !== null;
    const judges = judgesOfLists(
      {
        kind,
        options: limits(d),
        ...(vis.unit === undefined ? {} : { unit: vis.unit }),
        ...(colouring.thresholds === undefined ? {} : { thresholds: colouring.thresholds }),
      },
      overrides,
      colouring.steps ?? [],
      text(d, 'thresholds', 'mode') === 'percentage',
      (o) =>
        o.thresholds === undefined
          ? colourSteps({ ...d, ...limits(o) })
          : (sources.get(o.thresholds) ?? []),
    );
    const maps = asRanges ?? paintMappings({ ...input, judges });
    if (maps !== null) {
      const [own1 = [], ...others] = maps.lists;
      if (own1.length > 0) defaults.mappings = [...own1];
      overrides = overrides.map((o, i) =>
        o.set.mappings === undefined
          ? o
          : { ...o, set: { ...o.set, mappings: [...(others[i] ?? [])] } },
      );
      // One that held nothing but values that need no state here takes nothing away.
      if (own1.length === 0)
        overrides = overrides.flatMap((o, i, all) => {
          const before = all.slice(0, i).some((x) => (x.set.mappings?.length ?? 0) > 0);
          if (before || o.set.mappings?.length !== 0) return [o];
          const rest = unmapped(o);
          return Object.keys(rest.set).length === 0 ? [] : [rest];
        });
      leftOut.push(...maps.cut);
      for (const n of maps.notes) say(n.code, n.args);
      alike = sharedColours([...painted, ...maps.colours]);
    }
  }
  const scaled = ({ colour }: Pick<FieldProps, 'colour'>): boolean => colour?.mode === 'value';
  if (scaled(defaults) || overrides.some((o) => scaled(o.set)))
    say('colourScale', {
      mode: [...new Set(got.reads.flatMap((r) => (scaled(r.set) ? [r.source ?? ''] : [])))].join(
        ', ',
      ),
    });
  if (byValue && allStay && !scaled(defaults)) say('colourByValue', { mode });
  if (leftOut.length > 0) say('mappings', lostArgs(leftOut));
  if (!takes && !table) {
    for (const o of xs) {
      const props = list(o, 'properties');
      const colour = props.find((p) => text(p, 'id') === 'color');
      for (const p of props) {
        const id = text(p, 'id');
        const states = id === 'color' && backOnStates(props, own(colour, 'value'), d, kind);
        if (states) values.push(STATES);
        else
          (['unit', 'mappings', 'thresholds', 'custom.hideFrom'].includes(id) ? values : look).push(
            id,
          );
      }
    }
  }
  if (look.length > 0) say('overrideDropped', { count: look.length, what: count(look) });
  if (values.length > 0) say('overrideValues', { count: values.length, what: count(values) });
  if (alike !== null) say('coloursShared', alike);
  const fields: FieldConfig = {
    ...(Object.keys(defaults).length === 0 ? {} : { defaults }),
    ...(overrides.length === 0 ? {} : { overrides }),
  };
  if (some && Object.keys(fields).length > 0) vis.fields = fields;
  return { vis, notes, ranged };
}
