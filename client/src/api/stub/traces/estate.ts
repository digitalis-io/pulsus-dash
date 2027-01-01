/**
 * The stub's map of calls: the eight places of its requests (`made.ts`) with their own numbers, and around them the rest of a
 * made-up estate, whose numbers are as steady as its requests are many. So the map has what a real one has: several entries,
 * what records nothing, one that nobody is known to call; and by the pods of those places, more boxes than can be drawn.
 */
import type {
  Calls,
  CallsRequest,
  Groups,
  GroupsRequest,
  TraceAttribute,
  TraceKeyAttribute,
} from '../../traces';
import { callsOf, isSame, MS, PLACE, placeValue, PLACES, requests, text, type Made } from './made';

export const POD: TraceKeyAttribute = { scope: 'resource', key: 'k8s.pod.name' };
const ADDRESS: TraceKeyAttribute = { scope: 'span', key: 'server.address' };
const SYSTEM: TraceKeyAttribute = { scope: 'span', key: 'db.system' };

const DAY = 86_400_000;

/** How often for each request of the stub, and how long in ms. Those without a length are in `PLACES`. */
interface Place {
  readonly name: string;
  readonly often: number;
  readonly ms: number;
  /** Null: nobody is known to call it. */
  readonly tier: number | null;
  /** It records nothing; what its callers say of it, `system` where that is asked for first. */
  readonly system?: string;
}

const place = (name: string, tier: number | null, often: number, ms: number): Place => ({
  name,
  tier,
  often,
  ms,
});
const silent = (name: string, often: number, ms: number, system: string): Place => ({
  ...place(name, 4, often, ms),
  system,
});

const AROUND: readonly Place[] = [
  place('mobile-api', 0, 42, 61),
  place('partner-api', 0, 6, 88),
  place('search', 1, 52, 34),
  place('catalogue', 1, 78, 21),
  place('account', 1, 22, 40),
  place('reviews', 1, 15, 47),
  place('returns', 0, 1, 90),
  place('identity', 2, 133, 6),
  place('media', 2, 35, 12),
  place('mail', 3, 1.5, 180),
  place('nightly-export', null, 0.2, 5200),
  silent('feature-store', 4, 9, 'feast'),
  silent('payments-db', 18, 4, 'postgresql'),
  silent('orders-db', 45, 5, 'postgresql'),
  silent('stock-db', 185, 3, 'postgresql'),
  silent('catalogue-db', 105, 4, 'postgresql'),
  silent('search-index', 51, 19, 'opensearch'),
  silent('cache', 310, 1, 'redis'),
  silent('events', 11, 2, 'kafka'),
];

/** From, to, how often for each request; `sent`: nobody waits for it. Calls to places of `PLACES` are their own. */
const CALLS: readonly (readonly [from: string, to: string, often: number, sent?: 'sent'])[] = [
  ['edge', 'checkout', 1],
  ['edge', 'search', 35],
  ['edge', 'catalogue', 37],
  ['edge', 'account', 13],
  ['edge', 'identity', 103],
  ['mobile-api', 'search', 17],
  ['mobile-api', 'catalogue', 23],
  ['mobile-api', 'reviews', 15],
  ['mobile-api', 'account', 9],
  ['partner-api', 'catalogue', 18],
  ['checkout', 'cart', 1],
  ['checkout', 'pricing', 1],
  ['checkout', 'inventory', 1],
  ['checkout', 'payments', 1],
  ['checkout', 'orders', 1],
  ['payments', 'fraud', 1],
  ['payments', 'payments-db', 18],
  ['fraud', 'feature-store', 4],
  ['fraud', 'cache', 35],
  ['cart', 'cache', 95],
  ['pricing', 'cache', 61],
  ['inventory', 'stock-db', 185],
  ['orders', 'orders-db', 45],
  ['orders', 'events', 11, 'sent'],
  ['orders', 'mail', 1.5, 'sent'],
  ['returns', 'orders', 0.6],
  ['returns', 'inventory', 0.4],
  ['account', 'identity', 22],
  ['reviews', 'identity', 8],
  ['identity', 'cache', 119],
  ['search', 'search-index', 51],
  ['catalogue', 'catalogue-db', 105],
  ['catalogue', 'media', 35],
];

const quantile = (v: readonly number[], q: number): number | null =>
  [...v].sort((a, b) => a - b)[Math.floor(q * (v.length - 1))] ?? null;

/** The same small difference for the same name each time. */
function wobble(name: string): number {
  let n = 7;
  for (const c of name) n = (n * 31 + (c.codePointAt(0) ?? 0)) % 997;
  return 0.9 + n / 4985;
}

interface Numbers {
  readonly count: number;
  readonly failed: number;
  readonly p95_ns: number | null;
}

function numbersOf(of: readonly Made[], name: string): Numbers {
  const want = placeValue(name).value;
  const own = of.flatMap((r) => callsOf(r, PLACE).filter((c) => c.value?.value === want));
  return {
    count: own.length,
    failed: own.length === 0 ? 0 : own.filter((c) => c.failed).length / own.length,
    p95_ns: quantile(
      own.map((c) => c.ns),
      0.95,
    ),
  };
}

/** What somebody calls it by: its address, or the kind of thing it is. */
const nameOf = (p: Place, by: TraceKeyAttribute) =>
  isSame(by, SYSTEM) ? text(p.system ?? '') : text(`made-up-${p.name}`);

function byPlace(req: CallsRequest): Calls {
  const now = requests(req.from, req.to);
  const before = requests(req.from - DAY, req.to - DAY).of;
  const n = now.of.length;
  const seconds = Math.max(1, (req.to - req.from) / 1000);
  const naming = req.outside !== undefined && isSame(req.outside, SYSTEM) ? SYSTEM : ADDRESS;
  const nodes: Calls['nodes'] = PLACES.map(([name, tier], id) => {
    const own = numbersOf(now.of, name);
    return {
      id,
      value: placeValue(name),
      tier,
      ...own,
      rate: own.count / seconds,
      usual: numbersOf(before, name),
      recorded: true,
    };
  });
  const at = new Map<string, number>(PLACES.map(([name], id) => [name, id]));
  for (const p of AROUND) {
    const count = Math.round(p.often * n);
    const own = { count, failed: 0, p95_ns: Math.round(p.ms * MS) };
    const value = p.system === undefined ? placeValue(p.name) : nameOf(p, naming);
    // Several of one kind are one box.
    const same =
      p.system === undefined ? undefined : nodes.find((x) => x.value?.value === value.value);
    if (same !== undefined) {
      same.count += count;
      same.rate = (same.rate ?? 0) + count / seconds;
      at.set(p.name, same.id);
      continue;
    }
    const id = nodes.length;
    at.set(p.name, id);
    nodes.push({
      id,
      value,
      tier: p.tier,
      ...own,
      rate: count / seconds,
      ...(p.system === undefined
        ? { usual: { ...own, p95_ns: Math.round(p.ms * MS * wobble(p.name)) }, recorded: true }
        : { attribute: naming, recorded: false, sampled: true }),
    });
  }
  // With slow requests some calls of the orders nobody took, and the orders don't say whom they called. Others of their name went to the mail.
  const [orders, mail] = [at.get('orders') ?? 0, nodes[at.get('mail') ?? 0]];
  const lost = Math.round(0.6 * now.of.filter((r) => r.slow).length);
  if (mail !== undefined && lost > 0) mail.untold = { count: lost, failed: 1 };
  const unnamed = nodes.length;
  if (lost > 0)
    nodes.push({
      id: unnamed,
      value: null,
      tier: 3,
      count: lost,
      failed: 1,
      rate: lost / seconds,
      p95_ns: 5000 * MS,
      recorded: false,
      sampled: true,
    });
  const sums = new Map<string, Calls['calls'][number]>();
  for (const [a, b, often, sent] of CALLS) {
    const [from, to] = [at.get(a) ?? 0, at.get(b) ?? 0];
    const own = to < PLACES.length ? nodes[to] : undefined;
    const isOwn = own !== undefined && a !== 'returns';
    const count = isOwn ? own.count : Math.round(often * n);
    const was = sums.get(`${String(from)} ${String(to)}`);
    sums.set(`${String(from)} ${String(to)}`, {
      from,
      to,
      count: count + (was?.count ?? 0),
      rate: count / seconds + (was?.rate ?? 0),
      failed: isOwn ? own.failed : 0,
      waited: sent === undefined ? 1 : 0,
    });
  }
  const calls = [...sums.values()];
  if (lost > 0)
    calls.push({
      from: orders,
      to: unnamed,
      count: lost,
      rate: lost / seconds,
      failed: 1,
      waited: 1,
    });
  return {
    nodes: n === 0 ? [] : nodes,
    calls: n === 0 ? [] : calls,
    traces: Math.min(n, req.traces),
    outside: [ADDRESS, SYSTEM],
    completeness: {
      truncated: now.truncated,
      warnings: [],
      infos:
        lost === 0
          ? []
          : [
              `${String(lost)} calls have no step of who took them, and it isn't known who was called; all of them failed`,
            ],
    },
  };
}

const RECORDED = [
  ...PLACES.map(([name]) => name),
  ...AROUND.flatMap((p) => (p.system ? [] : [p.name])),
];
/** Some have many. */
const podsOf = (name: string): number => 6 + ((name.length * 7) % 16);
const podName = (name: string, i: number) => text(`made-up-${name}-${String(i).padStart(2, '0')}`);

/** The same calls, by pod: the first pod of a place has all of its trouble. */
function byPod(req: CallsRequest): Calls {
  const whole = byPlace(req);
  const ids = new Map<number, number[]>();
  const nodes: Calls['nodes'] = [];
  for (const n of whole.nodes) {
    const name = n.recorded ? RECORDED.find((x) => placeValue(x).value === n.value?.value) : null;
    const pods = name == null ? 1 : podsOf(name);
    const own: number[] = [];
    for (let i = 0; i < pods; i++) {
      const id = nodes.length;
      own.push(id);
      const { usual } = n;
      const isIll = i === 0;
      nodes.push({
        ...n,
        id,
        value: name == null ? n.value : podName(name, i),
        count: Math.round(n.count / pods),
        rate: (n.rate ?? 0) / pods,
        failed: pods === 1 ? n.failed : isIll ? Math.min(1, n.failed * pods * 0.4) : 0,
        p95_ns: isIll ? n.p95_ns : (usual?.p95_ns ?? n.p95_ns),
        // Nobody knows to which of its pods they may have gone: to each of them.
        ...(usual === undefined
          ? {}
          : { usual: { ...usual, count: Math.round(usual.count / pods) } }),
      });
    }
    ids.set(n.id, own);
  }
  const calls = whole.calls.flatMap((c) => {
    const [from, to] = [ids.get(c.from) ?? [], ids.get(c.to) ?? []];
    const pairs = Math.max(from.length, to.length);
    return Array.from({ length: pairs }, (_, i) => ({
      ...c,
      from: from[i % from.length] ?? 0,
      to: to[i % to.length] ?? 0,
      count: Math.round((c.count ?? 0) / pairs),
      rate: (c.rate ?? 0) / pairs,
      failed: c.failed === 1 ? 1 : i === 0 ? Math.min(1, c.failed * pairs * 0.4) : 0,
    }));
  });
  return { ...whole, nodes, calls };
}

export function calls(req: CallsRequest): Calls {
  if (isSame(req.split, PLACE)) return byPlace(req);
  if (isSame(req.split, POD)) return byPod(req);
  // Another attribute tells no calls apart here: all steps are in one place, and what they say.
  const of = requests(req.from, req.to).of;
  const all = new Map<
    string,
    { value: ReturnType<typeof callsOf>[number]['value']; ns: number[]; failed: number }
  >();
  for (const r of of)
    for (const c of callsOf(r, req.split)) {
      const key = JSON.stringify(c.value);
      let was = all.get(key);
      if (was === undefined) all.set(key, (was = { value: c.value, ns: [], failed: 0 }));
      was.ns.push(c.ns);
      if (c.failed) was.failed++;
    }
  const seconds = Math.max(1, (req.to - req.from) / 1000);
  return {
    nodes: [...all.values()].map(({ value, ns, failed }, id) => ({
      id,
      value,
      tier: 0,
      count: ns.length,
      rate: ns.length / seconds,
      failed: failed / ns.length,
      p95_ns: quantile(ns, 0.95),
      recorded: true,
    })),
    calls: [],
    traces: Math.min(of.length, req.traces),
    completeness: { truncated: false, warnings: [], infos: [] },
  };
}

const isPods = (by: readonly TraceAttribute[]): boolean =>
  by.length === 2 && by.some((a) => isSame(a, POD)) && by.some((a) => isSame(a, PLACE));

/** How many steps each pod has, by pod and place: what the map joins them by; null: another question. */
export function podGroups(req: GroupsRequest): Groups | null {
  if (!isPods(req.by)) return null;
  const n = requests(req.from, req.to).of.length;
  const rows = RECORDED.flatMap((name) =>
    Array.from({ length: podsOf(name) }, (_, i) => ({
      values: req.by.map((a) => (isSame(a, POD) ? podName(name, i) : placeValue(name))),
      count: n,
      failed: 0,
      p50_ns: MS,
      p95_ns: MS,
    })),
  );
  return { rows, stopped: false, completeness: { truncated: false, warnings: [], infos: [] } };
}
