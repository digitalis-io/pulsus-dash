/**
 * What a PromQL query gives over made-up series, so that property tests can compare results and not only texts. It follows
 * the database for what the made-up queries of `promTexts.ts` have; anything else throws.
 */
import type { Pairing } from '../api/promBrowse';
import { pairingOf } from '../api/stub/promJoins';
import type { Facts } from '../editor/lang/promql/facts';
import {
  isNumber,
  readProm,
  type Binary,
  type Matcher,
  type PromNode,
  type Selector,
} from '../editor/lang/promql/read';
import type { MadeMetric } from './promFacts';

export interface Line {
  readonly labels: Readonly<Record<string, string>>;
  readonly value: number;
}
type Value = readonly Line[] | number;

export const NOW = 100_000;
const LIMITS = ['1', '5', '+Inf'];
const UNITS: Readonly<Record<string, number>> = { ms: 0.001, s: 1, m: 60, h: 3600, d: 86_400 };

export function seconds(text: string): number {
  if (text.startsWith('$')) return 300;
  let sum = 0;
  for (const [, n, unit = ''] of text.matchAll(/(\d+)(ms|[smhd])/g))
    sum += Number(n) * (UNITS[unit] ?? 0);
  return text.startsWith('-') ? -sum : sum;
}

const hash = (s: string): number => {
  let h = 2166136261;
  for (let i = 0; i < s.length; i++) h = Math.imul(h ^ s.charCodeAt(i), 16777619);
  return (h >>> 0) / 2 ** 32;
};
const keyOf = (labels: Readonly<Record<string, string>>): string =>
  Object.entries(labels)
    .filter(([, v]) => v !== '')
    .sort(([a], [b]) => (a < b ? -1 : 1))
    .map(([k, v]) => `${k}=${v}`)
    .join(',');

interface Series {
  readonly labels: Readonly<Record<string, string>>;
  readonly at: (t: number) => number;
}

/** All series of a metric. Counters go up, each at its own speed, and nothing is the same at two times. */
function seriesOf(metrics: Readonly<Record<string, MadeMetric>>, name: string): Series[] {
  const base = name.replace(/_(?:bucket|sum|count)$/, '');
  const m = metrics[name] ?? metrics[base];
  if (m === undefined || (m.type === 'histogram' && base === name)) return [];
  let all: Record<string, string>[] = [{}];
  for (const [label, values] of Object.entries(m.labels ?? {}))
    all = all.flatMap((l) => values.map((v) => ({ ...l, [label]: v })));
  const isBucket = m.type === 'histogram' && name.endsWith('_bucket');
  if (isBucket) all = all.flatMap((l) => LIMITS.map((le) => ({ ...l, le })));
  return all.map((labels) => {
    const { le = '', ...rest } = labels;
    const seed = hash(`${name} ${keyOf(rest)}`);
    // So that a high percentile falls between the limits, and moves.
    const share = isBucket ? ([0.5, 0.98, 1][LIMITS.indexOf(le)] ?? 1) : 1;
    const speed = (0.2 + seed) * share;
    const phase = le === '1' ? 2 : 0;
    const wave = (t: number) => Math.sin(t / 700 + seed * 9 + phase);
    const isCounter = m.type === 'counter' || m.type === 'histogram';
    return {
      labels,
      at: (t) => (isCounter ? speed * (t + 300 * wave(t)) : 20 + 9 * seed + 5 * wave(t)),
    };
  });
}

function fits(m: Matcher, value: string): boolean {
  if (m.op === '=' || m.op === '!=') return (value === m.value) === (m.op === '=');
  return new RegExp(`^(?:${m.value ?? ''})$`).test(value) === (m.op === '=~');
}

export function matched(
  metrics: Readonly<Record<string, MadeMetric>>,
  s: Selector,
  without?: string,
): Series[] {
  const ms = s.matchers.filter((m) => m.label !== '__name__' && m.label !== without);
  return seriesOf(metrics, s.metric ?? '').filter((x) =>
    ms.every((m) => fits(m, x.labels[m.label] ?? '')),
  );
}

const pickLabels = (l: Line['labels'], names: readonly string[], keep: boolean) =>
  Object.fromEntries(Object.entries(l).filter(([k]) => names.includes(k) === keep));
const total = (v: readonly number[]) => v.reduce((a, b) => a + b, 0);
const mean = (v: readonly number[]) => total(v) / v.length;
const spread = (v: readonly number[]) => Math.sqrt(mean(v.map((x) => (x - mean(v)) ** 2)));
const part = (q: number, v: readonly number[]) => {
  const s = v.toSorted((a, b) => a - b);
  const at = q * (s.length - 1);
  const low = s[Math.floor(at)] ?? NaN;
  return low + ((s[Math.ceil(at)] ?? NaN) - low) * (at - Math.floor(at));
};

export const TOGETHER: Readonly<Record<string, (v: readonly number[]) => number>> = {
  sum: total,
  avg: mean,
  min: (v) => Math.min(...v),
  max: (v) => Math.max(...v),
  count: (v) => v.length,
  group: () => 1,
  stddev: spread,
  stdvar: (v) => spread(v) ** 2,
};
const OVER: Readonly<Record<string, (v: readonly number[], w: number) => number>> = {
  rate: (v, w) => ((v.at(-1) ?? 0) - (v[0] ?? 0)) / w,
  irate: (v) => ((v.at(-1) ?? 0) - (v.at(-2) ?? 0)) / 60,
  increase: (v) => (v.at(-1) ?? 0) - (v[0] ?? 0),
  delta: (v) => (v.at(-1) ?? 0) - (v[0] ?? 0),
  changes: (v) => v.filter((x, k) => k > 0 && x !== v[k - 1]).length,
  avg_over_time: mean,
  min_over_time: (v) => Math.min(...v),
  max_over_time: (v) => Math.max(...v),
  sum_over_time: total,
  last_over_time: (v) => v.at(-1) ?? 0,
  count_over_time: (v) => v.length,
};
const EACH: Readonly<Record<string, (v: number) => number>> = {
  abs: Math.abs,
  ceil: Math.ceil,
  floor: Math.floor,
  round: Math.round,
  sqrt: Math.sqrt,
  exp: Math.exp,
  ln: Math.log,
  sgn: Math.sign,
  sort: (v) => v,
};
const SIGNS: Readonly<Record<string, (a: number, b: number) => number | null>> = {
  '+': (a, b) => a + b,
  '-': (a, b) => a - b,
  '*': (a, b) => a * b,
  '/': (a, b) => a / b,
  '%': (a, b) => a % b,
  '^': (a, b) => a ** b,
  '>': (a, b) => (a > b ? a : null),
  '>=': (a, b) => (a >= b ? a : null),
  '<': (a, b) => (a < b ? a : null),
  '<=': (a, b) => (a <= b ? a : null),
  '==': (a, b) => (a === b ? a : null),
  '!=': (a, b) => (a !== b ? a : null),
};

/** The database refuses pairs that aren't one to one, or one to many as said. */
export class NotUnique extends Error {}
export class Unknown extends Error {}

class Meaning {
  readonly #text: string;
  readonly #metrics: Readonly<Record<string, MadeMetric>>;

  constructor(text: string, metrics: Readonly<Record<string, MadeMetric>>) {
    this.#text = text;
    this.#metrics = metrics;
  }

  #slice(s: { from: number; to: number }): string {
    return this.#text.slice(s.from, s.to);
  }

  #shifted(offset: string | null, at: string | null, t: number): number {
    const base = at === null ? t : /end|start/.test(at) ? NOW : Number(at.replace('@', ''));
    return offset === null ? base : base - seconds(offset.replace(/^offset\s*/i, ''));
  }

  #samples(s: Selector, t: number, w: number | null): (Line & { all: number[] })[] {
    const end = this.#shifted(
      s.offset === null ? null : this.#slice(s.offset),
      s.at === null ? null : this.#slice(s.at),
      t,
    );
    return matched(this.#metrics, s).map(({ labels, at }) => {
      const all: number[] = [];
      for (let x = end - (w ?? 0); x <= end; x += 60) all.push(at(x));
      return { labels, value: at(end), all };
    });
  }

  lines(n: PromNode, t: number): readonly Line[] {
    const v = this.of(n, t);
    if (typeof v === 'number') throw new Unknown('lines');
    return v;
  }

  #number(n: PromNode | null | undefined, t: number): number {
    const v = n == null ? NaN : this.of(n, t);
    if (typeof v !== 'number') throw new Unknown('number');
    return v;
  }

  of(n: PromNode, t: number): Value {
    switch (n.kind) {
      case 'number':
        return Number(n.text);
      case 'selector':
        if (n.window !== null) throw new Unknown('window');
        return this.#samples(n, t, null).map(({ labels, value }) => ({ labels, value }));
      case 'hand': {
        const [only] = n.inner;
        if (n.why !== 'minus' || only === undefined) throw new Unknown('hand');
        const v = this.of(only, t);
        return typeof v === 'number' ? -v : v.map((l) => ({ ...l, value: -l.value }));
      }
      case 'range':
        return this.#range(n, t);
      case 'aggregate':
        return this.#aggregate(n, t);
      case 'call':
        return this.#call(n, t);
      case 'binary':
        return this.#binary(n, t);
    }
  }

  #range(n: Extract<PromNode, { kind: 'range' }>, t: number): readonly Line[] {
    const f = OVER[n.fn];
    if (f === undefined) throw new Unknown(n.fn);
    const w = seconds(this.#slice(n.window));
    if (n.sub === null) {
      if (n.of.kind !== 'selector') throw new Unknown('window');
      return this.#samples(n.of, t, w).map(({ labels, all }) => ({ labels, value: f(all, w) }));
    }
    const mods = n.sub.mods === null ? '' : this.#slice(n.sub.mods);
    const end = this.#shifted(
      /offset\s*\S+/i.exec(mods)?.[0] ?? null,
      /@\s*\S+/.exec(mods)?.[0] ?? null,
      t,
    );
    const step = n.sub.step === null ? 60 : seconds(this.#slice(n.sub.step));
    const found = new Map<string, { labels: Line['labels']; all: number[] }>();
    for (let x = end - w; x <= end; x += step)
      for (const l of this.lines(n.of, x)) {
        const k = keyOf(l.labels);
        const one = found.get(k) ?? { labels: l.labels, all: [] };
        one.all.push(l.value);
        found.set(k, one);
      }
    return [...found.values()].map(({ labels, all }) => ({ labels, value: f(all, w) }));
  }

  #aggregate(n: Extract<PromNode, { kind: 'aggregate' }>, t: number): readonly Line[] {
    const groups = new Map<string, { labels: Line['labels']; all: Line[] }>();
    for (const l of this.lines(n.of, t)) {
      const labels =
        n.grouping === null ? {} : pickLabels(l.labels, n.grouping.names, n.grouping.how === 'by');
      const k = keyOf(labels);
      const g = groups.get(k) ?? { labels, all: [] };
      g.all.push(l);
      groups.set(k, g);
    }
    if (n.fn === 'topk' || n.fn === 'bottomk') {
      const most = this.#number(n.param, t);
      const way = n.fn === 'topk' ? -1 : 1;
      return [...groups.values()].flatMap((g) =>
        g.all.toSorted((a, b) => way * (a.value - b.value)).slice(0, most),
      );
    }
    const q = n.fn === 'quantile' ? this.#number(n.param, t) : 0;
    const f = n.fn === 'quantile' ? (v: readonly number[]) => part(q, v) : TOGETHER[n.fn];
    if (f === undefined) throw new Unknown(n.fn);
    return [...groups.values()].map((g) => ({
      labels: g.labels,
      value: f(g.all.map((l) => l.value)),
    }));
  }

  #call(n: Extract<PromNode, { kind: 'call' }>, t: number): Value {
    if (n.fn === 'time') return t;
    const [first, second, ...more] = n.args;
    if (first === undefined) throw new Unknown(n.fn);
    if (n.fn === 'vector') return [{ labels: {}, value: this.#number(first, t) }];
    if (n.fn === 'scalar') {
      const [one, ...rest] = this.lines(first, t);
      return one === undefined || rest.length > 0 ? NaN : one.value;
    }
    if (n.fn === 'histogram_quantile') {
      if (second === undefined) throw new Unknown(n.fn);
      const phi = this.#number(first, t);
      const groups = new Map<string, Line[]>();
      for (const l of this.lines(second, t)) {
        const k = keyOf(pickLabels(l.labels, ['le'], false));
        groups.set(k, [...(groups.get(k) ?? []), l]);
      }
      return [...groups.values()].map((g) => {
        const all = g.find((l) => l.labels['le'] === '+Inf')?.value ?? NaN;
        const b = LIMITS.map((le) => g.find((l) => l.labels['le'] === le)?.value ?? NaN);
        const at = phi * all;
        const [a = NaN, c = NaN] = b;
        const value = !(all > 0)
          ? NaN
          : at <= a
            ? at / a
            : at <= c
              ? 1 + (4 * (at - a)) / (c - a)
              : 5;
        return { labels: pickLabels(g[0]?.labels ?? {}, ['le'], false), value };
      });
    }
    const lines = this.lines(first, t);
    if (n.fn === 'absent') return lines.length === 0 ? [{ labels: {}, value: 1 }] : [];
    if (n.fn === 'label_replace') {
      const text = (a: PromNode | undefined) => (a?.kind === 'number' ? a.text.slice(1, -1) : '');
      const [to, from, pattern] = [text(second), text(more[1]), text(more[2])];
      return lines.map((l) => {
        const m = new RegExp(`^(?:${pattern})$`).exec(l.labels[from] ?? '');
        if (m === null) return l;
        return { ...l, labels: { ...l.labels, [to]: text(more[0]).replace('$1', m[1] ?? '') } };
      });
    }
    if (n.fn === 'clamp_max' || n.fn === 'clamp_min') {
      const least = this.#number(second, t);
      const f = n.fn === 'clamp_max' ? Math.min : Math.max;
      return lines.map((l) => ({ ...l, value: f(l.value, least) }));
    }
    const f = EACH[n.fn];
    if (f === undefined || second !== undefined) throw new Unknown(n.fn);
    return lines.map((l) => ({ ...l, value: f(l.value) }));
  }

  #binary(n: Binary, t: number): Value {
    const f = SIGNS[n.fn];
    if (isNumber(n.left) || isNumber(n.right)) {
      if (f === undefined || n.bool !== null) throw new Unknown(n.fn);
      const [l, r] = [this.of(n.left, t), this.of(n.right, t)];
      if (typeof l === 'number' && typeof r === 'number') return f(l, r) ?? 0;
      const lines = typeof l === 'number' ? r : l;
      if (typeof lines === 'number') throw new Unknown(n.fn);
      const compares = /[<>]|[=!]=/.test(n.fn);
      return lines.flatMap((x) => {
        const v = typeof l === 'number' ? f(l, x.value) : f(x.value, r as number);
        return v === null ? [] : [{ ...x, value: compares ? x.value : v }];
      });
    }
    const [l, r] = [this.lines(n.left, t), this.lines(n.right, t)];
    const { match } = n;
    const cut = (x: Line) =>
      match === null ? x.labels : pickLabels(x.labels, match.names, match.how === 'on');
    const pairOf = (x: Line) => keyOf(cut(x));
    if (f === undefined) {
      const [ls, rs] = [new Set(l.map(pairOf)), new Set(r.map(pairOf))];
      if (n.fn === 'and') return l.filter((x) => rs.has(pairOf(x)));
      if (n.fn === 'unless') return l.filter((x) => !rs.has(pairOf(x)));
      if (n.fn === 'or') return [...l, ...r.filter((x) => !ls.has(pairOf(x)))];
      throw new Unknown(n.fn);
    }
    const isRight = n.group?.many === 'right';
    const [many, one] = isRight ? [r, l] : [l, r];
    const ones = new Map<string, Line>();
    for (const x of one) {
      if (ones.has(pairOf(x))) throw new NotUnique();
      ones.set(pairOf(x), x);
    }
    const out: Line[] = [];
    const seen = new Set<string>();
    for (const x of many) {
      const other = ones.get(pairOf(x));
      if (other === undefined) continue;
      const v = isRight ? f(other.value, x.value) : f(x.value, other.value);
      let labels = n.group === null ? cut(x) : x.labels;
      for (const name of n.group?.labels?.names ?? [])
        labels = { ...labels, [name]: other.labels[name] ?? '' };
      const k = keyOf(labels);
      if (seen.has(k)) throw new NotUnique();
      seen.add(k);
      if (v !== null) out.push({ labels, value: v });
    }
    return out;
  }
}

/** The lines of a query at a time; null when the database would refuse it, or this file doesn't know it. */
export function linesOf(
  text: string,
  metrics: Readonly<Record<string, MadeMetric>>,
  t = NOW,
): readonly Line[] | null {
  const { root } = readProm(text);
  if (root === null) return null;
  try {
    return new Meaning(text, metrics).lines(root, t);
  } catch (e) {
    if (e instanceof NotUnique || e instanceof Unknown) return null;
    throw e;
  }
}

/** How two selectors pair, as the source would answer. */
export function trueJoin(
  metrics: Readonly<Record<string, MadeMetric>>,
  left: Selector,
  right: string,
  on?: readonly string[],
): Pairing {
  const one = readProm(right).selectors[0];
  if (one === undefined) throw new Error(right);
  const labels = (s: Selector) => matched(metrics, s).map((x) => x.labels);
  return pairingOf(right, { all: labels(left), under: [] }, { all: labels(one), under: [] }, on);
}

/** What is true of the made-up series, for the edits of `text`. */
export function trueFacts(metrics: Readonly<Record<string, MadeMetric>>, text: string): Facts {
  const { selectors } = readProm(text);
  const find = (name: string) =>
    metrics[name] ?? metrics[name.replace(/_(?:bucket|sum|count)$/, '')];
  const under = (at: number, label: string) => {
    const s = selectors[at];
    return s?.metric == null ? null : matched(metrics, s, label);
  };
  const valuesOf = (at: number, label: string) => {
    const all = under(at, label);
    return all === null ? null : new Set(all.flatMap((x) => x.labels[label] ?? []));
  };
  return {
    typeOf: (name) => find(name)?.type ?? 'unknown',
    seriesOf: (name) => (find(name) === undefined ? null : seriesOf(metrics, name).length),
    labelsOf: (name) => {
      const m = find(name);
      if (m === undefined) return null;
      const own = Object.keys(m.labels ?? {});
      return m.type === 'histogram' && name.endsWith('_bucket') ? [...own, 'le'] : own;
    },
    seriesWith: (at, label, value) =>
      under(at, label)?.filter((x) => (x.labels[label] ?? '') === value).length ?? null,
    seriesUnder: (at, label) => under(at, label)?.length ?? null,
    shared: (label, left, right) => {
      const [l, r] = [valuesOf(left, label), valuesOf(right, label)];
      if (l === null || r === null) return null;
      return { both: [...l].filter((v) => r.has(v)).length, left: l.size, right: r.size };
    },
    oneValue: () => null,
  };
}
