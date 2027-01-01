/**
 * The boxes and lines of the map of calls (SRF-087, T23-047), from what the server answers: which need a look, and what is
 * around one of them. Nothing here has words, and no value has a meaning (SRF-085).
 */
import type { Calls, TraceAttribute, TraceValue } from '../../../api/traces';
import { attributeText } from '../../../api/traces';

type Node = Calls['nodes'][number];

/** What boxes are joined by. */
export type JoinedBy =
  /** They have this value of the attribute that tells second best apart. */
  | { readonly t: 'value'; readonly by: TraceAttribute; readonly value: TraceValue | null }
  /** They record nothing; nobody is known to call them; or the many small rest. */
  | { readonly t: 'outside' | 'uncalled' | 'rest' }
  /** As far from the entry as each other. */
  | { readonly t: 'tier'; readonly tier: number };

export interface MapBox {
  /** The same for the same thing in each answer. */
  readonly key: string;
  /** Null: its steps don't have the attribute, or nobody says what was called; or boxes are joined in it. */
  readonly value: TraceValue | null;
  /** What names it, where it records nothing. */
  readonly attribute: TraceAttribute | null;
  /** It sent steps of its own. */
  readonly recorded: boolean;
  /** Calls from the entry; null: nobody is known to call it. */
  readonly tier: number | null;
  readonly count: number;
  /** A second; null: it can't be told. */
  readonly rate: number | null;
  /** 0 to 1. */
  readonly failed: number;
  readonly p95: number | null;
  readonly usual: {
    readonly count: number;
    readonly failed: number;
    readonly p95: number | null;
  } | null;
  /** Its numbers are of the sample. */
  readonly sampled: boolean;
  /** How many times the usual its 95th percentile is; null: there is nothing to compare with. */
  readonly times: number | null;
  /** Why it needs a look. `untold`: it would if the calls that may have been to it were. */
  readonly look: 'failed' | 'slow' | 'untold' | null;
  /** It fails as much, but there were too few calls to say that it needs one. */
  readonly few: boolean;
  /**
   * Share of its calls that those who made them saw fail, where it says nothing of that itself: an answer that came too late,
   * or none. There is no usual to compare it with.
   */
  readonly seen: number | null;
  /**
   * Calls of the sample that nobody recorded taking and that may have been to it, and the share of them that failed. They
   * aren't in its numbers, and one may stand at several boxes: never add them up. `most`: how many of its calls would
   * have failed if all of these were its own.
   */
  readonly untold: {
    readonly count: number;
    readonly failed: number;
    readonly most: number;
  } | null;
  /** The boxes in it, none when it is one itself. */
  readonly of: readonly MapBox[];
  readonly joined: JoinedBy | null;
  /** It was there before this answer and isn't in it. */
  readonly gone: boolean;
}

export interface MapLine {
  readonly from: string;
  readonly to: string;
  /** Of the sample. */
  readonly count: number;
  readonly rate: number | null;
  readonly failed: number;
  /** Share that the caller waited for; null: it can't be told. */
  readonly waited: number | null;
}

export interface MapData {
  readonly boxes: readonly MapBox[];
  readonly lines: readonly MapLine[];
}

/** Fewer calls say little (T23-047). */
const LEAST = 100;
/** And a usual time of fewer is none: a day before may be a sample of 200 requests. */
const USUAL_LEAST = 20;
const FAILED = 0.05;
const TWICE = 2;
const SLOWER = 1.5;

export const keyOf = (n: {
  readonly value: TraceValue | null;
  readonly recorded: boolean;
  readonly attribute?: TraceAttribute | null;
}): string => {
  const value = n.value === null ? '' : `${n.value.type} ${n.value.value}`;
  if (n.recorded) return `= ${value}`;
  return `! ${n.attribute == null ? '' : attributeText(n.attribute)} ${value}`;
};

function boxOf(n: Node): MapBox {
  const usual =
    n.usual === undefined
      ? null
      : { count: n.usual.count, failed: n.usual.failed, p95: n.usual.p95_ns };
  const isEnough = n.count >= LEAST;
  const fails = n.failed > FAILED && n.failed >= TWICE * (usual?.failed ?? 0);
  const was = (usual?.count ?? 0) >= USUAL_LEAST ? (usual?.p95 ?? 0) : 0;
  const times = isEnough && n.p95_ns !== null && was > 0 ? n.p95_ns / was : null;
  const isSlow = times !== null && times > SLOWER;
  return {
    key: keyOf(n),
    value: n.value,
    attribute: n.attribute ?? null,
    recorded: n.recorded,
    tier: n.tier,
    count: n.count,
    rate: n.rate,
    failed: n.failed,
    p95: n.p95_ns,
    usual,
    sampled: n.sampled === true,
    times,
    look: isEnough && fails ? 'failed' : isSlow ? 'slow' : null,
    few: !isEnough && fails,
    seen: null,
    untold: null,
    of: [],
    joined: null,
    gone: false,
  };
}

export function mapOf(a: Calls): MapData {
  const boxes = a.nodes.map(boxOf);
  const key = new Map(a.nodes.map((n, i) => [n.id, boxes[i]?.key ?? '']));
  const lines = a.calls.flatMap((c): MapLine[] => {
    const [from, to] = [key.get(c.from), key.get(c.to)];
    if (from === undefined || to === undefined) return [];
    return [
      {
        from,
        to,
        count: c.count ?? 0,
        rate: c.rate,
        failed: c.failed,
        waited: c.waited ?? null,
      },
    ];
  });
  const into = new Map<string, { count: number; failed: number }>();
  for (const l of lines) {
    const was = into.get(l.to) ?? { count: 0, failed: 0 };
    into.set(l.to, { count: was.count + l.count, failed: was.failed + l.count * l.failed });
  }
  const untold = new Map(
    a.nodes.flatMap((n, i) => (n.untold === undefined ? [] : [[boxes[i], n.untold] as const])),
  );
  return {
    boxes: boxes.map((b) => {
      const own = into.get(b.key) ?? { count: 0, failed: 0 };
      return withUntold(withSeen(b, own), own, untold.get(b));
    }),
    lines,
  };
}

interface Taken {
  readonly count: number;
  readonly failed: number;
}

/** `own`: its calls in the sample, as those who made them have them. */
function withSeen(b: MapBox, own: Taken): MapBox {
  const share = own.count === 0 ? 0 : own.failed / own.count;
  const isTold = b.look !== null || b.few || share < TWICE * b.failed;
  return isTold || own.count < LEAST || share <= FAILED ? b : { ...b, seen: share };
}

function withUntold(b: MapBox, own: Taken, u: Taken | undefined): MapBox {
  if (u === undefined || u.count === 0) return b;
  const count = own.count + u.count;
  const most = (own.failed + u.count * u.failed) / count;
  const isHigh =
    count >= LEAST && u.failed > 0 && most > FAILED && most >= TWICE * (b.usual?.failed ?? 0);
  return {
    ...b,
    untold: { ...u, most },
    look: b.look ?? (isHigh ? 'untold' : null),
  };
}

/** So many of its calls fail that the line says so. */
export const isBad = (l: MapLine): boolean => l.failed > FAILED;
/** And there were enough of them to speak of it. */
export const isSurelyBad = (l: MapLine): boolean => isBad(l) && l.count >= LEAST;

/** What needs a look most comes first: failures by how many there are, then by how much slower. */
export const byNeed = (a: MapBox, b: MapBox): number =>
  rank(b) - rank(a) ||
  (rank(a) === 0
    ? 0
    : a.look === 'slow'
      ? (b.times ?? 0) - (a.times ?? 0)
      : failures(b) - failures(a)) ||
  byRate(a, b);
const rank = (b: MapBox): number =>
  b.look === null ? (b.seen !== null ? 1.5 : b.few ? 1 : isMaybe(b) ? 0.5 : 0) : RANK[b.look];
const RANK = { failed: 4, untold: 3, slow: 2 };
/** Failed calls a second. */
export const failures = (b: MapBox): number =>
  Math.max(b.seen ?? b.failed, b.untold?.most ?? 0) * (b.rate ?? 0);
/** It may fail, by calls of which it isn't known who was called; nothing more is known against it. */
export const isMaybe = (b: MapBox): boolean =>
  b.look === 'untold' ||
  (b.look === null && !b.few && b.seen === null && (b.untold?.failed ?? 0) > 0);
/** It fails, or may, by what it or its callers say, and isn't among those that need a look. */
export const isHinted = (b: MapBox): boolean =>
  b.look === null && (b.few || b.seen !== null || isMaybe(b));
export const byRate = (a: MapBox, b: MapBox): number =>
  (b.rate ?? 0) - (a.rate ?? 0) || (a.key < b.key ? -1 : a.key > b.key ? 1 : 0);

/** All that `key` calls, over any number of calls, all that call it so, and itself. */
export function around(lines: readonly MapLine[], key: string): ReadonlySet<string> {
  const walk = (a: 'from' | 'to', b: 'from' | 'to'): Set<string> => {
    const next = new Map<string, string[]>();
    for (const l of lines) {
      const of = next.get(l[a]);
      if (of === undefined) next.set(l[a], [l[b]]);
      else of.push(l[b]);
    }
    const seen = new Set([key]);
    for (const at of seen) for (const k of next.get(at) ?? []) seen.add(k);
    return seen;
  };
  return new Set([...walk('from', 'to'), ...walk('to', 'from')]);
}

/** Who calls it or is called by it, without anybody between, and itself. */
export function beside(lines: readonly MapLine[], key: string): ReadonlySet<string> {
  const out = new Set([key]);
  for (const l of lines) {
    if (l.from === key) out.add(l.to);
    if (l.to === key) out.add(l.from);
  }
  return out;
}
