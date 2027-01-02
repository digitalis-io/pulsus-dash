/** The words of the PromQL page: its four lists, what a press did and why one can't be done. Its own catalogue (`tq`). */
import type { MetricKind, SaidKey } from '../editor/lang/promql/edit';
import type { PressRefusal } from '../explore/prom/usePress';
import { fill } from './t';

const types: Readonly<Record<MetricKind, readonly [name: string, about: string]>> = {
  counter: ['Counter', 'Only goes up. Use rate to see its speed.'],
  gauge: ['Gauge', 'Goes up and down. Read it as it is.'],
  histogram: ['Histogram', 'Counts in buckets. Use it for percentiles.'],
  summary: ['Summary', 'Percentiles worked out where it was measured. Read them as they are.'],
  unknown: ['Type not known', 'The source doesn’t say what kind of metric this is.'],
};
export const typeWords = (t: MetricKind) => ({ name: types[t][0], about: types[t][1] });

const no: Readonly<Record<PressRefusal, string>> = {
  full: 'Six queries are the most.',
  gone: 'What you pressed is no longer in the query.',
  broken: 'This didn’t work. The query is as it was.',
  error: 'The query isn’t finished. Complete its text first.',
  same: 'The query says so already.',
  hand: 'This part is written by hand. Change it in the text.',
  noMetric: 'Choose a metric first.',
  wouldChange: 'This would change something else too. Change it in the text.',
  needsCounter: 'This needs a counter.',
  needsHistogram: 'This needs a histogram.',
  needsGauge: 'This needs a gauge.',
  rateFirst: 'The rate of a counter comes before anything else.',
  oneSide: 'The query has more than one side. Choose one at the top of Labels first.',
  noLabel: 'The series don’t have this label here.',
  noCommonValue: 'The two sides have no value of this label in common.',
  manyToMany: 'Several series on both sides would match, so nothing could be compared.',
  severalValues: 'Some series would get several values of this label.',
  wouldEmpty: 'Nothing would be left.',
  labelsUnknown: 'The labels couldn’t be read, so nothing was changed.',
  onlyLent: 'Only the metric that is joined has this label, and it couldn’t be looked up.',
  sameSides: 'Both sides would be the same, so there would be nothing to compare.',
  compared: 'The query is compared with before. Take that out first.',
  unpaired: 'The two sides would no longer find each other.',
  tooLong: 'The query would be too long.',
};
export const whyNot = (r: PressRefusal): string => no[r];

/** What a press did beside what it was for. */
const said: Readonly<Record<SaidKey, string>> = {
  filterWent: 'The filter on {label} went: this metric doesn’t have it.',
  valuesWent: 'What was asked of {label} before went.',
  stepWent: '{fn} went: it doesn’t fit here.',
  unitWent: 'The unit went with {fn}.',
  stepCame: '{fn} was added.',
  withoutWent: 'It was grouped by all labels but some. Now it is grouped by {label}.',
  groupsWent: 'It is no longer grouped by {label}.',
  bothSides: 'Each side is added up first.',
  wordsWent: 'The labels that the sides were matched by went.',
  onlyIn: '{count} values of {label} are only in {metric} and don’t show.',
  valueOnlyIn: 'Only {metric} is filtered by {label}.',
  linesStay: 'The lines of {metric} stay: it doesn’t have this value.',
  oneForAll: '{metric} is added up to one line for all.',
  leftOut: '{count} series have no partner in {metric}.',
  notCompared: '{label} isn’t compared.',
  sideWent: 'The side of {metric} went.',
  eachMoment: 'The highest are chosen anew at each moment.',
};
/** The same without the names that aren’t known. */
const saidShort: Partial<Record<SaidKey, string>> = {
  withoutWent: 'It was grouped by all labels but some.',
  onlyIn: 'Some values are only on one side and don’t show.',
  valueOnlyIn: 'Only one side is filtered.',
  linesStay: 'The lines of the other side stay.',
  leftOut: 'Some series have no partner.',
  sideWent: 'One side went.',
  oneForAll: 'One side is added up to one line for all.',
};
export function saidText(s: {
  readonly key: SaidKey;
  readonly label?: string;
  readonly metric?: string;
  readonly fn?: string;
  readonly count?: number;
}): string {
  const full = said[s.key];
  const names = [...full.matchAll(/\{(\w+)\}/g)].map((m) => m[1] as 'label');
  const text = names.every((n) => s[n] !== undefined) ? full : (saidShort[s.key] ?? full);
  return fill(text, {
    label: s.label ?? '',
    metric: s.metric ?? '',
    fn: s.fn ?? '',
    count: s.count ?? '',
  });
}

export const promPageMessages = {
  // Above the lists.
  all: 'Search metrics, labels, values and functions at once',
  undo: 'Undo',
  save: 'Save',
  of: '{n} of {all}',
  retry: 'Try again',
  words: 'Name or plain words',

  // Metrics.
  metrics: 'Metrics',
  'metrics.find': 'Find a metric',
  'metrics.row': '{name}, {type}',
  'metrics.chosen': '{name}, {type}, chosen',
  'metrics.remove': 'Take {name} out',
  'metrics.series': '{n} series',
  'metrics.series.one': '1 series',
  'metrics.series.about': 'about {n} series',
  'metrics.family': 'Same family',
  lists: 'Lists',
  'metrics.others': 'Other metrics',
  'metrics.all': 'Same family and other metrics',
  'functions.open': 'Function',
  'metrics.rest': '{n} without these',
  'metrics.rest.hide': 'Hide those without these',
  'metrics.dim.filter': 'has none of these filters',
  'metrics.dim.fn': '{type}, {fn} needs another',
  'metrics.none': 'No metric has “{words}” in its name.',
  'metrics.none.all': 'No metric fits.',
  'metrics.empty': 'There are no metrics yet. Send some to this source, and they show here.',
  'metrics.failed': 'The metrics couldn’t be read.',
  'metrics.types': 'Types couldn’t be read.',
  'metrics.names': 'The filters couldn’t be looked up, so all metrics show.',
  'metrics.fits': 'Of some nobody could say whether they fit.',
  'metrics.broad':
    'The filters only leave things out, and too many metrics fit. Add one that says what you want.',
  'list.some': 'There are more than these. Type to find others.',
  'list.some.3': 'There are more than these. Type 3 letters to find others.',
  'list.many': 'Over 1,000 values. Type 3 letters to find one.',
  'list.slow': 'The source didn’t answer in time, so there may be others.',
  'list.refused': 'Too much for the source. Choose a label first, or type the whole name.',
  'list.busy': 'The source is busy. It is asked again by itself.',
  'list.failed': 'The next ones couldn’t be read.',
  'list.reading': 'Still reading.',
  'list.unchecked': 'Not looked up in this time range',

  // Small charts: what is drawn, or why there is none. After the number of series.
  'chart.counter': 'The chart is their rate, added up.',
  'chart.histogram': 'The chart is how many were measured each second.',
  'chart.average': 'The chart is their average.',
  // With filters the number of series is that of the whole metric.
  'chart.all': '{series} in all.',
  'chart.fit.counter': 'The chart is the rate of those that fit, added up.',
  'chart.fit.histogram': 'The chart is how many were measured each second, of those that fit.',
  'chart.fit.average': 'The chart is the average of those that fit.',
  'chart.day': 'Of the last 24 hours only.',
  'chart.many': '{series}, too many for a small chart.',
  'chart.many.some': 'Too many series for a small chart.',
  'chart.none': 'No data for this time and these filters.',
  'chart.failed': 'The small chart couldn’t be read.',

  // What is chosen in a column, in short.
  'said.hand': 'written by hand',
  'said.metric': 'none yet',
  'said.by': 'by {labels}',
  'said.without': 'by all but {labels}',
  'said.ungrouped': 'not grouped',
  'said.any': 'any',
  'said.none': 'none',

  // Labels.
  labels: 'Labels',
  'labels.find': 'Find a label',
  'labels.short': 'Label',
  'labels.row': '{name}, {n} values',
  'labels.row.one': '{name}, 1 value',
  'labels.row.plain': '{name}',
  'labels.filtered': '{name}, filtered: {words}',
  'labels.group': 'Group by',
  'labels.group.name': 'Group by {name}',
  'labels.split': 'Split one side',
  'labels.split.tip': 'One side by {name}, the other added up to one line for all',
  'labels.remove': 'Take {name} out',
  'labels.others': '{n} that this metric doesn’t have',
  'labels.others.hide': 'Hide the others',
  'labels.others.title': 'Not on this metric',
  'labels.reading': 'Reading the labels. The first time takes a few seconds.',
  'labels.failed': 'The labels couldn’t be read.',
  'labels.names': 'The filters couldn’t be looked up, so all labels show.',
  'labels.none': 'No label by that name.',
  'labels.sides': 'Which side of the query',
  'labels.both': 'Both sides',
  'labels.left': 'Left',
  'labels.right': 'Right',

  // Values.
  values: 'Values',
  'values.any': 'of any label',
  'values.of': 'of {label}',
  'values.of.name': 'Values of {label}',
  'values.in': 'in {metric}',
  'values.in.one': 'in 1 metric',
  'values.in.n': 'in {n} metrics',
  'values.find': 'Find a value',
  'values.short': 'Value',
  'values.all': 'Values of every label',
  'values.row': '{label} {value}, {n} series',
  'values.row.metrics': '{label} {value}, {n} metrics',
  'values.row.plain': '{label} {value}',
  'values.not': 'Not',
  'values.not.name': 'Not {value}',
  'values.more': '{n} more',
  'values.type': '{n} more. Type to find one.',
  'values.there': 'Is there',
  'values.missing': 'Is missing',
  'values.none': 'No value has “{words}” in it.',
  'values.nothing': 'No values.',
  'values.looked': 'Not all labels have been looked in.',
  'values.slow': 'The source is slow. Press a label to look in it.',
  'values.further': 'Look further',
  'values.onlyIn': 'only in {metric}',
  'values.failed': 'The values couldn’t be read.',
  'values.foreign': '{metric} doesn’t have {label}.',
  'values.with': 'Show the metrics that have it',
  'values.part': 'Only a part of the series was read: the numbers are “at least”.',

  // Functions.
  functions: 'Functions',
  'functions.find': 'Find a function',
  'functions.on': '{name}, {words}, on',
  'functions.off': '{name}, {words}',
  'functions.dim': '{name}, {why}',
  'functions.needs.counter': 'needs a counter, this is a {type}',
  'functions.needs.histogram': 'needs a histogram, this is a {type}',
  'functions.needs.gauge': 'needs a gauge, this is a {type}',
  'functions.none': 'No function by that name.',
  'step.list': 'Functions of the query, in the order they work',
  'step.more': '{n} more steps',
  'step.auto': 'set for you',
  'step.server': 'set by the server',
  'step.remove': 'Take {name} out',
  'step.hand': 'Written by hand',
  'step.edit': 'Change in the text',

  // The query.
  placeholder: 'PromQL, written by what you choose. You can also type here.',
  'placeholder.short': 'Or type PromQL',
  'run.metrics': 'Run on {n} metrics',
  'run.metrics.one': 'Run on 1 metric',
  close: 'Close the bracket',
  waits: 'Looking up what fits…',
  blank: 'A query without a metric or a filter would read everything. Choose one first.',

  // Several queries: each has a letter, and the lists are about the one in hand.
  'query.other': 'Query {letter}: {text}',
  'query.switch': 'Work on query {letter}. Alt+Shift+↑ and ↓ go through them.',
  'query.new': 'Add query',
  'query.new.tip': 'Add query (Alt+Shift+N)',
  'query.copy': 'Copy query {letter} as another one',
  'query.copy.tip': 'The same once more, to change (Alt+Shift+D)',
  'query.hide': 'Hide query {letter}',
  'query.show': 'Show query {letter}',
  'query.blank': 'Nothing chosen yet',
  'query.hidden': 'hidden',
  'query.allHidden': 'All queries are hidden. The eye beside one shows it again.',
  'query.hand':
    'The lists and functions are about query {letter}. Alt+Shift+↑ and ↓ go to the others.',
  'query.remove': 'Take query {letter} out',
  'query.add': 'Add {name} as another query',
  'query.ticked': '{name} is query {letters}. Take query {last} out',
  'query.most': 'Six queries are the most.',
  'query.empty': 'No series for this time.',
  'query.unread': 'It has no metric, so it hasn’t run.',
  'query.text': 'Its answer is a text, which this chart can’t show.',
  'live.hand': 'The lists are about query {letter} now.',

  // An earlier time beside the present, and a line at a limit: on the chart, not in the text.
  earlier: 'earlier',
  'earlier.words': 'yesterday, or another time, beside it',
  'earlier.search': 'compare week ago before previous last month dashed offset',
  'earlier.how': 'How much earlier',
  'earlier.dashed': 'dashed',
  'earlier.suffix': '{cmp} earlier',
  'earlier.none': 'There is no data of {cmp} earlier.',
  'earlier.some': '{n} of {all} lines had no data {cmp} earlier.',
  'earlier.gone': '{n} that were there {cmp} earlier are gone now, and don’t show.',
  'earlier.gone.one': 'One that was there {cmp} earlier is gone now, and doesn’t show.',
  'earlier.failed': 'The lines of {cmp} earlier couldn’t be read.',
  'earlier.out': 'The lines of {cmp} earlier are still being read, {n} seconds so far.',
  'earlier.out.of':
    'The lines of {cmp} earlier are still being read for query {letters}, {n} seconds so far.',
  'earlier.stopped': 'The lines of {cmp} earlier weren’t read: it was stopped.',
  'earlier.stopped.of':
    'The lines of {cmp} earlier weren’t read for query {letters}: it was stopped.',
  'earlier.part':
    'The data source doesn’t give all series of {cmp} earlier: a line with no dashed one may have been there too.',
  'earlier.part.of':
    'The data source doesn’t give all series of {cmp} earlier for query {letters}: a line with no dashed one may have been there too.',
  'earlier.failed.of': 'The lines of {cmp} earlier couldn’t be read for query {letters}.',
  limit: 'limit',
  'limit.words': 'a line at a number',
  'limit.search': 'threshold target maximum line horizontal slo',
  'limit.value': 'Where the limit is',
  'limit.line': 'a line',
  'limit.label': 'Limit {value}',
  'only.line': 'shows on a line chart only',
  'only.time': 'shows on lines and bars only',
  'for.all': 'for all queries',

  // What Save says before.
  'save.of': 'An alert is about one query: {letter}, the one you work on.',
  'save.blank': 'Query {letter} has nothing chosen yet.',
  'save.limit':
    'The limit isn’t taken along to an alert: it is a number of the axis on the left, and query {letter} isn’t known to stand there.',
  'save.limit.one':
    'The limit isn’t taken along to an alert: the query has no numbers on the chart that it could be about.',
  'save.top': 'An alert is on all series of the query, not only the {k} highest that show.',
  'save.range': 'An alert is on each series of the query, not on their range.',
  'save.range.part':
    'The data source doesn’t give all series of the query, so on a board the range is of a part of them.',
  'save.top.own':
    'The query chooses its own top, so a panel shows all lines of it, not only the {k} highest.',
  'save.top.part':
    'The data source doesn’t give all series of the query. On a board they are chosen at each moment, so a panel may show other lines, which come and go.',
  'save.reading': 'Query {letter} is still being read.',
  'save.reading.one': 'The query is still being read.',
  'save.stopped': 'Query {letter} was stopped before it had an answer.',
  'save.stopped.one': 'The query was stopped before it had an answer.',
  'save.failed':
    'Query {letter} has no answer, so its unit isn’t known. Hide it or take it out to add the others to a board.',
  'save.failed.one': 'The query has no answer, so there is nothing to add to a board.',
  'save.hidden': 'A panel gets the queries that are shown.',
  'save.letters': 'A panel has the letters A to D: its queries get those, in this order.',
  'save.earlier':
    'The dashed lines of {cmp} earlier stay here: neither an alert nor a panel has them.',
  'save.most': 'A panel holds four queries. Hide some, or take them out.',
  'save.text': 'The answer of query {letter} is a text, which a panel of lines can’t show.',

  // Before there is a result.
  start: 'Start anywhere: a metric, a label, a value or a function.',
  'pick.n': '{n} metrics',
  'pick.one': '1 metric',
  'pick.fit': 'fit what you chose. Pick one here or above.',
  'pick.none': 'No metric fits what you chose.',

  // The result.
  kind: 'Kind of chart: {kind}',
  // Which lines a top keeps.
  'rank.title': 'Lines kept over the whole range',
  'rank.name': 'Lines kept: {words}',
  'rank.highest': 'Top {k}{each} {by}',
  'rank.lowest': 'Lowest {k}{each} {by}',
  'rank.each': ' of each',
  'rank.moment': 'Top at each moment',
  'slow.parts': 'All at once was too much, so it is read in shorter pieces now.',
  'rank.moment.most':
    '{all} lines were among them at some moment. The {k} that were so the most often show.',
  'rank.by.mean': 'by average',
  'rank.by.max': 'by highest value',
  'rank.by.p95': 'by 95th percentile',
  'rank.by.last': 'by latest value',
  'rank.by.step': 'chosen anew at each moment',
  'rank.no.k': 'more than 1,000 lines, or no plain number of them, are asked for',
  'rank.no.shape': 'more is done with the lines after they are chosen',
  'rank.no.too_many': 'there are too many series to choose from over this range',

  'column.last': 'Now',
  'column.mean': 'Average',
  'column.max': 'Highest',
  'series.n': '{n} series',
  'series.one': '1 series',
  // More series than are shown.
  'top.sum': 'Add them all up',
  'top.avg': 'Average of all',
  'top.le': 'Add them up by le',
  'top.of': '{words} (query {letter})',
  'series.open': 'All labels',
  'series.shared': 'The same for all',
  'series.metric': 'metric',
  'series.query': 'query',
  'series.copy': 'Copy series',
  'series.copyCsv': 'Copy as CSV',
  'series.failed': 'The browser refused. Select the text and press Ctrl+C (or ⌘C).',
  'result.empties': 'The filter on {label} leaves nothing: {words}. Take it out to see {n} series.',

  // Said once after a press.
  'live.fit': '{n} of {all} metrics fit',
} as const satisfies Record<string, string>;

export type PromPageMessage = keyof typeof promPageMessages;

export const tq = (id: PromPageMessage, v?: Readonly<Record<string, string | number>>): string =>
  fill(promPageMessages[id], v);

const format = new Intl.NumberFormat('en-GB');
export const count = (n: number): string => format.format(n);
