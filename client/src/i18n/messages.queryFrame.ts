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
  share: 'Share this query',
  close: 'Close',
  fold: 'Fold the columns',
  unfold: 'Open the columns',
  'fold.key': '{label} (\\)',

  tabs: 'What to choose',
  strip: 'The columns, folded',
  width: 'Width of {left}, beside {right}',
  height: 'Height of the lists',
} as const satisfies Record<string, string>;

export const tw = (
  id: keyof typeof queryFrameMessages,
  v?: Readonly<Record<string, string | number>>,
): string => fill(queryFrameMessages[id], v);
