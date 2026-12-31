/**
 * The lines of a trace (`TraceLine`, T04-020) as they come, in chunks that end anywhere, put into columns. Attributes stay
 * as the bytes they came in and are read again for one step at a time: of 100,000 steps they are 64 MB of text.
 */
import type { TraceLine } from '../../api/traces';
import { OwnValues, type Attr } from './values';
import { FLAG, type Pair, type SpanDetail, type TraceColumns } from './protocol';

type Head = Extract<TraceLine, { t: 'head' }>;
type Tree = Extract<TraceLine, { t: 'tree' }>;
type Detail = Extract<TraceLine, { t: 'detail' }>;

/** What a line of the API may be, and isn't. */
export class BrokenTrace extends Error {}
/** The server's own word, after the 200 had gone out. */
export class TraceRefused extends Error {}

interface Kept {
  readonly at: number;
  readonly n: number;
  readonly bytes: Uint8Array;
}

const NEWLINE = 10;
const NO_JSON = 'a line is no JSON';
const MOST_STEPS = 100_000;
/** Lines of attributes that stay read, for a neighbour. */
const READ_LINES = 4;

const HEX = 16;

/** A sent path; its steps are the places as sent, -1: nobody held, between several beginnings. */
export interface SentPath {
  readonly span: readonly number[];
  readonly from: readonly number[];
  readonly to: readonly number[];
  readonly unsure: readonly number[];
}

/** Where a step stands in the columns: the first step and what is below it come first, whatever was sent before it. */
interface Order {
  readonly place: (sent: number) => number;
  /** -1: it wasn't sent. */
  readonly sent: (place: number) => number;
}

const same = (i: number): number => i;
const AS_SENT: Order = { place: same, sent: same };

const madeUpOf = (first: number | undefined, n: number): boolean => first === undefined && n > 0;

function orderOf(parent: Int32Array, first: number, madeUp: boolean): Order {
  if (madeUp) return { place: (k) => k + 1, sent: (i) => i - 1 };
  if (first === 0) return AS_SENT;
  let end = first + 1;
  while (end < parent.length && (parent[end] ?? -1) >= 0) end++;
  const below = end - first;
  return {
    place: (k) => (k >= end ? k : k >= first ? k - first : k + below),
    sent: (i) => (i >= end ? i : i < below ? i + first : i - below),
  };
}

export class TraceReader {
  private parts: Uint8Array[] = [];
  private readonly decoder = new TextDecoder();
  private head: Head | null = null;
  private readonly texts: string[] = [];
  readonly resources: (readonly Attr[])[] = [];
  /** Of each step, as sent. */
  private resourceOf = new Int32Array(0);
  private raw: ReturnType<typeof empty> | null = null;
  private came = 0;
  /** The last line was no JSON. */
  private brokenOff = false;
  private detailed = 0;
  private readonly kept: Kept[] = [];
  private readonly read = new Map<Kept, Detail>();
  private own = new OwnValues(0);
  private order: Order = AS_SENT;
  sentPath: SentPath | null = null;
  /** The columns, once all steps came. */
  cols: TraceColumns | null = null;
  /** `end` came. */
  ended = false;
  lost: readonly string[] = [];

  /** Reads what is whole; the rest waits for the next chunk. */
  push(chunk: ArrayBuffer): void {
    let bytes = new Uint8Array(chunk);
    for (;;) {
      const at = bytes.indexOf(NEWLINE);
      if (at < 0) break;
      this.parts.push(bytes.subarray(0, at));
      const line = joined(this.parts);
      this.parts = [];
      bytes = bytes.subarray(at + 1);
      if (line.length > 0) this.line(line);
    }
    if (bytes.length > 0) this.parts.push(bytes);
  }

  /** The body has ended: a last line may have no end of its own. */
  done(): void {
    const rest = joined(this.parts);
    this.parts = [];
    if (rest.length > 0) this.line(rest);
    if (this.brokenOff) throw new BrokenTrace(NO_JSON);
  }

  private line(bytes: Uint8Array): void {
    const l = this.whole(bytes);
    if (l === null) return;
    if (l.t === 'head') {
      this.begin(l);
      return;
    }
    if (l.t === 'error') throw new TraceRefused(l.error.message);
    const { head, raw } = this;
    if (head === null || raw === null) throw new BrokenTrace('no head');
    switch (l.t) {
      case 'texts':
        l.v.forEach((v, i) => {
          this.texts[l.at + i] = v;
        });
        break;
      case 'resource':
        l.attrs.forEach((a, i) => {
          this.resources[l.at + i] = a;
        });
        break;
      case 'tree':
        this.tree(l, raw, head);
        break;
      case 'path':
        this.sentPath = l;
        this.finish();
        break;
      case 'detail': {
        if (l.at !== this.detailed || l.at + l.attrs.length > head.spans)
          throw new BrokenTrace('details out of order');
        this.kept.push({ at: l.at, n: l.attrs.length, bytes });
        this.detailed += l.attrs.length;
        l.attrs.forEach((attrs, i) => {
          this.own.add(l.at + i, attrs);
        });
        break;
      }
      case 'end':
        // A path was due and didn't come: it is as if nobody could be named.
        this.finish();
        this.ended = true;
        this.lost = [...l.completeness.warnings, ...l.completeness.infos];
        break;
    }
  }

  /** A line; null: it is broken off. If the server's time ran out within it, the next one says so. */
  private whole(bytes: Uint8Array): TraceLine | null {
    if (this.brokenOff) {
      let next: TraceLine | null = null;
      try {
        next = this.parse(bytes);
      } catch {
        // Then the one before is what is wrong.
      }
      if (next?.t === 'error') return next;
      throw new BrokenTrace(NO_JSON);
    }
    try {
      return this.parse(bytes);
    } catch {
      this.brokenOff = true;
      return null;
    }
  }

  private parse(bytes: Uint8Array): TraceLine {
    try {
      return JSON.parse(this.decoder.decode(bytes)) as TraceLine;
    } catch {
      throw new BrokenTrace(NO_JSON);
    }
  }

  private begin(h: Head): void {
    if (this.head !== null || !(h.spans >= 0 && h.spans <= MOST_STEPS))
      throw new BrokenTrace('head');
    this.head = h;
    this.raw = empty(h.spans);
    this.resourceOf = new Int32Array(h.spans);
    this.own = new OwnValues(h.spans);
    if (h.spans === 0) this.finish();
  }

  private tree(l: Tree, raw: ReturnType<typeof empty>, head: Head): void {
    const { at } = l;
    const n = l.start.length;
    if (at !== this.came || at + n > head.spans) throw new BrokenTrace('steps out of order');
    for (let i = 0; i < n; i++) {
      const k = at + i;
      const parent = l.parent[i] ?? -1;
      if (parent >= k) throw new BrokenTrace('a child before its parent');
      const id = l.span_id[i] ?? '';
      raw.ids[2 * k] = parseInt(id.slice(0, HEX / 2), HEX);
      raw.ids[2 * k + 1] = parseInt(id.slice(HEX / 2), HEX);
      raw.parent[k] = parent;
      const start = l.start[i] ?? 0;
      raw.start[k] = start;
      raw.end[k] = start + Math.max(0, l.dur[i] ?? 0);
      raw.name[k] = l.name[i] ?? 0;
      raw.kind[k] = l.kind[i] ?? 0;
      raw.status[k] = l.status[i] ?? 0;
      raw.flags[k] = l.flags[i] ?? 0;
      raw.hidden[k] = l.hidden[i] ?? 0;
      this.resourceOf[k] = l.resource[i] ?? -1;
    }
    this.came += n;
    if (this.came === head.spans && (head.total <= head.spans || head.cut !== null)) this.finish();
  }

  /** Puts all under one first step. One is made up when there are several beginnings, or only steps without a parent. */
  private finish(): void {
    const { head, raw } = this;
    if (this.cols !== null || head === null || raw === null) return;
    if (this.came !== head.spans) throw new BrokenTrace('steps are missing');
    const n = head.spans;
    const lost = FLAG.orphan | FLAG.ring;
    const tops: number[] = [];
    const begins: number[] = [];
    let length = this.sentPath?.to.at(-1) ?? 0;
    for (let i = 0; i < n; i++) {
      length = Math.max(length, raw.end[i] ?? 0);
      if ((raw.parent[i] ?? -1) >= 0) continue;
      tops.push(i);
      if (((raw.flags[i] ?? 0) & lost) === 0) begins.push(i);
    }
    const one = begins.length === 1 ? begins[0] : tops.length === 1 ? tops[0] : undefined;
    // Other beginnings may be among the steps that weren't sent: the path knows of them.
    const only = this.sentPath?.span.includes(-1) === true ? undefined : one;
    let cols = raw;
    this.order = orderOf(raw.parent, only ?? 0, madeUpOf(only, n));
    const names = [...head.names];
    const madeUp = madeUpOf(only, n);
    if (madeUp) {
      cols = empty(n + 1);
      for (const k of ['start', 'end', 'name', 'kind', 'status', 'flags', 'hidden'] as const)
        cols[k].set(raw[k], 1);
      cols.ids.set(raw.ids, 2);
      for (let i = 0; i < n; i++) cols.parent[i + 1] = (raw.parent[i] ?? -1) + 1;
      cols.parent[0] = -1;
      cols.end[0] = length;
      cols.name[0] = names.push('') - 1;
    } else {
      const { place, sent } = this.order;
      if (only !== undefined && only > 0) {
        cols = empty(n);
        for (let i = 0; i < n; i++) {
          const k = sent(i);
          for (const c of ['start', 'end', 'name', 'kind', 'status', 'flags', 'hidden'] as const)
            cols[c][i] = raw[c][k] ?? 0;
          cols.ids.set(raw.ids.subarray(2 * k, 2 * k + 2), 2 * i);
          const p = raw.parent[k] ?? -1;
          cols.parent[i] = p < 0 ? -1 : place(p);
        }
      }
      for (const i of tops) if (i !== only) cols.parent[place(i)] = 0;
    }
    this.cols = {
      traceId: head.trace_id,
      startNs: head.start_ns,
      n: n + (madeUp ? 1 : 0),
      madeUp,
      total: head.total,
      cut: head.cut,
      length: Math.max(1, length),
      names,
      ...cols,
    };
  }

  /** Whether a path is to be worked out from the steps here: all are here. */
  get isWhole(): boolean {
    const { head } = this;
    return head !== null && head.cut === null && head.total <= head.spans;
  }

  /** Whether the attributes of all steps came. */
  get isDetailed(): boolean {
    return this.head !== null && this.detailed === this.head.spans;
  }

  /** The place in the columns of a step as it was sent, and back; -1: it was made up here. */
  place(k: number): number {
    return this.order.place(k);
  }

  /** The resource of a step, -1: none. */
  resource(i: number): number {
    const k = this.order.sent(i);
    return k < 0 ? -1 : (this.resourceOf[k] ?? -1);
  }

  readonly text = (at: number): string => this.texts[at] ?? '';
  readonly key = (at: number): string => this.head?.keys[at] ?? '';

  /** The value of an own attribute: a text's place, -1: none. `k` is a step as sent. */
  ownValues(): OwnValues {
    return this.own;
  }

  /** Calls `f` with the own attributes of every step that has come. */
  eachOwn(f: (i: number, attrs: readonly Attr[]) => void): void {
    for (const k of this.kept) {
      const l = this.parse(k.bytes) as Detail;
      l.attrs.forEach((a, j) => {
        f(this.place(k.at + j), a);
      });
    }
  }

  private pairs(attrs: readonly Attr[]): Pair[] {
    return attrs.map(([key, , text]) => [this.key(key), this.text(text)]);
  }

  /** What is known of a step beside the columns; null when it hasn't come. */
  detail(i: number): SpanDetail | null {
    const k = this.order.sent(i);
    if (k < 0) return { attrs: [], resource: [], events: [], links: [], message: '' };
    const from = this.kept.find((x) => k >= x.at && k < x.at + x.n);
    if (from === undefined) return null;
    let l = this.read.get(from);
    if (l === undefined) {
      l = this.parse(from.bytes) as Detail;
      this.read.set(from, l);
      const [oldest] = this.read.keys();
      if (this.read.size > READ_LINES && oldest !== undefined) this.read.delete(oldest);
    }
    const j = k - from.at;
    const pairs = (a: unknown): Pair[] => this.pairs(a as readonly Attr[]);
    return {
      attrs: pairs(l.attrs[j] ?? []),
      resource: pairs(this.resources[this.resource(i)] ?? []),
      events: (l.events[j] ?? []).map((e) => {
        const [at, name, attrs] = e as [number | null, string, unknown];
        return { at, name, attrs: pairs(attrs) };
      }),
      links: (l.links[j] ?? []).map((x) => {
        const [trace, step] = x;
        return { trace, step };
      }),
      message: l.message[j] ?? '',
    };
  }
}

const empty = (n: number) => ({
  ids: new Uint32Array(2 * n),
  parent: new Int32Array(n),
  start: new Float64Array(n),
  end: new Float64Array(n),
  name: new Uint32Array(n),
  kind: new Uint8Array(n),
  status: new Uint8Array(n),
  flags: new Uint8Array(n),
  hidden: new Uint32Array(n),
});

function joined(parts: readonly Uint8Array[]): Uint8Array {
  if (parts.length === 1 && parts[0] !== undefined) return parts[0];
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const p of parts) {
    out.set(p, at);
    at += p.length;
  }
  return out;
}

/** The id of step `i`, 16 hex digits; blank for the one that was made up. */
export function idOf(c: Pick<TraceColumns, 'ids' | 'madeUp'>, i: number): string {
  if (c.madeUp && i === 0) return '';
  const word = (k: number): string => (c.ids[k] ?? 0).toString(HEX).padStart(HEX / 2, '0');
  return word(2 * i) + word(2 * i + 1);
}

/** The step with this id, -1: none. The first of two. */
export function stepOf(c: Pick<TraceColumns, 'ids' | 'madeUp' | 'n'>, id: string): number {
  const high = parseInt(id.slice(0, HEX / 2), HEX);
  const low = parseInt(id.slice(HEX / 2), HEX);
  for (let i = c.madeUp ? 1 : 0; i < c.n; i++)
    if (c.ids[2 * i] === high && c.ids[2 * i + 1] === low) return i;
  return -1;
}
