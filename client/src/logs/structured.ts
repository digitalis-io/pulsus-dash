/**
 * Structured log lines (T26-006, T26-007; #369): one in-house reader that keeps every token as
 * written. `structure` reads a whole line as JSON (RFC 8259, within depth and length limits) or as
 * logfmt, else plain with the reason; `treeRows` lists the rows of a line's tree for a set of open
 * containers (JSON Pointers) and a page count per container. Numbers and literals stay as written
 * (`12345678901234567890`, `2.50`); strings are decoded for display only; object members keep their
 * order, duplicates included. Nothing is evaluated and nothing becomes HTML (T18-013): the tree is
 * text nodes. Results are cached per pager and ordinal (`structOf`), so only mounted rows are read.
 */
import { t } from '../i18n/t';

export type JsonNode =
  | { readonly kind: 'object'; readonly entries: readonly { key: string; value: JsonNode }[] }
  | { readonly kind: 'array'; readonly items: readonly JsonNode[] }
  | { readonly kind: 'string'; readonly text: string } // decoded
  | { readonly kind: 'number' | 'literal'; readonly raw: string }; // as written

export type PlainReason = 'plain' | 'invalid' | 'tooDeep' | 'tooLong';

export type Structured =
  | { readonly kind: 'json'; readonly root: JsonNode }
  | { readonly kind: 'logfmt'; readonly pairs: readonly { key: string; value: string }[] }
  | { readonly kind: 'plain'; readonly reason: PlainReason };

/** One row of a line's tree. */
export interface TreeRow {
  /** The node's JSON Pointer (RFC 6901); a Show more row has its container's. */
  readonly path: string;
  /** 1 for the root's children. */
  readonly depth: number;
  readonly key: string;
  /** Strings in quotes, numbers and literals as written; a closed container's summary; empty for
   *  an open container; a Show more row's label. */
  readonly value: string;
  readonly container: 'object' | 'array' | null;
  readonly open: boolean;
  /** > 0: a "Show more" row, with the children of its container not yet shown. */
  readonly more: number;
}

/** The decoder's line limit, in UTF-16 units. */
export const JSON_MAX_UNITS = 65_536;
export const JSON_MAX_DEPTH = 64;
/** Node rows a tree shows before it scrolls inside its row. */
export const TREE_ROWS = 100;
/** Children a container lists per page. */
export const TREE_PAGE = 200;
/** Open rows per pager. */
export const EXPAND_MAX = 50;
/** Structured results kept per pager. */
export const STRUCT_CACHE = 1024;

const PLAIN: Structured = Object.freeze({ kind: 'plain', reason: 'plain' });
const INVALID: Structured = Object.freeze({ kind: 'plain', reason: 'invalid' });
const TOO_DEEP: Structured = Object.freeze({ kind: 'plain', reason: 'tooDeep' });
const TOO_LONG: Structured = Object.freeze({ kind: 'plain', reason: 'tooLong' });

const SPACE = 0x20;
const TAB = 0x09;
const LF = 0x0a;
const CR = 0x0d;
const QUOTE = 0x22;
const BACKSLASH = 0x5c;
const EQUALS = 0x3d;

const isWs = (c: number): boolean => c === SPACE || c === TAB || c === LF || c === CR;
const isDigit = (c: number): boolean => c >= 0x30 && c <= 0x39;
/** A hex digit's value, else -1. */
function hexValue(c: number): number {
  if (c >= 0x30 && c <= 0x39) return c - 0x30;
  const l = c | 0x20;
  return l >= 0x61 && l <= 0x66 ? l - 0x61 + 10 : -1;
}

/** Thrown inside the reader and caught by `readJson`; made once, so a throw captures no stack. */
class Stop extends Error {
  constructor(readonly result: Structured) {
    super('structure: not JSON');
  }
}
const STOP_INVALID = new Stop(INVALID);
const STOP_DEEP = new Stop(TOO_DEEP);

/** A recursive-descent reader of one JSON text over `s[i, end)`. */
class Reader {
  i: number;
  constructor(
    readonly s: string,
    start: number,
    readonly end: number,
  ) {
    this.i = start;
  }

  ws(): void {
    while (this.i < this.end && isWs(this.s.charCodeAt(this.i))) this.i += 1;
  }

  value(depth: number): JsonNode {
    this.ws();
    if (this.i >= this.end) throw STOP_INVALID;
    const c = this.s.charCodeAt(this.i);
    if (c === 0x7b) return this.object(depth + 1);
    if (c === 0x5b) return this.array(depth + 1);
    if (c === QUOTE) return { kind: 'string', text: this.string() };
    if (c === 0x2d || isDigit(c)) return { kind: 'number', raw: this.number() };
    const lit = c === 0x74 ? 'true' : c === 0x66 ? 'false' : c === 0x6e ? 'null' : null;
    if (lit !== null && this.i + lit.length <= this.end && this.s.startsWith(lit, this.i)) {
      this.i += lit.length;
      return { kind: 'literal', raw: lit };
    }
    throw STOP_INVALID;
  }

  object(depth: number): JsonNode {
    if (depth > JSON_MAX_DEPTH) throw STOP_DEEP;
    this.i += 1;
    const entries: { key: string; value: JsonNode }[] = [];
    this.ws();
    if (this.s.charCodeAt(this.i) === 0x7d && this.i < this.end) {
      this.i += 1;
      return { kind: 'object', entries };
    }
    for (;;) {
      this.ws();
      if (this.i >= this.end || this.s.charCodeAt(this.i) !== QUOTE) throw STOP_INVALID;
      const key = this.string();
      this.ws();
      if (this.i >= this.end || this.s.charCodeAt(this.i) !== 0x3a) throw STOP_INVALID;
      this.i += 1;
      entries.push({ key, value: this.value(depth) });
      this.ws();
      if (this.i >= this.end) throw STOP_INVALID;
      const c = this.s.charCodeAt(this.i);
      this.i += 1;
      if (c === 0x7d) return { kind: 'object', entries };
      if (c !== 0x2c) throw STOP_INVALID;
    }
  }

  array(depth: number): JsonNode {
    if (depth > JSON_MAX_DEPTH) throw STOP_DEEP;
    this.i += 1;
    const items: JsonNode[] = [];
    this.ws();
    if (this.s.charCodeAt(this.i) === 0x5d && this.i < this.end) {
      this.i += 1;
      return { kind: 'array', items };
    }
    for (;;) {
      items.push(this.value(depth));
      this.ws();
      if (this.i >= this.end) throw STOP_INVALID;
      const c = this.s.charCodeAt(this.i);
      this.i += 1;
      if (c === 0x5d) return { kind: 'array', items };
      if (c !== 0x2c) throw STOP_INVALID;
    }
  }

  /** At a `"`: the decoded string; `i` ends after the closing quote. */
  string(): string {
    const s = this.s;
    let i = this.i + 1;
    let from = i;
    let parts: string[] | null = null;
    while (i < this.end) {
      const c = s.charCodeAt(i);
      if (c === QUOTE) {
        this.i = i + 1;
        if (parts === null) return s.slice(from, i);
        parts.push(s.slice(from, i));
        return parts.join('');
      }
      if (c < 0x20) throw STOP_INVALID;
      if (c !== BACKSLASH) {
        i += 1;
        continue;
      }
      parts ??= [];
      parts.push(s.slice(from, i));
      const e = s.charCodeAt(i + 1);
      if (i + 1 >= this.end) throw STOP_INVALID;
      let out: string;
      let len = 2;
      switch (e) {
        case QUOTE:
          out = '"';
          break;
        case BACKSLASH:
          out = '\\';
          break;
        case 0x2f:
          out = '/';
          break;
        case 0x62:
          out = '\b';
          break;
        case 0x66:
          out = '\f';
          break;
        case 0x6e:
          out = '\n';
          break;
        case 0x72:
          out = '\r';
          break;
        case 0x74:
          out = '\t';
          break;
        case 0x75: {
          if (i + 6 > this.end) throw STOP_INVALID;
          let u = 0;
          for (let k = i + 2; k < i + 6; k += 1) {
            const h = hexValue(s.charCodeAt(k));
            if (h < 0) throw STOP_INVALID;
            u = u * 16 + h;
          }
          out = String.fromCharCode(u);
          len = 6;
          break;
        }
        default:
          throw STOP_INVALID;
      }
      parts.push(out);
      i += len;
      from = i;
    }
    throw STOP_INVALID;
  }

  /** The code unit at `k`, or -1 at and past the end. */
  at(k: number): number {
    return k < this.end ? this.s.charCodeAt(k) : -1;
  }

  /** RFC 8259 `number`, as written. */
  number(): string {
    const start = this.i;
    let i = start;
    const at = (k: number): number => this.at(k);
    if (at(i) === 0x2d) i += 1;
    if (at(i) === 0x30) i += 1;
    else if (isDigit(at(i))) while (isDigit(at(i))) i += 1;
    else throw STOP_INVALID;
    if (at(i) === 0x2e) {
      i += 1;
      if (!isDigit(at(i))) throw STOP_INVALID;
      while (isDigit(at(i))) i += 1;
    }
    if (at(i) === 0x65 || at(i) === 0x45) {
      i += 1;
      if (at(i) === 0x2b || at(i) === 0x2d) i += 1;
      if (!isDigit(at(i))) throw STOP_INVALID;
      while (isDigit(at(i))) i += 1;
    }
    this.i = i;
    return this.s.slice(start, i);
  }
}

function readJson(line: string, start: number, end: number): Structured {
  if (line.length > JSON_MAX_UNITS) return TOO_LONG;
  const r = new Reader(line, start, end);
  try {
    const root = r.value(0);
    r.ws();
    if (r.i !== end) return INVALID;
    return { kind: 'json', root };
  } catch (e) {
    if (e instanceof Stop) return e.result;
    throw e;
  }
}

/** The whole line as two or more `key=value` pairs separated by spaces, else null. */
function readLogfmt(line: string): Structured | null {
  if (!line.includes('=')) return null;
  const pairs: { key: string; value: string }[] = [];
  const n = line.length;
  let i = 0;
  for (;;) {
    while (i < n && line.charCodeAt(i) === SPACE) i += 1;
    if (i >= n) break;
    const k0 = i;
    while (i < n) {
      const c = line.charCodeAt(i);
      if (c === SPACE || c === EQUALS || c === QUOTE) break;
      i += 1;
    }
    if (i === k0 || line.charCodeAt(i) !== EQUALS) return null;
    const key = line.slice(k0, i);
    i += 1;
    let value: string;
    if (line.charCodeAt(i) === QUOTE) {
      i += 1;
      let out = '';
      let from = i;
      for (;;) {
        if (i >= n) return null;
        const c = line.charCodeAt(i);
        if (c === QUOTE) break;
        if (c === BACKSLASH) {
          const e = line.charCodeAt(i + 1);
          if (e === QUOTE || e === BACKSLASH) {
            out += line.slice(from, i) + String.fromCharCode(e);
            i += 2;
            from = i;
            continue;
          }
        }
        i += 1;
      }
      value = out + line.slice(from, i);
      i += 1;
      if (i < n && line.charCodeAt(i) !== SPACE) return null;
    } else {
      const v0 = i;
      while (i < n && line.charCodeAt(i) !== SPACE) i += 1;
      value = line.slice(v0, i);
    }
    pairs.push({ key, value });
  }
  return pairs.length >= 2 ? { kind: 'logfmt', pairs } : null;
}

/** T26-006: JSON, else logfmt, else plain with the reason. */
export function structure(line: string): Structured {
  let start = 0;
  let end = line.length;
  while (start < end && isWs(line.charCodeAt(start))) start += 1;
  while (end > start && isWs(line.charCodeAt(end - 1))) end -= 1;
  const c = line.charCodeAt(start);
  let jsonResult: Structured | null = null;
  if (c === 0x7b || c === 0x5b) {
    jsonResult = readJson(line, start, end);
    if (jsonResult.kind === 'json') return jsonResult;
  }
  return readLogfmt(line) ?? jsonResult ?? PLAIN;
}

const COUNT = new Intl.NumberFormat('en-GB');

/** RFC 6901: `~` as `~0`, `/` as `~1`. */
const pointer = (parent: string, key: string): string =>
  `${parent}/${key.replaceAll('~', '~0').replaceAll('/', '~1')}`;

/** A string value on one line: in quotes, with control characters escaped for display. */
function quoted(text: string): string {
  // eslint-disable-next-line no-control-regex -- C0 controls are what is escaped
  const safe = text.replace(/[\u0000-\u001f]/g, (ch) => {
    switch (ch) {
      case '\n':
        return '\\n';
      case '\r':
        return '\\r';
      case '\t':
        return '\\t';
      default:
        return `\\u${ch.charCodeAt(0).toString(16).padStart(4, '0')}`;
    }
  });
  return `"${safe}"`;
}

function summary(node: JsonNode): string {
  if (node.kind === 'object') {
    const n = node.entries.length;
    return t(n === 1 ? 'logs.tree.key' : 'logs.tree.keys', { n: COUNT.format(n) });
  }
  if (node.kind === 'array') {
    const n = node.items.length;
    return t(n === 1 ? 'logs.tree.item' : 'logs.tree.items', { n: COUNT.format(n) });
  }
  return node.kind === 'string' ? quoted(node.text) : node.raw;
}

function moreRow(path: string, depth: number, total: number, listed: number): TreeRow {
  const rest = total - listed;
  return {
    path,
    depth,
    key: '',
    value: t('logs.tree.more', {
      n: COUNT.format(Math.min(TREE_PAGE, rest)),
      total: COUNT.format(total),
    }),
    container: null,
    open: false,
    more: rest,
  };
}

/** Children listed for `path`: TREE_PAGE, or the pages shown, at most `total`. */
const listedOf = (shown: ReadonlyMap<string, number>, path: string, total: number): number =>
  Math.min(total, Math.max(TREE_PAGE, shown.get(path) ?? TREE_PAGE));

/**
 * The rows of `s`'s tree, depth first: the root is open (its children are depth 1), a container is
 * open when its pointer is in `open`, and each lists `shown.get(path) ?? TREE_PAGE` children, then
 * a Show more row while some are not listed. A plain line and an empty root have no rows.
 */
export function treeRows(
  s: Structured,
  open: ReadonlySet<string>,
  shown: ReadonlyMap<string, number>,
): TreeRow[] {
  const out: TreeRow[] = [];
  if (s.kind === 'plain') return out;
  if (s.kind === 'logfmt') {
    const listed = listedOf(shown, '', s.pairs.length);
    for (let i = 0; i < listed; i += 1) {
      const p = s.pairs[i];
      if (p === undefined) break;
      out.push({
        path: pointer('', p.key),
        depth: 1,
        key: p.key,
        value: p.value,
        container: null,
        open: false,
        more: 0,
      });
    }
    if (listed < s.pairs.length) out.push(moreRow('', 1, s.pairs.length, listed));
    return out;
  }
  const walk = (node: JsonNode, path: string, depth: number): void => {
    const children: readonly { key: string; value: JsonNode }[] | null =
      node.kind === 'object'
        ? node.entries
        : node.kind === 'array'
          ? node.items.map((value, i) => ({ key: String(i), value }))
          : null;
    if (children === null) return;
    const listed = listedOf(shown, path, children.length);
    for (let i = 0; i < listed; i += 1) {
      const c = children[i];
      if (c === undefined) break;
      const p = pointer(path, c.key);
      const v = c.value;
      const container = v.kind === 'object' || v.kind === 'array' ? v.kind : null;
      const isOpen = container !== null && open.has(p);
      out.push({
        path: p,
        depth,
        key: c.key,
        value: isOpen ? '' : summary(v),
        container,
        open: isOpen,
        more: 0,
      });
      if (isOpen) walk(v, p, depth + 1);
    }
    if (listed < children.length) out.push(moreRow(path, depth, children.length, listed));
  };
  walk(s.root, '', 1);
  return out;
}

interface Cached {
  readonly line: string;
  readonly s: Structured;
}

/** Per pager: ordinal → result, least recently used first. */
const caches = new WeakMap<object, Map<number, Cached>>();

/**
 * `structure(line)` for the row at `ord` of `pager`, cached (`STRUCT_CACHE` entries, least recently
 * used out). Another line at the same ordinal is read again.
 */
export function structOf(pager: object, ord: number, line: string): Structured {
  let cache = caches.get(pager);
  if (cache === undefined) {
    cache = new Map();
    caches.set(pager, cache);
  }
  const hit = cache.get(ord);
  if (hit?.line === line) {
    cache.delete(ord);
    cache.set(ord, hit);
    return hit.s;
  }
  const s = structure(line);
  cache.delete(ord);
  cache.set(ord, { line, s });
  if (cache.size > STRUCT_CACHE) {
    const oldest = cache.keys().next();
    if (oldest.done !== true) cache.delete(oldest.value);
  }
  return s;
}

/** True when `s` has a tree with at least one node (a disclosure is shown). */
export function hasTree(s: Structured): boolean {
  if (s.kind === 'logfmt') return true;
  if (s.kind !== 'json') return false;
  const r = s.root;
  return r.kind === 'object' ? r.entries.length > 0 : r.kind === 'array' && r.items.length > 0;
}

const OPEN_OBJ = 0x7b;
const CLOSE_OBJ = 0x7d;
const OPEN_ARR = 0x5b;
const CLOSE_ARR = 0x5d;
const COMMA = 0x2c;
const COLON = 0x3a;

/** Printed lines counted at most (a printed line shows at most this many, T26-009). */
export const PRETTY_MAX_LINES = 100;

/**
 * T26-009 (the accept pass's count, `LogBuffer.prettyLinesAt`): `min(100, 1 + c + 2k)` for a JSON
 * candidate — after ASCII white space, `{` or `[`, at most `JSON_MAX_UNITS` units — where `c` is
 * the commas and `k` the non-empty containers outside strings; 0 for any other line. For valid
 * JSON it is the line count of `prettyJson`. One pass, no allocation.
 */
export function prettyLineCount(line: string): number {
  const n = line.length;
  if (n > JSON_MAX_UNITS) return 0;
  let i = 0;
  while (i < n && isWs(line.charCodeAt(i))) i += 1;
  const first = line.charCodeAt(i);
  if (first !== OPEN_OBJ && first !== OPEN_ARR) return 0;
  let commas = 0;
  let containers = 0;
  let inString = false;
  let escaped = false;
  let pending = false;
  for (; i < n; i += 1) {
    const c = line.charCodeAt(i);
    if (inString) {
      if (escaped) escaped = false;
      else if (c === BACKSLASH) escaped = true;
      else if (c === QUOTE) inString = false;
      continue;
    }
    if (isWs(c)) continue;
    if (pending) {
      pending = false;
      if (c !== CLOSE_OBJ && c !== CLOSE_ARR) containers += 1;
    }
    if (c === QUOTE) inString = true;
    else if (c === COMMA) commas += 1;
    else if (c === OPEN_OBJ || c === OPEN_ARR) pending = true;
  }
  return Math.min(PRETTY_MAX_LINES, 1 + commas + 2 * containers);
}

const BREAKS: string[] = [];
/** A line break and two spaces per depth (made once per depth). */
function breakAt(depth: number): string {
  let b = BREAKS[depth];
  if (b === undefined) {
    b = `\n${'  '.repeat(depth)}`;
    BREAKS[depth] = b;
  }
  return b;
}

/** The printed text of a line known to be valid JSON: tokens as written, white space replaced. */
function printJson(line: string): string {
  const n = line.length;
  let out = '';
  let depth = 0;
  let i = 0;
  while (i < n) {
    const c = line.charCodeAt(i);
    if (isWs(c)) {
      i += 1;
    } else if (c === QUOTE) {
      let j = i + 1;
      while (j < n) {
        const d = line.charCodeAt(j);
        if (d === BACKSLASH) j += 2;
        else if (d === QUOTE) break;
        else j += 1;
      }
      out += line.slice(i, j + 1);
      i = j + 1;
    } else if (c === OPEN_OBJ || c === OPEN_ARR) {
      let k = i + 1;
      while (k < n && isWs(line.charCodeAt(k))) k += 1;
      const close = c === OPEN_OBJ ? CLOSE_OBJ : CLOSE_ARR;
      if (line.charCodeAt(k) === close) {
        out += c === OPEN_OBJ ? '{}' : '[]';
        i = k + 1;
      } else {
        depth += 1;
        out += c === OPEN_OBJ ? '{' : '[';
        out += breakAt(depth);
        i += 1;
      }
    } else if (c === CLOSE_OBJ || c === CLOSE_ARR) {
      depth -= 1;
      out += breakAt(depth);
      out += c === CLOSE_OBJ ? '}' : ']';
      i += 1;
    } else if (c === COMMA) {
      out += ',';
      out += breakAt(depth);
      i += 1;
    } else if (c === COLON) {
      out += ': ';
      i += 1;
    } else {
      // A number or a literal, as written.
      let j = i + 1;
      while (j < n) {
        const d = line.charCodeAt(j);
        if (isWs(d) || d === COMMA || d === CLOSE_OBJ || d === CLOSE_ARR || d === COLON) break;
        j += 1;
      }
      out += line.slice(i, j);
      i = j;
    }
  }
  return out;
}

/**
 * T26-009: a JSON line with only the white space between its tokens changed — a line break after
 * `{`, `[` and `,`, two spaces of indent per depth, `": "` after a key, `{}` and `[]` for empty
 * containers. Null unless `structure(line).kind === 'json'`.
 */
export function prettyJson(line: string): string | null {
  return structure(line).kind === 'json' ? printJson(line) : null;
}

/** The printed text per structured result: kept as long as the per-pager cache keeps it. */
const printed = new WeakMap<Structured, string>();

/**
 * `prettyJson` for the row at `ord` of `pager`, over the cached structured result (`structOf`), so
 * a mounted row is read and printed once.
 */
export function prettyOf(pager: object, ord: number, line: string): string | null {
  const s = structOf(pager, ord, line);
  if (s.kind !== 'json') return null;
  let text = printed.get(s);
  if (text === undefined) {
    text = printJson(line);
    printed.set(s, text);
  }
  return text;
}
