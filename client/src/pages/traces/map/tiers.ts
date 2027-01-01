/**
 * How far each place is from where requests begin: the most calls on a way to it. The server tells it for what it answers
 * (`tracefacts.Tiers`); after boxes were joined it is worked out anew, by the same rule, over the same cases
 * (`wire/fixtures/trace-tiers`).
 */
export interface Link {
  readonly from: number;
  readonly to: number;
  readonly calls: number;
}

/** A number for each set of places that reach each other. */
function ringsOf(n: number, out: readonly (readonly number[])[]): number[] {
  const into: number[][] = Array.from({ length: n }, () => []);
  out.forEach((to, i) => {
    for (const k of to) into[k]?.push(i);
  });
  /** What `from` reaches over `ways`, each place after all that it reaches. */
  const walk = (from: number, ways: readonly (readonly number[])[], seen: boolean[]): number[] => {
    const done: number[] = [];
    if (seen[from] === true) return done;
    const open = [{ at: from, next: 0 }];
    seen[from] = true;
    for (let top = open.at(-1); top !== undefined; top = open.at(-1)) {
      const k = ways[top.at]?.[top.next++];
      if (k === undefined) {
        done.push(top.at);
        open.pop();
      } else if (seen[k] !== true) {
        seen[k] = true;
        open.push({ at: k, next: 0 });
      }
    }
    return done;
  };
  const seen: boolean[] = [];
  const order = out.flatMap((_, i) => walk(i, out, seen)).reverse();
  const set = new Array<number>(n).fill(0);
  const taken: boolean[] = [];
  order.forEach((i, k) => {
    for (const x of walk(i, into, taken)) set[x] = k;
  });
  return set;
}

/**
 * For each of `n` places the most calls on a way to it from one that nobody calls. As long as there is a ring, its rarest call
 * is left out; of equal ones that to where more requests begin. One that calls itself is no ring.
 */
export function tiersOf(n: number, links: readonly Link[], begins: readonly number[]): number[] {
  let left = links.filter((l) => l.from !== l.to);
  const rarer = (a: Link, b: Link): boolean =>
    (a.calls - b.calls ||
      (begins[b.to] ?? 0) - (begins[a.to] ?? 0) ||
      a.to - b.to ||
      a.from - b.from) < 0;
  for (;;) {
    const out: number[][] = Array.from({ length: n }, () => []);
    for (const l of left) out[l.from]?.push(l.to);
    const ring = ringsOf(n, out);
    const rarest = new Map<number, Link>();
    for (const l of left) {
      const r = ring[l.from] ?? 0;
      if (r !== ring[l.to]) continue;
      const now = rarest.get(r);
      if (now === undefined || rarer(l, now)) rarest.set(r, l);
    }
    if (rarest.size === 0) return longest(n, out);
    const dropped = new Set(rarest.values());
    left = left.filter((l) => !dropped.has(l));
  }
}

/** The longest ways where there is no ring. */
function longest(n: number, out: readonly (readonly number[])[]): number[] {
  const callers = new Array<number>(n).fill(0);
  for (const to of out) for (const k of to) callers[k] = (callers[k] ?? 0) + 1;
  const tiers = new Array<number>(n).fill(0);
  const ready = callers.flatMap((c, i) => (c === 0 ? [i] : []));
  for (const i of ready) {
    for (const k of out[i] ?? []) {
      tiers[k] = Math.max(tiers[k] ?? 0, (tiers[i] ?? 0) + 1);
      const more = (callers[k] ?? 0) - 1;
      callers[k] = more;
      if (more === 0) ready.push(k);
    }
  }
  return tiers;
}
