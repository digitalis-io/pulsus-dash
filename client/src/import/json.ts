/**
 * Typed reads of an untrusted JSON value (#888, `docs/client/import.md`): own members only, and a member of
 * another type is its default. Nothing here throws.
 */
export type Rec = Readonly<Record<string, unknown>>;

const EMPTY: Rec = Object.freeze({});

export const isRec = (v: unknown): v is Rec =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

/** `o`'s own member `k`, or undefined. */
export function own(o: unknown, k: string): unknown {
  return isRec(o) && Object.hasOwn(o, k) ? o[k] : undefined;
}
/** The member at a path of keys. */
export function at(o: unknown, ...path: readonly string[]): unknown {
  let v = o;
  for (const k of path) v = own(v, k);
  return v;
}
export function rec(o: unknown, ...path: readonly string[]): Rec {
  const v = at(o, ...path);
  return isRec(v) ? v : EMPTY;
}
export function list(o: unknown, ...path: readonly string[]): readonly unknown[] {
  const v = at(o, ...path);
  return Array.isArray(v) ? (v as readonly unknown[]) : [];
}
export function text(o: unknown, ...path: readonly string[]): string {
  const v = at(o, ...path);
  return typeof v === 'string' ? v : '';
}
/** A finite number, also one written as a string (old files), else null. */
export function number(o: unknown, ...path: readonly string[]): number | null {
  const v = at(o, ...path);
  if (typeof v === 'number') return Number.isFinite(v) ? v : null;
  if (typeof v !== 'string' || !/^\s*[+-]?(\d+\.?\d*|\.\d+)([eE][+-]?\d+)?\s*$/.test(v))
    return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}
export function flag(o: unknown, ...path: readonly string[]): boolean {
  return at(o, ...path) === true;
}
export function clamp(v: number, lo: number, hi: number): number {
  return Math.min(Math.max(v, lo), hi);
}

// eslint-disable-next-line no-control-regex -- control characters are what is removed
const CONTROLS = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/g;

/** `s` with U+FFFD for each half of a surrogate pair that stands alone. */
export function wellFormed(s: string): string {
  return s.replace(/\p{Surrogate}/gu, '\ufffd');
}

/** Without control characters but tab and line breaks, and with U+FFFD for half a surrogate pair. */
export function clean(s: string): string {
  return wellFormed(s).replace(CONTROLS, '');
}
/** `s` for a person to read: without control characters, and without those that turn the direction of a line. */
export function shown(s: string): string {
  return clean(s).replace(/\r(?!\n)|[\u202a-\u202e\u2066-\u2069]/g, '');
}
/** One line of at most `max` code points. */
export function line(s: string, max: number): string {
  const one = clean(s)
    .replace(/[\t\r\n]+/g, ' ')
    .trim();
  const cps = Array.from(one);
  return cps.length <= max ? one : cps.slice(0, max).join('');
}

/** JSON with every object's own keys sorted: the text a source board's hash is of. No object is built. */
export function canonical(
  v: unknown,
  drop: (path: readonly string[]) => boolean,
  path: readonly string[] = [],
): string {
  if (Array.isArray(v)) return `[${v.map((x) => canonical(x, drop, [...path, '*'])).join(',')}]`;
  if (!isRec(v)) return JSON.stringify(v);
  const parts: string[] = [];
  for (const k of Object.keys(v).sort()) {
    const p = [...path, k];
    if (!drop(p)) parts.push(`${JSON.stringify(k)}:${canonical(v[k], drop, p)}`);
  }
  return `{${parts.join(',')}}`;
}
