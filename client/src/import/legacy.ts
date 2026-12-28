/**
 * The oldest panel kinds rewritten as the current ones (#888 M2): the old graph, the single stat, the pie plugin
 * and the first gauges. Each has defaults of its own for what its file leaves out.
 */
import { flag, isRec, list, number, own, rec, text, type Rec } from './json';
import { graphThresholds, listThresholds, type ThresholdResult } from './thresholds';

export interface Modern {
  readonly type: string;
  readonly raw: Rec;
  /** The thresholds of a kind that has them outside its field configuration. */
  readonly thresholds?: ThresholdResult;
  /** Members that have no place, by name. */
  readonly lost: readonly string[];
  /** Its entry in `OLD` of `settings.ts`: a kind with its settings beside `type`. */
  readonly old?: string;
}

const REDUCERS: Readonly<Record<string, string>> = {
  current: 'lastNotNull',
  avg: 'mean',
  total: 'sum',
  min: 'min',
  max: 'max',
  first: 'firstNotNull',
  name: 'last',
};
const reducerOf = (s: string): string => REDUCERS[s] ?? s;

/** Legend values in the old form, `{ values: true, current: true }`. */
function legendOf(l: Rec): Rec {
  const calcs = ['min', 'max', 'avg', 'current', 'total'].filter((k) => flag(l, k)).map(reducerOf);
  return {
    showLegend: own(l, 'show') !== false,
    displayMode: flag(l, 'alignAsTable') ? 'table' : 'list',
    placement: flag(l, 'rightSide') ? 'right' : 'bottom',
    calcs: flag(l, 'values') ? calcs : [],
  };
}

/** The columns of an old graph's legend by the name that the current form sorts by. */
const SORT_NAMES: Readonly<Record<string, string>> = {
  min: 'Min',
  max: 'Max',
  avg: 'Mean',
  current: 'Last',
};
/**
 * What an old graph sorts its legend table by, in the current form; null when it isn't sorted, or not by a column
 * that the table shows, or draws bars by series or a histogram.
 */
export function graphSort(raw: Rec): string | null {
  const l = rec(raw, 'legend');
  const by = text(l, 'sort');
  const time = !['series', 'histogram'].includes(text(raw, 'xaxis', 'mode'));
  const shown = flag(l, 'alignAsTable') && flag(l, 'values') && by !== '' && flag(l, by);
  return time && shown && Object.hasOwn(SORT_NAMES, by) ? (SORT_NAMES[by] ?? null) : null;
}

const limit = (y: unknown): Record<string, number> => ({
  ...(number(y, 'min') === null ? {} : { min: number(y, 'min') ?? 0 }),
  ...(number(y, 'max') === null ? {} : { max: number(y, 'max') ?? 0 }),
});

const NULLS: Readonly<Record<string, unknown>> = { connected: true, 'null as zero': 'zero' };

interface Property {
  readonly id: string;
  readonly value: unknown;
}
/** The dash of the old graph, or of one series of it: each member that is left out is the graph's, then 10. */
const dashOf = (o: Rec, graph: Rec): Rec => ({
  fill: (own(o, 'dashes') ?? own(graph, 'dashes')) === true ? 'dash' : 'solid',
  dash: ['dashLength', 'spaceLength'].map((k) => number(o, k) ?? number(graph, k) ?? 10),
});

/** A member of a series override as properties of the current form; one that has none keeps its name. */
function property(k: string, v: unknown, o: Rec, raw: Rec): Property[] {
  const custom = (id: string, value: unknown): Property => ({ id: `custom.${id}`, value });
  const n = number({ v }, 'v');
  switch (k) {
    case 'stack':
      return [
        custom('stacking', {
          mode: v ? 'normal' : 'none',
          group: typeof v === 'string' ? v : 'A',
        }),
      ];
    case 'fill':
      return [n === null ? custom(k, v) : custom('fillOpacity', n * 10)];
    case 'linewidth':
      return [n === null ? custom(k, v) : custom('lineWidth', n)];
    case 'pointradius':
      return [n === null ? custom(k, v) : custom('pointSize', n * 2)];
    case 'points':
      return [custom('showPoints', v === true ? 'always' : 'never')];
    case 'bars':
      return v === true
        ? [custom('drawStyle', 'bars'), custom('fillOpacity', 100)]
        : [custom('drawStyle', 'line')];
    case 'lines': {
      if (v !== true) return [custom('lineWidth', 0)];
      // The lines of a graph that has none have no width yet.
      const none =
        own(raw, 'lines') === false && !flag(raw, 'bars') && number(o, 'linewidth') === null;
      const width = none ? [custom('lineWidth', number(raw, 'linewidth') ?? 1)] : [];
      return [custom('drawStyle', 'line'), ...width];
    }
    case 'color':
      return [{ id: 'color', value: v }];
    default:
      return [custom(k, v)];
  }
}
const DASHES: readonly string[] = ['dashes', 'dashLength', 'spaceLength'];

/** A series override of the old graph: its matcher, and its members as properties. */
function graphOverride(o: unknown, right: Rec, raw: Rec): Rec {
  const alias = text(o, 'alias');
  const members = isRec(o) ? o : {};
  const properties: Property[] = [];
  for (const [k, v] of Object.entries(members)) {
    if (k === 'alias' || k === '$$hashKey' || DASHES.includes(k)) continue;
    if (k !== 'yaxis') properties.push(...property(k, v, members, raw));
    else if (v === 2) {
      properties.push({ id: 'custom.axisPlacement', value: 'right' });
      if (text(right, 'format') !== '')
        properties.push({ id: 'unit', value: text(right, 'format') });
      // The values have the panel's decimals here as well (`graph`).
      const own1 = number(raw, 'decimals') === null ? ['decimals'] : [];
      for (const m of ['min', 'max', ...own1]) {
        if (number(right, m) !== null) properties.push({ id: m, value: number(right, m) });
      }
    }
  }
  if (DASHES.some((k) => Object.hasOwn(members, k)))
    properties.push({ id: 'custom.lineStyle', value: dashOf(members, raw) });
  const re = alias.startsWith('/') && alias.lastIndexOf('/') > 0;
  return { matcher: { id: re ? 'byRegexp' : 'byName', options: alias }, properties };
}

/** The colours that an old graph has by series name: before its overrides, which win there too. */
const aliasColours = (aliases: Rec): Rec[] =>
  Object.entries(aliases)
    // One without a name is of no series; one of a longer name can't be matched.
    .filter(([name]) => name !== '')
    .map(([name, value]) => ({
      matcher: { id: 'byName', options: name },
      properties: [{ id: 'color', value }],
    }));

function graph(raw: Rec): Modern {
  const lost: string[] = [];
  const [left, right] = [
    rec({ y: list(raw, 'yaxes')[0] }, 'y'),
    rec({ y: list(raw, 'yaxes')[1] }, 'y'),
  ];
  // The first releases had one member for both axes.
  const units = list(raw, 'y_formats');
  const unit = text(left, 'format') || (typeof units[0] === 'string' ? units[0] : '');
  const mode = text(raw, 'xaxis', 'mode');
  const reducer = list(raw, 'xaxis', 'values')[0];
  const lines = own(raw, 'lines') !== false;
  const bars = flag(raw, 'bars');
  const points = flag(raw, 'points');
  const log = number(left, 'logBase') ?? 1;
  if (list(raw, 'timeRegions').length > 0) lost.push('timeRegions');
  if (bars && lines) lost.push('lines');
  const onRight = list(raw, 'seriesOverrides').some((o) => own(o, 'yaxis') === 2);
  if (onRight && (text(right, 'label') !== '' || (number(right, 'logBase') ?? 1) !== 1))
    lost.push('yaxes[1]');
  for (const y of onRight ? [left, right] : [left]) {
    for (const k of ['min', 'max'])
      if (text(y, k) !== '' && number(y, k) === null) lost.push(`${k} ${text(y, k)}`);
  }
  const fill = number(raw, 'fill') ?? 1;
  const nulls = NULLS[text(raw, 'nullPointMode')];
  const [ticks, rightTicks] = [number(left, 'decimals'), number(right, 'decimals')];
  // The values have the panel's decimals; without any, those of the axis.
  const decimals = number(raw, 'decimals') ?? ticks;
  const sortBy = graphSort(raw);
  const calcs = {
    ...legendOf(rec(raw, 'legend')),
    ...(sortBy === null ? {} : { sortBy, sortDesc: flag(raw, 'legend', 'sortDesc') }),
  };
  const type = mode === 'series' ? 'barchart' : mode === 'histogram' ? 'histogram' : 'timeseries';
  /** How a time chart draws; bars by series and a histogram have none of it. */
  const drawn = {
    drawStyle: bars ? 'bars' : lines ? 'line' : 'points',
    lineWidth: lines || bars ? (number(raw, 'linewidth') ?? 1) : 0,
    fillOpacity: bars ? 80 : fill * 10,
    gradientMode: (number(raw, 'fillGradient') ?? 0) > 0 ? 'opacity' : 'none',
    lineInterpolation: flag(raw, 'steppedLine') ? 'stepAfter' : 'linear',
    showPoints: points ? 'always' : 'never',
    pointSize: (number(raw, 'pointradius') ?? 2) * 2,
    spanNulls: nulls === true,
    zeroNulls: nulls === 'zero',
    lineStyle: dashOf({}, raw),
    axisDecimals: ticks,
    axisDecimalsRight: onRight ? rightTicks : null,
    stacking: {
      mode: flag(raw, 'stack') ? (flag(raw, 'percentage') ? 'percent' : 'normal') : 'none',
      group: 'A',
    },
  };
  const defaults: Rec = {
    unit,
    ...limit(left),
    ...(decimals === null ? {} : { decimals }),
    links: [...list(raw, 'fieldConfig', 'defaults', 'links'), ...list(raw, 'options', 'dataLinks')],
    color: { mode: 'palette-classic' },
    custom: {
      ...(type === 'timeseries' ? drawn : {}),
      axisLabel: text(left, 'label'),
      axisPlacement: own(left, 'show') === false ? 'hidden' : 'auto',
      ...(log === 1 ? {} : { scaleDistribution: { type: 'log', log } }),
    },
  };
  const tip = rec(raw, 'tooltip');
  return {
    type,
    lost,
    old: 'graph',
    thresholds: graphThresholds(list(raw, 'thresholds')),
    raw: {
      ...raw,
      type,
      fieldConfig: {
        defaults,
        overrides: [
          ...aliasColours(rec(raw, 'aliasColors')),
          ...list(raw, 'fieldConfig', 'overrides'),
          // One without a name is of no series.
          ...list(raw, 'seriesOverrides')
            .filter((o) => text(o, 'alias') !== '')
            .map((o) => graphOverride(o, right, raw)),
        ],
      },
      options: {
        legend: calcs,
        ...(type === 'timeseries'
          ? {
              tooltip: {
                mode: own(tip, 'shared') === false ? 'single' : 'multi',
                sort: ['none', 'asc', 'desc'][number(tip, 'sort') ?? 0] ?? 'none',
              },
            }
          : {}),
        ...(mode === 'series'
          ? {
              bySeries: true,
              reduceOptions: {
                calcs: [reducerOf(typeof reducer === 'string' ? reducer : 'total')],
              },
            }
          : {}),
        ...(mode === 'histogram' ? { bucketCount: number(raw, 'xaxis', 'buckets') } : {}),
      },
    },
  };
}

/** Old value and range texts; the one that every file has, for no data, becomes a no-value text. */
function oldMappings(raw: Rec): unknown[] {
  const ranges = number(raw, 'mappingType') === 2;
  const named = (x: unknown): boolean => text(x, 'text') !== '';
  if (!ranges) return list(raw, 'valueMaps').filter((m) => named(m) && text(m, 'value') !== '');
  return list(raw, 'rangeMaps')
    .filter(named)
    .map((m) => (own(m, 'from') === 'null' ? { value: 'null', text: text(m, 'text') } : m));
}

function singleStat(raw: Rec): Modern {
  const gauge = flag(raw, 'gauge', 'show');
  const coloured = flag(raw, 'colorBackground') || flag(raw, 'colorValue') || gauge;
  const [prefix, postfix] = [text(raw, 'prefix').trim(), text(raw, 'postfix').trim()];
  const lost: string[] = [];
  let unit = text(raw, 'format') || 'none';
  if (postfix !== '' && (unit === 'none' || unit === 'short')) unit = `suffix:${postfix}`;
  else if (postfix !== '') lost.push('postfix');
  if (prefix !== '') lost.push('prefix');
  const named = text(raw, 'valueName') || 'avg';
  // A column of a table: a label's text, unless it is the value.
  const column = /^(Value( #\w+)?)?$/.test(text(raw, 'tableColumn'))
    ? ''
    : text(raw, 'tableColumn');
  const min = number(raw, 'gauge', 'minValue') ?? 0;
  const max = number(raw, 'gauge', 'maxValue') ?? 100;
  const type = gauge ? 'gauge' : 'stat';
  if (text(raw, 'nullPointMode') === 'null as zero') lost.push('nullPointMode');
  return {
    type,
    lost,
    old: 'singlestat',
    thresholds: coloured
      ? listThresholds(text(raw, 'thresholds'), list(raw, 'colors'))
      : { codes: [] },
    raw: {
      ...raw,
      type,
      fieldConfig: {
        defaults: {
          unit,
          ...(number(raw, 'decimals') === null ? {} : { decimals: number(raw, 'decimals') }),
          ...(text(raw, 'nullText') === '' ? {} : { noValue: text(raw, 'nullText') }),
          ...(gauge ? { min, max } : {}),
          mappings: oldMappings(raw),
        },
        overrides: list(raw, 'fieldConfig', 'overrides'),
      },
      options: {
        ...(gauge
          ? { showThresholdMarkers: own(rec(raw, 'gauge'), 'thresholdMarkers') !== false }
          : {
              colorMode: flag(raw, 'colorBackground')
                ? 'background'
                : flag(raw, 'colorValue')
                  ? 'value'
                  : 'none',
              graphMode: flag(raw, 'sparkline', 'show') ? 'area' : 'none',
              textMode: named === 'name' ? 'name' : 'value',
            }),
        reduceOptions: { calcs: [reducerOf(named)], values: false, fields: column },
        single: true,
      },
    },
  };
}

function pie(raw: Rec): Modern {
  const share = number(raw, 'combine', 'threshold') ?? 0;
  const legend = rec(raw, 'legend');
  return {
    type: 'piechart',
    old: 'pie',
    lost: [
      ...(share > 0 ? ['combine'] : []),
      ...(text(raw, 'nullPointMode') === 'null as zero' ? ['nullPointMode'] : []),
    ],
    raw: {
      ...raw,
      type: 'piechart',
      fieldConfig: { defaults: { unit: text(raw, 'format') || 'short' }, overrides: [] },
      options: {
        pieType: text(raw, 'pieType') === 'donut' ? 'donut' : 'pie',
        displayLabels: text(raw, 'legendType') === 'On graph' ? ['name'] : [],
        legend: {
          showLegend: own(legend, 'show') !== false,
          displayMode: 'table',
          placement: 'right',
          calcs: [],
        },
        reduceOptions: { calcs: [reducerOf(text(raw, 'valueName') || 'current')], values: false },
      },
    },
  };
}

/** The first gauges and stats kept their field configuration in the options. */
function oldOptions(raw: Rec): Rec {
  const f = rec(raw, 'options', 'fieldOptions');
  if (Object.keys(f).length === 0) return raw;
  const now = rec(raw, 'fieldConfig', 'defaults');
  const defaults: Record<string, unknown> = { ...rec(f, 'defaults'), ...now };
  const old = own(defaults, 'thresholds') ?? own(f, 'thresholds');
  if (Array.isArray(old)) defaults['thresholds'] = { mode: 'absolute', steps: old as unknown[] };
  if (list(defaults, 'mappings').length === 0) defaults['mappings'] = list(f, 'mappings');
  const xs = list(raw, 'fieldConfig', 'overrides');
  return {
    ...raw,
    fieldConfig: { defaults, overrides: xs.length > 0 ? xs : list(f, 'overrides') },
    options: {
      ...rec(raw, 'options'),
      reduceOptions: {
        calcs: list(f, 'calcs'),
        values: own(f, 'values') === true,
        fields: '',
        ...rec(raw, 'options', 'reduceOptions'),
      },
    },
  };
}

/** The first heatmap: its unit is that of its axis. */
function heatmap(raw: Rec): Modern {
  return {
    type: 'heatmap',
    lost: [],
    old: 'heatmap',
    raw: {
      ...raw,
      options: {
        calculate: text(raw, 'dataFormat') !== 'tsbuckets',
        yAxis: { unit: text(raw, 'yAxis', 'format') || 'short' },
      },
      fieldConfig: { defaults: {}, overrides: list(raw, 'fieldConfig', 'overrides') },
    },
  };
}

/** `raw` as a panel of the current kinds; one that is current already is as it was. */
export function modernise(raw: Rec): Modern {
  const type = text(raw, 'type');
  if (type === 'graph' || type === 'graph-old') return graph(raw);
  if (type === 'singlestat') return singleStat(raw);
  if (type.endsWith('piechart-panel')) return pie(raw);
  const bare = Object.keys(rec(raw, 'options')).length === 0;
  if (type === 'heatmap' && bare && (isRec(own(raw, 'yAxis')) || text(raw, 'dataFormat') !== ''))
    return heatmap(raw);
  const table = type === 'table-old' || (type === 'table' && Array.isArray(own(raw, 'styles')));
  return { type, raw: oldOptions(raw), lost: [], ...(table ? { old: 'table' } : {}) };
}
