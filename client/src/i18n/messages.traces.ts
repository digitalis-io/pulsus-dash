/** The words that the pages of traces share, a catalogue of its own so that they load with them (`tr`). */
import { fill } from './start';

export const tracesMessages = {
  'title.find': 'Traces',
  'title.one': 'Trace',
  'title.two': 'Two traces',
  'title.map': 'Service map',
  notBuilt: 'Not built yet.',
} as const;

export type TracesMessageId = keyof typeof tracesMessages;

/** The catalogue string for `id`, with each `{name}` replaced by `values[name]`. */
export const tr = (
  id: TracesMessageId,
  values?: Readonly<Record<string, string | number>>,
): string => fill(tracesMessages[id], values);
