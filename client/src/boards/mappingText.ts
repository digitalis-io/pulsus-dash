/**
 * What a value mapping takes, as it is typed under When in the panel editor and as it reads there (#423; VIZ-141,
 * VIZ-144, T28-005): a number, a range, or on a table a text, an empty cell or a pattern. One field says which, so
 * there is no menu of kinds. What may have been meant as a number or a range and is neither is refused, never taken
 * for a text: quotes make it one. Pure.
 *
 * `parseMatch(matchText(m), 'both')` is `m` for every valid mapping.
 */
import type { FieldMapping } from '../api/types';
import { portableRegexIssue } from '../vis/portableRegex';
import { PLAIN_NUMBER } from '../vis/table/textMappings';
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

/** What the values can be: numbers, a table's labels, or, for all of a table's columns, both. */
export type Holds = 'numbers' | 'texts' | 'both';

/** Zeros that no number has in front of it, but an id does. */
const ZEROS = /^[+\-−]?0\d/;

/** The number that `s`, a `NUM`, writes; null for one that no mapping can have, or that isn't told from 0. −0 is 0. */
function numberOf(s: string): number | null {
  const v = Number(s.replace('−', '-'));
  const none = v === 0 && /[1-9]/.test(s.replace(/e.*$/i, ''));
  return none || ZEROS.test(s) || Math.abs(v) > FIELD_LIMIT ? null : v + 0;
}

/** Whether `s` is of a range's form, finished or not: none, or the match it writes when that is one. */
function rangeOf(s: string): { readonly match: FieldMatch | null } | null {
  const bound = BOUND.exec(s);
  if (bound !== null) {
    const v = numberOf(bound[2] ?? '');
    return { match: v === null ? null : { kind: 'range', [BOUND_OF[bound[1] as Sign]]: v } };
  }
  const range = RANGE.exec(s);
  if (range === null) return HALF.test(s) ? { match: null } : null;
  const lo = numberOf(range[2] ?? '');
  const hi = numberOf(range[4] ?? '');
  if (lo === null || hi === null || lo >= hi) return { match: null };
  const from = BOUND_OF[(range[1] ?? '>=') as Sign];
  const to = BOUND_OF[(range[3] ?? '<=') as Sign];
  return { match: { kind: 'range', [from]: lo, [to]: hi } };
}

/**
 * The match that `text` writes for values that are `holds`; null when it is none. Where all are texts, a number is one
 * only as a cell has it (`200`, not `007` or `1e3`), and a range takes nothing, so it is none.
 */
export function parseMatch(text: string, holds: Holds): FieldMatch | null {
  const s = text.trim();
  if (s === '') return null;
  if (s.length <= MAX_NUMBERS) {
    const number = NUMBER.test(s);
    if (number && holds !== 'texts') {
      const value = numberOf(s);
      return value === null ? null : { kind: 'value', value };
    }
    if (number && PLAIN_NUMBER.test(s) && Math.abs(Number(s)) <= FIELD_LIMIT)
      return { kind: 'value', value: Number(s) + 0 };
    const range = number ? null : rangeOf(s);
    if (range !== null) return holds === 'texts' ? null : range.match;
  }
  if (holds === 'numbers' || s.includes('\u0000')) return null;
  if (s.length > 2 && s.startsWith('/') && s.endsWith('/')) {
    const pattern = s.slice(1, -1);
    return portableRegexIssue(pattern) ? null : { kind: 'regex', pattern };
  }
  const own = s.length > 1 && s.startsWith('"') && s.endsWith('"') ? s.slice(1, -1) : s;
  return Array.from(own).length > MAX_FIELD_NAME ? null : { kind: 'text', text: own };
}

/** Why `text` is no match: a range for texts, a number with zeros in front, or anything else. */
export function refusalOf(text: string, holds: Holds): 'range' | 'zeros' | 'other' {
  const s = text.trim();
  if (holds === 'texts')
    return s.length <= MAX_NUMBERS && !NUMBER.test(s) && rangeOf(s) !== null ? 'range' : 'other';
  return s.length <= MAX_NUMBERS && NUMBER.test(s) && ZEROS.test(s) ? 'zeros' : 'other';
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
      const plain = parseMatch(text, 'both');
      return plain?.kind === 'text' && plain.text === text ? text : `"${text}"`;
    }
    case 'regex':
      return `/${m.pattern ?? ''}/`;
    default:
      // A kind that only a newer version knows.
      return '';
  }
}
