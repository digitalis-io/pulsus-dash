/**
 * A source's table (#888 M5): its transformations as the table's own join, columns, sort and cells. Pure. The
 * source names a column by its label or `Value #A`; here its id is the label, or `Value #A` of an instant
 * and `Last #A` of a range query (`vis/table/model.ts`).
 */
import type { PanelVis, VisOptions } from '../api/types';
import { TABLE_LIMITS, OPTION_VALUES } from '../boards/options';
import type { QueryRef } from '../boards/panelQueries';
import { FILTER_LABEL } from '../state/boardParams';
import { compileRegex, fullMatch } from '../vis/regexVm';
import { flag, isRec, line, list, number, own, rec, text, type Rec } from './json';
import { sameLabels } from './promShape';
import { portable } from './regex';
import { note, type Note, type NoteCode } from './report';
import { fieldThresholds } from './thresholds';
import { importUnit, type UnitResult } from './units';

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
        const keys: string[] = [];
        for (const [k, f] of fields) {
          const name = this.first(k);
          if (text(f, 'operation') === 'groupby') keys.push(name);
          else if (list(f, 'aggregations').length > 0) {
            values.add(name);
            const r = reducerOf(word(list(f, 'aggregations')[0]));
            if (r !== null && VALUE.test(name)) this.reducers = [r];
          }
        }
        this.group = keys;
        this.only = new Set([...keys, ...values]);
        this.say('grouped', { by: keys.join(', ') });
        return;
      }
      case 'reduce': {
        const rs = list(o, 'reducers').map((r) => reducerOf(word(r)));
        this.reducers = [...new Set(rs.filter((r): r is Reducer => r !== null))].slice(
          0,
          TABLE_LIMITS.reducers,
        );
        if (rs.includes(null)) this.say('reducer', { reducer: list(o, 'reducers').join(', ') });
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
}
/** The properties of a column that `settings` reads. */
const READ_PROPERTIES = new Set([
  'unit',
  'custom.width',
  'custom.align',
  'custom.hidden',
  'custom.hideFrom',
  'custom.cellOptions',
  'custom.displayMode',
  'thresholds',
  'displayName',
  'mappings',
]);
const nothing = (): Own => ({
  unit: null,
  cell: null,
  width: null,
  align: null,
  hidden: false,
  steps: false,
});

function width(v: unknown): number | null {
  const n = typeof v === 'number' ? Math.round(v) : 0;
  return n > 0 ? Math.min(Math.max(n, TABLE_LIMITS.minWidth), TABLE_LIMITS.maxWidth) : null;
}
const alignOf = (v: unknown): Column['align'] | null =>
  v === 'left' || v === 'right' || v === 'center' ? v : null;

/** The styles of the oldest tables as overrides. */
function oldStyles(raw: Rec): Rec[] {
  return list(raw, 'styles')
    .filter(isRec)
    .map((s) => {
      const pattern = text(s, 'pattern');
      const re = pattern.startsWith('/') && pattern.lastIndexOf('/') > 0;
      const properties: { id: string; value: unknown }[] = [];
      if (text(s, 'type') === 'hidden') properties.push({ id: 'custom.hidden', value: true });
      if (text(s, 'type') === 'number' && text(s, 'unit') !== '')
        properties.push({ id: 'unit', value: own(s, 'unit') });
      if (text(s, 'alias') !== '' && text(s, 'alias') !== pattern)
        properties.push({ id: 'displayName', value: own(s, 'alias') });
      if ([...list(s, 'valueMaps'), ...list(s, 'rangeMaps')].some((m) => text(m, 'text') !== '')) {
        properties.push({ id: 'mappings', value: [{}] });
      }
      if (own(s, 'link') === true) properties.push({ id: 'links', value: [] });
      if (typeof own(s, 'colorMode') === 'string') properties.push({ id: 'thresholds', value: {} });
      return { matcher: { id: re ? 'byRegexp' : 'byName', options: pattern }, properties };
    });
}

function matches(m: unknown, names: readonly string[]): boolean {
  const o = own(m, 'options');
  if (typeof o !== 'string') return false;
  if (text(m, 'id') === 'byName') return names.includes(o);
  if (text(m, 'id') !== 'byRegexp') return false;
  const p = portable(o);
  const prog = p === null ? null : compileRegex(p);
  return prog !== null && names.some((n) => fullMatch(prog, n));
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
  const oldReducers = list(raw, 'columns').map((c) => reducerOf(text(c, 'value')));
  if (old === 'timeseries_aggregations') {
    s.reducers = [...new Set(oldReducers.filter((r): r is Reducer => r !== null))];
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
  const overrides = [...list(raw, 'fieldConfig', 'overrides'), ...oldStyles(raw)];
  const shownNames = (name: string): string[] => [
    name,
    ...[...s.renamed].filter(([, from]) => from === name).map(([to]) => to),
  ];
  const lostLook: string[] = [];
  const settings = (name: string): Own => {
    const out = nothing();
    for (const o of overrides) {
      if (!matches(own(o, 'matcher'), shownNames(name))) continue;
      for (const p of list(o, 'properties')) {
        const v = own(p, 'value');
        switch (text(p, 'id')) {
          case 'unit':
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
            out.cell = cellOf({ cellOptions: v });
            break;
          case 'custom.displayMode':
            out.cell = cellOf({ displayMode: v });
            break;
          case 'thresholds':
            out.steps = true;
            break;
          case 'displayName':
            if (typeof v === 'string' && v !== name) lostLook.push(`${name} → ${v}`);
            break;
          case 'mappings':
            if (Array.isArray(v) && v.length > 0) s.say('mappings', { count: v.length });
            break;
        }
      }
    }
    return out;
  };
  const rest = overrides
    .flatMap((o) => list(o, 'properties').map((p) => text(p, 'id')))
    .filter((id) => !READ_PROPERTIES.has(id));
  if (rest.length > 0) s.say('columnOption', { what: [...new Set(rest)].join(', ') });
  const valueName = (q: TableQuery): string => (several ? `Value #${q.source}` : 'Value');
  const values = queries.map((q) => ({ q, name: valueName(q), own: settings(valueName(q)) }));
  const shownValues = values.filter((v) => s.shown(v.name) && !v.own.hidden);

  const base = text(defaults, 'unit');
  const units = [...new Set(shownValues.map((v) => v.own.unit ?? base))];
  const plain = units.length > 1;
  if (plain) {
    s.say('columnUnits', {
      units: shownValues.map((v) => `${v.name}: ${v.own.unit ?? (base || 'none')}`).join(', '),
    });
  }
  const unit: UnitResult = plain ? { unit: { id: 'none' } } : importUnit(units[0] ?? base);
  if (unit.note !== undefined) s.say(unit.note.code, unit.note.args);

  const common = cellOf(rec(defaults, 'custom'));
  const coloured = shownValues.filter((v) => COLOURED.has((v.own.cell ?? common)?.type ?? ''));
  let thresholds: PanelVis['thresholds'];
  if (coloured.length > 0) {
    // The table has one set of steps for all its values, so only a table that colours all of them has any.
    if (coloured.length === shownValues.length && shownValues.every((v) => !v.own.steps)) {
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

  const renames = [...s.renamed]
    .filter(([, from]) => s.shown(from) || s.shownLabel(from.replace(/ 1$/, '')))
    .map(([to, from]) => `${from} → ${to}`);
  if (renames.length + lostLook.length > 0)
    s.say('columnNames', { names: [...renames, ...new Set(lostLook)].join(', ') });
  if (own(rec(raw, 'options'), 'showHeader') === false)
    s.say('columnOption', { what: 'showHeader' });

  const footer = rec(raw, 'options', 'footer');
  const sum = flag(footer, 'show') ? word(list(footer, 'reducer')[0]) : '';
  const foot = (OPTION_VALUES.footer as readonly string[]).find(
    (f) => f === (reducerOf(sum) ?? sum),
  );
  const sorts = [
    ...s.sort,
    ...list(raw, 'options', 'sortBy').map((x) => ({
      name: s.first(text(x, 'displayName')),
      desc: flag(x, 'desc'),
    })),
  ];
  const labels = new Set<string>([...joinBy, ...(several ? [] : (all?.[0] ?? []))]);
  for (const k of [...s.hidden, ...s.order.keys(), ...(s.only ?? [])])
    if (!several && !VALUE.test(k) && k !== 'Time') labels.add(k);

  // A column of a single query that only an override names: its width and the like are for that label.
  for (const o of several ? [] : overrides) {
    const name = s.first(text(o, 'matcher', 'options'));
    if (
      text(o, 'matcher', 'id') === 'byName' &&
      name !== 'Time' &&
      FILTER_LABEL.test(name) &&
      !VALUE.test(name)
    )
      labels.add(name);
  }

  const part = (refs: ReadonlyMap<string, QueryRef>): VisOptions => {
    const multi = refs.size > 1;
    const reducers: readonly Reducer[] = s.reducers.length > 0 ? s.reducers : ['last'];
    const head = instant ? 'Value' : REDUCER_IDS[reducers[0] ?? 'last'];
    const idOf = (name: string): string | null => {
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
        const mine = settings(l);
        const c =
          shown && mine.width === null && mine.align === null && !mine.hidden ? null : place(l);
        if (c === null) continue;
        if (!shown || mine.hidden) c.hidden = true;
        if (mine.width !== null) c.width = mine.width;
        if (mine.align != null) c.align = mine.align;
      }
      for (const v of values) {
        if (!refs.has(v.q.source)) continue;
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
      (x) => x.name !== '' && x.name !== 'Time' && !VALUE.test(x.name) && !labels.has(x.name),
    )
  ) {
    s.say('sortDropped', { columns: line(sorts.map((x) => x.name).join(', '), 200) });
  }
  if ((number(raw, 'options', 'frameIndex') ?? 0) > 0 && !several)
    s.say('columnOption', { what: 'frameIndex' });
  return {
    ...(unit.unit === undefined ? {} : { unit: unit.unit }),
    ...(thresholds === undefined ? {} : { thresholds }),
    part,
    notes: s.notes,
  };
}
