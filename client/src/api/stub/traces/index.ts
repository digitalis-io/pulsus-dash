/**
 * The stub's traces: a request every ten seconds. All is made up from the time that is asked about, so the same time
 * has the same requests. From minute 20 to 40 of an hour one in three is slow, held by `fraud`. The stub doesn't read
 * the query's conditions; it only tells a search from numbers over time.
 */
import type {
  Calls,
  Compared,
  CompareRequest,
  Groups,
  GroupsRequest,
  Held,
  HeldRange,
  TraceKeyAttribute,
  TracesAnswer,
  TracesApi,
  TracesRequest,
  TraceTags,
} from '../../traces';
import { attributeText } from '../../traces';
import { ApiError } from '../../types';
import { requestId, traceLines } from './lines';

const EVERY = 10;
const MS = 1e6;
/** The most requests the stub looks at, the newest ones. */
const MOST = 1000;

const WHOLE = { truncated: false, warnings: [], infos: [] };
const PLACE: TraceKeyAttribute = { scope: 'resource', key: 'service.name' };
const REGION: TraceKeyAttribute = { scope: 'resource', key: 'cloud.region' };
const REGIONS = ['eu-west', 'eu-north', 'us-east'] as const;

interface Made {
  readonly sec: number;
  readonly slow: boolean;
  readonly failed: boolean;
  readonly ns: number;
  readonly region: string;
}

function madeAt(sec: number): Made {
  const n = sec / EVERY;
  const slow = n % 3 === 0 && Math.floor(sec / 1200) % 3 === 1;
  const ns = slow ? 2840 * MS : (640 + ((n * 37) % 180)) * MS;
  return { sec, slow, failed: n % 41 === 0, ns, region: REGIONS[n % 3] ?? '' };
}

/** The requests of a time in ms, the most recent first. */
function requests(from: number, to: number, most = MOST): readonly Made[] {
  const out: Made[] = [];
  for (let s = Math.floor(to / 1000 / EVERY) * EVERY; s * 1000 >= from; s -= EVERY) {
    if (out.length >= most) break;
    out.push(madeAt(s));
  }
  return out;
}

const quantile = (v: readonly number[], q: number): number | null =>
  [...v].sort((a, b) => a - b)[Math.floor(q * (v.length - 1))] ?? null;

const numbers = (of: readonly Made[]) => ({
  count: of.length,
  failed: of.filter((r) => r.failed).length,
  p50_ns: quantile(
    of.map((r) => r.ns),
    0.5,
  ),
  p95_ns: quantile(
    of.map((r) => r.ns),
    0.95,
  ),
});

function range(req: TracesRequest): TracesAnswer {
  const planned = {
    query: req.query,
    expanded: req.query,
    bytes: req.query.length,
    step_ms: 60_000,
  };
  const found = requests(req.from, req.to);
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
  const timestamps: number[] = [];
  for (let t = start; t <= req.to; t += step) timestamps.push(t);
  const counts = timestamps.map(
    (t) => found.filter((r) => r.sec * 1000 > t - step && r.sec * 1000 <= t).length,
  );
  const frame = { key: '0000000000000001', labels: {}, timestamps, values: counts };
  return {
    kind: 'series',
    planned: { ...planned, step_ms: step },
    start,
    end: timestamps.at(-1) ?? start,
    step,
    frames: [frame],
    completeness: WHOLE,
  };
}

function groups(req: GroupsRequest): Groups {
  const region = req.by.map((a) => attributeText(a) === attributeText(REGION));
  const now = requests(req.from, req.to);
  const day = 86_400_000;
  const before = requests(req.from - day, req.to - day);
  const rows = REGIONS.map((name) => ({
    values: region.map((is) => (is ? name : null)),
    ...numbers(now.filter((r) => r.region === name)),
    ...(req.usual === true ? { usual: numbers(before.filter((r) => r.region === name)) } : {}),
    ...(req.points === undefined || req.points === 0
      ? {}
      : { line: Array.from({ length: req.points }, (_, i) => 10 + ((i * 7) % 5)) }),
  }));
  return {
    // Without the region among them, all requests have one and the same value: none.
    rows: region.includes(true) ? rows : [{ values: region.map(() => null), ...numbers(now) }],
    completeness: WHOLE,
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
  const all = requests(req.from, req.to);
  const [selected, others] = [all.filter(inside), all.filter((r) => !inside(r))];
  const [a, b] = [selected.slice(0, 200), others.slice(0, 200)];
  const share = (of: readonly Made[], f: (r: Made) => boolean) =>
    of.length === 0 ? 0 : of.filter(f).length / of.length;
  const row = (attribute: TraceKeyAttribute, value: string, f: (r: Made) => boolean) => ({
    attribute,
    value,
    selected: share(a, f),
    others: share(b, f),
    with: [],
    has: bits([...a, ...b].map(f)),
  });
  const rows = [
    row({ scope: 'span', key: 'pool' }, 'features', (r) => r.slow),
    ...REGIONS.map((name) => row(REGION, name, (r) => r.region === name)),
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
    rows: listed,
    same: rows.length - listed.length,
    completeness: WHOLE,
  };
}

function held(ids: readonly string[]): Held {
  const traces = ids
    .filter((id) => traceLines(id) !== null)
    .map((id) => {
      const r = madeAt(parseInt(id.slice(16), 16));
      const [at, until] = r.slow ? [444, 2496] : [412, 600];
      const by = r.slow ? 'fraud' : 'payments';
      return {
        trace_id: id,
        duration_ns: r.ns,
        errors: r.slow ? 12 : 0,
        about: false,
        strip: [
          ['checkout', 0, at * MS],
          [by, at * MS, until * MS],
          ['orders', until * MS, r.ns],
        ] as [string, number, number][],
        most: { value: by, share: ((until - at) * MS) / r.ns },
      };
    });
  return { traces, completeness: WHOLE };
}

function heldRange(from: number, to: number, slices: number): HeldRange {
  const long = (to - from) / slices;
  return {
    slices: Array.from({ length: slices }, (_, i) => {
      const at = Math.round(from + i * long);
      const of = requests(at, at + long - 1, 20);
      const slow = of.some((r) => r.slow);
      return {
        at,
        traces: of.length,
        held: [
          { value: 'fraud', ns: (slow ? 1770 : 36) * MS },
          { value: 'inventory', ns: 290 * MS },
          { value: 'payments', ns: 210 * MS },
        ],
      };
    }),
    completeness: WHOLE,
  };
}

function calls(from: number, to: number, traces: number): Calls {
  const names = ['edge', 'checkout', 'cart', 'pricing', 'inventory', 'payments', 'fraud', 'orders'];
  const tiers = [0, 1, 2, 2, 2, 2, 3, 2];
  const of = requests(from, to, traces);
  const rate = 1 / EVERY;
  const failing = of.length === 0 ? 0 : of.filter((r) => r.slow).length / of.length;
  return {
    nodes: names.map((value, id) => ({
      id,
      value,
      tier: tiers[id] ?? 0,
      count: of.length,
      rate,
      failed: value === 'fraud' ? failing : 0,
      p95_ns: (value === 'fraud' ? 604 : 90 + id * 30) * MS,
      usual_p95_ns: (value === 'fraud' ? 38 : 90 + id * 30) * MS,
      recorded: true,
    })),
    calls: [
      { from: 0, to: 1, rate, failed: 0 },
      ...[2, 3, 4, 5, 7].map((to) => ({ from: 1, to, rate, failed: 0 })),
      { from: 5, to: 6, rate, failed: failing },
    ],
    traces: of.length,
    completeness: WHOLE,
  };
}

const TAGS: TraceTags['tags'] = [
  PLACE,
  REGION,
  { scope: 'resource', key: 'k8s.pod.name' },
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
  trace: (_tenant, id, _at, on, signal) =>
    soon(signal, () => {
      const lines = traceLines(id);
      if (lines === null) throw new ApiError('notFound', 'no such trace');
      // In two chunks that end anywhere: a reader must not rely on whole lines.
      const bytes = new TextEncoder().encode(lines);
      const half = Math.floor(bytes.length / 2);
      on(bytes.slice(0, half).buffer);
      on(bytes.slice(half).buffer);
    }),
  tags: (_tenant, scope, signal) =>
    soon(signal, () => ({
      tags: TAGS.filter((t) => scope === undefined || t.scope === scope),
      completeness: WHOLE,
    })),
  values: (_tenant, of, _ask, signal) =>
    soon(signal, () => ({
      values: (attributeText(of) === attributeText(REGION) ? REGIONS : []).map((value) => ({
        type: 'string' as const,
        value,
      })),
      completeness: WHOLE,
    })),
  splits: (_tenant, req, signal) =>
    soon(signal, () => ({
      items: [
        { attribute: PLACE, values: 8, coverage: 1, score: 0.89 },
        { attribute: { intrinsic: 'name' as const }, values: 29, coverage: 1, score: 0 },
      ],
      traces: requests(req.from, req.to, 200).length,
      completeness: WHOLE,
    })),
  groups: (_tenant, req, signal) => soon(signal, () => groups(req)),
  compare: (_tenant, req, signal) => soon(signal, () => compare(req)),
  held: (_tenant, req, signal) => soon(signal, () => held(req.trace_ids)),
  heldRange: (_tenant, req, signal) => soon(signal, () => heldRange(req.from, req.to, req.slices)),
  calls: (_tenant, req, signal) => soon(signal, () => calls(req.from, req.to, req.traces)),
};
