/** A source panel's options as those of its kind here (#888 M3; VIZ-056, T27 §4.5, T22 §6.1). Pure. */
import type { PanelVis, VisOptions } from '../api/types';
import { DEFAULT_COLUMNS } from '../boards/legend';
import { LEGEND_COLUMNS } from '../boards/spec';
import { HIST_BINS, OPTION_VALUES } from '../boards/options';
import { FILTER_LABEL } from '../state/boardParams';
import type { MappedColour, ValueMapping } from '../engine/api';
import { importSpecialMapping, MAX_MAPPINGS, MAX_MAPPING_TEXT } from '../vis/valueMappings';
import { clamp, flag, isRec, line, list, number, own, rec, text, type Rec } from './json';
import { styleOf } from './lineStyle';
import { note, type Note, type NoteCode } from './report';
import { reducerOf } from './tables';
import { COLOUR_TOKENS, type ColourToken } from '../boards/fields';
import { mappedTokens, sharedColours } from './colours';
import { type Ends, isPale } from './mappings';
import { colourState } from './thresholds';

type LegendSort = NonNullable<NonNullable<PanelVis['legend']>['sort']>;
type Mutable<T> = { -readonly [K in keyof T]: T[K] };
export type Options = Mutable<VisOptions>;

/** Collects the notes of one panel. */
export class Notes {
  readonly all: Note[] = [];
  readonly at: string;

  constructor(at: string) {
    this.at = at;
  }
  say(code: NoteCode, args?: Readonly<Record<string, string | number>>): void {
    this.all.push(note(code, this.at, args));
  }
}

const one = <T extends string>(set: readonly T[], v: unknown): T | undefined =>
  set.find((x) => x === v);
/** The same of the member `k`, with a note when it says something that we lack. */
function pick<T extends string>(set: readonly T[], o: Rec, k: string, n: Notes): T | undefined {
  const v = text(o, k);
  const got = one(set, v);
  if (got === undefined && v !== '' && v !== 'auto' && v !== 'none')
    n.say('lineOption', { what: `${k} ${v}` });
  return got;
}

interface SourceLegend {
  readonly mode: 'table' | 'list' | 'hidden';
  readonly placement: 'bottom' | 'right';
  readonly calcs: readonly string[];
}

function sourceLegend(l: Rec): SourceLegend {
  const mode = text(l, 'displayMode');
  const off = own(l, 'showLegend') === false || own(l, 'isVisible') === false || mode === 'hidden';
  const table = mode === 'table' || (mode === '' && flag(l, 'asTable'));
  return {
    mode: off ? 'hidden' : table ? 'table' : 'list',
    placement: text(l, 'placement') === 'right' ? 'right' : 'bottom',
    calcs: list(l, 'calcs').filter((c): c is string => typeof c === 'string'),
  };
}

/** Says which of the values of a legend are none of `shown`. */
function lostValues(calcs: readonly string[], shown: readonly string[], n: Notes): void {
  const other = calcs.filter((c) => !shown.includes(reducerOf(c) ?? ''));
  if (other.length > 0) n.say('legendValues', { values: other.join(', ') });
}

/**
 * The legend of a kind that has one of its own: a list or a table, with the values that ours shows. A pie's stands
 * beside it as the source's at the right does; the others' is below.
 */
export function legendOf(options: Rec, n: Notes, kind: 'pie' | 'bars'): PanelVis['legend'] {
  const l = rec(options, 'legend');
  if (Object.keys(l).length === 0) return { mode: 'list', placement: 'bottom', value: 'none' };
  const { mode, placement, calcs } = sourceLegend(l);
  if (mode === 'hidden') return { mode };
  if (mode === 'table') {
    lostValues(calcs, DEFAULT_COLUMNS, n);
    if (placement === 'right' && kind !== 'pie') n.say('legendPlace');
    return { mode };
  }
  lostValues(calcs, ['last'], n);
  return { mode, placement, value: calcs.some((c) => reducerOf(c) === 'last') ? 'last' : 'none' };
}

/** What the source calls the columns that it can sort a legend's table by. */
const SORTED_BY: Readonly<Record<string, LegendSort['by']>> = {
  Name: 'series',
  Min: 'min',
  Mean: 'mean',
  Max: 'max',
  Last: 'last',
  'Last *': 'last',
};

/**
 * The legend of a time chart: a list, or a table with its place, its values and its sort (board spec v41). A table
 * without values that we have is the list of the names, at the same place.
 */
export function chartLegendOf(options: Rec, n: Notes): PanelVis['legend'] {
  const l = rec(options, 'legend');
  const { mode, placement, calcs } = sourceLegend(l);
  const name = text(l, 'sortBy');
  if (mode === 'hidden') return { mode };
  const columns = LEGEND_COLUMNS.filter((c) => calcs.some((x) => reducerOf(x) === c));
  const by = Object.hasOwn(SORTED_BY, name) ? SORTED_BY[name] : undefined;
  // The source sorts its table alone, and by a column that it shows.
  const sorts = mode === 'table' && by !== undefined && (by === 'series' || columns.includes(by));
  if (name !== '' && !sorts) n.say('lineOption', { what: `legend.sortBy ${line(name, 60)}` });
  const sort: { sort?: LegendSort } = sorts
    ? { sort: { by, order: flag(l, 'sortDesc') ? 'desc' : 'asc' } }
    : {};
  if (mode === 'list') return legendOf(options, n, 'bars');
  lostValues(calcs, LEGEND_COLUMNS, n);
  if (columns.length === 0) return { mode: 'list', placement, value: 'none', ...sort };
  return {
    mode,
    ...(placement === 'right' ? { placement } : {}),
    ...(columns.join() === DEFAULT_COLUMNS.join() ? {} : { columns }),
    ...sort,
  };
}

/** A time chart's options: its style, and what its tooltip shows. */
export function lineOptions(raw: Rec, n: Notes): Options {
  const o: Options = styleOf(rec(raw, 'fieldConfig', 'defaults', 'custom'), (k, says, rank) => {
    if (rank === 'look') n.say('lineOption', { what: `${k} ${says}` });
    else n.say('overrideValues', { count: 1, what: `${k} ${says}` });
  });
  const tip = rec(raw, 'options', 'tooltip');
  const mode = { single: 'single', multi: 'all', none: 'hidden' }[text(tip, 'mode')];
  const sort = one(OPTION_VALUES.tooltipSort, text(tip, 'sort'));
  if (mode !== undefined || sort !== undefined) {
    o.tooltip = {
      ...(mode === undefined ? {} : { mode: mode as 'single' | 'all' | 'hidden' }),
      ...(sort === undefined ? {} : { sort }),
    };
  }
  return o;
}

export interface Reduced {
  readonly reducer: NonNullable<VisOptions['reducer']>;
  readonly notes: readonly NoteCode[];
}

/** The one value of each series that a kind shows. `instant`: each has one sample. */
export function reducer(
  options: Rec,
  instant: boolean,
  n: Notes,
): NonNullable<VisOptions['reducer']> {
  const r = rec(options, 'reduceOptions');
  const calcs = list(r, 'calcs').filter((c): c is string => typeof c === 'string');
  const name = calcs[0] ?? 'lastNotNull';
  const got = reducerOf(name);
  if (flag(r, 'values')) n.say('allValues');
  const fields = text(r, 'fields');
  if (fields !== '' && fields !== '/.*/') n.say('fieldFilter', { fields });
  if (calcs.length > 1) n.say('reducer', { reducer: calcs.join(', ') });
  if (got === null) {
    if (!instant) n.say('reducer', { reducer: name });
    return 'last';
  }
  // Of a range query these depend on how many points are asked for, thus on the step.
  if ((got === 'sum' || got === 'count') && !instant) n.say('reducerPoints', { reducer: name });
  return got;
}

const span = (d: Rec): { min?: number; max?: number } => {
  const [min, max] = [number(d, 'min'), number(d, 'max')];
  return {
    ...(min === null ? {} : { min }),
    ...(max === null || (min !== null && min >= max) ? {} : { max }),
  };
};

export function statOptions(raw: Rec, single: boolean, instant: boolean, n: Notes): Options {
  const o = rec(raw, 'options');
  const colour = text(o, 'colorMode');
  const text1 = text(o, 'textMode');
  const names = { value: 'value', value_and_name: 'valueAndName', name: 'name' }[text1];
  let textMode = names as Options['textMode'] | undefined;
  if (!single && textMode === 'value') {
    textMode = undefined;
    n.say('statOption', { what: 'textMode value' });
  }
  if (text1 === 'none') n.say('statOption', { what: 'textMode none' });
  if (colour === 'background_solid') n.say('statOption', { what: `colorMode ${colour}` });
  if (flag(o, 'showPercentChange')) n.say('statOption', { what: 'showPercentChange' });
  const orientation = one(['horizontal', 'vertical'] as const, text(o, 'orientation'));
  return {
    reducer: reducer(o, instant, n),
    sort: 'none',
    ...(orientation === undefined ? {} : { orientation }),
    ...span(rec(raw, 'fieldConfig', 'defaults')),
    layout: single ? 'single' : 'grid',
    colourMode:
      colour === 'none' ? 'none' : colour.startsWith('background') ? 'background' : 'value',
    ...(textMode === undefined ? {} : { textMode }),
    graphMode: text(o, 'graphMode') === 'none' ? 'none' : 'sparkline',
  };
}

export function gaugeOptions(raw: Rec, instant: boolean, n: Notes): Options {
  const o = rec(raw, 'options');
  const d = rec(raw, 'fieldConfig', 'defaults');
  const s = span(d);
  if (
    (s.min === undefined || s.max === undefined) &&
    !['percent', 'percentunit'].includes(text(d, 'unit'))
  )
    n.say('gaugeScale');
  return {
    reducer: reducer(o, instant, n),
    sort: 'none',
    ...s,
    layout: flag(o, 'single') ? 'single' : 'grid',
    ...(own(o, 'showThresholdMarkers') === false ? { bands: false } : {}),
  };
}

export function barGaugeOptions(raw: Rec, instant: boolean, n: Notes): Options {
  const o = rec(raw, 'options');
  const mode = pick(OPTION_VALUES.bargaugeMode, o, 'displayMode', n);
  return {
    reducer: reducer(o, instant, n),
    sort: 'none',
    orientation: text(o, 'orientation') === 'vertical' ? 'vertical' : 'horizontal',
    ...span(rec(raw, 'fieldConfig', 'defaults')),
    mode: mode ?? 'gradient',
    ...(own(o, 'showUnfilled') === false ? { track: false } : {}),
  };
}

/** `labels`: of the rows of the one table that the bars are; null when they are series. */
export function barChartOptions(
  raw: Rec,
  instant: boolean,
  n: Notes,
  labels: readonly string[] | null,
): Options {
  const o = rec(raw, 'options');
  const x = text(o, 'xField');
  const series = flag(o, 'bySeries');
  if (series) n.say('barsBySeries');
  const stacking = text(o, 'stacking');
  if (stacking === 'normal' || stacking === 'percent') n.say('unstacked');
  if (x === '' && !series) n.say('barsBySeries');
  // A field for the bars that is their one label. Any other is time, no field at all, or has several bars.
  const by = labels?.includes(x) === true && FILTER_LABEL.test(x);
  if (x !== '' && !(by && labels.length === 1)) n.say('barsField', { field: x });
  return {
    reducer: reducer(o, instant, n),
    sort: 'none',
    ...(by ? { categoryBy: x } : {}),
    orientation: text(o, 'orientation') === 'horizontal' ? 'horizontal' : 'vertical',
    ...(text(o, 'showValue') === 'never' ? { valueLabels: false } : {}),
    ...span(rec(raw, 'fieldConfig', 'defaults')),
  };
}

export function pieOptions(raw: Rec, instant: boolean, n: Notes): Options {
  const o = rec(raw, 'options');
  const shown = list(o, 'displayLabels').filter((x): x is string => typeof x === 'string');
  const label = one(OPTION_VALUES.labels, shown[0]);
  if (shown.length > 1) n.say('pieOption', { what: `displayLabels ${shown.join(', ')}` });
  const sort = { asc: 'valueAsc', none: 'none' }[text(o, 'sort')] ?? 'valueDesc';
  return {
    reducer: reducer(o, instant, n),
    sort: sort as 'valueAsc' | 'none' | 'valueDesc',
    donut: text(o, 'pieType') === 'donut',
    labels: label ?? 'none',
  };
}

export function histogramOptions(raw: Rec, n: Notes): Options {
  const o = rec(raw, 'options');
  const count = number(o, 'bucketCount');
  const size = number(o, 'bucketSize');
  if ((number(o, 'bucketOffset') ?? 0) !== 0)
    n.say('histogramOption', { what: `bucketOffset ${String(number(o, 'bucketOffset'))}` });
  // Ours groups by a label; the source has a histogram for each series unless they are combined.
  if (own(o, 'combine') !== true) n.say('histogramOption', { what: 'combine' });
  if (size !== null && size > 0 && size <= HIST_BINS.maxWidth)
    return { binMode: 'width', binWidth: size };
  if (count !== null && count >= 1) {
    return { binMode: 'count', binCount: Math.round(clamp(count, 1, HIST_BINS.maxCount)) };
  }
  return {};
}

export function logOptions(raw: Rec, n: Notes): Options {
  const o = rec(raw, 'options');
  const dedupe = { exact: 'exact', numbers: 'numbers', signature: 'signature' }[
    text(o, 'dedupStrategy')
  ];
  if (own(o, 'showTime') === false) n.say('logOption', { what: 'showTime' });
  for (const k of ['showLabels', 'showCommonLabels'])
    if (flag(o, k)) n.say('logOption', { what: k });
  return {
    wrap: flag(o, 'wrapLogMessage'),
    order: text(o, 'sortOrder') === 'Ascending' ? 'oldest' : 'newest',
    prettify: flag(o, 'prettifyLogMessage'),
    ...(dedupe === undefined ? {} : { dedupe: dedupe as 'exact' | 'numbers' | 'signature' }),
  };
}

const CALM: readonly ColourToken[] = ['series-1', 'series-4', 'series-5', 'series-7'];

/**
 * The colours of a state timeline's mappings, `sources`, '' for none: states, or for those that mean none series colours
 * that nobody reads as trouble or as healthy, each its own while there is one.
 */
function mappedColours(sources: readonly string[], n: Notes): MappedColour[] {
  const hued = [...new Set(sources)].filter((c) => !colourState(c).sure && !isPale(c) && c !== '');
  const tokens = new Map(mappedTokens(hued, []));
  // One without a colour is a state of its own all the same; white is one colour.
  const names = sources.map((c, i) => (c === '' ? `without a colour ${String(i)}` : c));
  for (const name of names) {
    if (tokens.has(name) || colourState(name).sure) continue;
    const taken = [...tokens.values()];
    const free = CALM.find((t) => !taken.includes(t)) ?? CALM[taken.length % CALM.length];
    tokens.set(name, free ?? 'series-1');
  }
  const alike = sharedColours([...tokens].map(([source, token]) => ({ source, token })));
  if (alike !== null) n.say('coloursShared', alike);
  return names.map((name) => {
    const { state, sure } = colourState(name);
    if (sure) return { role: 'state', state };
    return { role: 'series', index: COLOUR_TOKENS.indexOf(tokens.get(name) ?? 'series-1') };
  });
}

/** A state timeline's mappings; null for one that can't be carried. */
function mappings(xs: readonly unknown[], n: Notes, ends: Ends): ValueMapping[] {
  const out: (Pick<ValueMapping, 'match' | 'text'> & { colour: string; special?: string })[] = [];
  let lost = 0;
  const label = (r: unknown, d: string): string => line(text(r, 'text') || d, MAX_MAPPING_TEXT);
  xs.forEach((m) => {
    const o = rec(m, 'options');
    const type = text(m, 'type');
    if (type === 'value') {
      for (const [k, r] of Object.entries(o)) {
        const v = Number(k);
        if (k.trim() === '' || !Number.isFinite(v) || !isRec(r)) lost += 1;
        else
          out.push({
            match: { kind: 'value', value: v },
            text: label(r, k),
            colour: text(r, 'color'),
          });
      }
    } else if (type === 'range') {
      const colour = text(o, 'result', 'color');
      const { state, sure } = colourState(colour);
      // Where nobody knows the release, a trouble is of the most values and any other of the fewest.
      const open = ends === 'open' || (ends === 'unsure' && sure && state !== 'ok');
      const from = number(o, 'from') ?? (open ? -1e15 : 0);
      const to = number(o, 'to') ?? (open ? 1e15 : 0);
      if (!(from < to)) lost += 1;
      else {
        const name = `${String(from)}–${String(to)}`;
        out.push({
          match: { kind: 'range', from, to },
          text: label(own(o, 'result'), name),
          colour,
        });
        // Our range ends below its upper edge, the source's holds it.
        n.say('stateColours', { what: name });
      }
    } else if (type === 'special') {
      const match = { null: 'null', nan: 'nan', 'null+nan': 'null', true: 'true', false: 'false' }[
        text(o, 'match')
      ];
      const result = own(o, 'result');
      if (match === undefined) lost += 1;
      else
        out.push({
          match: { kind: 'nan' },
          text: label(result, match),
          colour: text(result, 'color'),
          special: match,
        });
    } else if (type !== '') lost += 1;
  });
  if (lost > 0 || out.length > MAX_MAPPINGS)
    n.say('mappings', { count: lost + Math.max(0, out.length - MAX_MAPPINGS) });
  const kept = out.slice(0, MAX_MAPPINGS);
  // No data has the look of its own here, and takes none.
  const isNone = (x: (typeof kept)[number]): boolean => x.special === 'null' || x.special === 'nan';
  const seen = kept.filter((x) => !isNone(x));
  const colours = mappedColours(
    seen.map((x) => x.colour),
    n,
  );
  return kept.map(({ special, colour, match, text: said }): ValueMapping => {
    const { state, sure } = colourState(colour);
    const none: MappedColour = sure ? { role: 'state', state } : { role: 'series', index: 0 };
    const as = colours[seen.findIndex((y) => y.match === match)] ?? none;
    if (special === undefined) return { match, text: said, colour: as };
    const got = importSpecialMapping(special as 'null', said, as);
    if (got.note !== null) n.say('stateColours', { what: `${special} ${colour}` });
    return got.mapping;
  });
}

export function stateOptions(raw: Rec, n: Notes, ends: Ends): Options {
  const o = rec(raw, 'options');
  const got = mappings(list(raw, 'fieldConfig', 'defaults', 'mappings'), n, ends);
  const steps = list(raw, 'fieldConfig', 'defaults', 'thresholds', 'steps');
  if (got.length === 0 || steps.length > 1) n.say('stateColours', { what: 'thresholds' });
  const show = one(OPTION_VALUES.showValues, text(o, 'showValue'));
  const height = number(o, 'rowHeight');
  const per = number(o, 'perPage');
  return {
    ...(got.length === 0 ? {} : { mappings: got }),
    ...(show === undefined ? {} : { showValues: show }),
    ...(height === null ? {} : { rowHeight: clamp(height, 0.5, 1) }),
    ...(per === null ? {} : { perPage: Math.round(clamp(per, 1, 100)) }),
  };
}
