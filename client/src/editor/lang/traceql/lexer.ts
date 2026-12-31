/**
 * The TraceQL tokens (T09-003), for highlighting and for the reader of `src/traces/query/`: strings `"…"` with `\`
 * escapes (ending at the line) and `` `…` `` as written, numbers, durations (`1.5s`, `1h30m`), words with `:`
 * (`trace:duration`), attributes (`span.a-b/c`, `.a`; before a key in quotes, `span."a b"`, only up to the dot),
 * variables (`$name`, `${name}`), operators by maximal munch and the punctuation. Every character belongs to one token;
 * one that starts none is an `error` token. Whether a query is valid is PulsusDB's to say (T09-002).
 */

export type TraceTokenKind =
  | 'space'
  | 'ident'
  | 'variable'
  | 'string'
  | 'number'
  | 'duration'
  | 'op'
  | 'lbrace'
  | 'rbrace'
  | 'lparen'
  | 'rparen'
  | 'comma'
  | 'error';

export interface TraceToken {
  readonly kind: TraceTokenKind;
  /** UTF-16 index of the first character. */
  readonly from: number;
  /** UTF-16 index after the last character. */
  readonly to: number;
  /** A string's closing quote is present; true for every other token. */
  readonly closed: boolean;
}

/** Longest first: maximal munch. */
const OPERATORS = [
  '>=',
  '>>',
  '<=',
  '<<',
  '!=',
  '!~',
  '=~',
  '&&',
  '||',
  '>',
  '<',
  '=',
  '!',
  '~',
  '|',
  '+',
  '-',
  '*',
  '/',
  '%',
  '^',
];

const PUNCT: Readonly<Record<string, TraceTokenKind>> = {
  '{': 'lbrace',
  '}': 'rbrace',
  '(': 'lparen',
  ')': 'rparen',
  ',': 'comma',
};

const SPACE = /^[ \t\r\n\f\v]+/;
const NUMBER = /^(?:\d+(?:\.\d+)?|\.\d+)/;
const UNIT = '(?:ns|us|µs|ms|s|m|h)';
const DURATION = new RegExp(`^(?:\\d+(?:\\.\\d+)?|\\.\\d+)${UNIT}(?:\\d+${UNIT})*`);
/** An attribute, or a word. */
const IDENT = /^(?:[A-Za-z_][A-Za-z0-9_]*)?\.[A-Za-z0-9_.:/-]*|^[A-Za-z_][A-Za-z0-9_:]*/;
const VARIABLE = /^\$(?:\{[A-Za-z_][A-Za-z0-9_]*\}|[A-Za-z_][A-Za-z0-9_]*)/;

const token = (kind: TraceTokenKind, from: number, to: number, closed = true): TraceToken => ({
  kind,
  from,
  to,
  closed,
});

/** A raw string from `start` whose text is searched from `pos` for the closing backtick. */
function rawFrom(text: string, start: number, pos: number): TraceToken {
  const end = text.indexOf('`', pos);
  return end < 0 ? token('string', start, text.length, false) : token('string', start, end + 1);
}

/**
 * The token at `pos` (< text.length). `inRaw`: `pos` is inside a raw string opened on an earlier
 * line (the editor lexes line by line).
 */
export function scanAt(text: string, pos: number, inRaw = false): TraceToken {
  if (inRaw) return rawFrom(text, pos, pos);
  const rest = text.slice(pos);
  const c = text[pos] ?? '';
  const space = SPACE.exec(rest);
  if (space !== null) return token('space', pos, pos + space[0].length);
  if (c === '"') {
    for (let i = pos + 1; i < text.length; i++) {
      const d = text[i];
      if (d === '\\') i++;
      else if (d === '"') return token('string', pos, i + 1);
      else if (d === '\n') return token('string', pos, i, false);
    }
    return token('string', pos, text.length, false);
  }
  if (c === '`') return rawFrom(text, pos, pos + 1);
  const v = VARIABLE.exec(rest);
  if (v !== null) return token('variable', pos, pos + v[0].length);
  const d = DURATION.exec(rest);
  if (d !== null) return token('duration', pos, pos + d[0].length);
  const n = NUMBER.exec(rest);
  if (n !== null) return token('number', pos, pos + n[0].length);
  const id = IDENT.exec(rest);
  if (id !== null) return token('ident', pos, pos + id[0].length);
  const p = PUNCT[c];
  if (p !== undefined) return token(p, pos, pos + 1);
  const op = OPERATORS.find((o) => rest.startsWith(o));
  if (op !== undefined) return token('op', pos, pos + op.length);
  const cp = rest.codePointAt(0) ?? 0;
  return token('error', pos, pos + (cp > 0xffff ? 2 : 1));
}

/** Every token of `text`, in order. */
export function lexTraceQL(text: string): TraceToken[] {
  const out: TraceToken[] = [];
  for (let pos = 0; pos < text.length;) {
    const t = scanAt(text, pos);
    out.push(t);
    pos = t.to;
  }
  return out;
}
