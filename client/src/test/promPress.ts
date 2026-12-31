/** Presses on a PromQL text for tests. `[w]` stands for the rate window. */
import {
  editProm,
  type EditOptions,
  type Facts,
  type PromEdit,
  type PromEdited,
} from '../editor/lang/promql/edit';
import { madeFacts, type MadeMetric } from './promFacts';

export const long = (s: string): string => s.replaceAll('[w]', '[$__rate_interval]');
const short = (s: string) => s.replaceAll('[$__rate_interval]', '[w]');

export interface Pressed {
  /** The text after all presses, or why the last was refused. */
  readonly text: string;
  readonly auto: readonly string[];
  /** What the last press had to say: `key label metric fn count`. */
  readonly said: readonly string[];
  readonly result: PromEdited;
}

/** One press after another, each with the facts of the text as it is then. */
export function presser(metrics: Readonly<Record<string, MadeMetric>>, more: Partial<Facts> = {}) {
  return (before: string, edits: readonly PromEdit[], options: EditOptions = {}): Pressed => {
    let text = long(before);
    let { auto = [] } = options;
    let result: PromEdited = { ok: false, reason: 'same' };
    for (const e of edits) {
      result = editProm(text, [e], madeFacts(metrics, text, more), { ...options, auto });
      if (!result.ok) return { text: `! ${result.reason}`, auto: [], said: [], result };
      ({ text, auto } = result);
    }
    return {
      text: short(text),
      auto: auto.map((a) => a.fn),
      said: result.ok
        ? result.said.map((s) =>
            [s.key, s.label, s.metric, s.fn, s.count].filter((x) => x !== undefined).join(' '),
          )
        : [],
      result,
    };
  };
}

export const metric = (name: string, at?: number): PromEdit => ({
  do: 'metric',
  name,
  ...(at === undefined ? {} : { at }),
});
export const is = (label: string, value: string, at?: number): PromEdit => ({
  do: 'value',
  label,
  value,
  not: false,
  ...(at === undefined ? {} : { at }),
});
export const not = (label: string, value: string, at?: number): PromEdit => ({
  do: 'value',
  label,
  value,
  not: true,
  ...(at === undefined ? {} : { at }),
});
export const by = (label: string): PromEdit => ({ do: 'group', label, on: true });
export const off = (label: string): PromEdit => ({ do: 'group', label, on: false });
export const split = (label: string, at?: number): PromEdit => ({
  do: 'group',
  label,
  on: true,
  oneForAll: true,
  ...(at === undefined ? {} : { at }),
});
export const add = (
  fn: Extract<PromEdit, { do: 'add' }>['fn'],
  arg?: Extract<PromEdit, { do: 'add' }>['arg'],
  join?: Extract<PromEdit, { do: 'add' }>['join'],
): PromEdit => ({
  do: 'add',
  fn,
  ...(arg === undefined ? {} : { arg }),
  ...(join === undefined ? {} : { join }),
});
