/**
 * What tells the steps of a trace apart (T23-041): the values of an attribute by step, which attributes can split a trace,
 * and the rule that chooses one. No attribute is known by its name.
 */
import { attributeText, type TraceAttribute } from '../../api/traces';
import type { TraceReader } from './columns';
import {
  FLAG,
  KIND,
  LANES,
  type SplitChoice,
  type TraceColumns,
  type TraceSplit,
} from './protocol';

/** Key, type, text: places in the lists of the trace. */
export type Attr = readonly [key: number, type: string, text: number];

const TEXT = 's';
/** An attribute on fewer steps than this can't split. */
const COVERS = 0.9;
const NONE = 255;

/** What is known of a key on the steps so far. */
interface KeyValues {
  readonly key: number;
  /** Places in the trace's texts. */
  readonly texts: number[];
  steps: number;
  last: number;
  /** While few steps have it: a step and its value, by turns. A byte for every step is taken once it is worth it. */
  few: number[];
  of: Uint8Array | null;
}

/** From this part of the steps on a key has a byte for each step. */
const DENSE = 1 / 8;
/** So often it is looked which keys can't be on enough steps any more. */
const LOOK = 1_000;

/**
 * The values of the steps' own texts, as they come, in the order of the steps. A key is given up as soon as it has more
 * values than there are lanes, or can't be on enough steps any more: the author of a trace may give each step keys of its own.
 */
export class OwnValues {
  private readonly keys = new Map<number, KeyValues>();
  private readonly givenUp = new Set<number>();
  private readonly mayLack: number;

  constructor(private readonly n: number) {
    this.mayLack = n - COVERS * n;
  }

  add(i: number, attrs: readonly Attr[]): void {
    for (const [key, type, text] of attrs) {
      if (type !== TEXT || this.givenUp.has(key)) continue;
      let k = this.keys.get(key);
      if (k === undefined) {
        if (i > this.mayLack) {
          this.givenUp.add(key);
          continue;
        }
        this.keys.set(key, (k = { key, texts: [], steps: 0, last: -1, few: [], of: null }));
      }
      if (k.last === i) continue;
      let v = k.texts.indexOf(text);
      if (v < 0) {
        v = k.texts.push(text) - 1;
        if (v >= LANES) {
          this.giveUp(key);
          continue;
        }
      }
      k.last = i;
      k.steps++;
      if (k.of !== null) k.of[i] = v;
      else {
        k.few.push(i, v);
        if (k.steps >= DENSE * this.n) this.spread(k);
      }
    }
    if ((i + 1) % LOOK === 0)
      for (const [key, k] of this.keys) if (i + 1 - k.steps > this.mayLack) this.giveUp(key);
  }

  private giveUp(key: number): void {
    this.keys.delete(key);
    this.givenUp.add(key);
  }

  private spread(k: KeyValues): void {
    const of = new Uint8Array(this.n).fill(NONE);
    for (let j = 0; j < k.few.length; j += 2) of[k.few[j] ?? 0] = k.few[j + 1] ?? NONE;
    k.of = of;
    k.few = [];
  }

  /** The keys on enough steps, each with its value by step, `NONE` where a step hasn't it. */
  *known(): Generator<{
    readonly key: number;
    readonly of: Uint8Array;
    readonly texts: readonly number[];
    readonly steps: number;
  }> {
    for (const k of this.keys.values())
      if (k.of !== null && k.steps >= COVERS * this.n)
        yield { key: k.key, of: k.of, texts: k.texts, steps: k.steps };
  }
}

/** The value of each step, a place in `values`; -1: it has none. */
export interface StepValues {
  readonly of: Int32Array;
  readonly values: readonly string[];
}

const KINDS = ['unspecified', 'internal', 'server', 'client', 'producer', 'consumer'];
const STATES = ['unset', 'ok', 'error'];

/** Texts, each once: two of the trace may say the same. */
class Places {
  readonly values: string[] = [];
  private readonly at = new Map<string, number>();

  of(text: string): number {
    let k = this.at.get(text);
    if (k === undefined) this.at.set(text, (k = this.values.push(text) - 1));
    return k;
  }
}

/** The values of `by`, whatever their type and however many. */
export function valuesOf(r: TraceReader, c: TraceColumns, by: TraceAttribute): StepValues {
  const of = new Int32Array(c.n).fill(-1);
  const places = new Places();
  const first = c.madeUp ? 1 : 0;
  if ('intrinsic' in by) {
    const { intrinsic } = by;
    const list = { name: c.names, kind: KINDS, status: STATES }[intrinsic];
    const known = new Map<number, number>();
    for (let i = first; i < c.n; i++) {
      const v = c[intrinsic][i] ?? 0;
      let k = known.get(v);
      if (k === undefined) known.set(v, (k = places.of(list[v] ?? '')));
      of[i] = k;
    }
  } else if (by.scope === 'resource') {
    const each = r.resources.map((attrs) => {
      const a = attrs.find(([key]) => r.key(key) === by.key);
      return a === undefined ? -1 : places.of(r.text(a[2]));
    });
    for (let i = first; i < c.n; i++) of[i] = each[r.resource(i)] ?? -1;
  } else if (by.scope === 'span') {
    r.eachOwn((i, attrs) => {
      const a = attrs.find(([key]) => r.key(key) === by.key);
      if (a !== undefined) of[i] = places.of(r.text(a[2]));
    });
  }
  return { of, values: places.values };
}

/** Every attribute that can split the trace, the best first (T23-041). */
export function splitsOf(r: TraceReader, c: TraceColumns): SplitChoice[] {
  const first = c.madeUp ? 1 : 0;
  const steps = c.n - first;
  const out: { by: TraceAttribute; of: Int32Array; texts: string[]; at: number }[] = [];
  const offer = (
    by: TraceAttribute,
    has: number,
    of: Int32Array,
    values: readonly string[],
  ): void => {
    if (values.length < 2 || values.length > LANES || has < COVERS * steps) return;
    out.push({ by, of, texts: [...values], at: 0 });
  };

  const inResource = new Int32Array(r.resources.length);
  for (let i = first; i < c.n; i++) {
    const at = r.resource(i);
    if (at >= 0) inResource[at] = (inResource[at] ?? 0) + 1;
  }
  const byKey = new Map<number, { places: Places; of: Int32Array; has: number }>();
  r.resources.forEach((attrs, at) => {
    const here = inResource[at] ?? 0;
    if (here === 0) return;
    for (const [key, type, text] of attrs) {
      if (type !== TEXT) continue;
      let k = byKey.get(key);
      if (k === undefined)
        byKey.set(
          key,
          (k = { places: new Places(), of: new Int32Array(r.resources.length).fill(-1), has: 0 }),
        );
      if (k.of[at] !== -1) continue;
      k.of[at] = k.places.of(r.text(text));
      k.has += here;
    }
  });
  for (const [key, k] of byKey) {
    if (k.places.values.length > LANES || k.places.values.length < 2) continue;
    const of = new Int32Array(c.n).fill(-1);
    for (let i = first; i < c.n; i++) of[i] = k.of[r.resource(i)] ?? -1;
    offer({ scope: 'resource', key: r.key(key) }, k.has, of, k.places.values);
  }
  if (r.isDetailed)
    for (const k of r.ownValues().known()) {
      const of = new Int32Array(c.n).fill(-1);
      k.of.forEach((v, i) => {
        if (v !== NONE) of[r.place(i)] = v;
      });
      offer({ scope: 'span', key: r.key(k.key) }, k.steps, of, k.texts.map(r.text));
    }

  return out
    .map((x) => ({
      by: x.by,
      values: x.texts.length,
      score: scoreOf(c, x.of),
      long: x.texts.join('').length,
    }))
    .sort(
      (a, b) =>
        b.score - a.score ||
        a.values - b.values ||
        a.long - b.long ||
        (attributeText(a.by) < attributeText(b.by) ? -1 : 1),
    )
    .map(({ by, values, score }) => ({ by, values, score }));
}

/** How much more often the value changes at a call to somewhere else than inside. A step without one changes nothing. */
export function scoreOf(c: TraceColumns, of: Int32Array): number {
  const calls = [0, 0];
  const changes = [0, 0];
  for (let i = 0; i < c.n; i++) {
    const p = c.parent[i] ?? -1;
    if (p < 0 || (c.madeUp && p === 0) || ((c.flags[i] ?? 0) & (FLAG.orphan | FLAG.ring)) !== 0)
      continue;
    const out = c.kind[p] === KIND.client || c.kind[p] === KIND.producer;
    const far = out && (c.kind[i] === KIND.server || c.kind[i] === KIND.consumer) ? 1 : 0;
    calls[far] = (calls[far] ?? 0) + 1;
    const [a = -1, b = -1] = [of[p], of[i]];
    if (a >= 0 && b >= 0 && a !== b) changes[far] = (changes[far] ?? 0) + 1;
  }
  const share = (k: 0 | 1): number =>
    (calls[k] ?? 0) === 0 ? 0 : (changes[k] ?? 0) / (calls[k] ?? 1);
  return share(1) - share(0);
}

export const NAME: TraceAttribute = { intrinsic: 'name' };

/**
 * What splits the trace, and by which values: what was asked for, what was liked before, or what the rule says. `rows`: a row
 * for each step, if that was chosen or nothing splits the trace; `by` still tells who held it.
 */
export function chosen(
  r: TraceReader,
  c: TraceColumns,
  splits: readonly SplitChoice[],
  asked: TraceSplit | null,
  liked: TraceSplit | null,
): { readonly by: TraceAttribute; readonly values: StepValues; readonly rows: boolean } {
  const [best] = splits;
  const splitting = best !== undefined && best.score > 0;
  const by = splitting ? best.by : NAME;
  const ruled = { by, values: valuesOf(r, c, by) };
  for (const [by, least] of [
    [asked, 1],
    [liked, 2],
  ] as const) {
    if (by === null) continue;
    if (by === 'rows') return { ...ruled, rows: true };
    const values = valuesOf(r, c, by);
    if (values.values.length >= least) return { by, values, rows: false };
  }
  return { ...ruled, rows: !splitting };
}
