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
function topAlternation(p: string): boolean {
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

/** A source's `/…/` as a pattern of a whole name; null when it can't be carried. */
export function portable(source: string): string | null {
  const { pattern, flags } = unwrap(source);
  if (flags.replace(/[gu]/g, '') !== '') return null;
  const p = whole(pattern);
  return portableRegexIssue(p) ? null : p;
}
