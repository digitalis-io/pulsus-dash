/**
 * A source's table (#888 M5): its transformations as the table's own join, columns, sort and cells. Pure. The
 * source names a column by its label or `Value #A`; here its id is the label, or `Value #A` of an instant
 * and `Last #A` of a range query (`vis/table/model.ts`). What a column has of its own (its name, unit,
 * decimals, no-value text) is an override of the table's `vis.fields`, by that id (board spec v36).
 */
import type { FieldOverride, FieldProps, PanelVis, VisOptions } from '../api/types';
import { MAX_FIELD_NAME, MAX_NO_VALUE } from '../boards/fields';
import { TABLE_LIMITS, OPTION_VALUES } from '../boards/options';
import type { QueryRef } from '../boards/panelQueries';
import { FILTER_LABEL } from '../state/boardParams';
import { compileRegex, fullMatch } from '../vis/regexVm';
import { dateOf } from '../vis/units';
import { cps, decimalsOf, displayTemplate, mappingsOf } from './fieldConfig';
import { flag, isRec, line, list, number, own, rec, text, type Rec } from './json';
import { sameLabels } from './promShape';
import { portable } from './regex';
import { note, type Note, type NoteCode } from './report';
import { fieldThresholds } from './thresholds';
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
  steps: boolean;
  /** Its display name: as a template, or null when the file's can't be one. */
  name: { readonly text: string; readonly template: string | null } | null;
  decimals: number | null;
  noValue: string | null;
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
  steps: false,
  name: null,
  decimals: null,
  noValue: null,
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
        const maps = [...list(s, 'valueMaps'), ...list(s, 'rangeMaps')];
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
  const settings = (...names: string[]): Own => {
    const out = nothing();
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
            break;
          case 'thresholds':
            out.steps = true;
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
            if (typeof v === 'string' && v !== '') out.noValue = cps(v, MAX_NO_VALUE);
            break;
          case 'mappings': {
            const m = mappingsOf(Array.isArray(v) ? (v as unknown[]) : []);
            if (m.noValue !== null) out.noValue = cps(m.noValue, MAX_NO_VALUE);
            if (m.others > 0) s.say('mappings', { count: m.others });
            break;
          }
        }
      }
    }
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
  for (const l of new Set((all ?? []).flat())) if (!labels.has(l)) matcher.of([l, `${l} 1`]);
  const timeOwn = settings('Time');
  const nameOwn = calculated ? settings('Metric', 'Field') : nothing();
  const texts = [...labelOwn, ['Time', timeOwn] as const, ['Metric', nameOwn] as const];
  const painted = texts.filter(([, o]) => o.steps || COLOURED.has(o.cell?.type ?? ''));
  if (painted.length > 0)
    s.say('columnThresholds', { columns: painted.map(([name]) => name).join(', ') });
  for (const o of overrides) {
    if (matcher.used.has(o) || o.properties.length === 0) continue;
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

  const custom = rec(defaults, 'custom');
  const common = cellOf(custom);
  if (common === null)
    unknownCell(text(custom, 'cellOptions', 'type') || text(custom, 'displayMode'));
  const coloured = shownValues.filter((v) => COLOURED.has((v.own.cell ?? common)?.type ?? ''));
  let thresholds: PanelVis['thresholds'];
  if (coloured.length > 0) {
    // The table has one set of steps for all its values, so only a table that colours all of them has any.
    const mode = text(defaults, 'color', 'mode');
    const byState = mode === '' || mode === 'thresholds';
    if (
      byState &&
      coloured.length === shownValues.length &&
      shownValues.every((v) => !v.own.steps)
    ) {
      const got = fieldThresholds(defaults, false);
      thresholds = got.thresholds;
      for (const c of got.codes) s.say(c);
    } else s.say('columnThresholds', { columns: coloured.map((v) => v.name).join(', ') });
  } else if (values.some((v) => v.own.steps)) {
    s.say('columnThresholds', {
      columns: values
        .filter((v) => v.own.steps)
        .map((v) => v.name)
        .join(', '),
    });
  }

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
  const setOf = (name: string | null, own: Own, unit: PanelVis['unit']): FieldProps => ({
    ...(name === null ? {} : { displayName: name }),
    ...(unit === undefined ? {} : { unit }),
    ...(own.decimals === null ? {} : { decimals: own.decimals }),
    ...(own.noValue === null ? {} : { noValue: own.noValue }),
  });
  /** The settings of the columns that are no value's, by their id here. */
  const others = new Map<string, FieldProps>();
  const other = (id: string, from: readonly string[], own: Own): void => {
    others.set(id, setOf(nameOf(from, own), { ...own, decimals: null }, undefined));
  };
  const labelled = new Set([
    ...labels,
    // Rows one after another show every label.
    ...(shared
      ? [...s.renamed.values()].filter((l) => !VALUE.test(l) && FILTER_LABEL.test(l))
      : []),
  ]);
  for (const l of labelled) {
    const mine = labelOwn.get(l) ?? nothing();
    if (l === 'Time' || mine.hidden || !(several ? s.shownLabel(l) : s.shown(l))) continue;
    if (!time && !s.names) other(l, [l, `${l} 1`], mine);
    else {
      const name = nameOf([l, `${l} 1`], mine);
      if (name !== null) lose(l, name);
    }
  }
  if (time) other('Time', ['Time'], timeOwn);
  if (s.names && !instant) other('Series', ['Metric', 'Field'], nameOwn);
  const valueSets = values.map((v) => {
    const from = calculated ? (s.named.get(v.reducer ?? 'last') ?? [v.name]) : [v.name];
    const name =
      v.own.hidden || !s.shown(v.name)
        ? null
        : nameOf(from, v.own, v.reducer === null ? undefined : s.given.get(v.reducer));
    // Over time a query has a column for each series, and several queries can share one column.
    if (name !== null && (time || shared)) lose(v.name, name);
    return setOf(time || shared ? null : name, v.own, ownUnit(v.own));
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
  }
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
    return out.filter((o) => {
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
        const c =
          shown && mine.width === null && mine.align === null && !mine.hidden ? null : place(l);
        if (c === null) continue;
        if (!shown || mine.hidden) c.hidden = true;
        if (mine.width !== null) c.width = mine.width;
        if (mine.align != null) c.align = mine.align;
      }
      for (const v of values) {
        if (!v.of(refs)) continue;
        const shown = s.shown(v.name) && !v.own.hidden;
        const cell = v.own.cell ?? common;
        const useful =
          cell != null &&
          (!COLOURED.has(cell.type) || thresholds !== undefined || cell.type === 'gauge');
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
    part,
    overrides: ownOverrides,
    notes: s.notes,
  };
}
