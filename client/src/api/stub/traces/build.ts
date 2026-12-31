/**
 * Lines of a trace from its steps, as the server's route writes them (ADR-0099), for made-up traces of any size and with
 * any fault: depth first, 10,000 steps a line, what is wrong with a step in its flags. Only for the stub and tests.
 */
import type { TraceLine } from '../../traces';

export interface MadeStep {
  readonly id: string;
  /** Blank: it has none. */
  readonly parent: string;
  readonly name: string;
  readonly kind?: number;
  readonly status?: number;
  readonly message?: string;
  /** ns after the trace began; `end` null: it still runs. */
  readonly start: number;
  readonly end: number | null;
  readonly resource?: Attrs;
  readonly attrs?: Attrs;
  /** Steps below it that aren't sent; the trace then has `path`. */
  readonly hidden?: number;
  readonly links?: readonly (readonly [trace: string, step: string])[];
}
type Attrs = Readonly<Record<string, string | number | boolean>>;

export interface MadeTrace {
  readonly id: string;
  /** ns since the epoch. */
  readonly startNs: string;
  readonly steps: readonly MadeStep[];
  /** Reading stopped early, after at least `total` steps. */
  readonly cut?: { readonly why: 'bytes' | 'spans'; readonly total: number };
  /** Who held, by places in `steps`, -1: nobody; what the server says when steps were left out. */
  readonly path?: {
    readonly span: readonly number[];
    readonly from: readonly number[];
    readonly to: readonly number[];
    readonly unsure?: readonly number[];
  };
}

const FLAG = { orphan: 1, ring: 2, twice: 4, clock: 8, running: 16 };
const TREE_LINE = 10_000;
const DETAIL_LINE = 2_000;

/** A list of texts, each once. */
class Texts {
  readonly v: string[] = [];
  private readonly at = new Map<string, number>();

  of(text: string): number {
    let k = this.at.get(text);
    if (k === undefined) this.at.set(text, (k = this.v.push(text) - 1));
    return k;
  }
}

/** The steps depth first, each with the place of its parent and its flags. */
function ordered(steps: readonly MadeStep[]) {
  const place = new Map<string, number>();
  const flags = steps.map((s, i) => {
    if (place.has(s.id)) return FLAG.twice;
    place.set(s.id, i);
    return 0;
  });
  const add = (i: number, f: number): void => {
    flags[i] = (flags[i] ?? 0) | f;
  };
  const parent = steps.map((s, i) => {
    if (s.end === null) add(i, FLAG.running);
    const p = s.parent === '' ? -1 : (place.get(s.parent) ?? -1);
    if (p < 0 && s.parent !== '') add(i, FLAG.orphan);
    return p;
  });
  // A ring is cut at the step that began first.
  const sound = new Set<number>([-1]);
  for (let i = 0; i < steps.length; i++) {
    const way: number[] = [];
    let k = i;
    while (!sound.has(k) && !way.includes(k)) {
      way.push(k);
      k = parent[k] ?? -1;
    }
    if (!sound.has(k)) {
      const ring = way.slice(way.indexOf(k));
      const at = ring.reduce((a, b) => ((steps[b]?.start ?? 0) < (steps[a]?.start ?? 0) ? b : a));
      parent[at] = -1;
      add(at, FLAG.ring);
    }
    for (const w of way) sound.add(w);
  }
  const kids = new Map<number, number[]>();
  parent.forEach((p, i) => {
    if (p >= 0 && (steps[i]?.start ?? 0) < (steps[p]?.start ?? 0)) add(i, FLAG.clock);
    const of = kids.get(p);
    if (of === undefined) kids.set(p, [i]);
    else of.push(i);
  });
  const order: number[] = [];
  const at = new Map<number, number>([[-1, -1]]);
  const todo = [...(kids.get(-1) ?? [])].reverse();
  for (let i = todo.pop(); i !== undefined; i = todo.pop()) {
    at.set(i, order.push(i) - 1);
    const of = kids.get(i) ?? [];
    for (let k = of.length - 1; k >= 0; k--) todo.push(of[k] ?? 0);
  }
  return { order, flags, parent: order.map((i) => at.get(parent[i] ?? -1) ?? -1) };
}

/** The lines in their order, each made when it is asked for. */
export function* linesFor(t: MadeTrace): Generator<TraceLine> {
  const { order, flags, parent } = ordered(t.steps);
  const steps = order.map((i) => t.steps[i]).filter((s) => s !== undefined);
  const latest = steps.reduce((n, s) => Math.max(n, s.end ?? s.start), 0);
  const end = steps.map((_, i) => i + 1);
  for (let i = steps.length - 1; i > 0; i--) {
    const p = parent[i] ?? -1;
    if (p >= 0) end[p] = Math.max(end[p] ?? 0, end[i] ?? 0);
  }
  const [names, keys, texts] = [new Texts(), new Texts(), new Texts()];
  const attrs = (of: Attrs | undefined): [number, 's' | 'd' | 'b', number][] =>
    Object.entries(of ?? {}).map(([k, v]) => [
      keys.of(k),
      typeof v === 'string' ? 's' : typeof v === 'number' ? 'd' : 'b',
      texts.of(String(v)),
    ]);
  const resources: Attrs[] = [];
  const placeOf = new Map<Attrs, number>();
  const resource = steps.map((s) => {
    if (s.resource === undefined) return -1;
    let k = placeOf.get(s.resource);
    if (k === undefined) placeOf.set(s.resource, (k = resources.push(s.resource) - 1));
    return k;
  });
  const name = steps.map((s) => names.of(s.name));
  const resourceAttrs = resources.map(attrs);
  const own = steps.map((s) => attrs(s.attrs));
  yield {
    t: 'head',
    trace_id: t.id,
    start_ns: t.startNs,
    spans: steps.length,
    total: t.cut?.total ?? steps.reduce((n, s) => n + (s.hidden ?? 0), steps.length),
    names: names.v,
    keys: keys.v,
    cut: t.cut?.why ?? null,
  };
  yield { t: 'texts', at: 0, v: texts.v };
  yield { t: 'resource', at: 0, attrs: resourceAttrs };
  for (let at = 0; at < steps.length; at += TREE_LINE) {
    const here = steps.slice(at, at + TREE_LINE);
    const part = <T>(of: readonly T[]): T[] => of.slice(at, at + TREE_LINE);
    yield {
      t: 'tree',
      at,
      span_id: here.map((s) => s.id),
      parent: part(parent),
      end: part(end),
      start: here.map((s) => s.start),
      dur: here.map((s) => (s.end ?? latest) - s.start),
      name: part(name),
      kind: here.map((s) => s.kind ?? 0),
      status: here.map((s) => s.status ?? 0),
      resource: part(resource),
      hidden: here.map((s) => s.hidden ?? 0),
      flags: part(order).map((i) => flags[i] ?? 0),
    };
  }
  if (t.path !== undefined)
    yield {
      t: 'path',
      span: t.path.span.map((i) => order.indexOf(i)),
      from: [...t.path.from],
      to: [...t.path.to],
      unsure: [...(t.path.unsure ?? t.path.span.map(() => 0))],
    };
  for (let at = 0; at < steps.length; at += DETAIL_LINE) {
    const here = steps.slice(at, at + DETAIL_LINE);
    yield {
      t: 'detail',
      at,
      attrs: own.slice(at, at + DETAIL_LINE),
      events: here.map(() => []),
      links: here.map((s) => (s.links ?? []).map(([trace, step]) => [trace, step])),
      message: here.map((s) => s.message ?? ''),
    };
  }
  yield { t: 'end', completeness: { truncated: t.cut !== undefined, warnings: [], infos: [] } };
}

export const textOf = (lines: Iterable<TraceLine>): string => {
  let out = '';
  for (const l of lines) out += `${JSON.stringify(l)}\n`;
  return out;
};
