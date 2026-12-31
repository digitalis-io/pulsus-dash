/**
 * The stub's traces that are too large or too broken for a file: `wide`, `deep`, `broken` and `over`, as `tracegen` of the
 * server's tests makes them. Loaded when one is opened.
 */
import { linesFor, textOf, type MadeStep, type MadeTrace } from './build';
import { MS } from './made';

/** When the named traces begin: 2026-01-01 12:05 UTC. */
const START = '1767269100000000000';
const WIDE = 100_000;
const DEEP = 5_000;
/** Of `over` so many are read before the limit. */
const OVER = 250_000;

const id = (n: number): string => (n + 1).toString(16).padStart(16, '0');
const place = (name: string) => ({
  'service.name': `made-up-${name}`,
  'k8s.pod.name': `made-up-${name}-0`,
});

/** A job: 16 workers side by side, each batch with 24 steps under it. */
export function wide(steps = WIDE): MadeStep[] {
  const inBatch = 25;
  const workers = 16;
  const took = 400;
  const parts = ['catalogue', 'pricing', 'inventory', 'search'];
  const at = new Map([...parts, 'scheduler', 'worker'].map((p) => [p, place(p)]));
  const res = (p: string) => ({ resource: at.get(p) ?? {} });
  const batches = Math.ceil((steps - 1) / inBatch);
  const end = Math.ceil(batches / workers) * (took + 5) * MS + 10 * MS;
  const out: MadeStep[] = [
    {
      id: id(0),
      parent: '',
      name: 'reprice catalogue',
      kind: 1,
      start: 0,
      end,
      ...res('scheduler'),
    },
  ];
  for (let i = 1; i < steps; i++) {
    const b = Math.floor((i - 1) / inBatch);
    const k = (i - 1) % inBatch;
    const from = Math.floor(b / workers) * (took + 5) * MS + ((b % workers) * MS) / 4;
    const part = parts[Math.floor((k - 1) / 2) % 4] ?? '';
    if (k === 0) {
      const own = { name: 'reprice batch', kind: 2, start: from, end: from + took * MS };
      out.push({ id: id(i), parent: id(0), ...own, ...res('worker') });
    } else if (k % 2 === 1) {
      const start = from + k * 15 * MS;
      const own = { name: `call ${part}`, kind: 3, start, end: start + 24 * MS };
      out.push({ id: id(i), parent: id(1 + b * inBatch), ...own, ...res('worker') });
    } else {
      const start = from + (k - 1) * 15 * MS + MS;
      const failed = (i * 7919) % 250 === 0 ? { status: 2, message: 'table is stale' } : {};
      const own = { name: `POST /${part}`, kind: 2, start, end: start + 21 * MS };
      out.push({ id: id(i), parent: id(i - 1), ...own, ...failed, ...res(part) });
    }
  }
  return out;
}

/** A chain: each step calls the next one, and all wait for the last. */
export function deep(steps = DEEP): MadeStep[] {
  const resource = place('walker');
  return Array.from({ length: steps }, (_, i) => ({
    id: id(i),
    parent: i === 0 ? '' : id(i - 1),
    name: 'visit',
    kind: 1,
    start: (i * MS) / 10,
    end: ((2 * steps - i) * MS) / 10,
    resource,
  }));
}

/** What goes wrong with real traces. */
export function broken(): MadeStep[] {
  const at = new Map(['edge', 'cart', 'pricing', 'inventory', 'orders'].map((p) => [p, place(p)]));
  const steps: MadeStep[] = [];
  const step = (
    parent: string,
    p: string,
    name: string,
    kind: number,
    from: number,
    to: number | null,
  ) => {
    const own = id(steps.length);
    const end = to === null ? null : to * MS;
    steps.push({ id: own, parent, name, kind, start: from * MS, end, resource: at.get(p) ?? {} });
    return own;
  };
  const root = step('', 'edge', 'GET /cart', 2, 0, 500);
  const cart = step(root, 'cart', 'GET /cart', 2, 10, 480);
  // Its parent wasn't received.
  const lost = step('00000000deadbeef', 'pricing', 'POST /quote', 2, 60, 120);
  step(lost, 'pricing', 'SELECT prices', 3, 70, 110);
  // Two that name each other as parent.
  const one = step(id(steps.length + 1), 'cart', 'ring one', 1, 130, 180);
  step(one, 'cart', 'ring two', 1, 135, 170);
  // One id twice.
  const items = step(cart, 'cart', 'hydrate items', 1, 190, 240);
  step(cart, 'cart', 'hydrate items again', 1, 245, 260);
  const last = steps.pop();
  if (last !== undefined) steps.push({ ...last, id: items });
  step(items, 'cart', 'redis MGET items', 3, 200, 230);
  // A clock that is 25 ms behind: the child begins before its parent.
  const call = step(cart, 'cart', 'call inventory', 3, 270, 330);
  step(call, 'inventory', 'GET /stock', 2, 245, 300);
  // Work that goes on after the answer, and a step that hasn't ended.
  const sent = step(cart, 'cart', 'publish cart.read', 4, 340, 350);
  step(sent, 'orders', 'count reads', 1, 345, 760);
  step(cart, 'cart', 'warm cache', 1, 360, null);
  return steps;
}

const NAMED: Readonly<Record<string, () => Omit<MadeTrace, 'id' | 'startNs'>>> = {
  2: () => ({ steps: wide() }),
  3: () => ({ steps: deep() }),
  4: () => ({ steps: broken() }),
  7: () => ({ steps: wide(), cut: { why: 'spans', total: OVER } }),
};

/** The lines of one of them, or null. */
export function largeLines(traceId: string): string | null {
  const n = /^7ace0{27}([0-9])$/.exec(traceId)?.[1];
  const make = n === undefined ? undefined : NAMED[n];
  return make === undefined ? null : textOf(linesFor({ id: traceId, startNs: START, ...make() }));
}
