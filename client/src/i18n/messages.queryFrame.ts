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
  of: '{n} of {all}',

  'slow.text': 'Still reading, {n} seconds so far',
  'slow.stop': 'Stop',
  'stopped.text': 'Stopped.',
  'stopped.old': 'These are the lines from before.',
  'stopped.old.some': 'Some of these lines are from before.',
  'stopped.again': 'Read again',
} as const satisfies Record<string, string>;

export const tw = (
  id: keyof typeof queryFrameMessages,
  v?: Readonly<Record<string, string | number>>,
): string => fill(queryFrameMessages[id], v);
