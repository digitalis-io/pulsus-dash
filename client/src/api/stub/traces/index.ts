/**
 * The stub's traces (`made.ts`). All is made up from the time that is asked about, so the same time has the same
 * requests, and what is listed, counted and opened agrees. The stub doesn't read the query's conditions; it only tells a
 * search from numbers over time.
 */
import type {
  Calls,
  Compared,
  CompareRequest,
  Groups,
  GroupsRequest,
  Held,
  HeldRange,
  TraceAttribute,
  TraceKeyAttribute,
  TracesAnswer,
  TracesApi,
  TracesRequest,
  TraceTags,
  TraceValue,
} from '../../traces';
import { ApiError } from '../../types';
import { requestId, requestOf, stepsOf, traceLines } from './lines';
import {
  ATTEMPT,
  callsOf,
  heldBy,
  isSame,
  PLACE,
  placeValue,
  PLACES,
  REGION,
  REGIONS,
  requests,
  stripOf,
  text,
  whole,
  type Call,
  type Made,
} from './made';

const DAY = 86_400_000;
const said = (truncated: boolean) => ({ truncated, warnings: [], infos: [] });
const WHOLE = said(false);

const quantile = (v: readonly number[], q: number): number | null =>
  [...v].sort((a, b) => a - b)[Math.floor(q * (v.length - 1))] ?? null;

const share = <T>(of: readonly T[], f: (x: T) => boolean): number =>
  of.length === 0 ? 0 : of.filter(f).length / of.length;

function numbers(of: readonly Call[]) {
  const ns = of.map((c) => c.ns);
  return {
    count: of.length,
    failed: of.filter((c) => c.failed).length,
    p50_ns: quantile(ns, 0.5),
    p95_ns: quantile(ns, 0.95),
  };
}

function range(req: TracesRequest): TracesAnswer {
  const planned = {
    query: req.query,
    expanded: req.query,
    bytes: req.query.length,
    step_ms: 60_000,
  };
  const { of: found, truncated } = requests(req.from, req.to);
  if (!/\|\s*\w+(_over_time)?\s*\(/.test(req.query) || /\|\s*select\s*\(/.test(req.query)) {
    const traces = found.slice(0, req.limit ?? 50).map((r) => ({
      trace_id: requestId(r.sec),
      name: 'POST /checkout',
      start_ns: `${String(r.sec)}000000000`,
      duration_ns: r.ns,
      matched: 1,
      failed: r.failed,
    }));
    return {
      kind: 'traces',
      planned,
      start: req.from,
      end: req.to,
      traces,
      completeness: WHOLE,
    };
  }
  const step = Math.max(60_000, Math.ceil((req.to - req.from) / 60 / 60_000) * 60_000);
  const start = Math.floor(req.from / step) * step;
  // The number at t is about (t - step, t], and the last one holds the end.
  const timestamps: number[] = [];
  for (let t = start; t < req.to + step; t += step) timestamps.push(t);
  const counts = timestamps.map(() => 0);
  for (const r of found) {
    const i = Math.ceil((r.sec * 1000 - start) / step);
    counts[i] = (counts[i] ?? 0) + 1;
  }
  const frame = { key: '0000000000000001', labels: {}, timestamps, values: counts };
  return {
    kind: 'series',
    planned: { ...planned, step_ms: step },
    start,
    end: timestamps.at(-1) ?? start,
    step,
    frames: [frame],
    completeness: said(truncated),
  };
}

/** The steps of requests by the values of `by`: the first attribute but the region tells steps apart. */
function grouped(of: readonly Made[], by: readonly TraceAttribute[]) {
  const main = by.find((a) => !isSame(a, REGION));
  const rows = new Map<string, { values: (TraceValue | null)[]; calls: Call[]; at: number[] }>();
  for (const r of of) {
    for (const call of callsOf(r, main)) {
      const values = by.map((a) =>
        isSame(a, REGION) ? text(r.region) : a === main ? call.value : null,
      );
      const key = JSON.stringify(values);
      let row = rows.get(key);
      if (row === undefined) rows.set(key, (row = { values, calls: [], at: [] }));
      row.calls.push(call);
      row.at.push(r.sec * 1000);
    }
  }
  return rows;
}

/** The steps by their names, and by one more attribute: all of a day are as those of `quick`. */
function byName(req: GroupsRequest, n: number, truncated: boolean): Groups {
  const by = req.by.find((a) => !('intrinsic' in a));
  const rows = stepsOf(by).map(({ name, value, ns, times }) => {
    const values = req.by.map((a) => ('intrinsic' in a ? text(name) : value));
    return { values, count: n * times, failed: 0, p50_ns: ns, p95_ns: ns };
  });
  return { rows, completeness: said(truncated) };
}

function groups(req: GroupsRequest): Groups {
  const now = requests(req.from, req.to);
  if (req.by.some((a) => 'intrinsic' in a && a.intrinsic === 'name'))
    return byName(req, now.of.length, now.truncated);
  const usual = req.usual === true;
  const before = usual
    ? grouped(requests(req.from - DAY, req.to - DAY).of, req.by)
    : new Map<string, never>();
  const points = req.points ?? 0;
  const rows = [...grouped(now.of, req.by)].map(([key, { values, calls, at }]) => {
    const line = Array.from({ length: points }, () => 0);
    for (const t of at) {
      const i = Math.min(points - 1, Math.floor(((t - req.from) / (req.to - req.from)) * points));
      if (points > 0) line[i] = (line[i] ?? 0) + 1;
    }
    return {
      values,
      ...numbers(calls),
      ...(usual ? { usual: numbers(before.get(key)?.calls ?? []) } : {}),
      ...(points === 0 ? {} : { line }),
    };
  });
  return {
    rows: rows.sort((a, b) => b.count - a.count),
    completeness: said(now.truncated),
  };
}

/** The bits of `has`, the first request in the lowest bit of the first byte. */
function bits(of: readonly boolean[]): string {
  const bytes = new Uint8Array(Math.ceil(of.length / 8));
  of.forEach((b, i) => {
    if (b) bytes[i >> 3] = (bytes[i >> 3] ?? 0) | (1 << (i & 7));
  });
  return btoa(String.fromCharCode(...bytes));
}

function compare(req: CompareRequest): Compared {
  const { from, to, min_ns, max_ns } = req.selection;
  const inside = (r: Made) =>
    r.sec * 1000 >= from && r.sec * 1000 < to && r.ns > min_ns && r.ns <= max_ns;
  const { of: all, truncated } = requests(req.from, req.to);
  const [selected, others] = [all.filter(inside), all.filter((r) => !inside(r))];
  const [a, b] = [selected.slice(0, 200), others.slice(0, 200)];
  const row = (attribute: TraceKeyAttribute, value: TraceValue, f: (r: Made) => boolean) => ({
    attribute,
    value,
    selected: share(a, f),
    others: share(b, f),
    has: bits([...a, ...b].map(f)),
  });
  const rows = [
    // Only a slow request has a third attempt, and an exception.
    row(ATTEMPT, whole(3), (r) => r.slow),
    row({ scope: 'event', key: 'exception.type' }, text('TimeoutError'), (r) => r.slow),
    ...REGIONS.map((name) => row(REGION, text(name), (r) => r.region === name)),
  ];
  const listed = rows
    .filter((r) => Math.abs(r.selected - r.others) >= 0.05)
    .sort((x, y) => Math.abs(y.selected - y.others) - Math.abs(x.selected - x.others));
  return {
    selected: selected.length,
    others: others.length,
    sample: {
      selected: a.length,
      others: b.length,
      at_ms: [...a, ...b].map((r) => r.sec * 1000),
      duration_ns: [...a, ...b].map((r) => r.ns),
    },
    rows: listed.map((r, i) => ({
      ...r,
      with: listed.flatMap((x, j) => (j !== i && x.has === r.has ? [j] : [])),
    })),
    same: rows.length - listed.length,
    completeness: said(truncated),
  };
}

/** The value that held longest, of how long each did. */
const most = (by: ReadonlyMap<string, number>) => [...by].sort((x, y) => y[1] - x[1])[0];

function held(ids: readonly string[]): Held {
  const traces = ids.flatMap((id) => {
    const r = requestOf(id);
    if (r === null) return [];
    const longest = most(heldBy(r));
    return {
      trace_id: id,
      duration_ns: r.ns,
      // The attempts of a slow one with what is below them, and the first step.
      errors: (r.slow ? 12 : 0) + (r.failed ? 1 : 0),
      about: false,
      strip: stripOf(r),
      most: longest === undefined ? null : { value: text(longest[0]), share: longest[1] / r.ns },
    };
  });
  return { traces, completeness: WHOLE };
}

function heldRange(from: number, to: number, slices: number): HeldRange {
  const long = (to - from) / slices;
  return {
    slices: Array.from({ length: slices }, (_, i) => {
      const at = Math.round(from + i * long);
      const { of } = requests(at, at + long - 1, 20);
      const each = of.map(heldBy);
      return {
        at,
        traces: of.length,
        held: PLACES.flatMap(([name]) => {
          const value = placeValue(name);
          const ns = quantile(
            each.map((h) => h.get(value.value) ?? 0),
            0.5,
          );
          return ns === null ? [] : [{ value, ns }];
        }),
      };
    }),
    completeness: WHOLE,
  };
}

function calls(from: number, to: number, traces: number): Calls {
  const now = requests(from, to);
  const [here, before] = [now.of, requests(from - DAY, to - DAY).of].map((of) =>
    grouped(of, [PLACE]),
  );
  const seconds = Math.max(1, (to - from) / 1000);
  const nodes = PLACES.map(([name, tier], id) => {
    const value = placeValue(name);
    const key = JSON.stringify([value]);
    const of = (rows: typeof here) => {
      const calls = rows?.get(key)?.calls ?? [];
      const { count, p95_ns } = numbers(calls);
      return { count, failed: share(calls, (c) => c.failed), p95_ns };
    };
    const n = of(here);
    return {
      id,
      value,
      tier,
      ...n,
      rate: n.count / seconds,
      usual: of(before),
      recorded: true,
    };
  });
  const id = (name: string) => PLACES.findIndex(([n]) => n === name);
  const call = (a: string, b: string) => {
    const n = nodes[id(b)];
    return { from: id(a), to: id(b), rate: n?.rate ?? 0, failed: n?.failed ?? 0 };
  };
  return {
    nodes,
    calls: [
      call('edge', 'checkout'),
      ...['cart', 'pricing', 'inventory', 'payments', 'orders'].map((n) => call('checkout', n)),
      call('payments', 'fraud'),
    ],
    traces: Math.min(now.of.length, traces),
    completeness: said(now.truncated),
  };
}

const TAGS: TraceTags['tags'] = [
  PLACE,
  REGION,
  { scope: 'resource', key: 'k8s.pod.name' },
  ATTEMPT,
  { scope: 'span', key: 'db.system' },
  { scope: 'span', key: 'payment.method' },
  { scope: 'span', key: 'pool' },
  { scope: 'event', key: 'exception.type' },
];

/** Answers in a task of its own, as the server would; an abort is one. */
function soon<T>(signal: AbortSignal | undefined, value: () => T): Promise<T> {
  return Promise.resolve().then(() => {
    signal?.throwIfAborted();
    return value();
  });
}

export const stubTraces: TracesApi = {
  range: (_tenant, req, signal) => soon(signal, () => range(req)),
  trace: async (_tenant, id, _at, on, signal) => {
    const own = traceLines(id);
    const lines = own ?? (await import('./large')).largeLines(id);
    return soon(signal, () => {
      if (lines === null) throw new ApiError('notFound', 'no such trace');
      // In two chunks that end anywhere: a reader must not rely on whole lines.
      const bytes = new TextEncoder().encode(lines);
      const half = Math.floor(bytes.length / 2);
      on(bytes.slice(0, half).buffer);
      on(bytes.slice(half).buffer);
    });
  },
  tags: (_tenant, scope, signal) =>
    soon(signal, () => ({
      tags: TAGS.filter((t) => scope === undefined || t.scope === scope),
      completeness: WHOLE,
    })),
  values: (_tenant, of, _ask, signal) =>
    soon(signal, () => ({
      values: isSame(of, REGION)
        ? REGIONS.map(text)
        : isSame(of, PLACE)
          ? PLACES.map(([name]) => placeValue(name))
          : isSame(of, ATTEMPT)
            ? [1, 2, 3].map(whole)
            : [],
      completeness: WHOLE,
    })),
  splits: (_tenant, req, signal) =>
    soon(signal, () => ({
      items: [
        { attribute: PLACE, values: 8, coverage: 1, score: 0.89 },
        { attribute: { intrinsic: 'name' as const }, values: 29, coverage: 1, score: 0 },
      ],
      traces: requests(req.from, req.to, 200).of.length,
      completeness: WHOLE,
    })),
  groups: (_tenant, req, signal) => soon(signal, () => groups(req)),
  compare: (_tenant, req, signal) => soon(signal, () => compare(req)),
  held: (_tenant, req, signal) => soon(signal, () => held(req.trace_ids)),
  heldRange: (_tenant, req, signal) => soon(signal, () => heldRange(req.from, req.to, req.slices)),
  calls: (_tenant, req, signal) => soon(signal, () => calls(req.from, req.to, req.traces)),
};
