/**
 * A source's table (#888 M5): its transformations as the table's own join, columns, sort and cells. Pure. The
 * source names a column by its label or `Value #A`; here its id is the label, or `Value #A` of an instant
 * and `Last #A` of a range query (`vis/table/model.ts`). What a column has of its own (its name, unit,
 * decimals, no-value text) is an override of the table's `vis.fields`, by that id (board spec v36).
 */
import type { FieldMapping, FieldOverride, FieldProps, PanelVis, VisOptions } from '../api/types';
import { MAX_FIELD_NAME, MAX_NO_VALUE } from '../boards/fields';
import { TABLE_LIMITS, OPTION_VALUES } from '../boards/options';
import type { QueryRef } from '../boards/panelQueries';
import { FILTER_LABEL } from '../state/boardParams';
import { compileRegex, fullMatch } from '../vis/regexVm';
import { dateOf } from '../vis/units';
import { cps, decimalsOf, displayTemplate } from './fieldConfig';
import {
  ANY_GAP,
  entryName,
  fit,
  gapsOf,
  isNumbers,
  lostArgs,
  mapsColour,
  mappingsOf,
  NO_MAPPINGS,
  numberMappings,
  paintMappings,
  real,
  textMappings,
  type Judges,
  type Ends,
  type Entry,
  type MappingList,
} from './mappings';
import { leftOut } from './ownSteps';
import { flag, isRec, line, list, number, own, rec, text, type Rec } from './json';
import { sameLabels } from './promShape';
import { portable } from './regex';
import { note, type Note, type NoteCode } from './report';
import { colourSteps, fieldThresholds, type ColourStep } from './thresholds';
import type { Thresholds } from '../vis/thresholds';
import { nearColour, sharedColours } from './colours';
import { importColumnUnit } from './units';

type Column = NonNullable<VisOptions['columns']>[number];
type Reducer = NonNullable<VisOptions['reducer']>;

export interface TableQuery {
  /** The source's ref. */
  readonly source: string;
  /** The labels its series have; null when the text doesn't say. */
  readonly labels: readonly string[] | null;
  readonly instant: boolean;
}

export interface TablePart {
  readonly options: VisOptions;
}
export interface TablePlan {
  readonly unit?: PanelVis['unit'];
  readonly thresholds?: PanelVis['thresholds'];
  /** The mappings of all columns. */
  readonly mappings?: readonly FieldMapping[];
  /** The options of a part of the table that has these queries, by the source's ref. */
  readonly part: (refs: ReadonlyMap<string, QueryRef>) => VisOptions;
  /** The settings of the columns of such a part. */
  readonly overrides: (refs: ReadonlyMap<string, QueryRef>) => readonly FieldOverride[];
  readonly notes: readonly Note[];
}

const REDUCERS: Readonly<Record<string, Reducer>> = {
  last: 'last',
  lastNotNull: 'last',
  current: 'last',
  first: 'first',
  firstNotNull: 'first',
  mean: 'mean',
  avg: 'mean',
  min: 'min',
  max: 'max',
  sum: 'sum',
  total: 'sum',
  count: 'count',
};
export const reducerOf = (s: string): Reducer | null =>
  Object.hasOwn(REDUCERS, s) ? (REDUCERS[s] ?? null) : null;

const word = (v: unknown): string => (typeof v === 'string' ? v : '');

const REDUCER_IDS: Readonly<Record<Reducer, string>> = {
  last: 'Last',
  first: 'First',
  mean: 'Mean',
  min: 'Min',
  max: 'Max',
  sum: 'Sum',
  count: 'Count',
};

/** What the source calls the column of a calculation. */
const CALC_NAMES: Readonly<Record<string, string>> = {
  last: 'Last',
  lastNotNull: 'Last *',
  first: 'First',
  firstNotNull: 'First *',
  mean: 'Mean',
  min: 'Min',
  max: 'Max',
  sum: 'Total',
  count: 'Count',
};

/** A source's value column: `Value`, `Value #A`, or one with the reducer it was grouped by. */
const VALUE = /^Value(?: #([A-Za-z0-9_-]+))?(?: \([A-Za-z]+\))?$/;

const CELLS: Readonly<Record<string, NonNullable<Column['cell']>>> = {
  'color-text': { type: 'colorText' },
  'color-background': { type: 'colorBackground', mode: 'gradient' },
  'color-background-solid': { type: 'colorBackground', mode: 'basic' },
  'gradient-gauge': { type: 'gauge', mode: 'gradient' },
  'lcd-gauge': { type: 'gauge', mode: 'lcd' },
  basic: { type: 'gauge', mode: 'basic' },
  gauge: { type: 'gauge', mode: 'gradient' },
  'json-view': { type: 'json' },
  image: { type: 'image' },
  sparkline: { type: 'sparkline' },
};
/** Cells that take their colour from the thresholds. */
const COLOURED = new Set(['colorText', 'colorBackground', 'gauge']);

function cellOf(custom: Rec): Column['cell'] | null {
  const o = rec(custom, 'cellOptions');
  const type = text(o, 'type') || text(custom, 'displayMode');
  const cell = Object.hasOwn(CELLS, type) ? CELLS[type] : undefined;
  if (cell === undefined) return null;
  const mode = text(o, 'mode');
  if (cell.type === 'colorBackground' && mode === 'basic')
    return { type: cell.type, mode: 'basic' };
  if (cell.type === 'gauge' && (mode === 'basic' || mode === 'lcd'))
    return { type: cell.type, mode };
  return cell;
}

/** What the transformations ask for, in the source's own column names. */
class Shape {
  join: string | null = null;
  merge = false;
  group: string[] | null = null;
  names = false;
  reducers: Reducer[] = [];
  /** The names of the columns of calculations; none when a value keeps its own name. */
  readonly named = new Map<Reducer, string[]>();
  /** The name that the file itself gives a calculation's column. */
  readonly given = new Map<Reducer, string>();
  readonly hidden = new Set<string>();
  only: Set<string> | null = null;
  readonly order = new Map<string, number>();
  /** Name now → the name it had. */
  readonly renamed = new Map<string, string>();
  sort: { name: string; desc: boolean }[] = [];
  readonly notes: Note[] = [];

  private readonly at: string;

  constructor(at: string) {
    this.at = at;
  }

  say(code: NoteCode, args?: Record<string, string | number>): void {
    this.notes.push(note(code, this.at, args));
  }

  /** The first name of a column that has been renamed or reduced since. */
  first(name: string): string {
    const plain = name.replace(/ \([A-Za-z]+\)$/, '');
    return this.renamed.get(name) ?? this.renamed.get(plain) ?? (VALUE.test(name) ? plain : name);
  }

  /** A column for each calculation, under the source's name of it. */
  calculate(
    xs: readonly { readonly id: string; readonly name: string; readonly given?: boolean }[],
  ): void {
    for (const { id, name, given } of xs) {
      const r = reducerOf(id);
      if (r === null) {
        this.say('reducer', { reducer: id });
        continue;
      }
      if (given === true && !this.named.has(r)) this.given.set(r, name);
      this.named.set(r, [...(this.named.get(r) ?? []), name]);
    }
    this.reducers = [...this.named.keys()].slice(0, TABLE_LIMITS.reducers);
    if (this.named.size > this.reducers.length || xs.length > this.named.size)
      this.say('columnOption', { what: 'two columns of one calculation' });
  }

  read(t: unknown): void {
    const id = text(t, 'id');
    const o = rec(t, 'options');
    switch (id) {
      case 'joinByField':
      case 'seriesToColumns':
        this.join = text(o, 'byField') || 'Time';
        if (text(o, 'mode') === 'inner') this.say('joinInner');
        return;
      case 'merge':
        this.merge = true;
        return;
      case 'organize':
        for (const [k, v] of Object.entries(rec(o, 'excludeByName')))
          if (v === true) this.hidden.add(this.first(k));
        for (const [k, v] of Object.entries(rec(o, 'indexByName')))
          if (typeof v === 'number') this.order.set(this.first(k), v);
        for (const [k, v] of Object.entries(rec(o, 'renameByName'))) {
          if (typeof v === 'string' && v !== '' && v !== k) this.renamed.set(v, this.first(k));
        }
        return;
      case 'filterFieldsByName': {
        const keep = list(o, 'include', 'names').filter((x): x is string => typeof x === 'string');
        for (const x of list(o, 'exclude', 'names'))
          if (typeof x === 'string') this.hidden.add(this.first(x));
        if (keep.length > 0) this.only = new Set(keep.map((x) => this.first(x)));
        if (text(o, 'include', 'pattern') !== '' || text(o, 'exclude', 'pattern') !== '')
          this.say('transformation', { id });
        return;
      }
      case 'sortBy':
        this.sort = list(o, 'sort').map((s) => ({
          name: this.first(text(s, 'field')),
          desc: flag(s, 'desc'),
        }));
        return;
      case 'groupBy': {
        const fields = Object.entries(rec(o, 'fields'));
        const values = new Set<string>();
        const calcs: string[] = [];
        const keys: string[] = [];
        for (const [k, f] of fields) {
          const name = this.first(k);
          if (text(f, 'operation') === 'groupby') keys.push(name);
          else if (text(f, 'operation') === 'aggregate' && list(f, 'aggregations').length > 0) {
            values.add(name);
            calcs.push(...list(f, 'aggregations').map((x) => `${word(x)} of ${name}`));
            const r = reducerOf(word(list(f, 'aggregations')[0]));
            if (r !== null && VALUE.test(name)) this.reducers = [r];
          }
        }
        this.group = keys;
        this.only = new Set([...keys, ...values]);
        this.say('grouped', { by: keys.join(', '), calcs: calcs.join(', ') || 'no value' });
        return;
      }
      case 'reduce': {
        this.calculate(
          list(o, 'reducers').map((r) => ({ id: word(r), name: CALC_NAMES[word(r)] ?? word(r) })),
        );
        if (text(o, 'mode') === 'reduceFields') this.say('transformation', { id });
        else if (!flag(o, 'labelsToFields')) this.names = true;
        return;
      }
      default:
        this.say('transformation', { id });
    }
  }

  shown(name: string): boolean {
    return !this.hidden.has(name) && (this.only === null || this.only.has(name));
  }

  /** Whether a label of joined rows is shown: the source numbers what several queries have. */
  shownLabel(l: string): boolean {
    if (this.only !== null) return this.only.has(l) || this.only.has(`${l} 1`);
    return !this.hidden.has(l) && !this.hidden.has(`${l} 1`);
  }
}

/** What one column's overrides ask for. */
interface Own {
  unit: string | null;
  cell: Column['cell'] | null;
  width: number | null;
  align: Column['align'] | null;
  hidden: boolean;
  /** The thresholds of its own, as the file has them; null for none. */
  steps: Rec | null;
  min: number | null;
  max: number | null;
  /** Its display name: as a template, or null when the file's can't be one. */
  name: { readonly text: string; readonly template: string | null } | null;
  decimals: number | null;
  noValue: string | null;
  /** The mappings of its own; null for the table's. */
  maps: readonly unknown[] | null;
}
/** Properties of a column that change what it says, so that losing them is no matter of looks. */
const TELLING = new Set([
  'unit',
  'thresholds',
  'mappings',
  'custom.cellOptions',
  'custom.displayMode',
  'custom.hidden',
  'custom.hideFrom',
]);
/** The other properties of a column that `settings` reads. */
const READ_LOOKS = new Set([
  'custom.width',
  'custom.align',
  'displayName',
  'decimals',
  'noValue',
  // An old style's date: `unit` without its weight, since most are of the time column.
  'date',
]);
const nothing = (): Own => ({
  unit: null,
  cell: null,
  width: null,
  align: null,
  hidden: false,
  steps: null,
  min: null,
  max: null,
  name: null,
  decimals: null,
  noValue: null,
  maps: null,
});

function width(v: unknown): number | null {
  const n = typeof v === 'number' ? Math.round(v) : 0;
  return n > 0 ? Math.min(Math.max(n, TABLE_LIMITS.minWidth), TABLE_LIMITS.maxWidth) : null;
}
const alignOf = (v: unknown): Column['align'] | null =>
  v === 'left' || v === 'right' || v === 'center' ? v : null;

/** One override: its matcher and its properties; `first` for an old style, of which a column takes the first. */
interface Override {
  readonly id: string;
  readonly options: string;
  readonly first: boolean;
  readonly properties: readonly { readonly id: string; readonly value: unknown }[];
}

const nowOverrides = (raw: Rec): Override[] =>
  list(raw, 'fieldConfig', 'overrides').map((o) => ({
    id: text(o, 'matcher', 'id'),
    options: text(o, 'matcher', 'options'),
    first: false,
    properties: list(o, 'properties').map((p) => ({ id: text(p, 'id'), value: own(p, 'value') })),
  }));

/** The styles of the oldest tables as overrides. */
function oldStyles(raw: Rec): Override[] {
  return list(raw, 'styles')
    .filter(isRec)
    .map((s) => {
      const pattern = text(s, 'pattern');
      const type = text(s, 'type');
      const properties: { id: string; value: unknown }[] = [];
      const add = (id: string, value: unknown): void => {
        properties.push({ id, value });
      };
      if (type === 'hidden') add('custom.hidden', true);
      if (type === 'number') {
        if (text(s, 'unit') !== '') add('unit', own(s, 'unit'));
        if (typeof own(s, 'colorMode') === 'string') add('thresholds', {});
        if (number(s, 'decimals') !== null) add('decimals', own(s, 'decimals'));
      }
      if (type === 'date') {
        const form = text(s, 'dateFormat');
        const plain = form === '' || form === 'YYYY-MM-DD HH:mm:ss';
        add('date', plain ? 'dateTimeAsIso' : `time:${form}`);
      }
      if (text(s, 'alias') !== '' && text(s, 'alias') !== pattern)
        add('displayName', own(s, 'alias'));
      if (type === 'string') {
        // Its editor keeps the list of the other type.
        // Without a type it shows neither.
        const maps = list(
          s,
          { 1: 'valueMaps', 2: 'rangeMaps' }[number(s, 'mappingType') ?? 0] ?? '',
        );
        const named = maps.filter((m) => text(m, 'text') !== '');
        if (named.length > 0) add('mappings', named);
        if (typeof own(s, 'colorMode') === 'string') add('thresholds', {});
      }
      if (own(s, 'link') === true) add('links', []);
      if (alignOf(own(s, 'align')) !== null) add('custom.align', own(s, 'align'));
      return { id: 'byRegexp', options: pattern, first: true, properties };
    });
}

/** The most overrides of a table that are read. */
const MAX_OVERRIDES = 500;
/** The most lists of mappings that are looked through for what they colour. */
const MAX_LISTS = 100;

/** Which overrides are for a column of these names, by their place; each pattern is compiled once. */
class Matcher {
  /** Those that some column had. */
  readonly used = new Set<Override>();
  private readonly overrides: readonly Override[];
  private readonly programs = new Map<string, ReturnType<typeof compileRegex>>();

  constructor(overrides: readonly Override[]) {
    this.overrides = overrides;
  }

  private matches(o: Override, names: readonly string[]): boolean {
    if (o.id === 'byName') return names.includes(o.options);
    if (o.id !== 'byRegexp') return false;
    let prog = this.programs.get(o.options);
    if (prog === undefined) {
      const p = portable(o.options);
      prog = p === null ? null : compileRegex(p);
      this.programs.set(o.options, prog);
    }
    const compiled = prog;
    return compiled !== null && names.some((n) => fullMatch(compiled, n));
  }

  of(names: readonly string[]): Override[] {
    let styled = false;
    const mine = this.overrides.filter((o) => {
      if ((o.first && styled) || !this.matches(o, names)) return false;
      styled ||= o.first;
      return true;
    });
    for (const o of mine) this.used.add(o);
    return mine;
  }
}

/** `overTime`: a range query is shown point by point, as the source's own table does. */
export function tablePlan(
  raw: Rec,
  queries: readonly TableQuery[],
  overTime: boolean,
  at: string,
  ends: Ends = 'unsure',
): TablePlan {
  const s = new Shape(at);
  for (const t of list(raw, 'transformations')) if (!flag(t, 'disabled')) s.read(t);
  const old = text(raw, 'transform');
  if (old === 'timeseries_aggregations') {
    s.calculate(
      list(raw, 'columns').map((c) => ({
        id: text(c, 'value'),
        name: text(c, 'text') || text(c, 'value'),
        given: text(c, 'text') !== '',
      })),
    );
    s.names = true;
  } else if (old === 'table' && queries.length > 1) s.merge = true;

  const instant = queries.length > 0 && queries.every((q) => q.instant);
  const several = queries.length > 1;
  if (!instant && queries.some((q) => q.instant)) s.say('instantMixed');
  const reduced = s.reducers.length > 0 || s.group !== null;
  let joinBy: string[] = [];
  const known = queries.map((q) => q.labels);
  const all = known.every((l): l is readonly string[] => l !== null) ? known : null;
  if (several && s.join !== null && s.join !== 'Time' && FILTER_LABEL.test(s.join)) {
    const f = s.join;
    const shared = (all?.[0] ?? []).filter(
      (l) => l !== f && FILTER_LABEL.test(l) && all?.every((x) => x.includes(l)),
    );
    joinBy = [f, ...shared].slice(0, TABLE_LIMITS.joinBy);
    if (joinBy.length > 1) s.say('joinKey', { labels: joinBy.join(', ') });
    const lost = [...new Set((all ?? []).flat())].filter(
      (l) => !joinBy.includes(l) && s.shownLabel(l),
    );
    if (lost.length > 0) s.say('joinLost', { labels: lost.join(', ') });
    if (all === null || all.some((x) => x.some((l) => !joinBy.includes(l))))
      s.say('joinMerged', { labels: joinBy.join(', ') });
    if (!instant && !reduced) s.say('transformation', { id: 'joinByField' });
  } else if (several && s.merge) {
    const first = all?.[0];
    if (
      first !== undefined &&
      first.length > 0 &&
      all?.every((x) => sameLabels(x, first)) &&
      first.every((l) => FILTER_LABEL.test(l))
    ) {
      joinBy = [...first].slice(0, TABLE_LIMITS.joinBy);
    } else s.say('rowsAfter');
  } else if (several) {
    if (s.join !== null) s.say('transformation', { id: 'joinByField' });
    s.say('rowsAfter');
  }
  const time = overTime && !instant && !reduced && joinBy.length === 0;

  // The columns' own settings, by the name the source shows or the one the column came with.
  const defaults = rec(raw, 'fieldConfig', 'defaults');
  const given = [...nowOverrides(raw), ...oldStyles(raw)];
  const overrides = given.slice(0, MAX_OVERRIDES);
  if (given.length > overrides.length)
    s.say('overridesCut', { count: given.length - overrides.length });
  const matcher = new Matcher(overrides);
  const custom = rec(defaults, 'custom');
  const common = cellOf(custom);
  const isAuto = (v: unknown): boolean => (typeof v === 'string' ? v : text(v, 'type')) === 'auto';
  /** The table's text for no data, where a mapping says it: not of a column with a list of its own. */
  const nullText = mappingsOf(list(defaults, 'mappings')).noValue;
  const settings = (...names: string[]): Own => {
    const out = nothing();
    let said: string | null = null;
    let nulls: string | null = null;
    const shown = [...names];
    for (const [to, from] of s.renamed) if (names.includes(from)) shown.push(to);
    for (const o of matcher.of(shown)) {
      for (const { id, value: v } of o.properties) {
        switch (id) {
          case 'unit':
          case 'date':
            out.unit = typeof v === 'string' ? v : null;
            break;
          case 'custom.width':
            out.width = width(v);
            break;
          case 'custom.align':
            out.align = alignOf(v);
            break;
          case 'custom.hidden':
          case 'custom.hideFrom':
            out.hidden = v === true || flag(v, 'viz');
            break;
          case 'custom.cellOptions':
          case 'custom.displayMode':
            out.cell = cellOf(
              id === 'custom.cellOptions' ? { cellOptions: v } : { displayMode: v },
            );
            if (out.cell === null) unknownCell(v);
            // One without a colour among those that have one.
            if (isAuto(v) && common !== null) out.cell = { type: 'auto' };
            break;
          case 'thresholds':
            // An old style's are of another form, which isn't read.
            out.steps = o.first ? {} : rec({ v }, 'v');
            break;
          case 'min':
          case 'max':
            out[id] = number({ v }, 'v');
            break;
          case 'displayName':
            if (typeof v === 'string' && v !== '')
              // An old style's name can be made of its pattern's groups, which nothing here fills in.
              out.name = {
                text: v,
                template: o.first && /\$\d/.test(v) ? null : displayTemplate(v),
              };
            break;
          case 'decimals':
            out.decimals = decimalsOf({ decimals: v });
            break;
          case 'noValue':
            if (typeof v === 'string' && v !== '') said = v;
            break;
          case 'mappings': {
            out.maps = Array.isArray(v) ? (v as unknown[]) : [];
            nulls = mappingsOf(out.maps).noValue;
            break;
          }
        }
      }
    }
    // The table's mapping goes before a text of the column's own, as long as it has no list.
    let none = nulls ?? (out.maps === null && nullText !== null ? null : said);
    if (none === null && out.maps !== null && nullText !== null) {
      none = text(defaults, 'noValue') || null;
      if (none === null) s.say('mappedNull', { text: nullText });
    }
    if (none !== null) out.noValue = cps(none, MAX_NO_VALUE);
    return out;
  };
  const unknownCell = (v: unknown): void => {
    const type = typeof v === 'string' ? v : text(v, 'type');
    if (type !== '' && type !== 'auto') s.say('columnOption', { what: `cell ${type}` });
  };
  const rest = overrides
    .flatMap((o) => o.properties.map((p) => p.id))
    .filter((id) => !TELLING.has(id) && !READ_LOOKS.has(id));
  if (rest.length > 0) s.say('columnOption', { what: [...new Set(rest)].join(', ') });

  /** The value columns: one for each query, or one for each calculation of all of them. */
  const calculated = s.named.size > 0;
  const values: readonly {
    readonly name: string;
    /** The source's ref of its one query. */
    readonly source?: string;
    /** The queries whose column it is. */
    readonly of: (refs: ReadonlyMap<string, QueryRef>) => boolean;
    readonly reducer: Reducer | null;
    readonly own: Own;
  }[] = calculated
    ? s.reducers.map((r) => {
        const names = s.named.get(r) ?? [];
        const name = names[0] ?? r;
        return { name, of: () => true, reducer: r, own: settings(...names) };
      })
    : queries.map((q) => {
        const name = several ? `Value #${q.source}` : 'Value';
        return {
          name,
          source: q.source,
          of: (refs) => refs.has(q.source),
          reducer: null,
          own: settings(name),
        };
      });
  const shownValues = values.filter((v) => s.shown(v.name) && !v.own.hidden);

  // The other columns. Of those that the queries don't name nobody knows whether they are there.
  const labels = new Set<string>([...joinBy, ...(several ? [] : (all?.[0] ?? []))]);
  if (!several) {
    const asked = [
      ...s.hidden,
      ...s.order.keys(),
      ...(s.only ?? []),
      ...s.renamed.values(),
      ...(all === null
        ? overrides.filter((o) => o.id === 'byName').map((o) => s.first(o.options))
        : []),
    ];
    for (const k of asked)
      if (!VALUE.test(k) && k !== 'Time' && FILTER_LABEL.test(k)) labels.add(k);
  }
  const labelOwn = new Map(calculated ? [] : [...labels].map((l) => [l, settings(l)]));
  // Those of a query that a join leaves out are lost as whole columns, which is said above.
  // In rows one after another they are columns, whose settings count.
  const stacked = several && joinBy.length === 0;
  for (const l of new Set((all ?? []).flat())) {
    if (labels.has(l)) continue;
    if (stacked) labelOwn.set(l, settings(l, `${l} 1`));
    else matcher.of([l, `${l} 1`]);
  }
  const timeOwn = settings('Time');
  const nameOwn = calculated ? settings('Metric', 'Field') : nothing();
  const texts = [...labelOwn, ['Time', timeOwn] as const, ['Metric', nameOwn] as const];
  /** What a text that no mapping takes has as its colour in the source: that of the first step. */
  const base1 = text(list(raw, 'fieldConfig', 'defaults', 'thresholds', 'steps')[0], 'color');
  const pale =
    nearColour(base1) === 'none' &&
    ['', 'thresholds'].includes(text(raw, 'fieldConfig', 'defaults', 'color', 'mode'));
  const painted = texts.filter(
    ([name, o]) =>
      o.steps !== null ||
      (COLOURED.has(o.cell?.type ?? '') &&
        !(pale && name !== 'Time' && mapsColour(o.maps ?? list(defaults, 'mappings')))),
  );
  if (painted.length > 0)
    s.say('columnThresholds', { columns: painted.map(([name]) => name).join(', ') });
  /** Whether an override with mappings is of a column that nobody knows here. */
  let unplaced = false;
  /** And whether it may be of any column, one of values too. */
  let anywhere = false;
  for (const o of overrides) {
    if (matcher.used.has(o) || o.properties.length === 0) continue;
    if (o.properties.some((p) => p.id === 'mappings')) {
      unplaced = true;
      anywhere ||= o.id !== 'byName' && (o.id !== 'byRegexp' || portable(o.options) === null);
    }
    const ids = o.properties.map((p) => p.id);
    const what = `${o.options}: ${ids.join(', ')}`;
    if (ids.some((id) => TELLING.has(id))) s.say('overrideMatcher', { matcher: what });
    else s.say('columnOption', { what });
  }

  // Rows one after another put every query's values in one column.
  const shared = several && joinBy.length === 0 && !time && !calculated;
  const base = text(defaults, 'unit');
  const units = [...new Set(shownValues.map((v) => v.own.unit ?? base))];
  const plain = shared && units.length > 1;
  if (plain) {
    s.say('columnUnits', {
      units: shownValues.map((v) => `${v.name}: ${v.own.unit ?? (base || 'none')}`).join(', '),
    });
  }
  /** The panel's unit: of every value, or of those without their own. A date is only ever a column's. */
  const commonUnit = units.length === 1 ? (units[0] ?? base) : base;
  const panelUnit: PanelVis['unit'] = plain
    ? { id: 'none' }
    : dateOf(importColumnUnit(commonUnit).unit) === null
      ? importColumnUnit(commonUnit).unit
      : undefined;
  if (!plain) {
    for (const id of units.length === 0 ? [base] : units) {
      const u = importColumnUnit(id);
      if (u.note !== undefined) s.say(u.note.code, u.note.args);
      if (u.form !== undefined) s.say('columnOption', { what: `date as ${u.form}` });
    }
  }
  /** What of its unit a value column has to say itself. */
  const ownUnit = (own: Own): PanelVis['unit'] => {
    if (plain) return undefined;
    const id = own.unit ?? base;
    const { unit } = importColumnUnit(id);
    if (id === commonUnit && dateOf(unit) === null) return undefined;
    // Without a unit of its own among others that have one: a number.
    return unit ?? { id: 'count' };
  };

  if (common === null)
    unknownCell(text(custom, 'cellOptions', 'type') || text(custom, 'displayMode'));
  const coloured = shownValues.filter((v) => COLOURED.has((v.own.cell ?? common)?.type ?? ''));
  let thresholds: PanelVis['thresholds'];
  /** The thresholds of a column's own, with the steps of the source (T28-003). */
  const ownSteps = new Map<
    Own,
    {
      readonly by: Thresholds;
      readonly steps: readonly ColourStep[];
      /** The values that they call bad and ours don't. */
      readonly gaps: readonly Entry[];
    }
  >();
  if (coloured.length > 0) {
    // The table's thresholds are of all its values, so only a table that colours all of them by its own has any.
    // Else each column that has colours has its own, or the table's as its own.
    const mode = text(defaults, 'color', 'mode');
    const byState = mode === '' || mode === 'thresholds';
    /** The table's settings with those of a column. */
    const allOf = (o: Own): Rec => ({
      ...defaults,
      ...(o.min === null ? {} : { min: o.min }),
      ...(o.max === null ? {} : { max: o.max }),
      ...(o.unit === null ? {} : { unit: o.unit }),
      ...(o.steps === null ? {} : { thresholds: o.steps }),
    });
    const got = fieldThresholds(defaults, false);
    // Percents are of a column's own limits, or of its unit's: then its values are others than the table's.
    const alike = (o: Own): boolean =>
      o.steps === null &&
      JSON.stringify(fieldThresholds(allOf(o), false).thresholds) ===
        JSON.stringify(got.thresholds);
    if (
      byState &&
      coloured.length === shownValues.length &&
      shownValues.every((v) => alike(v.own))
    ) {
      thresholds = got.thresholds;
      for (const c of got.codes) s.say(c);
    } else {
      const unsaid = coloured.filter(({ own: o }) => {
        if (!byState) return true;
        const all = allOf(o);
        // Those of an old style have no steps here.
        if (o.steps !== null && list(o.steps, 'steps').length === 0) return true;
        const mine = fieldThresholds(all, false);
        for (const c of mine.codes) s.say(c);
        if (mine.thresholds !== undefined)
          ownSteps.set(o, {
            by: mine.thresholds,
            steps: colourSteps(all),
            gaps: leftOut(mine.codes, all, all['thresholds']),
          });
        return false;
      });
      if (unsaid.length > 0)
        s.say('columnThresholds', { columns: unsaid.map((v) => v.name).join(', ') });
    }
  } else if (values.some((v) => v.own.steps !== null)) {
    s.say('columnThresholds', {
      columns: values
        .filter((v) => v.own.steps !== null)
        .map((v) => v.name)
        .join(', '),
    });
  }

  /** The mappings of each column. The table's own are of all; one of numbers leaves labels alone here (T28-005). */
  const ours = list(defaults, 'mappings');
  const paints = (cell: Column['cell'] | null): boolean => COLOURED.has(cell?.type ?? '');
  const read = (xs: readonly unknown[], coloured: boolean, of: 'numbers' | 'texts'): MappingList =>
    of === 'numbers'
      ? numberMappings(xs, { coloured, ends })
      : textMappings(xs, { coloured, ends, all: xs === ours });
  const isShown = (l: string): boolean => (several ? s.shownLabel(l) : s.shown(l));
  // Columns of labels that show what the table says of all.
  const noLabels =
    all !== null &&
    !s.names &&
    all.flat().every((l) => {
      const o = labelOwn.get(l);
      return !isShown(l) || o?.hidden === true || (o?.maps ?? null) !== null;
    });
  let numbers = read(ours, paints(common), 'numbers');
  let texts1 = noLabels ? NO_MAPPINGS : read(ours, paints(common), 'texts');
  const lostMaps = [...numbers.lost, ...texts1.lost];
  const lookMaps = [...new Set([...numbers.look, ...texts1.look])];
  const keptLabels = [...texts1.labels];
  if (texts1.entries.length > 0 && (unplaced || time)) {
    // Over time a label has no column here; and a column that nobody knows may have mappings of its own in the source.
    lostMaps.push(...texts1.entries.map(entryName));
    texts1 = NO_MAPPINGS;
  }
  const unsureMaps = [...numbers.unsure];
  if (anywhere) {
    // The values that some list gives a colour are never healthy by the thresholds then.
    const [placed, others1] = [true, false].map((x) =>
      overrides
        .filter((o) => matcher.used.has(o) === x)
        .flatMap((o) => o.properties)
        .filter((p) => p.id === 'mappings' && Array.isArray(p.value)),
    );
    const every = [...(others1 ?? []), ...(placed ?? [])];
    const lists = every
      .slice(0, MAX_LISTS)
      .map((x) => read(x.value as unknown[], true, 'numbers').entries);
    if (every.length > MAX_LISTS) lists.push([ANY_GAP]);
    lostMaps.push(...real(numbers.entries).map(entryName));
    numbers = { ...numbers, entries: gapsOf([...numbers.entries, ...lists.flat()]) };
  }
  const fitted = fit([...numbers.entries, ...texts1.entries]);
  const commonMaps = fitted.entries;
  lostMaps.push(...fitted.cut.map(entryName));
  /** The lists of columns that have others than the table's: an empty one stands in `set`, and here is what it holds. */
  const held = new Map<readonly FieldMapping[], readonly Entry[]>();
  const hold = (entries: readonly Entry[]): FieldMapping[] => {
    const mappings: FieldMapping[] = [];
    held.set(mappings, entries);
    return mappings;
  };
  const mapsOf = (own1: Own, of: 'numbers' | 'texts'): FieldProps => {
    const coloured = paints(own1.cell ?? common);
    const mine = own1.maps !== null;
    if (!mine && (coloured === paints(common) || !mapsColour(ours) || (of === 'texts' && unplaced)))
      return {};
    const got = read(own1.maps ?? ours, coloured, of);
    if (anywhere) {
      if (mine) lostMaps.push(...got.lost, ...real(got.entries).map(entryName));
      return {};
    }
    if (mine) {
      unsureMaps.push(...got.unsure);
      lostMaps.push(...got.lost);
      lookMaps.push(...got.look);
      keptLabels.push(...got.labels);
    }
    const before = of === 'numbers' ? numbers : texts1;
    if (got.entries.length === 0 && before.entries.length === 0) return {};
    return { mappings: hold(got.entries) };
  };

  /** What a column shows as its name: an override's, else a transformation's; null for its own. */
  const lostNames: string[] = [];
  const lose = (from: string, to: string): void => {
    if (!lostNames.includes(`${from} → ${to}`)) lostNames.push(`${from} → ${to}`);
  };
  const nameOf = (from: readonly string[], own: Own, given?: string): string | null => {
    const moved = [...s.renamed].findLast(([, had]) => from.includes(had))?.[0];
    const said = own.name ?? (moved === undefined ? null : { text: moved, template: moved });
    const name = said ?? (given === undefined ? null : { text: given, template: given });
    if (name === null || (said !== null && from.includes(name.text))) return null;
    if (name.template === null) {
      lose(from[0] ?? '', name.text);
      return null;
    }
    // A variable in a name stays as it is written.
    if (/\$\{?\w|\[\[\w/.test(name.text))
      s.say('columnOption', { what: `variables in the name ${name.text}` });
    return cps(name.template, MAX_FIELD_NAME);
  };
  const stepsOf = (own: Own): FieldProps => {
    const its = ownSteps.get(own);
    return its === undefined ? {} : { thresholds: its.by };
  };
  /** `set` with Unknown for the values that the column's own steps here leave out, after its mappings or the table's. */
  const withGaps = (own: Own, set: FieldProps): FieldProps => {
    const gaps = ownSteps.get(own)?.gaps ?? [];
    if (gaps.length === 0) return set;
    if (set.mappings === undefined)
      return { ...set, mappings: hold([...commonMaps.filter(isNumbers), ...gaps]) };
    held.set(set.mappings, [...(held.get(set.mappings) ?? []), ...gaps]);
    return set;
  };
  const setOf = (
    name: string | null,
    own: Own,
    unit: PanelVis['unit'],
    of: 'numbers' | 'texts' | null,
  ): FieldProps => ({
    ...(name === null ? {} : { displayName: name }),
    ...(unit === undefined ? {} : { unit }),
    ...(own.decimals === null ? {} : { decimals: own.decimals }),
    ...(own.noValue === null ? {} : { noValue: own.noValue }),
    ...(of === null ? {} : of === 'numbers' ? withGaps(own, mapsOf(own, of)) : mapsOf(own, of)),
    ...stepsOf(own),
  });
  /** The settings of the columns that are no value's, by their id here. */
  const others = new Map<string, FieldProps>();
  const other = (id: string, from: readonly string[], own: Own): void => {
    others.set(id, setOf(nameOf(from, own), { ...own, decimals: null }, undefined, 'texts'));
  };
  const labelled = new Set([
    ...labels,
    ...(stacked ? labelOwn.keys() : []),
    // Rows one after another show every label.
    ...(shared
      ? [...s.renamed.values()].filter((l) => !VALUE.test(l) && FILTER_LABEL.test(l))
      : []),
  ]);
  for (const l of labelled) {
    const mine = labelOwn.get(l) ?? nothing();
    if (l === 'Time' || (mine.hidden && !stacked) || !(several ? s.shownLabel(l) : s.shown(l)))
      continue;
    if (!time && !s.names) other(l, [l, `${l} 1`], mine);
    else {
      const name = nameOf([l, `${l} 1`], mine);
      if (name !== null) lose(l, name);
      const its = textMappings(mine.maps ?? [], { ends });
      lostMaps.push(...its.entries.map(entryName), ...its.lost);
    }
  }
  if (time)
    others.set(
      'Time',
      setOf(nameOf(['Time'], timeOwn), { ...timeOwn, decimals: null }, undefined, null),
    );
  if (s.names && !instant) other('Series', ['Metric', 'Field'], nameOwn);
  const valueSets = values.map((v) => {
    const from = calculated ? (s.named.get(v.reducer ?? 'last') ?? [v.name]) : [v.name];
    const name =
      v.own.hidden || !s.shown(v.name)
        ? null
        : nameOf(from, v.own, v.reducer === null ? undefined : s.given.get(v.reducer));
    // Over time a query has a column for each series, and several queries can share one column.
    if (name !== null && (time || shared)) lose(v.name, name);
    return setOf(time || shared ? null : name, v.own, ownUnit(v.own), 'numbers');
  });
  /** What the queries that share one column all say of it; the rest is named. */
  const agreed: FieldProps = Object.fromEntries(
    Object.entries(valueSets[0] ?? {}).filter(([k, v]) =>
      valueSets.every((x) => JSON.stringify(x[k as keyof FieldProps]) === JSON.stringify(v)),
    ),
  );
  if (shared) {
    const what = (['decimals', 'noValue'] as const).filter(
      (k) => agreed[k] === undefined && valueSets.some((x) => x[k] !== undefined),
    );
    if (what.length > 0) s.say('columnOption', { what: what.join(', ') });
    // One column has one set of steps, whichever query its value is of.
    if (agreed.thresholds === undefined && ownSteps.size > 0)
      s.say('columnThresholds', { columns: coloured.map((v) => v.name).join(', ') });
    delete agreed.mappings;
    const sets = valueSets.map((x) => (x.mappings === undefined ? null : held.get(x.mappings)));
    if (new Set(sets.map((x) => JSON.stringify(x))).size > 1) {
      lostMaps.push(...sets.flatMap((x) => real(x ?? numbers.entries).map(entryName)));
      const gaps = gapsOf(sets.flatMap((x) => x ?? numbers.entries));
      if (numbers.entries.length > 0 || gaps.length > 0) agreed.mappings = hold(gaps);
    } else if (valueSets[0]?.mappings !== undefined) agreed.mappings = valueSets[0].mappings;
  }
  /** What of a column's mappings gives it a colour. */
  const coloursOf = ({ mappings }: FieldProps, before: readonly Entry[]): boolean =>
    ((mappings === undefined ? undefined : held.get(mappings)) ?? before).some(
      (e) => e.colour !== '',
    );
  const sets = shared ? [agreed] : [...valueSets, ...others.values()];
  /** What judges the columns whose settings are `some`. */
  const judgesOf = (some: readonly FieldProps[]): Judges => {
    const mine = some.map((x) => [...ownSteps.values()].find((y) => y.by === x.thresholds));
    return {
      thresholds: [
        ...(thresholds === undefined ? [] : [thresholds]),
        ...mine.flatMap((x) => (x === undefined ? [] : [x.by])),
      ],
      steps: [colourSteps(defaults), ...mine.flatMap((x) => (x === undefined ? [] : [x.steps]))],
    };
  };
  const painted1 = paintMappings({
    lists: [commonMaps, ...held.values()],
    kind: 'table',
    judges: [
      judgesOf(sets.filter((x) => x.mappings === undefined)),
      ...[...held.keys()].map((k) => judgesOf(sets.filter((x) => x.mappings === k))),
    ],
  });
  const [tableMaps = [], ...columnMaps] = painted1?.lists ?? [];
  const finals = new Map([...held.keys()].map((k, i) => [k, columnMaps[i] ?? []]));
  const finished = (set: FieldProps): FieldProps => {
    if (set.mappings === undefined) return set;
    const mappings = [...(finals.get(set.mappings) ?? [])];
    const rest = { ...set };
    delete rest.mappings;
    // An empty list takes the table's away, if it has any.
    return mappings.length > 0 || tableMaps.length > 0 ? { ...set, mappings } : rest;
  };
  for (const n of painted1?.notes ?? []) s.say(n.code, n.args);
  lostMaps.push(...(painted1?.cut ?? []));
  if (lostMaps.length > 0) s.say('mappings', lostArgs(lostMaps));
  if (unsureMaps.length > 0) s.say('mappedReleases', { what: unsureMaps.join(', ') });
  if (lookMaps.length > 0) s.say('mappedLook', { what: [...new Set(lookMaps)].join(', ') });
  if (keptLabels.length > 0)
    s.notes.push(
      note('mappedLabels', `${at}/fieldConfig/defaults/mappings`, {
        what: [...new Set(keptLabels)].join(', '),
      }),
    );
  const alike = sharedColours(painted1?.colours ?? []);
  if (alike !== null) s.say('coloursShared', alike);
  if (time && (timeOwn.unit ?? '').startsWith('time:'))
    s.say('columnOption', { what: `date as ${timeOwn.unit ?? ''}` });
  // A name for something that isn't a column here.
  for (const [to, from] of s.renamed)
    if (
      !VALUE.test(from) &&
      from !== 'Time' &&
      !FILTER_LABEL.test(from.replace(/ 1$/, '')) &&
      s.shown(from)
    )
      lose(from, to);
  if (lostNames.length > 0) s.say('columnNames', { names: lostNames.join(', ') });
  if (own(rec(raw, 'options'), 'showHeader') === false || own(raw, 'showHeader') === false)
    s.say('columnOption', { what: 'showHeader' });

  const footer = rec(raw, 'options', 'footer');
  const sum = flag(footer, 'show') ? word(list(footer, 'reducer')[0]) || 'none' : '';
  const foot = (OPTION_VALUES.footer as readonly string[]).find(
    (f) => f === (reducerOf(sum) ?? sum),
  );
  if (sum !== '' && (foot === undefined || list(footer, 'reducer').length > 1))
    s.say('columnOption', { what: `footer ${list(footer, 'reducer').map(word).join(', ')}` });
  const sorts = [
    ...s.sort,
    ...list(raw, 'options', 'sortBy').map((x) => ({
      name: s.first(text(x, 'displayName')),
      desc: flag(x, 'desc'),
    })),
  ];
  const oldSort = number(raw, 'sort', 'col');
  if (oldSort !== null) s.say('columnOption', { what: `sort ${String(oldSort)}` });

  if (time) {
    // One row for each moment, whose columns are the series: the source's label columns are in their names.
    s.say('timeRows');
    const hidden = [...labelOwn].filter(([l, o]) => o.hidden || !s.shown(l)).map(([l]) => l);
    if (timeOwn.hidden || !s.shown('Time')) hidden.unshift('Time');
    for (const v of values) if (v.own.hidden || !s.shown(v.name)) hidden.push(v.name);
    const gone = hidden.map((h) => `hidden ${h}`);
    if (!several && s.join !== null && s.join !== 'Time') gone.push(`joined by ${s.join}`);
    if (gone.length > 0) s.say('timeTable', { what: gone.join(', ') });
    const owns = [...labelOwn.values(), timeOwn, ...values.map((v) => v.own)];
    const by = sorts.map((x) => x.name).filter((x) => x !== 'Time');
    const look = [
      ...(s.order.size > 0 ? ['order'] : []),
      ...(owns.some((o) => o.width !== null) ? ['width'] : []),
      ...(owns.some((o) => o.align !== null) ? ['align'] : []),
      ...(owns.some((o) => o.cell !== null) || common !== null ? ['cells'] : []),
      ...(foot === undefined ? [] : [`footer ${foot}`]),
      ...(by.length > 0 ? [`sort ${by.join(', ')}`] : []),
    ];
    if (look.length > 0) s.say('columnOption', { what: look.join(', ') });
  } else if (
    overTime &&
    !calculated &&
    s.group === null &&
    s.shownLabel('Time') &&
    !timeOwn.hidden
  ) {
    s.say('columnOption', { what: 'column Time' });
  }

  /** Our id of a column of the source, in a part that has these queries. */
  const idsOf = (refs: ReadonlyMap<string, QueryRef>): ((name: string) => string | null) => {
    const multi = refs.size > 1;
    const reducers: readonly Reducer[] = s.reducers.length > 0 ? s.reducers : ['last'];
    const head = instant ? 'Value' : REDUCER_IDS[reducers[0] ?? 'last'];
    return (name) => {
      if (calculated) {
        const v = values.find(
          (x) => x.name === name || s.named.get(x.reducer ?? 'last')?.includes(name),
        );
        const id = v === undefined ? null : instant ? 'Value' : REDUCER_IDS[v.reducer ?? 'last'];
        if (id !== null) return id;
        // One value column is enough to be meant by the plain name.
        return VALUE.test(name) ? head : null;
      }
      const m = VALUE.exec(name);
      if (m === null) {
        const l = name.replace(/ 1$/, '');
        return labels.has(l) ? l : null;
      }
      if (m[1] === undefined) return multi && joinBy.length > 0 ? null : head;
      const ref = refs.get(m[1]);
      if (ref === undefined) return null;
      return multi && joinBy.length > 0 ? `${head} #${ref}` : head;
    };
  };

  const ownOverrides = (refs: ReadonlyMap<string, QueryRef>): FieldOverride[] => {
    const idOf = idsOf(refs);
    const out = [...others].map(([id, set]): FieldOverride => ({
      match: { by: 'name', name: id },
      set,
    }));
    const add = (id: string, { displayName, ...rest }: FieldProps): void => {
      // The built-in header says it already.
      const named =
        displayName === undefined || displayName === id ? rest : { displayName, ...rest };
      out.push({ match: { by: 'name', name: id }, set: named });
    };
    values.forEach((v, i) => {
      if (!v.of(refs)) return;
      const set = shared ? agreed : (valueSets[i] ?? {});
      const ref = refs.get(v.source ?? '');
      const id = idOf(v.name);
      if (time)
        out.push({
          match:
            refs.size > 1 && ref !== undefined
              ? { by: 'query', ref }
              : { by: 'type', type: 'number' },
          set,
        });
      else if (id === null) return;
      // Joined, each query has a column of its own for each calculation.
      else if (calculated && refs.size > 1 && joinBy.length > 0)
        for (const r of refs.values()) add(`${id} #${r}`, set);
      else add(id, set);
    });
    const seen = new Set<string>();
    return out
      .map((o) => ({ ...o, set: finished(o.set) }))
      .filter((o) => {
        const key = JSON.stringify(o.match);
        if (Object.keys(o.set).length === 0 || seen.has(key)) return false;
        seen.add(key);
        return true;
      });
  };

  const part = (refs: ReadonlyMap<string, QueryRef>): VisOptions => {
    const multi = refs.size > 1;
    const idOf = idsOf(refs);
    const columns = new Map<string, Column>();
    const place = (name: string): Column | null => {
      const id = idOf(name);
      if (id === null || Array.from(id).length > TABLE_LIMITS.fieldRunes) return null;
      const have = columns.get(id) ?? { field: id };
      columns.set(id, have);
      return have;
    };
    if (!time) {
      for (const [name] of [...s.order].sort((a, b) => a[1] - b[1])) if (s.shown(name)) place(name);
      for (const l of labels) {
        const shown = several ? s.shownLabel(l) : s.shown(l);
        const mine = labelOwn.get(l) ?? nothing();
        // A text in colour needs no setting: a cell of type Auto has it.
        const cell = mine.cell ?? common;
        const ground =
          cell?.type === 'colorBackground' && coloursOf(others.get(l) ?? {}, texts1.entries);
        const c =
          shown && mine.width === null && mine.align === null && !mine.hidden && !ground
            ? null
            : place(l);
        if (c === null) continue;
        if (!shown || mine.hidden) c.hidden = true;
        if (mine.width !== null) c.width = mine.width;
        if (mine.align != null) c.align = mine.align;
        if (ground && c.hidden !== true) c.cell = { ...cell };
      }
      for (const [i, v] of values.entries()) {
        if (!v.of(refs)) continue;
        const maps = coloursOf(shared ? agreed : (valueSets[i] ?? {}), numbers.entries);
        const shown = s.shown(v.name) && !v.own.hidden;
        const cell = v.own.cell ?? common;
        const useful =
          cell != null &&
          (!COLOURED.has(cell.type) ||
            thresholds !== undefined ||
            (shared ? agreed : valueSets[i])?.thresholds !== undefined ||
            maps ||
            cell.type === 'gauge');
        if (shown && !useful && v.own.width === null && v.own.align === null && foot === undefined)
          continue;
        const c = place(v.name);
        if (c === null) continue;
        if (!shown) c.hidden = true;
        if (useful) c.cell = { ...cell };
        if (v.own.width !== null) c.width = v.own.width;
        if (v.own.align != null) c.align = v.own.align;
        if (foot !== undefined) c.footer = foot as NonNullable<Column['footer']>;
      }
    }
    const sort = sorts.flatMap((x) => {
      const field = time ? (x.name === 'Time' ? 'Time' : null) : idOf(x.name);
      return field === null ? [] : [{ field, dir: x.desc ? ('desc' as const) : ('asc' as const) }];
    });
    const seen = new Set<string>();
    const keys = sort
      .filter((k) => !seen.has(k.field) && seen.add(k.field))
      .slice(0, TABLE_LIMITS.sorts);
    // A column that was placed only for its order says nothing when nothing is out of order.
    const cols = [...columns.values()];
    return {
      ...(instant ? { queryType: 'instant' } : {}),
      ...(time ? { rows: 'time' } : {}),
      ...(s.names && !instant ? { labels: 'name' } : {}),
      ...(s.reducers.length > 0 && !instant ? { reducers: [...s.reducers] } : {}),
      ...(multi && joinBy.length > 0 ? { joinBy } : {}),
      ...(cols.length > 0 ? { columns: cols.slice(0, TABLE_LIMITS.columns) } : {}),
      ...(keys.length > 0 ? { sort: keys } : {}),
    };
  };
  if (
    sorts.some(
      (x) =>
        !time &&
        x.name !== '' &&
        x.name !== 'Time' &&
        !VALUE.test(x.name) &&
        !labels.has(x.name) &&
        !values.some((v) => v.name === x.name),
    )
  ) {
    s.say('sortDropped', { columns: line(sorts.map((x) => x.name).join(', '), 200) });
  }
  if ((number(raw, 'options', 'frameIndex') ?? 0) > 0 && !several)
    s.say('columnOption', { what: 'frameIndex' });
  return {
    ...(panelUnit === undefined ? {} : { unit: panelUnit }),
    ...(thresholds === undefined ? {} : { thresholds }),
    ...(tableMaps.length === 0 ? {} : { mappings: tableMaps }),
    part,
    overrides: ownOverrides,
    notes: s.notes,
  };
}
