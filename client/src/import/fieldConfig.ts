/**
 * A source's field configuration (#888; T28-009, T28 §4.3, VIZ-142): units, limits, no-value text and overrides,
 * with a note for each member that is dropped, approximated or clamped. Pure.
 */
import type {
  DataVisKind,
  FieldConfig,
  FieldDefaults,
  FieldMatcher,
  FieldOverride,
  FieldProps,
  PanelAxes,
  PanelAxis,
  PanelVis,
} from '../api/types';
import { AXIS_LABEL_MAX, AXIS_LIMIT } from '../boards/axes';
import {
  FIELD_KIND_PROPS,
  MAX_FIELD_NAME,
  MAX_FIELD_OVERRIDES,
  MAX_NO_VALUE,
} from '../boards/fields';
import { at as path, flag, isRec, line, list, number, own, rec, text, type Rec } from './json';
import { changesValues, isStyle, ownStyle, settle, type Styled } from './lineStyle';
import { fixedColourOf, joinColours, nearColour, ownColour, Shared } from './colours';
import { portable } from './regex';
import { note, type Note, type NoteCode } from './report';
import { importUnit } from './units';

/** Where a source's query went: a ref here, or a name or pattern in a packed one; null when it is not in this panel. */
export type RefPlace = (sourceRef: string) => FieldMatcher | null;

export interface FieldResult {
  readonly vis: Pick<PanelVis, 'unit' | 'axes' | 'fields' | 'legendFormat'>;
  readonly notes: readonly Note[];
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

/** The text of a mapping of null alone, which is a no-value text; and whether there are other mappings. */
export function mappingsOf(xs: readonly unknown[]): {
  readonly noValue: string | null;
  readonly others: number;
} {
  let noValue: string | null = null;
  let others = 0;
  for (const m of xs) {
    const special =
      text(m, 'type') === 'special' && ['null', 'null+nan'].includes(text(m, 'options', 'match'));
    const old = own(m, 'value') === 'null' && own(m, 'type') !== 2;
    if (special) noValue ??= text(m, 'options', 'result', 'text');
    else if (old) noValue ??= text(m, 'text');
    else if (text(m, 'type') === 'value' && isRec(own(m, 'options'))) {
      const keys = Object.keys(rec(m, 'options'));
      if (keys.length === 1 && keys[0] === 'null') noValue ??= text(m, 'options', 'null', 'text');
      else others += keys.length;
    } else if (isRec(m) && Object.keys(m).length > 0) others += 1;
  }
  return { noValue: noValue === '' ? null : noValue, others };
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
  shared: Shared,
) {
  const takes = FIELD_KIND_PROPS[kind]?.set ?? [];
  const set: FieldProps = {};
  const lost = { look: [] as string[], values: [] as string[] };
  const mine: Record<string, unknown> = {};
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
        if (typeof v === 'string') set.noValue = cps(v, MAX_NO_VALUE);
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
        const named = fixedColourOf(v);
        const got = named === null || !takes.includes('colour') ? null : ownColour(named, kind);
        if (named === null || got === null) lost.look.push(id);
        else {
          set.colour = got;
          shared.add(named, got);
        }
        break;
      }
      case 'mappings': {
        const m = mappingsOf(Array.isArray(v) ? (v as unknown[]) : []);
        if (m.noValue !== null) set.noValue ??= cps(m.noValue, MAX_NO_VALUE);
        if (m.others > 0) lost.values.push(id);
        break;
      }
      case 'thresholds':
        lost.values.push(id);
        break;
      default:
        (VALUE_STYLES.has(id) ? lost.values : lost.look).push(id);
    }
  }
  if (set.min !== undefined && set.max !== undefined && set.min >= set.max) delete set.max;
  const got = ownStyle(mine, panel);
  lost.look.push(...got.look.map((k) => `${CUSTOM}${k}`));
  lost.values.push(...got.values.map((k) => `${CUSTOM}${k}`));
  if (Object.keys(got.style).length > 0) set.style = got.style;
  return { set, lost, mine };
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

/**
 * The overrides of a kind with fields but a table, all of them: the caller cuts them to what a panel holds.
 * `panel`: its `custom` members.
 */
export function importOverrides(
  xs: readonly unknown[],
  kind: DataVisKind,
  panel: Rec,
  refOf: RefPlace,
  at: string,
  shared: Shared = new Shared(),
): { readonly overrides: FieldOverride[]; readonly notes: Note[] } {
  const notes: Note[] = [];
  const overrides: FieldOverride[] = [];
  const look: string[] = [];
  const values: string[] = [];
  const styles: Styled[] = [];
  for (const o of xs) {
    const props = list(o, 'properties');
    if (props.length === 0) continue;
    const here: Note[] = [];
    const { set, lost, mine } = propsOf(props, kind, panel, here, at, shared);
    const match = matcherOf(own(o, 'matcher'), refOf);
    if (match === 'elsewhere') continue;
    look.push(...lost.look);
    values.push(...lost.values);
    notes.push(...here);
    if (Object.keys(set).length === 0) continue;
    const { style, colour, ...rest } = set;
    // Which series it is of isn't known: a look is lost, no more.
    if (
      match === null &&
      Object.keys(rest).length === 0 &&
      (style === undefined || !changesValues(style))
    ) {
      look.push(...Object.keys(mine).map((k) => `${CUSTOM}${k}`));
      if (colour !== undefined) look.push('color');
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
    overrides.push({ match, set });
    if (style !== undefined && styles.length < MAX_FIELD_OVERRIDES)
      styles.push({ match, mine, style });
  }
  const done = settle(styles, panel);
  overrides.push(...done.after.map(({ match, style }) => ({ match, set: { style } })));
  if (done.unsure.stack) notes.push(note('stackUnsure', at));
  if (done.unsure.gradient) notes.push(note('gradientUnsure', at));
  if (look.length > 0)
    notes.push(note('overrideDropped', at, { count: look.length, what: count(look) }));
  if (values.length > 0)
    notes.push(note('overrideValues', at, { count: values.length, what: count(values) }));
  return { overrides: joinColours(overrides), notes };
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

const NUMBERS: FieldMatcher = { by: 'type', type: 'number' };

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
  const noValue = text(d, 'noValue') || (mapped.noValue ?? '');
  if (some) {
    if (decimals !== null) defaults.decimals = decimals;
    if (noValue !== '') defaults.noValue = cps(noValue, MAX_NO_VALUE);
  } else {
    if (decimals !== null) say('decimals', { decimals });
    // A state timeline has a mapping of its own for no data.
    const said = kind === 'stateTimeline' ? text(d, 'noValue') : noValue;
    if (said !== '') say('noValue', { text: said });
  }
  if (mapped.others > 0 && kind !== 'stateTimeline') say('mappings', { count: mapped.others });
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
  const shared = new Shared();
  const fixed = fixedColourOf(own(d, 'color'));
  const all = fixed === null ? null : ownColour(fixed, kind);
  const kindTakes = FIELD_KIND_PROPS[kind];
  const byValue = mode.startsWith('continuous-');
  if (byValue) say('colourByValue', { mode });
  else if (fixed !== null && all !== null && kindTakes?.set.includes('colour') === true) {
    shared.add(fixed, all);
    if (kindTakes.defaults.includes('colour')) defaults.colour = all;
    else first.unshift({ match: NUMBERS, set: { colour: all } });
    // There every series has a shade of its own.
    if (mode === 'shades') say('lineOption', { what: `color ${mode} ${fixed}` });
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

  const xs = list(source, 'overrides');
  let overrides: FieldOverride[] = [];
  if (takes) {
    const got = importOverrides(xs, kind, custom, refOf, at, shared);
    const all = [...first, ...got.overrides];
    overrides = all.slice(0, MAX_FIELD_OVERRIDES);
    notes.push(...got.notes);
    if (all.length > MAX_FIELD_OVERRIDES)
      say('overridesCut', { count: all.length - MAX_FIELD_OVERRIDES });
  } else if (table) {
    overrides = first;
  } else if (xs.length > 0) {
    const ids = xs.flatMap((o) => list(o, 'properties').map((p) => text(p, 'id')));
    const units = ids.filter((x) =>
      ['unit', 'mappings', 'thresholds', 'custom.hideFrom'].includes(x),
    );
    const rest = ids.filter((x) => !units.includes(x));
    if (rest.length > 0) say('overrideDropped', { count: rest.length, what: count(rest) });
    if (units.length > 0) say('overrideValues', { count: units.length, what: count(units) });
  }
  // Bars that are the rows of a table have one colour as well.
  if (rows) overrides = first.filter((o) => o.set.colour !== undefined);
  const alike = shared.args();
  if (alike !== null) say('coloursShared', alike);
  const fields: FieldConfig = {
    ...(Object.keys(defaults).length === 0 ? {} : { defaults }),
    ...(overrides.length === 0 ? {} : { overrides }),
  };
  if (some && Object.keys(fields).length > 0) vis.fields = fields;
  return { vis, notes };
}
