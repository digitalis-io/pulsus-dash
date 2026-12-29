/**
 * What a value mapping takes, as it is typed under When in the panel editor and as it reads there (#423; VIZ-141,
 * VIZ-144, T28-005): a number, a range, or on a table a text, an empty cell or a pattern. One field says which, so
 * there is no menu of kinds. What may have been meant as a number or a range and is neither is refused, never taken
 * for a text: quotes make it one. Pure.
 *
 * `parseMatch(matchText(m), true)` is `m` for every valid mapping.
 */
import type { FieldMapping } from '../api/types';
import { portableRegexIssue } from '../vis/portableRegex';
import { FIELD_LIMIT, MAX_FIELD_NAME } from './fields';

export type FieldMatch = FieldMapping['match'];

const NUM = String.raw`[+\-−]?(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?`;
const TO = String.raw`\s*(?:to|\.\.|[-–])\s*`;
const NUMBER = new RegExp(`^${NUM}$`, 'i');
const BOUND = new RegExp(String.raw`^([<>]=?|[≤≥])\s*(${NUM})$`, 'i');
const RANGE = new RegExp(String.raw`^(>=?|≥)?\s*(${NUM})${TO}(<=?|≤)?\s*(${NUM})$`, 'i');
/** A comparison or a range that isn't finished, or goes on with something else. */
const HALF = new RegExp(String.raw`^(?:[<>≤≥]|${NUM}${TO}[<≤]?=?\s*$)`, 'i');
/** Longer is no number that anybody types, and may be a text. */
const MAX_NUMBERS = 80;

const BOUND_OF = {
  '>': 'gt',
  '>=': 'gte',
  '≥': 'gte',
  '<': 'lt',
  '<=': 'lte',
  '≤': 'lte',
} as const;
type Sign = keyof typeof BOUND_OF;

/** The number that `s`, a `NUM`, writes; null for one that no mapping can have. −0 is 0. */
function numberOf(s: string): number | null {
  const v = Number(s.replace('−', '-'));
  return Math.abs(v) <= FIELD_LIMIT ? v + 0 : null;
}

/** The match that `text` writes: null when it is none. `texts`: the values can be texts, a table's labels. */
export function parseMatch(text: string, texts: boolean): FieldMatch | null {
  const s = text.trim();
  if (s === '') return null;
  if (s.length <= MAX_NUMBERS) {
    if (NUMBER.test(s)) {
      const value = numberOf(s);
      return value === null ? null : { kind: 'value', value };
    }
    const bound = BOUND.exec(s);
    if (bound !== null) {
      const v = numberOf(bound[2] ?? '');
      return v === null ? null : { kind: 'range', [BOUND_OF[bound[1] as Sign]]: v };
    }
    const range = RANGE.exec(s);
    if (range !== null) {
      const lo = numberOf(range[2] ?? '');
      const hi = numberOf(range[4] ?? '');
      if (lo === null || hi === null || lo >= hi) return null;
      const from = BOUND_OF[(range[1] ?? '>=') as Sign];
      const to = BOUND_OF[(range[3] ?? '<=') as Sign];
      return { kind: 'range', [from]: lo, [to]: hi };
    }
    if (HALF.test(s)) return null;
  }
  if (!texts || s.includes('\u0000')) return null;
  if (s.length > 2 && s.startsWith('/') && s.endsWith('/')) {
    const pattern = s.slice(1, -1);
    return portableRegexIssue(pattern) ? null : { kind: 'regex', pattern };
  }
  const own = s.length > 1 && s.startsWith('"') && s.endsWith('"') ? s.slice(1, -1) : s;
  return Array.from(own).length > MAX_FIELD_NAME ? null : { kind: 'text', text: own };
}

/** `m` as it is typed; its numbers by `number`. */
export function matchText(m: FieldMatch, number: (v: number) => string = String): string {
  switch (m.kind) {
    case 'value':
      return number(m.value ?? 0);
    case 'range': {
      const { gt, gte, lt, lte } = m;
      const lo = gt ?? gte;
      const hi = lt ?? lte;
      if (lo === undefined)
        return hi === undefined ? '' : `${lt === undefined ? '<=' : '<'} ${number(hi)}`;
      if (hi === undefined) return `${gt === undefined ? '>=' : '>'} ${number(lo)}`;
      // Both ends count, unless a sign says otherwise.
      if (gt !== undefined)
        return `>${number(lo)} to ${lt === undefined ? '<=' : '<'}${number(hi)}`;
      return `${number(lo)} to ${lt === undefined ? '' : '<'}${number(hi)}`;
    }
    case 'text': {
      const text = m.text ?? '';
      const plain = parseMatch(text, true);
      return plain?.kind === 'text' && plain.text === text ? text : `"${text}"`;
    }
    case 'regex':
      return `/${m.pattern ?? ''}/`;
    default:
      // A kind that only a newer version knows.
      return '';
  }
}

/** Stub. */
export const refusalOf = (_text: string, _holds: string): string => '';
