/** The words that the query pages share (SRF-093): the switch, the actions, the columns. Its own catalogue (`tw`). */
import { fill } from './t';

export const queryFrameMessages = {
  switch: 'What to query',
  'switch.metrics': 'Metrics',
  'switch.logs': 'Logs',
  'switch.traces': 'Traces',
  'lang.metrics': 'PromQL',
  'lang.logs': 'LogQL',
  'lang.traces': 'TraceQL',

  actions: 'Actions',
  undo: 'Undo',
  clear: 'Clear',
  fold: 'Fold the columns',
  unfold: 'Open the columns',
  'fold.key': '{label} (\\)',

  tabs: 'What to choose',
  strip: 'The columns, folded',
  width: 'Width of {left}, beside {right}',
  height: 'Height of the lists',

  // What is chosen, on top of its column.
  'how.is': 'is',
  'how.is.not': 'is not',
  'how.starts': 'starts with',
  'how.starts.not': 'doesn’t start with',
  'how.ends': 'ends with',
  'how.ends.not': 'doesn’t end with',
  'how.contains': 'contains',
  'how.contains.not': 'doesn’t contain',
  'how.matches': 'matches',
  'how.matches.not': 'doesn’t match',
  'how.between': 'between',
  'how.between.not': 'not between',
  'how.exists': 'is there',
  'how.exists.not': 'is missing',
  'how.over': 'over',
  'how.under': 'under',
  'how.missing': 'missing',
  'how.or': ' or ',
  'chosen.group': 'Group by',
  'chosen.group.name': 'grouped by {label}',
  'chosen.hand': 'written by hand',
  'chosen.switch': '{label}: is, or is not',
  'chosen.switch.words': 'The line: has it, or doesn’t',
  'chosen.out': 'Take out: {words}',
  'chosen.value.out': 'Take out only {value}',
  'chosen.edit': 'Change: {words}',
  'chosen.forYou': 'set for you',
  'chosen.more': '{n} more',
  'chosen.open': 'Show the values of {label}',

  // A list that isn't whole says so, and why.
  'list.some': 'There are more than these. Type to find others.',
  'list.some.3': 'There are more than these. Type 3 letters to find others.',
  'list.many': 'Over 1,000 values. Type 3 letters to find one.',
  'list.slow': 'The source didn’t answer in time, so there may be others.',
  'list.refused': 'Too much for the source. Choose a label first, or type the whole name.',
  'list.busy': 'The source is busy. It is asked again by itself.',
  'list.failed': 'The next ones couldn’t be read.',
  'list.reading': 'Still reading.',
  'list.unchecked': 'Not looked up in this time range',
  'list.retry': 'Try again',

  // What was typed, taken as it is.
  'way.is': 'is {words}',
  'way.starts': 'starts with {words}',
  'way.contains': 'contains {words}',
  'way.look': 'Look for “{words}” in {label}',

  // Rows of labels and values.
  'label.group': 'Group by',
  'label.group.name': 'Group by {name}',
  'value.not': 'Not',
  'value.not.name': 'Not {value}',
} as const satisfies Record<string, string>;

export const tw = (
  id: keyof typeof queryFrameMessages,
  v?: Readonly<Record<string, string | number>>,
): string => fill(queryFrameMessages[id], v);
