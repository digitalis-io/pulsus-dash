/**
 * The stub's traces that are too large or too broken for a file: `wide`, `deep`, `broken` and `over`, as `tracegen` of the
 * server's tests makes them, and three of its own of one process only: `single`, `job` and `parallel`. Loaded when one is opened.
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

/** A page of a small shop, all of it in one process: who called whom is all there is to tell its steps apart by. */
export function single(): MadeStep[] {
  const resource = { 'service.name': 'made-up-shop', 'k8s.pod.name': 'made-up-shop-0' };
  const steps: MadeStep[] = [];
  const step = (
    parent: string,
    name: string,
    kind: number,
    from: number,
    to: number | null,
    more: Partial<MadeStep> = {},
  ): string => {
    const own = id(steps.length);
    const end = to === null ? null : to * MS;
    steps.push({ id: own, parent, name, kind, start: from * MS, end, resource, ...more });
    return own;
  };
  const http = (route: string) => ({
    attrs: {
      'http.request.method': 'GET',
      'http.request.method_original': 'get',
      'http.request.body.size': 0,
      'http.response.status_code': 200,
      'http.route': route,
    },
  });
  const root = step('', 'GET /basket', 2, 0, 640, http('/basket'));
  const session = step(root, 'read session', 1, 4, 26);
  step(session, 'redis GET session', 3, 6, 14);
  step(session, 'check signature', 1, 15, 25);
  const load = step(root, 'load basket', 1, 28, 352);
  step(load, 'SELECT basket', 3, 30, 46);
  const lines = step(load, 'load lines', 1, 48, 318);
  step(lines, 'SELECT basket_lines', 3, 50, 66);
  for (let k = 0; k < 18; k++)
    step(lines, 'SELECT stock', 3, 68 + k * 13.5, 79 + k * 13.5, { attrs: { line: k + 1 } });
  step(load, 'SELECT customer', 3, 30, 52);
  const media = step(load, 'sign pictures', 1, 320, 350);
  for (let k = 0; k < 4; k++) step(media, 'sign picture', 1, 322 + k * 2, 334 + k * 4);
  const price = step(root, 'price basket', 1, 356, 498);
  const rates = step(price, 'read rates', 1, 358, 470);
  const gone = { status: 2, message: 'no answer within 40 ms' };
  step(rates, 'GET /rates', 3, 360, 400, { ...gone, ...http('/rates') });
  step(rates, 'GET /rates', 3, 404, 444, { ...gone, ...http('/rates') });
  step(rates, 'GET /rates', 3, 448, 468, http('/rates'));
  step(price, 'round prices', 1, 472, 476);
  step(price, 'apply vouchers', 1, 478, 496);
  const page = step(root, 'render page', 1, 502, 632);
  const head = step(page, 'render head', 1, 504, 522);
  step(head, 'read translations', 1, 506, 518);
  const body = step(page, 'render lines', 1, 524, 606);
  for (let k = 0; k < 12; k++) step(body, 'render line', 1, 526 + k * 6.5, 531 + k * 6.5);
  step(page, 'render foot', 1, 608, 618);
  step(page, 'compress', 1, 620, 630);
  step(root, 'publish basket.read', 4, 633, 637);
  step(root, 'refresh advice', 1, 634, 700);
  return steps;
}

/** A job of one process with so many orders, each a few queries; each 50th waits for a lock. */
export function job(orders = 420): MadeStep[] {
  const resource = place('import');
  const steps: MadeStep[] = [];
  let at = 0;
  const step = (
    parent: string,
    name: string,
    kind: number,
    from: number,
    took: number,
    more: Partial<MadeStep> = {},
  ): number => {
    steps.push({
      id: id(steps.length),
      parent,
      name,
      kind,
      start: from * MS,
      end: (from + took) * MS,
      resource,
      ...more,
    });
    return steps.length - 1;
  };
  const end = (i: number): void => {
    const s = steps[i];
    if (s !== undefined) steps[i] = { ...s, end: at * MS };
  };
  const root = step('', 'import orders', 1, 0, 0);
  step(id(root), 'read file', 1, 1, 180);
  at = 184;
  const all = step(id(root), 'write orders', 1, at, 0);
  for (let k = 0; k < orders; k++) {
    at += 1;
    const order = step(id(all), 'write order', 1, at, 0);
    step(id(order), 'SELECT customer', 3, at + 0.5, 2);
    at += 3;
    for (let n = 0; n < 9; n++) {
      step(id(order), 'SELECT price', 3, at, 1);
      step(id(order), 'SELECT tax', 3, at + 1.2, 0.8);
      at += 2.2;
    }
    if (k % 50 === 20) {
      const lost = k % 100 === 70 ? { status: 2, message: 'gave up waiting' } : {};
      step(id(order), 'wait for lock', 3, at, 900, lost);
      at += 901;
    }
    step(id(order), 'INSERT order', 3, at, 4);
    at += 5;
    end(order);
  }
  end(all);
  const sums = step(id(root), 'check sums', 1, at, 0);
  for (let k = 0; k < 2 * orders; k++) {
    step(id(sums), 'SELECT sum', 3, at, 0.6);
    step(id(sums), 'SELECT entry', 3, at + 0.7, 0.5);
    at += 1.4;
  }
  end(sums);
  step(id(root), 'send report', 3, at + 1, 40);
  at += 44;
  end(root);
  return steps;
}

/** So many workers side by side in one process, each with a long row of queries; every 40th fails. */
export function parallel(workers = 6, queries = 1_000, fails = 40): MadeStep[] {
  const resource = place('reindex');
  const steps: MadeStep[] = [
    { id: id(0), parent: '', name: 'reindex', kind: 1, start: 0, end: queries * MS + MS, resource },
  ];
  const step = (parent: string, name: string, kind: number, from: number, took: number): number =>
    steps.push({
      id: id(steps.length),
      parent,
      name,
      kind,
      start: Math.round(from * MS),
      end: Math.round((from + took) * MS),
      resource,
      ...(kind === 3 && steps.length % fails === 0 ? { status: 2, message: 'no such row' } : {}),
    }) - 1;
  for (let w = 0; w < workers; w++) {
    const worker = step(id(0), `worker ${String(w + 1)}`, 1, w * 0.05, queries);
    for (let k = 0; k < queries; k++) step(id(worker), 'SELECT row', 3, k + w * 0.05 + 0.1, 0.8);
  }
  return steps;
}

const NAMED: Readonly<Record<string, () => Omit<MadeTrace, 'id' | 'startNs'>>> = {
  2: () => ({ steps: wide() }),
  3: () => ({ steps: deep() }),
  4: () => ({ steps: broken() }),
  7: () => ({ steps: wide(), cut: { why: 'spans', total: OVER } }),
  9: () => ({ steps: single() }),
  10: () => ({ steps: job() }),
  11: () => ({ steps: parallel() }),
};

/** The lines of one of them, or null. */
export function largeLines(traceId: string): string | null {
  const n = /^7ace0{26}([0-9]{2})$/.exec(traceId)?.[1];
  const make = n === undefined ? undefined : NAMED[Number(n)];
  return make === undefined ? null : textOf(linesFor({ id: traceId, startNs: START, ...make() }));
}
