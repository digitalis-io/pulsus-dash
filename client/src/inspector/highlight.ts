/**
 * The Inspector's small highlighters (owner decision 2026-12-01, T25 §4.4): a PromQL or LogQL
 * query split into tokens for the query block (the query editor's `syn-*` colours), and a log line
 * split into plain and marked runs (the words the query's line filters matched, and the words of
 * the line's own level). Pure and tolerant: any input splits, and the parts join back to the input.
 */
import type { LogLevel } from '../data/logFrame';

export type TokenKind =
  'label' | 'string' | 'regex' | 'number' | 'func' | 'keyword' | 'op' | 'punct' | 'text';

export interface QueryToken {
  readonly kind: TokenKind;
  readonly text: string;
}

const KEYWORDS: ReadonlySet<string> = new Set([
  'by',
  'without',
  'on',
  'ignoring',
  'group_left',
  'group_right',
  'offset',
  'bool',
  'and',
  'or',
  'unless',
  // LogQL parsers and formatters.
  'json',
  'logfmt',
  'regexp',
  'pattern',
  'unpack',
  'line_format',
  'label_format',
  'unwrap',
  'drop',
  'keep',
  'decolorize',
]);

/** Keywords whose parenthesised list names labels. */
const GROUPING: ReadonlySet<string> = new Set([
  'by',
  'without',
  'on',
  'ignoring',
  'group_left',
  'group_right',
]);

/** Longest first. */
const OPS = [
  '|=',
  '|~',
  '!=',
  '!~',
  '=~',
  '==',
  '>=',
  '<=',
  '|>',
  '=',
  '>',
  '<',
  '+',
  '-',
  '*',
  '/',
  '%',
  '^',
  '|',
];
const REGEX_OPS: ReadonlySet<string> = new Set(['=~', '!~', '|~']);

const IDENT = /[A-Za-z_:][\w:.]*/y;
const NUMBER = /\d+(?:\.\d+)?(?:ms|[smhdwy])?(?![\w])/y;
const SPACE = /\s+/y;

function stringEnd(s: string, at: number): number {
  const q = s[at];
  let i = at + 1;
  while (i < s.length && s[i] !== q) i += q !== '`' && s[i] === '\\' ? 2 : 1;
  return Math.min(i + 1, s.length);
}

function match(re: RegExp, s: string, at: number): string | null {
  re.lastIndex = at;
  const m = re.exec(s);
  return m === null ? null : m[0];
}

/** The query's tokens, in order; their texts join back to `text`. */
export function highlightQuery(text: string): QueryToken[] {
  const out: QueryToken[] = [];
  const push = (kind: TokenKind, t: string): void => {
    const last = out[out.length - 1];
    if (last !== undefined && last.kind === kind && (kind === 'text' || kind === 'punct')) {
      out[out.length - 1] = { kind, text: last.text + t };
    } else out.push({ kind, text: t });
  };
  let lastOp: string | null = null;
  // After a grouping keyword, the next parenthesised list names labels.
  let grouping = false;
  let inGroup = false;
  let i = 0;
  while (i < text.length) {
    const c = text[i] ?? '';
    const ws = match(SPACE, text, i);
    if (ws !== null) {
      push('text', ws);
      i += ws.length;
      continue;
    }
    if (c === '"' || c === "'" || c === '`') {
      const end = stringEnd(text, i);
      push(lastOp !== null && REGEX_OPS.has(lastOp) ? 'regex' : 'string', text.slice(i, end));
      lastOp = null;
      i = end;
      continue;
    }
    const op = OPS.find((o) => text.startsWith(o, i));
    if (op !== undefined) {
      push('op', op);
      lastOp = op;
      i += op.length;
      continue;
    }
    lastOp = null;
    if (c === '(') {
      if (grouping) inGroup = true;
      grouping = false;
      push('punct', c);
      i += 1;
      continue;
    }
    if (c === ')') {
      inGroup = false;
      push('punct', c);
      i += 1;
      continue;
    }
    if ('{}[],'.includes(c)) {
      push('punct', c);
      i += 1;
      continue;
    }
    const num = match(NUMBER, text, i);
    if (num !== null) {
      push('number', num);
      i += num.length;
      continue;
    }
    const id = match(IDENT, text, i);
    if (id !== null) {
      i += id.length;
      const rest = text.slice(i).trimStart();
      if (KEYWORDS.has(id.toLowerCase())) {
        push('keyword', id);
        grouping = GROUPING.has(id.toLowerCase());
      } else if (inGroup || /^(?:=~|!~|!=|=(?!=))/.test(rest)) {
        push('label', id);
      } else if (rest.startsWith('(') || /^(?:by|without)\b/i.test(rest)) {
        // `sum(…)`, and an aggregation before its grouping: `sum by (…) (…)`.
        push('func', id);
      } else {
        push('text', id);
      }
      continue;
    }
    push('text', c);
    i += 1;
  }
  return out;
}

export interface LineRun {
  readonly text: string;
  readonly marked: boolean;
}

/** The words of a level that the line is marked on (case-insensitive, whole words). */
const LEVEL_WORDS: Readonly<Partial<Record<LogLevel, readonly string[]>>> = {
  critical: [
    'critical',
    'crit',
    'fatal',
    'panic',
    'error',
    'err',
    'exception',
    'failed',
    'failure',
  ],
  error: [
    'error',
    'err',
    'errors',
    'exception',
    'failed',
    'failure',
    'fatal',
    'panic',
    'timeout',
    'refused',
    'denied',
  ],
  warn: ['warn', 'warning', 'deprecated', 'retry', 'retrying', 'timeout', 'slow'],
};

const escapeRe = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** The literals of a LogQL query's `|=` line filters (the words a line was matched on). */
export function lineFilterTerms(query: string): string[] {
  const terms: string[] = [];
  for (const t of query.matchAll(/\|=\s*(["`])((?:\\.|(?!\1).)*)\1/g)) {
    const raw = t[2] ?? '';
    const v = t[1] === '"' ? raw.replace(/\\(.)/g, '$1') : raw;
    if (v.trim() !== '') terms.push(v);
  }
  return terms;
}

/**
 * `line` as plain and marked runs: the query's `|=` literals (as written) and the level's words
 * (whole words, any case). At most `limit` marks, so a long line stays cheap to render.
 */
export function markLine(
  line: string,
  level: LogLevel | null,
  terms: readonly string[],
  limit = 64,
): LineRun[] {
  const alts: string[] = terms.map(escapeRe);
  const words = level === null ? undefined : LEVEL_WORDS[level];
  if (words !== undefined) alts.push(`\\b(?:${words.map(escapeRe).join('|')})\\b`);
  if (alts.length === 0) return [{ text: line, marked: false }];
  const re = new RegExp(alts.join('|'), words === undefined ? 'g' : 'gi');
  const out: LineRun[] = [];
  let at = 0;
  let n = 0;
  for (const m of line.matchAll(re)) {
    if (n >= limit) break;
    const start = m.index;
    if (m[0] === '') continue;
    if (start > at) out.push({ text: line.slice(at, start), marked: false });
    out.push({ text: m[0], marked: true });
    at = start + m[0].length;
    n += 1;
  }
  if (at < line.length) out.push({ text: line.slice(at), marked: false });
  return out.length === 0 ? [{ text: line, marked: false }] : out;
}
