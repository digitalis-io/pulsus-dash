/**
 * What the report of an import says (#888), a catalogue of its own that loads with the importer. One text for each
 * `NoteCode`; `{name}` is an argument of the note.
 */
import type { NoteCode } from '../import/report';

export const importMessages: Readonly<Record<NoteCode, string>> = {
  memberType: 'The file has something unexpected at “{member}”, which was left out',
  boardLinks: 'Links of the board are not carried over ({count}): {links}',
  linkCredentials: 'A user, a password or a token in a link was taken out',
  boardAnnotations: 'Annotation queries are not carried over ({count}): {queries}',
  boardTime: 'The time range {from} is opened as {to}',
  boardRefresh: 'Refreshes every {to} instead of every {from}',
  boardZone: 'The time zone {zone} is not known; times are in the viewer’s own',
  boardTags: 'A board has 16 tags at most; left out: {tags}',
  boardSettings: 'Settings of the board that are not kept: {what}',
  titleCut: 'The title was cut to 200 characters',
  sources:
    'The file reads {count} sources of metrics; here all queries go to the one source of the board',
  variablesCut: 'The file has too many variables: {count} were left out, {max} are kept',
  stepFollowsWidth: 'The step of the queries follows the width of the chart, as in the source',
  minStepDropped: 'A minimum step is not kept where no query text uses the step',
  tabs: 'Tabs became sections, one below the other',
  repeatCopy: 'A saved copy of a repeated panel was left out: {title} ({id})',
  boardPart: 'The board has more panels than one can hold; this is part {part} of {parts}',
  boardMember: '“{member}” was refused and left out ({error})',

  otherKind: 'There are no {kind} panels here, so its queries are shown as a table',
  kindChanged:
    'A panel for {kind} can’t draw what this query answers with, so it became a panel for {to}, without its columns and other settings',
  noPanel: 'There are no {kind} panels here, and this one has no query to keep',
  sqlOnly: '{what} can’t run here. The query is kept as text',
  libraryPanel: 'This is the shared panel “{name}”, and the file has only its name',
  variableMissing: 'The variable ${name} has no value that could be written into the query',
  refused: 'The converted panel was refused ({error}), so its queries are kept as text',
  empty: 'The panel has no query',
  logSelector: 'The log query {ref} would now read every stream, which the store of logs refuses',
  languagesSplit: 'Metric and log queries of one panel became panels of their own',
  panelTime: 'The panel has a time of its own ({time}); here it shows the time of the board',
  panelDescription: 'The description is not shown: {text}',
  descriptionHtml: 'HTML in the description is not drawn',
  descriptionCut: 'The description was over 2,000 characters and was cut',
  panelLinks: 'Links are not carried over: {titles}',
  panelAlert: 'The alert rule of the panel is not imported: {name}',
  titleVariable: 'The title keeps the text of the variable: {names}',
  sectionTitle: 'The title of the section has what the variable has picked now, for good: {names}',
  transformation: 'The source reshapes the data with “{id}”, which is not done here',
  repeat: 'Not repeated for each value of {name}: one panel shows all that is picked',
  repeatTotal: 'The query adds up the values of {name}: it is one total instead of one per value',
  repeatSame: 'Not repeated for each value of {name}, which its queries do not use',
  variable: 'Uses the variable {name}, which is approximated',
  textHtml: 'HTML in the text is not drawn',
  textFrames: 'Embedded pages became links',
  textVariable: 'Written in with the value of now: {names}',
  textCut: 'The text was too long and was cut',
  boardList: 'Board list: {notes}',

  unit: 'The unit {unit} is shown as "{shown}"',
  unitTime: 'The unit {unit} doesn’t exist here, so the raw number is shown instead of a time',
  decimals: 'The number of decimals ({decimals}) is not kept on this kind',
  noValue: 'The text for no data is not kept on this kind: {text}',
  mappings:
    'The source shows texts or colours for some values that are not kept here, or not for the same values ({count})',
  mappedState: 'Values that the source shows in another colour or state: {what}',
  mappedLabels:
    'In the source the texts for values are for labels that read like them too; here those labels keep their own text: {what}',
  mappedLook: 'Not kept of the texts for values: {what}',
  mappedReleases:
    'Releases of the source read these texts for values differently; of two colours it is the worse one here: {what}',
  mappedNull:
    'The text for no data of some series may be another one: in the source it goes with their texts for values ({text})',
  mappedInfinite: 'An infinite value has no colour here: {what}',
  fixedColour: 'Colours of its own are not kept',
  colourByValue: 'Colours by value are not kept ({mode})',
  colourScale: 'Drawn with one colour scale, whatever its scheme in the source ({mode})',
  thresholdColours: 'A colour that stands for no state counts as healthy',
  thresholdDefault:
    'The file sets no thresholds. Some releases of the source then warn from 80 on; here nothing is coloured',
  thresholdsConstant:
    'The source shows every value in one trouble colour; here nothing is coloured',
  thresholdsMixed:
    'The states don’t only rise or only fall with the value, so some of them are not shown',
  thresholdsDropped:
    'The thresholds were left out: they would have shown a healthy value as trouble, or have no scale',
  thresholdsPercent: 'Thresholds in percent were turned into values',
  thresholdsAssumed: 'Thresholds in percent were read as of 0 to 100 %',
  thresholdsRange: 'The thresholds were left out: a value is out of range',
  thresholdZero: 'A threshold at 0 is just below 0 here: tiny negative values may be missed',
  thresholdBand: 'The band of a threshold may be drawn up to its edge',
  thresholdsMapped:
    'The thresholds became colours for ranges of values; an infinite value has none of them',
  rightPlain:
    'A series on the right axis is a plain line here, without the fill, points or dashes of the others',
  coloursShared: '{count} colours of the source share {tokens} of ours',
  lineOption: 'This setting is not kept: {what}',
  settingValues: 'These settings are not kept, so what is shown may differ: {what}',
  thresholdsUnread: 'This kind is not coloured by thresholds here',
  barsField: 'The source has a bar for each value of “{field}”; here there is one for each series',
  tableRows:
    'The query gives a table, of which the source may show one row; here each series has a value',
  axisOption: 'The axis setting is not kept: {what}',
  legendValues: 'Values that the legend does not show here: {values}',
  legendPlace: 'The legend table is below the chart, not beside it',
  legendName: 'The name of all series is not kept: {name}',
  legendVariable: 'The legend has the value of now of a variable: {legend}',
  overrideDropped: 'Settings of single series are not kept ({count}): {what}',
  overrideValues:
    'Settings of single series that change what is shown are not kept ({count}): {what}',
  stackUnsure:
    'Several overrides may meet on one series: how the series are stacked may differ from the source',
  gradientUnsure:
    'Several overrides may meet on one series: how strong its fill is may differ from the source',
  overrideMatcher: 'Settings for the series chosen by “{matcher}” are not kept',
  overridesCut: 'A panel has 32 overrides at most; {count} were left out',
  reducer: 'The source shows a value worked out as “{reducer}”; here it is the last value',
  reducerPoints:
    '“{reducer}” is worked out over the points of the query, and their number depends on the step',
  allValues: 'The panel showed every row; here it shows one value for each series',
  fieldFilter: 'The source shows only the fields “{fields}”; here all are shown',
  statOption: 'This setting is not kept: {what}',
  gaugeScale: 'The file has no minimum or maximum: the scale may differ',
  heatmapRaw:
    'A heatmap here needs series with the label "le", where the source can make the buckets itself; without them its series are lines',
  statusHistory:
    'A status history is drawn as a state timeline: neighbours of one state are joined',
  stateColours: 'States may be coloured otherwise at an edge or without a text: {what}',
  histogramOption: 'This setting of the histogram is not kept: {what}',
  barsBySeries: 'The bars are one for each series, which the source may order or group otherwise',
  pieOption: 'This setting is not kept: {what}',
  logOption: 'This setting is not kept: {what}',

  hiddenQuery: 'A hidden query was left out ({ref})',
  hiddenShown: 'The hidden query {ref} is shown, since an expression uses it',
  queryDropped: '{lang} can’t run in this panel, so the query {ref} was left out',
  queryCredentials:
    'A user, a password or a token in a query was taken out: it may find something else, or nothing',
  textLeftOut:
    'A query of a source of the type “{type}” was left out as a whole, since it may hold a password or a token',
  settingCredentials:
    'A user, a password or a token was taken out of a setting: what it chooses by that name is not found',
  expression: 'The expression "{text}" matches the series of both sides by all their labels',
  expressionDropped: 'The expression {ref} was left out, its inputs are shown: {text}',
  format: 'The format of {format} is not kept: the value is written as it is',
  macroAuto: '$__auto is written as $__interval',
  macro: '{name} does not exist here: the query may be refused',
  minStepUsed:
    'All queries of a panel have one step, here at least {used}. In the source that of query {ref} may be shorter',
  minStepRange: 'The minimum step {step} is not kept: it can be from 15 s to 1 d here',
  minStepInterval:
    'The minimum step {step} is written in for $__interval; on long ranges the source uses more',
  minStepRate:
    'The minimum step {step} is written in as a window of {window}; on long ranges the source uses more',
  minStepRateLeft:
    'The minimum step {step} is not kept: on short ranges the rate is over a shorter window than in the source',
  reservedMetric:
    'The query reads {name}, a name that is reserved here for the alerts of this product',
  minStepWindow:
    'The minimum step {step} is not kept: on short ranges the window differs from the source’s',
  logWindow: 'The window $__rate_interval of a log query may be another one than in the source',
  logStep: 'The step of the log query is not kept, and its text uses the step',
  minStepUnsure: 'The minimum step “{step}” is not fixed, and the query uses the step',
  maxPoints:
    'The panel asks for {points} points at most, which is not kept, and the query text uses the step',
  languageGuess: 'The file does not say what the query {ref} asks: it may be of logs or of metrics',
  otherSource: 'It reads another source of metrics than most panels: {name}',
  stepFactor: 'The step factor is not kept, and the query text uses the step',
  exemplars: 'Exemplars are not drawn',
  bareSelector:
    'The query is in parentheses, so that a counter is shown as it is and not as a rate',
  instantOnLine: 'A query for one moment is shown over time',
  instantMixed: 'Queries for one moment and over time are mixed: all run over time',
  valueWritten:
    'The variable {name} can’t be used at this place: its value of now is written in ({value})',
  valueFixed: 'The value of {name} is written into the query',
  unknownVariable: 'The query names ${name}, which the board does not have',
  packed:
    'The {count} queries are packed into four, which is what a panel holds; each series keeps its name',
  split: 'The {count} queries are split over {parts} panels, since a panel holds four',
  unstacked: 'The chart is not stacked: a stack of only some of the series would be wrong',

  columnNames: 'Column names are not kept: {names}',
  columnUnits: 'The columns have different units and are shown without one: {units}',
  columnOption: 'This setting is not kept: {what}',
  columnThresholds: 'Colours of single columns are not kept: {columns}',
  joinKey: 'Rows are joined by {labels}: the source joins by the first alone',
  joinLost: 'Label columns that are not shown: {labels}',
  joinMerged: 'Rows that agree in {labels} are one row, with the larger value',
  joinInner: 'Rows that only some of the queries have are shown too',
  rowsAfter: 'The rows of the queries are one after another, not side by side',
  timeRows: 'One row for each moment, with a column for each series',
  timeTable: 'Not kept in a table over time: {what}',
  grouped:
    'Rows are not grouped by {by} ({calcs}): there is one for each series, maybe with more columns',
  sortDropped: 'The order by {columns} may not be kept',

  varHidden: 'Was hidden in the source, and is shown here',
  varUnused: 'No query uses it: it was left out',
  varSource: 'Chose the data source, which is the board’s here',
  varAdhoc: 'Filters are added in the filter bar of the board',
  varAdhocSet: '{count} saved filters are not applied: add them in the filter bar of the board',
  varGroupBy: 'A choice of labels to group by does not exist here',
  varFixedList: 'A fixed list of {count} values, as of the import',
  varEmpty:
    'Lists no value now. The source then finds the series without the label; here all are shown, also those of values that come later',
  varNoLabel:
    'Lists no value now, and no series has its label: all are shown, as in the source. That may differ once there are values',
  emptyElsewhere:
    'The variable {name} has no value now and is used for another label than its own: all are shown',
  varUnchecked: 'Its values were not checked: a panel stays empty if it lists none',
  varUnresolved: 'Has no known value and was left out: matchers take any value',
  varAllWide: 'All takes every value of the label, which can be more than the list',
  varFilter: 'The filter {regex} is part of the query now',
  varFilterDropped: 'The filter {regex} can’t be carried over: the list is longer',
  varQuery: 'Lists the values of the label over the whole time range, not of one moment: {query}',
  varForeign: 'Its values come from a source of the type “{type}”, which is not asked here',
  varText: 'It was a text box, and is now fixed to its saved text “{value}”',
  varRegexValues: 'Values with characters of a regular expression match as plain text here',
  varRegexWritten: 'Its value is a regular expression and is written into the queries: {value}',
  varNames: 'The names of its values are not kept, the values are shown',
  varAuto: 'The automatic interval does not exist here; it starts with {value}',
  varRenamed: '{name} is called {to} here',
  varTooMany: 'The board has more than 32 variables: its value is written in ({value})',
  varCut: 'The list has {count} values and was cut to {max}',
  varKind: 'Variables of the kind “{kind}” don’t exist here',
};

/** The kinds of panels by the names that people know them by. */
const KINDS: Readonly<Record<string, string>> = {
  timeseries: 'lines over time',
  graph: 'lines over time',
  line: 'lines',
  stat: 'single values',
  singlestat: 'single values',
  gauge: 'gauges',
  bargauge: 'bar gauges',
  barchart: 'bars',
  histogram: 'histograms',
  piechart: 'pies',
  pie: 'pies',
  table: 'tables',
  'table-old': 'tables',
  logs: 'log lines',
  heatmap: 'heatmaps',
  'state-timeline': 'states over time',
  'status-history': 'states over time',
  stateTimeline: 'states over time',
};
/** What a query is of, as the start of a sentence. */
const QUERIES: Readonly<Record<string, string>> = {
  promql: 'A query of metrics',
  logql: 'A query of logs',
  sql: 'SQL queries',
  traces: 'Queries of traces',
  profiles: 'Queries of profiles',
  expression: 'Expressions over other queries',
  other: 'Queries of this source',
  unknown: 'Queries of a source that is not known here',
};
const nameIn = (names: Readonly<Record<string, string>>, k: string): string | undefined =>
  Object.hasOwn(names, k) ? names[k] : undefined;

/** An argument as it reads in a sentence. */
function inWords(code: NoteCode, name: string, v: string | number): string {
  const s = String(v);
  if (code === 'kindChanged') return nameIn(KINDS, s) ?? `“${s}”`;
  if ((code === 'otherKind' || code === 'noPanel') && name === 'kind') return `“${s}”`;
  if ((code === 'queryDropped' && name === 'lang') || (code === 'sqlOnly' && name === 'what'))
    return s
      .split(', ')
      .map((k) => nameIn(QUERIES, k) ?? 'Queries of this source')
      .map((x, i) => (i === 0 || x.startsWith('SQL') ? x : x.charAt(0).toLowerCase() + x.slice(1)))
      .join(' and ');
  return s;
}

/** The text of a note. */
export function noteText(n: {
  readonly code: NoteCode;
  readonly args?: Readonly<Record<string, string | number>>;
}): string {
  // A report of a newer version may have codes that this one doesn't know.
  const known = Object.hasOwn(importMessages, n.code);
  const text = known ? importMessages[n.code] : `Something differs from the file (${n.code})`;
  const said = text.replace(/\{(\w+)\}/g, (whole, k: string) => {
    const v = n.args?.[k];
    return v === undefined ? whole : inWords(n.code, k, v);
  });
  // Reports of converters before 14 have the number of mappings alone.
  const what = n.code === 'mappings' ? n.args?.['what'] : undefined;
  return what === undefined ? said : `${said}: ${String(what)}`;
}

/** Why a file can't be read. */
export const readMessages = {
  tooLarge: 'The file is too large (8 MiB, 1,000 panels)',
  tooDeep: 'The file is nested too deeply',
  notJson: 'The file is not JSON',
  notADashboard: 'The file holds no board',
} as const;
