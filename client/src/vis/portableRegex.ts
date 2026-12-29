/**
 * The portable subset of regular expressions (T28-002; rules R1 to R7) and the names its patterns read: a stored pattern
 * means the same in the server, the browser and the engine. Apart from the resolver (`fields.ts`), since every page
 * checks boards and few resolve fields.
 */
import { compileRegex } from './regexVm';

/** A regex subject over this many code points never matches. */
export const MAX_SUBJECT = 256;
/** The longest pattern, code points (R1). */
export const MAX_PATTERN = 200;
/** The largest repeat bound (R5). */
const MAX_REPEAT = 16;

const TERMINATORS = ['\n', '\r', ' ', ' '] as const;

/** `s` with each line terminator (U+000A, U+000D, U+2028, U+2029) as a space. */
export function normaliseName(s: string): string {
  let out = s;
  for (const t of TERMINATORS) if (out.includes(t)) out = out.replaceAll(t, ' ');
  return out;
}

/** The number of code points of `s`. */
export function codePoints(s: string): number {
  let n = 0;
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c >= 0xd800 && c <= 0xdbff && i + 1 < s.length) {
      const d = s.charCodeAt(i + 1);
      if (d >= 0xdc00 && d <= 0xdfff) i += 1;
    }
    n += 1;
  }
  return n;
}

/** The escapes of the subset outside a class (R3), and inside one. */
const ESCAPES = new Set('dDwWtfv^$\\.*+?()[]{}|/');
const CLASS_ESCAPES = new Set('dwtfv^$\\.*+?()[]{}|/-');
const isTerminator = (c: string): boolean => (TERMINATORS as readonly string[]).includes(c);

/** `{n}`, `{n,}` or `{n,m}` at `cps[i]` with n ≤ m ≤ 16 and no leading zero: its length, or 0. */
function repeatLength(cps: readonly string[], i: number): number {
  let j = i + 1;
  const num = (): number | null => {
    const from = j;
    while (j < cps.length && (cps[j] ?? '') >= '0' && (cps[j] ?? '') <= '9') j += 1;
    const len = j - from;
    if (len === 0 || len > 3 || (len > 1 && cps[from] === '0')) return null;
    return Number(cps.slice(from, j).join(''));
  };
  const n = num();
  if (n === null || n > MAX_REPEAT) return 0;
  if (cps[j] === ',') {
    j += 1;
    if (cps[j] !== '}') {
      const m = num();
      if (m === null || m > MAX_REPEAT || m < n) return 0;
    }
  }
  return cps[j] === '}' ? j + 1 - i : 0;
}

/** The end of the class starting at `cps[i]` (`[`), or -1 when R3 or R4 refuses it. */
function classEnd(cps: readonly string[], i: number): number {
  let j = i + 1;
  if (cps[j] === '^') j += 1;
  if (cps[j] === ']') return -1;
  for (; j < cps.length; j++) {
    const c = cps[j] ?? '';
    if (isTerminator(c) || c === '[') return -1;
    if (c === '\\') {
      if (!CLASS_ESCAPES.has(cps[j + 1] ?? '')) return -1;
      j += 1;
      continue;
    }
    if (c === ']') return j + 1;
    if ((c === '&' || c === '-' || c === '~') && cps[j + 1] === c) return -1;
  }
  // Unclosed: the compile refuses it (R7).
  return cps.length;
}

/** Whether R1 to R6 refuse `p` (the server's `portableSyntax`). */
function syntaxIssue(p: string): boolean {
  const cps = Array.from(p);
  if (cps.length === 0 || cps.length > MAX_PATTERN) return true;
  // Per open group: whether it holds a quantifier (R6).
  const groups: boolean[] = [];
  let quantifiedGroup = false;
  for (let i = 0; i < cps.length;) {
    const c = cps[i] ?? '';
    if (isTerminator(c)) return true;
    let closed = false;
    switch (c) {
      case '\\':
        if (!ESCAPES.has(cps[i + 1] ?? '')) return true;
        i += 2;
        break;
      case '[': {
        const end = classEnd(cps, i);
        if (end < 0) return true;
        i = end;
        break;
      }
      case ']':
      case '}':
        return true;
      case '(':
        if (cps[i + 1] === '?') {
          if (cps[i + 2] !== ':') return true;
          i += 3;
        } else i += 1;
        groups.push(false);
        break;
      case ')': {
        const q = groups.pop();
        if (q === true && groups.length > 0) groups[groups.length - 1] = true;
        quantifiedGroup = q === true;
        closed = q !== undefined;
        i += 1;
        break;
      }
      case '*':
      case '+':
      case '?':
      case '{': {
        const len = c === '{' ? repeatLength(cps, i) : 1;
        if (len === 0) return true;
        if (quantifiedGroup) return true;
        if (groups.length > 0) groups[groups.length - 1] = true;
        i += len;
        if (cps[i] === '?') i += 1;
        break;
      }
      default:
        i += 1;
    }
    if (!closed) quantifiedGroup = false;
  }
  return false;
}

/**
 * Whether the portable rules refuse `p` (T28-002; the server's `portableRegexIssue`): R1 to R6
 * (length, flags and lookaround, escapes, class syntax, repeats, nested repeats), then R7, the
 * compile (`compileRegex` null).
 */
export function portableRegexIssue(p: string): boolean {
  return syntaxIssue(p) || compileRegex(p) === null;
}
