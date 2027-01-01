/**
 * What is surely wrong in a pattern or an address, before it is sent (T09-016, T09-029). Only what the source is known to
 * refuse; anything else is sent, and the source says what it thinks of it.
 */
import type { LineKind } from './lineTexts';

export type Fault =
  | 'empty'
  /** A bracket isn't closed, or one is closed that wasn't opened. */
  | 'open'
  | 'close'
  /** Nothing to repeat; a repeat of a repeat; more than 1,000; `{` that is no number. */
  | 'nothing'
  | 'twice'
  | 'many'
  | 'brace'
  /** A backslash at the end. */
  | 'end'
  | 'around'
  | 'back'
  | 'address'
  | 'prefix'
  | 'mixed'
  | 'backwards';

const MOST = 1000;
const REPEAT = /\{([0-9]+)(?:,([0-9]*))?\}/y;
/** What stands at the beginning of a bracket; with `)` it only sets flags. */
const HEAD = /\?(?:P?<[A-Za-z0-9_]+>|[A-Za-z-]*[:)])/y;
const POSIX = /\[:\^?[a-z]*:\]/y;
/** Literal stretches, and patterns with comments: nobody knows here what in them is a sign. */
const UNKNOWN = /\\Q|\(\?[A-Za-z]*x/;

const at = (re: RegExp, s: string, i: number): RegExpExecArray | null => {
  re.lastIndex = i;
  return re.exec(s);
};

/** The `]` that closes the class at `i`; -1 without one, null when the class is one that is read in several ways. */
function classEnd(p: string, i: number): number | null {
  let j = i + 1;
  if (p.charAt(j) === '^') j++;
  if (p.charAt(j) === ']') j++;
  for (; j < p.length; j++) {
    const c = p.charAt(j);
    if (c === ']') return j;
    if (c === '\\') j++;
    else if (c === '[') {
      const name = at(POSIX, p, j);
      if (name === null) return null;
      j += name[0].length - 1;
    }
  }
  return -1;
}

export function patternFault(p: string): Fault | null {
  if (UNKNOWN.test(p)) return null;
  let open = 0;
  let before: 'nothing' | 'item' | 'repeat' = 'nothing';
  for (let i = 0; i < p.length; i++) {
    const c = p.charAt(i);
    let repeats = '*+?'.includes(c);
    if (c === '\\') {
      const name = p.charAt(++i);
      if (name === '') return 'end';
      if (name === 'k' || (/[1-9]/.test(name) && !/[0-7]/.test(p.charAt(i + 1)))) return 'back';
      if ('pPx'.includes(name) && p.charAt(i + 1) === '{') {
        i = p.indexOf('}', i);
        if (i < 0) return null;
      }
      before = 'item';
    } else if (c === '[') {
      const end = classEnd(p, i);
      if (end === null) return null;
      if (end < 0) return 'open';
      i = end;
      before = 'item';
    } else if (c === '(') {
      if (/^\?<?[=!]/.test(p.slice(i + 1, i + 4))) return 'around';
      if (p.startsWith('?P=', i + 1)) return 'back';
      if (p.charAt(i + 1) === '?') {
        const head = at(HEAD, p, i + 1);
        if (head === null) return null;
        i += head[0].length;
        if (head[0].endsWith(')')) {
          if (before === 'repeat') before = 'item';
          continue;
        }
      }
      open++;
      before = 'nothing';
    } else if (c === ')') {
      if (--open < 0) return 'close';
      before = 'item';
    } else if (c === '|') before = 'nothing';
    else if (c === '{') {
      const m = at(REPEAT, p, i);
      if (m === null) return 'brace';
      if (Math.max(Number(m[1]), Number(m[2] ?? 0)) > MOST) return 'many';
      i += m[0].length - 1;
      repeats = true;
    } else if (!repeats) before = 'item';
    if (!repeats) continue;
    if (before !== 'item') return before === 'repeat' ? 'twice' : 'nothing';
    before = 'repeat';
    // Only makes it take as little as it can.
    if (p.charAt(i + 1) === '?') i++;
  }
  return open > 0 ? 'open' : null;
}

const V4 = /^(?:(?:0|[1-9][0-9]{0,2})(?:\.(?!$)|$)){4}$/;

/** An address as text that sorts like its number, with its bits; null when it is none. */
function address(s: string): { readonly bits: 32 | 128; readonly key: string } | null {
  const four = (v4: string): string | null => {
    const parts = V4.test(v4) ? v4.split('.').map(Number) : [];
    return parts.length === 4 && parts.every((n) => n < 256)
      ? parts.map((n) => n.toString(16).padStart(2, '0')).join('')
      : null;
  };
  if (!s.includes(':')) {
    const key = four(s);
    return key === null ? null : { bits: 32, key };
  }
  // The last 32 bits may be written as an address of the other kind.
  const last = s.slice(s.lastIndexOf(':') + 1);
  const tail = last.includes('.') ? four(last) : '';
  if (tail === null) return null;
  const whole = tail === '' ? s : `${s.slice(0, -last.length)}${tail.slice(0, 4)}:${tail.slice(4)}`;
  const sides = whole.split('::').map((side) => (side === '' ? [] : side.split(':')));
  const groups = sides.flat();
  const [head = [], rest] = sides;
  if (
    sides.length > 2 ||
    !groups.every((g) => /^[0-9A-Fa-f]{1,4}$/.test(g)) ||
    (rest === undefined ? groups.length !== 8 : groups.length > 7)
  ) {
    return null;
  }
  const zeros = Array.from({ length: 8 - groups.length }, () => '0');
  const key = [...head, ...zeros, ...(rest ?? [])].map((g) => g.toLowerCase().padStart(4, '0'));
  return { bits: 128, key: key.join('') };
}

/** One address, `from-to`, or a network such as `10.0.0.0/8`. */
export function addressFault(s: string): Fault | null {
  const [, one = '', sign, other = ''] = /^([^/-]*)([/-])?(.*)$/s.exec(s) ?? [];
  const a = address(one);
  if (a === null) return 'address';
  if (sign === undefined) return null;
  if (sign === '/') return /^[0-9]{1,3}$/.test(other) && Number(other) <= a.bits ? null : 'prefix';
  const b = address(other);
  if (b === null) return 'address';
  if (a.bits !== b.bits) return 'mixed';
  return a.key > b.key ? 'backwards' : null;
}

/** What is wrong with a text of a row; null when nothing is known to be. */
/** `isChanged`: the lines were written anew before it; then the source takes a brace that isn't a repeat. */
export function faultOf(kind: LineKind, text: string, isChanged = false): Fault | null {
  if (text === '') return 'empty';
  if (kind === 'text') return null;
  const fault = kind === 'pattern' ? patternFault(text) : addressFault(text);
  return fault === 'brace' && isChanged ? null : fault;
}
