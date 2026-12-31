/** Which steps are where: those of a lane in sight, who held at a moment, what is under the pointer. */
import { BLOCK, type TraceFacts } from '../read/protocol';
import { nsOf, pathBox, trackBox, type Rows, type Scene, type Sight } from './scene';

/** The first place of `of` from `lo` to `hi` for which `is` holds; `hi` for none. All after it hold, too. */
export function firstWhere(lo: number, hi: number, is: (at: number) => boolean): number {
  let [a, b] = [lo, hi];
  while (a < b) {
    const mid = (a + b) >> 1;
    if (is(mid)) b = mid;
    else a = mid + 1;
  }
  return a;
}

/** Calls `f` with each step of `lane` in sight, by start, until it says no. Steps out of sight are passed by blocks. */
export function eachInSight(s: Scene, lane: number, v: Sight, f: (i: number) => boolean): void {
  const { start, end } = s.cols;
  const { order, latest, lanesAt } = s.facts;
  const last = lanesAt[lane + 1] ?? 0;
  for (let p = lanesAt[lane] ?? 0; p < last; p++) {
    if (p % BLOCK === 0 && p + BLOCK <= last && (latest[p / BLOCK] ?? 0) < v.from) {
      p += BLOCK - 1;
      continue;
    }
    const i = order[p] ?? 0;
    if ((start[i] ?? 0) > v.to) return;
    if ((end[i] ?? 0) >= v.from && !f(i)) return;
  }
}

/** The stretch of the path at `ns`, -1: nobody holds then. A stretch ends where the next begins; the last one has its end. */
export function stretchAt({ path }: TraceFacts, ns: number): number {
  const n = path?.span.length ?? 0;
  if (path === null || n === 0) return -1;
  const k = firstWhere(0, n, (at) => (path.to[at] ?? 0) > ns);
  if (k === n) return path.to[n - 1] === ns ? n - 1 : -1;
  return (path.from[k] ?? 0) <= ns ? k : -1;
}

/** Who holds at `ns`, -1: nobody, as between several beginnings. */
export function holderAt({ cols, facts }: Pick<Scene, 'cols' | 'facts'>, ns: number): number {
  const i = facts.path?.span[stretchAt(facts, ns)] ?? -1;
  return cols.madeUp && i === 0 ? -1 : i;
}

/** The step under a point of the canvas, -1: none. In a silhouette the shortest of those at work. */
export function stepAt(s: Scene, r: Rows, v: Sight, w: number, x: number, y: number): number {
  const lane = r.y.findIndex((top, l) => y >= top && y < top + (r.h[l] ?? 0));
  if (lane < 0) return -1;
  const { cols, facts } = s;
  const ns = nsOf(x, v, w);
  const k = stretchAt(facts, ns);
  const holder = k < 0 ? -1 : (facts.path?.span[k] ?? -1);
  if (holder >= 0 && facts.laneOf[holder] === lane) {
    const box = pathBox(s, r, lane);
    // The tracks below the path have steps of their own.
    if (y <= box.y + box.h) return holder;
  }
  // A step under a pixel can be pointed at, too.
  const near = (v.to - v.from) / Math.max(1, w);
  let best = -1;
  let bestLevel = -1;
  const sized = (i: number): number => (cols.end[i] ?? 0) - (cols.start[i] ?? 0);
  eachInSight(s, lane, { from: ns - near, to: ns + near }, (i) => {
    const track = trackBox(s, r, lane, facts.levelOf[i] ?? 0);
    const over = y >= track.y - 1 && y <= track.y + track.h + 1 ? 1 : 0;
    if (over > bestLevel || (over === bestLevel && (best < 0 || sized(i) < sized(best)))) {
      best = i;
      bestLevel = over;
    }
    return true;
  });
  return best < 0 && holder >= 0 && facts.laneOf[holder] === lane ? holder : best;
}

/** What works at a moment beside `holder`: steps without a child at work then, and how many of them in each lane. */
export function atWork(s: Scene, ns: number, holder: number): { n: number; lanes: Uint32Array } {
  const { cols, facts } = s;
  const lanes = new Uint32Array(facts.lanes.length);
  const waits = new Uint8Array(cols.n);
  let n = 0;
  // A child stands after its parent, so it is met first.
  for (let i = cols.n - 1; i >= (cols.madeUp ? 1 : 0); i--) {
    if ((cols.start[i] ?? 0) > ns || (cols.end[i] ?? 0) <= ns) continue;
    const p = cols.parent[i] ?? -1;
    if (p >= 0) waits[p] = 1;
    if (waits[i] === 1 || i === holder) continue;
    n++;
    const l = facts.laneOf[i] ?? 0;
    lanes[l] = (lanes[l] ?? 0) + 1;
  }
  return { n, lanes };
}

/** The first step down to `i`. */
export function chainOf(s: Scene, i: number): number[] {
  const out: number[] = [];
  for (let k = i; k >= 0; k = s.cols.parent[k] ?? -1) out.push(k);
  if (s.cols.madeUp) out.pop();
  return out.reverse();
}

/**
 * How long each step of a chain has waited in all until `ns`, the first one first: the time since it began, or since the one
 * that called it did if that is later by the clocks, less what it held itself.
 */
export function waitsOf({ cols, facts }: Scene, chain: readonly number[], ns: number): number[] {
  const held = new Map(chain.map((i) => [i, 0]));
  const { path } = facts;
  for (let k = 0; path !== null && k < path.span.length && (path.from[k] ?? 0) < ns; k++) {
    const i = path.span[k] ?? 0;
    const was = held.get(i);
    if (was !== undefined) held.set(i, was + Math.min(ns, path.to[k] ?? 0) - (path.from[k] ?? 0));
  }
  let since = 0;
  return chain.map((i) => {
    since = Math.max(since, cols.start[i] ?? 0);
    return Math.max(0, ns - since - (held.get(i) ?? 0));
  });
}
