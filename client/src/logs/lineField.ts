/**
 * The field that a value of an opened log line is for a query (T07-033): its name and its value as the database has them,
 * which for JSON aren't always those in the line. The rules are the server's (`pulsusdb/logsample.go`).
 */
import type { LogField } from '../api/logFields';
import type { FieldParser, FieldRef } from '../editor/lang/logql/edit';
import type { Structured } from './structured';

/** A value in the text of a line. */
export interface Leaf {
  readonly parser: FieldParser;
  /** The keys that lead to it. */
  readonly path: readonly string[];
  readonly value: string;
}

const INTEGER = /^-?(?:0|[1-9][0-9]*)$/;
const LONGEST = 18_446_744_073_709_551_615n;
const LEAST = -9_223_372_036_854_775_808n;

/** A JSON number as the database gives it; null when it holds none such. */
export function jsonNumber(raw: string): string | null {
  if (raw !== '-0' && INTEGER.test(raw)) {
    const n = BigInt(raw);
    if (n >= LEAST && n <= LONGEST) return raw;
  }
  const n = Number(raw);
  if (!Number.isFinite(n)) return null;
  const size = Math.abs(n);
  if (size !== 0 && (size < 1e-5 || size >= 1e16)) return n.toExponential();
  const s = Object.is(n, -0) ? '-0' : String(n);
  return s.includes('.') ? s : `${s}.0`;
}

const SAFE = /[^A-Za-z0-9_]/gu;

/** The name that the parsers give a path. */
export const nameOf = (path: readonly string[]): string =>
  path
    .map((key, k) => (k === 0 && /^[0-9]/.test(key) ? '_' : '') + key.replace(SAFE, '_'))
    .join('_');

/** The value at a JSON Pointer of a line; null for what is no field: a list and all in it, `null`, an empty text. */
export function leafAt(s: Structured, pointer: string): Leaf | null {
  const path = pointer
    .split('/')
    .slice(1)
    .map((k) => k.replaceAll('~1', '/').replaceAll('~0', '~'));
  if (s.kind === 'plain') return null;
  if (s.kind === 'logfmt') {
    const [key = ''] = path;
    // The first of a name counts.
    const value = s.pairs.find((p) => p.key === key)?.value ?? '';
    return value === '' || !/^[A-Za-z_][A-Za-z0-9_.\-/@]*$/.test(key)
      ? null
      : { parser: 'logfmt', path, value };
  }
  let node = s.root;
  for (const key of path) {
    const next = node.kind === 'object' ? node.entries.find((e) => e.key === key) : undefined;
    if (next === undefined) return null;
    node = next.value;
  }
  let value: string | null = null;
  if (node.kind === 'string') value = node.text;
  else if (node.kind === 'number') value = jsonNumber(node.raw);
  else if (node.kind === 'literal' && node.raw !== 'null') value = node.raw;
  return value === null || value === '' ? null : { parser: 'json', path, value };
}

const samePath = (a: readonly string[] | undefined, b: readonly string[]): boolean =>
  a !== undefined && a.length === b.length && a.every((k, i) => k === b[i]);

/**
 * The field of a value in a line: the one that the server found at that place, or that the query has extracted already,
 * or by the rules when the sample didn't have it. `outer` are the names of the line's labels and metadata: they keep a
 * name that the line has too.
 */
export function refOf(
  leaf: Leaf,
  known: readonly LogField[],
  outer: ReadonlySet<string>,
): FieldRef {
  const own = nameOf(leaf.path);
  const name = outer.has(own) ? `${own}_extracted` : own;
  const f =
    known.find(
      (k) => k.source === 'line' && k.parsers.includes(leaf.parser) && samePath(k.path, leaf.path),
    ) ?? known.find((k) => k.name === name && (k.source === 'query' || k.source === 'line'));
  return f === undefined
    ? { name, source: 'line', parsers: [leaf.parser] }
    : { name: f.name, source: f.source, parsers: f.parsers };
}
