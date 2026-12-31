/** The routes of traces; not there yet. */
import type { TracesApi } from '../traces';

const none = (): Promise<never> => Promise.reject(new Error('not there yet'));

export const notYet: TracesApi = {
  range: none,
  trace: none,
  tags: none,
  values: none,
  splits: none,
  groups: none,
  compare: none,
  held: none,
  heldRange: none,
  calls: none,
};
