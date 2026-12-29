/**
 * Regular expressions of a source file (#888 M1): they are never compiled with the platform's `RegExp`. The
 * portable subset decides, and one that it refuses is dropped with a note.
 */
import { portableRegexIssue } from '../vis/fields';

/** `/…/` without its slashes, and its flags; a pattern without slashes is as it is. */
export function unwrap(s: string): { readonly pattern: string; readonly flags: string } {
  const end = s.lastIndexOf('/');
  if (s.startsWith('/') && end > 0 && /^[a-z]*$/.test(s.slice(end + 1))) {
    return { pattern: s.slice(1, end).replaceAll('\\/', '/'), flags: s.slice(end + 1) };
  }
  return { pattern: s, flags: '' };
}

/** `s` as the text of a regular expression that matches it alone. */
export function quoteRegex(s: string): string {
  return s.replace(/[\\.+*?()|[\]{}^$]/g, '\\$&');
}

/** Whether an unescaped `|` is outside every group and class. */
export function topAlternation(p: string): boolean {
  let depth = 0;
  let inClass = false;
  for (let i = 0; i < p.length; i++) {
    const c = p[i];
    if (c === '\\') i++;
    else if (inClass) inClass = c !== ']';
    else if (c === '[') inClass = true;
    else if (c === '(') depth++;
    else if (c === ')') depth--;
    else if (c === '|' && depth === 0) return true;
  }
  return false;
}

/** The pattern that matches the whole of what `p` is found in: `.*` on each side that is open. */
export function whole(p: string): string {
  if (p === '') return '.*';
  if (topAlternation(p)) return `.*(?:${p}).*`;
  const from = p.startsWith('^');
  const to = p.endsWith('$') && !/(^|[^\\])(\\\\)*\\\$$/.test(p);
  const inner = p.slice(from ? 1 : 0, to ? -1 : undefined);
  if (inner === '.*') return inner;
  const open = { left: /^\.\*(?!\?)/.test(inner), right: /(^|[^\\])\.\*$/.test(inner) };
  return `${from || open.left ? '' : '.*'}${inner}${to || open.right ? '' : '.*'}`;
}

/** What the source compiles for a pattern: one without slashes is `^…$`, whatever is in it. Null for no pattern. */
export function anchored(
  source: string,
): { readonly pattern: string; readonly flags: string } | null {
  const u = unwrap(source);
  if (source.startsWith('/')) return u.pattern === source ? null : u;
  const { pattern: p } = u;
  if (topAlternation(p)) return { pattern: `^${p}$`, flags: '' };
  const from = p.startsWith('^') ? '' : '^';
  const to = /(^|[^\\])(\\\\)*\$$/.test(p) ? '' : '$';
  return { pattern: `${from}${p}${to}`, flags: '' };
}

/** A source's pattern as one of a whole name; null when it can't be carried. */
export function portable(source: string): string | null {
  const u = anchored(source);
  if (u === null || u.flags.replace(/[gu]/g, '') !== '') return null;
  // `^$`: the empty name, which nothing has.
  if (u.pattern === '^$') return null;
  const p = whole(u.pattern);
  return portableRegexIssue(p) ? null : p;
}
