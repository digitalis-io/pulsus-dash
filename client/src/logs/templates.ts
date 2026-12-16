/**
 * Templates in the browser (T26-043; #377 §3.1): `templateOf` and `fragmentOf`, byte for byte the
 * server's `TemplateOf` and `FragmentOf` (`server/internal/pulsusdb/logs/templates.go`), over the
 * shared fixture `wire/fixtures/json/log-templates.json`. One pass over the UTF-16 code units,
 * counting UTF-8 bytes per code point (a lone surrogate counts 3, as U+FFFD); no regex and no
 * `TextEncoder`. White space is ASCII space, tab, LF, VT, FF and CR. In the lazy `PatternList`
 * chunk.
 */

/** The variable part of a template. */
export const MARK = '<_>';
/** Bytes of a line read. */
export const TEMPLATE_LINE_BYTES = 1024;
/** Tokens of a line read. */
export const TEMPLATE_TOKENS = 64;
/** A longer core or value becomes the mark. */
export const TEMPLATE_TOKEN_BYTES = 64;
/** A template is cut at this many bytes. */
export const TEMPLATE_BYTES = 512;
/** A shorter fragment is none. */
export const MIN_FRAGMENT_BYTES = 3;

const isSpace = (c: number): boolean => c === 32 || (c >= 9 && c <= 13);

/** `( [ { < " '`: the leading run a token keeps. */
const isOpen = (c: number): boolean =>
  c === 0x28 || c === 0x5b || c === 0x7b || c === 0x3c || c === 0x22 || c === 0x27;

/** `) ] } > " ' , ; : .`: the trailing run a token keeps. */
const isClose = (c: number): boolean =>
  c === 0x29 ||
  c === 0x5d ||
  c === 0x7d ||
  c === 0x3e ||
  c === 0x22 ||
  c === 0x27 ||
  c === 0x2c ||
  c === 0x3b ||
  c === 0x3a ||
  c === 0x2e;

/** UTF-8 bytes of the code point at `s[i]` (a lone surrogate 3), times 8, plus its code units. */
function unitAt(s: string, i: number): number {
  const c = s.charCodeAt(i);
  if (c < 0x80) return 9;
  if (c < 0x800) return 17;
  if (c >= 0xd800 && c <= 0xdbff) {
    const d = s.charCodeAt(i + 1);
    if (d >= 0xdc00 && d <= 0xdfff) return 34;
  }
  return 25;
}

/** UTF-8 bytes of `s[from, to)`. */
function bytesOf(s: string, from: number, to: number): number {
  let n = 0;
  for (let i = from; i < to;) {
    const u = unitAt(s, i);
    n += u >> 3;
    i += u & 7;
  }
  return n;
}

/** `s` cut to at most `n` UTF-8 bytes at a code point; a lone surrogate counts 3 bytes (U+FFFD). */
export function cutBytes(s: string, n: number): string {
  // A code unit is at most 3 bytes (a surrogate pair is 4 bytes over 2 units).
  if (s.length * 3 <= n) return s;
  let bytes = 0;
  for (let i = 0; i < s.length;) {
    const u = unitAt(s, i);
    bytes += u >> 3;
    if (bytes > n) return s.slice(0, i);
    i += u & 7;
  }
  return s;
}

/** A core or value: the mark when it has an ASCII digit or is over 64 bytes, else itself. */
function classify(s: string, from: number, to: number): string {
  if (to - from > TEMPLATE_TOKEN_BYTES / 3 && bytesOf(s, from, to) > TEMPLATE_TOKEN_BYTES) {
    return MARK;
  }
  for (let i = from; i < to; i += 1) {
    const c = s.charCodeAt(i);
    if (c >= 0x30 && c <= 0x39) return MARK;
  }
  return s.slice(from, to);
}

/** The template of the token `s[from, to)` (a run without white space). */
function tokenOf(s: string, from: number, to: number): string {
  let i = from;
  while (i < to && isOpen(s.charCodeAt(i))) i += 1;
  let j = to;
  while (j > i && isClose(s.charCodeAt(j - 1))) j -= 1;
  // A key=value or key:value at the core's first = or :, the key non-empty.
  let k = -1;
  for (let x = i; x < j; x += 1) {
    const c = s.charCodeAt(x);
    if (c === 0x3d || c === 0x3a) {
      k = x;
      break;
    }
  }
  const core = k > i ? s.slice(i, k + 1) + classify(s, k + 1, j) : classify(s, i, j);
  return s.slice(from, i) + core + s.slice(j, to);
}

/**
 * The template of a log line (T26-043): its first 1 024 bytes (cut at a code point) split on runs
 * of white space into at most 64 tokens, each keeping its wrapper runs, its key and separator, and
 * its core or value unless that has an ASCII digit or is over 64 bytes (then `<_>`); joined by one
 * space and cut at 512 bytes.
 */
export function templateOf(line: string): string {
  const s = cutBytes(line, TEMPLATE_LINE_BYTES);
  let out = '';
  let n = 0;
  for (let i = 0; i < s.length && n < TEMPLATE_TOKENS;) {
    if (isSpace(s.charCodeAt(i))) {
      i += 1;
      continue;
    }
    let j = i + 1;
    while (j < s.length && !isSpace(s.charCodeAt(j))) j += 1;
    out += n > 0 ? ` ${tokenOf(s, i, j)}` : tokenOf(s, i, j);
    n += 1;
    i = j;
  }
  return cutBytes(out, TEMPLATE_BYTES);
}

/** `s` without leading and trailing white space. */
function trimSpace(s: string): string {
  let i = 0;
  let j = s.length;
  while (i < j && isSpace(s.charCodeAt(i))) i += 1;
  while (j > i && isSpace(s.charCodeAt(j - 1))) j -= 1;
  return s.slice(i, j);
}

/**
 * A template's fragment (T26-043): its longest literal run between `<_>` marks (the first of
 * equal length, in bytes), trimmed of white space, when it is at least 3 bytes; else null.
 */
export function fragmentOf(template: string): string | null {
  let best = '';
  let bestBytes = 0;
  for (const part of template.split(MARK)) {
    const run = trimSpace(part);
    const n = bytesOf(run, 0, run.length);
    if (n > bestBytes) {
      best = run;
      bestBytes = n;
    }
  }
  return bestBytes < MIN_FRAGMENT_BYTES ? null : best;
}
