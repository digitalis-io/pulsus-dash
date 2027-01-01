/** Patterns in plain words (T09-026): “starts with x” as it is written in all the query languages, and read back. */
import { listPattern } from './strings';

export type PatternHow = 'contains' | 'starts' | 'ends' | 'matches';
export interface PatternWords {
  readonly how: PatternHow;
  readonly text: string;
}

const ROUND = {
  contains: ['.*', '.*'],
  starts: ['', '.*'],
  ends: ['.*', ''],
} as const;
const HOWS = ['contains', 'starts', 'ends'] as const;

/** The pattern for words; one of its own stays as it is. */
export function patternOf({ how, text }: PatternWords): string {
  if (how === 'matches') return text;
  const [before, after] = ROUND[how];
  return `${before}${listPattern([text])}${after}`;
}

/** What a pattern says, if it is exactly what would be written for that; any other “matches”, as it is written. */
export function patternWords(value: string): PatternWords {
  for (const how of HOWS) {
    const [before, after] = ROUND[how];
    if (value.length <= before.length + after.length) continue;
    const text = value
      .slice(before.length, value.length - after.length)
      .replace(/\\([\\.+*?()|[\]{}^$])/g, '$1');
    if (patternOf({ how, text }) === value) return { how, text };
  }
  return { how: 'matches', text: value };
}
