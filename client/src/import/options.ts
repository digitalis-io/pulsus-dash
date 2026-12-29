/** A source panel's options as those of its kind here (#888 M3; VIZ-056, T27 §4.5, T22 §6.1). Pure. */
import type { PanelVis, VisOptions } from '../api/types';
import { DEFAULT_COLUMNS } from '../boards/legend';
import { LEGEND_COLUMNS } from '../boards/spec';
import { HIST_BINS, OPTION_VALUES } from '../boards/options';
import { FILTER_LABEL } from '../state/boardParams';
import type { MappedColour, ValueMapping } from '../engine/api';
import { importSpecialMapping, MAX_MAPPINGS, MAX_MAPPING_TEXT } from '../vis/valueMappings';
import { at, clamp, flag, line, list, number, own, rec, text, type Rec } from './json';
import { styleOf } from './lineStyle';
import { note, type Note, type NoteCode } from './report';
import { reducerOf } from './tables';
import { COLOUR_TOKENS, type ColourToken } from '../boards/fields';
import { mappedTokens, sharedColours } from './colours';
import { entryName, isPale, lostArgs, numberMappings, type Ends, type Entry } from './mappings';
import { colourState, justAbove } from './thresholds';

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

/** The largest number of a mapping. */
const LIMIT = 1e15;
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

/** What a state timeline's mapping of numbers takes: from `from` up to under `to`, so an end that is included is the next double. */
function stateMatches(m: Entry['match']): ValueMapping['match'][] {
  if (m.kind === 'value') return [{ kind: 'value', value: m.value ?? 0 }];
  const from = m.gte ?? (m.gt === undefined ? -LIMIT : justAbove(m.gt));
  const to = m.lt ?? (m.lte === undefined || m.lte >= LIMIT ? LIMIT : justAbove(m.lte));
  // The next one after 0 is 1e-9 here: 0 has a mapping of its own.
  if (m.lte === 0)
    return [
      { kind: 'range', from, to: 0 },
      { kind: 'value', value: 0 },
    ];
  return from < to ? [{ kind: 'range', from, to }] : [];
}

/**
 * `xs` for the reader of numbers: `true` and `false` are 1 and 0 on a state timeline, and one without a text shows what it
 * takes, since a mapping has a text there.
 */
function forStates(xs: readonly unknown[]): unknown[] {
  const said = (r: unknown, d: string): Rec => ({
    ...rec({ r }, 'r'),
    text: text(r, 'text').trim() === '' ? d : text(r, 'text'),
  });
  return xs.map((m): unknown => {
    const o = rec(m, 'options');
    const result = own(o, 'result');
    switch (text(m, 'type')) {
      case 'value':
        return {
          type: 'value',
          options: Object.fromEntries(Object.entries(o).map(([k, r]) => [k, said(r, k)])),
        };
      case 'range': {
        const end = (k: string): string => String(number(o, k) ?? '');
        return {
          ...rec({ m }, 'm'),
          options: { ...o, result: said(result, `${end('from')}–${end('to')}`) },
        };
      }
      case 'special': {
        const match = text(o, 'match');
        if (match !== 'true' && match !== 'false') return m;
        return { type: 'value', options: { [match === 'true' ? '1' : '0']: said(result, match) } };
      }
      default:
        return m;
    }
  });
}

/** A state timeline's mappings. */
function mappings(xs: readonly unknown[], n: Notes, ends: Ends): ValueMapping[] {
  // No data has the look of its own here, whatever its colour is.
  const none = xs.flatMap((m): ValueMapping[] => {
    const match = text(m, 'options', 'match');
    if (text(m, 'type') !== 'special' || !['null', 'nan', 'null+nan'].includes(match)) return [];
    const result = at(m, 'options', 'result');
    const said = line(text(result, 'text') || match, MAX_MAPPING_TEXT);
    const { state, sure } = colourState(text(result, 'color'));
    const colour: MappedColour = sure ? { role: 'state', state } : { role: 'series', index: 0 };
    const got = importSpecialMapping('nan', said, colour);
    if (got.note !== null) n.say('stateColours', { what: `${match} ${text(result, 'color')}` });
    return [got.mapping];
  });
  const numbers = numberMappings(
    forStates(xs).filter(
      (m) => !(text(m, 'type') === 'special' && text(m, 'options', 'match') === 'nan'),
    ),
    { ends },
  );
  const all = numbers.entries
    .filter((e) => e.gap !== true)
    .flatMap((e) => stateMatches(e.match).map((match) => ({ match, e })));
  const head = none.slice(0, 1);
  const kept = all.slice(0, MAX_MAPPINGS - head.length);
  const lost = [...numbers.lost, ...all.slice(kept.length).map((x) => entryName(x.e))];
  if (lost.length > 0) n.say('mappings', lostArgs([...new Set(lost)]));
  if (numbers.unsure.length > 0) n.say('mappedReleases', { what: numbers.unsure.join(', ') });
  if (numbers.look.length > 0) n.say('mappedLook', { what: numbers.look.join(', ') });
  const colours = mappedColours(
    kept.map((x) => x.e.colour),
    n,
  );
  return [
    ...kept.map(({ match, e }, i): ValueMapping => ({
      match,
      text: e.text ?? entryName(e),
      colour: colours[i] ?? { role: 'series', index: 0 },
    })),
    ...head,
  ];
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
