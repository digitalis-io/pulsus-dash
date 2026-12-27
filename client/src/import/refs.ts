/**
 * Where a query text refers to variables (#888 M5; T07-031). One linear scan, by the lexical states and the
 * contexts of the server's planner (`server/internal/pulsusdb/vars/context.go`), so that what the converter leaves
 * as a reference is one that the server writes a picked value into.
 */
import type { QueryLang } from '../api/types';

export type Place =
  /** The value of `=` or `!=`: of a matcher, a line filter or a label filter. */
  | 'eq'
  /** The value of `=~` or `!~`, the same. */
  | 're'
  /** Any other string: a function's argument, a pipeline stage. */
  | 'string'
  /** Outside strings. */
  | 'top'
  | 'comment';

export interface Ref {
  readonly name: string;
  /** Its offsets in the text, `$` to the end of the name or brace. */
  readonly from: number;
  readonly to: number;
  readonly place: Place;
}

export interface QuotedText {
  /** The offsets of its quotes: `to` is after the closing one. */
  readonly from: number;
  readonly to: number;
  readonly quote: string;
  readonly place: Place;
  /** The operator before it, when `place` is eq or re. */
  readonly op: { readonly from: number; readonly text: string } | null;
  /** The label of a matcher or label filter, '' for a line filter. */
  readonly label: string;
  readonly refs: readonly Ref[];
}

export interface Scan {
  /** Every reference, macros too, in order. */
  readonly refs: readonly Ref[];
  readonly strings: readonly QuotedText[];
  /** Offsets [from, to) of strings and comments. */
  readonly skipped: readonly (readonly [number, number])[];
  /** Offsets [from, to) of comments. */
  readonly comments: readonly (readonly [number, number])[];
}

const NAME_START = /[A-Za-z_]/;
const NAME = /[A-Za-z0-9_]/;

/** A reference at `s[i]` = `$`: its name and end; null when the characters there are not one. */
export function referenceAt(s: string, i: number): { name: string; to: number } | null {
  const braced = s[i + 1] === '{';
  const from = i + (braced ? 2 : 1);
  if (!NAME_START.test(s[from] ?? '')) return null;
  let k = from;
  while (k < s.length && NAME.test(s.charAt(k))) k++;
  if (braced && s[k] !== '}') return null;
  return { name: s.slice(from, k), to: braced ? k + 1 : k };
}

/** Pipeline stages whose strings take no picked value. */
const STAGES = new Set(
  'json logfmt regexp pattern unpack line_format label_format unwrap drop keep decolorize distinct'.split(
    ' ',
  ),
);

interface Token {
  readonly kind: 'none' | 'ident' | 'op' | 'string' | 'ref' | 'punct';
  readonly text: string;
  readonly from: number;
}
const NONE: Token = { kind: 'none', text: '', from: 0 };

export function scan(s: string, lang: QueryLang): Scan {
  const logql = lang === 'logql';
  const refs: Ref[] = [];
  const strings: QuotedText[] = [];
  const skipped: [number, number][] = [];
  const comments: [number, number][] = [];
  let braces = 0;
  let stage = '';
  let pending = false;
  let last = NONE;
  let prev = NONE;
  const push = (t: Token): void => {
    prev = last;
    last = t;
    if (!logql || braces > 0) return;
    if (t.kind === 'op' && t.text === '|') {
      stage = '';
      pending = true;
    } else if (t.kind === 'op' && ['|=', '|~', '|>'].includes(t.text)) {
      stage = '|line';
      pending = false;
    } else if (pending) {
      if (t.kind === 'ident') stage = t.text;
      pending = false;
    }
  };
  const placeOf = (): { place: Place; op: QuotedText['op']; label: string } => {
    const none = { place: 'string', op: null, label: '' } as const;
    if (last.kind !== 'op') return none;
    const op = { from: last.from, text: last.text };
    const place =
      op.text === '=' || op.text === '!='
        ? 'eq'
        : op.text === '=~' || op.text === '!~'
          ? 're'
          : null;
    const label = prev.kind === 'ident' ? prev.text : '';
    if (braces > 0) return place === null ? none : { place, op, label };
    if (!logql) return none;
    if (op.text === '|=' || op.text === '|~')
      return { place: op.text === '|=' ? 'eq' : 're', op, label: '' };
    if (place === null) return none;
    const filter = prev.kind === 'ident' || op.text === '=' || op.text === '=~';
    if (STAGES.has(stage)) return none;
    if (!filter) return { place, op, label: '' };
    return stage === '' || stage === '|line' ? none : { place, op, label };
  };
  for (let i = 0; i < s.length;) {
    const c = s.charAt(i);
    if (c === '"' || c === '`' || (c === "'" && !logql)) {
      const at = placeOf();
      const own: Ref[] = [];
      let j = i + 1;
      for (; j < s.length && s[j] !== c && !(s[j] === '\n' && c !== '`'); j++) {
        if (s[j] === '\\' && c !== '`') j++;
        else if (s[j] === '$') {
          const r = referenceAt(s, j);
          if (r === null) continue;
          own.push({ name: r.name, from: j, to: r.to, place: at.place });
          j = r.to - 1;
        }
      }
      const to = Math.min(j + 1, s.length);
      strings.push({ from: i, to, quote: c, ...at, refs: own });
      refs.push(...own);
      skipped.push([i, to]);
      push({ kind: 'string', text: '', from: i });
      i = to;
    } else if (c === '#') {
      let j = i;
      while (j < s.length && s[j] !== '\n' && s[j] !== '\r') {
        const r = s[j] === '$' ? referenceAt(s, j) : null;
        if (r !== null) refs.push({ name: r.name, from: j, to: r.to, place: 'comment' });
        j = r?.to ?? j + 1;
      }
      skipped.push([i, j]);
      comments.push([i, j]);
      i = j;
    } else if (c === '$' && referenceAt(s, i) !== null) {
      const r = referenceAt(s, i) ?? { name: '', to: i + 1 };
      refs.push({ name: r.name, from: i, to: r.to, place: 'top' });
      push({ kind: 'ref', text: r.name, from: i });
      i = r.to;
    } else if (/\s/.test(c)) i++;
    else if (/[A-Za-z0-9_:]/.test(c)) {
      let j = i;
      while (j < s.length && /[A-Za-z0-9_:]/.test(s.charAt(j))) j++;
      push({ kind: 'ident', text: s.slice(i, j), from: i });
      i = j;
    } else if (/[=!~|<>]/.test(c)) {
      let j = i;
      while (j < s.length && /[=!~|<>]/.test(s.charAt(j))) j++;
      push({ kind: 'op', text: s.slice(i, j), from: i });
      i = j;
    } else {
      if (c === '{') braces++;
      else if (c === '}') braces = Math.max(0, braces - 1);
      push({ kind: 'punct', text: c, from: i });
      i++;
    }
  }
  return { refs, strings, skipped, comments };
}

/** `s` with each string and comment as blanks, so that brackets and names in them are not read. */
export function blanked(s: string, x: Scan): string {
  let out = '';
  let from = 0;
  for (const [a, b] of x.skipped) {
    out += s.slice(from, a) + ' '.repeat(b - a);
    from = b;
  }
  return out + s.slice(from);
}

/** The text of a quoted string as the languages read it; null when an escape is not one of theirs. */
export function unquote(body: string, quote: string): string | null {
  if (quote === '`') return body;
  const simple: Readonly<Record<string, string>> = {
    a: '\u0007',
    b: '\b',
    f: '\f',
    n: '\n',
    r: '\r',
    t: '\t',
    v: '\v',
    '\\': '\\',
    "'": "'",
    '"': '"',
  };
  let out = '';
  for (let i = 0; i < body.length; i++) {
    const c = body.charAt(i);
    if (c !== '\\') {
      out += c;
      continue;
    }
    const e = body.charAt(++i);
    const digits = { x: 2, u: 4, U: 8 }[e];
    if (Object.hasOwn(simple, e)) out += simple[e] ?? '';
    else if (digits !== undefined) {
      const hex = body.slice(i + 1, i + 1 + digits);
      const n = Number.parseInt(hex, 16);
      if (hex.length !== digits || !/^[0-9a-fA-F]+$/.test(hex) || n > 0x10ffff) return null;
      // A byte over 0x7f is part of a character the text has no room to show here.
      if (e === 'x' && n > 0x7f) return null;
      out += String.fromCodePoint(n);
      i += digits;
    } else return null;
  }
  return out;
}

/** `s` as the body of a string in double quotes. A `$` of the text itself is written `\x24`. */
export function quoteBody(s: string, dollar: boolean): string {
  let out = '';
  for (const c of s) {
    const n = c.codePointAt(0) ?? 0;
    if (c === '\\' || c === '"') out += `\\${c}`;
    else if (c === '\n') out += '\\n';
    else if (c === '\r') out += '\\r';
    else if (c === '\t') out += '\\t';
    else if (n < 0x20 || n === 0x7f) out += `\\x${n.toString(16).padStart(2, '0')}`;
    else if (c === '$' && dollar) out += '\\x24';
    else out += c;
  }
  return out;
}

/** Whether a picked value may not stand after `before`, the decoded text of a regular expression up to it. */
export function closedToValues(before: string): boolean {
  let esc = false;
  let quoted = false;
  let klass = false;
  let items = 0;
  let brace = false;
  for (let i = 0; i < before.length; i++) {
    const c = before.charAt(i);
    if (quoted) {
      if (c === 'E' && before[i - 1] === '\\') quoted = false;
    } else if (esc) {
      esc = false;
      if (c === 'Q' && !klass) quoted = true;
      items++;
    } else if (c === '\\') esc = true;
    else if (klass) {
      if (c === ']' && items > 0) klass = false;
      else if (!(c === '^' && items === 0 && before[i - 1] === '[')) items++;
    } else if (brace) brace = c !== '}';
    else if (c === '[') {
      klass = true;
      items = 0;
    } else if (c === '{') brace = true;
  }
  return esc || quoted || klass || brace;
}
