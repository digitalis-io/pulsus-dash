/**
 * At most 60 boxes (T23-047, ADR-0101 item 3): what needs a look, what fails often in few calls and what
 * somebody chose stays single, the rest is joined by the attribute that tells second best apart. A joined box that holds something in need of a look says so itself.
 */
import type { Groups, TraceAttribute, TraceValue } from '../../../api/traces';
import { attributeText } from '../../../api/traces';
import {
  byNeed,
  byRate,
  isHinted,
  type JoinedBy,
  type MapBox,
  type MapData,
  type MapLine,
} from './boxes';
import { tiersOf } from './tiers';

export const MOST_BOXES = 60;
/** Room that single boxes leave for joined ones. */
const ROOM = 16;

/** Where most steps of each value are, by the second attribute. */
export interface Second {
  /** Null: that couldn't be read. */
  readonly by: TraceAttribute | null;
  /** By the value's `type value`. One that isn't here wasn't told; null: most of its steps haven't got the attribute. */
  readonly of: ReadonlyMap<string, TraceValue | null>;
  /** For some values it couldn't be read. */
  readonly failed: boolean;
}

export const textOf = (v: TraceValue | null | undefined): string =>
  v == null ? '' : `${v.type} ${v.value}`;

/** From `groups` by the first attribute and the second. */
export function secondOf(rows: Groups['rows']): Map<string, TraceValue | null> {
  const most = new Map<string, { count: number; value: TraceValue | null }>();
  for (const { values, count } of rows) {
    const key = textOf(values[0]);
    if (count > (most.get(key)?.count ?? -1)) most.set(key, { count, value: values[1] ?? null });
  }
  return new Map([...most].map(([k, v]) => [k, v.value]));
}

/** What of `splits` may join them: it has fewer values than there are boxes to join, and not one alone. */
export const secondBy = (
  items: readonly { readonly attribute: TraceAttribute; readonly values: number }[],
  by: TraceAttribute,
  boxes: number,
): TraceAttribute | null =>
  items.find(
    (i) =>
      attributeText(i.attribute) !== attributeText(by) &&
      'key' in i.attribute &&
      i.values > 1 &&
      i.values * 2 <= boxes,
  )?.attribute ?? null;

const joinKey = (j: JoinedBy): string =>
  j.t === 'value'
    ? `+ ${textOf(j.value)}`
    : j.t === 'tier'
      ? `+ tier ${String(j.tier)}`
      : `+ ${j.t} boxes`;

function joinedBy(b: MapBox, second: Second | null): JoinedBy {
  if (b.tier === null) return { t: 'uncalled' };
  if (!b.recorded) return { t: 'outside' };
  const value = second?.of.get(textOf(b.value));
  // Not told is not the same as none.
  return second === null || second.by === null || value === undefined
    ? { t: 'tier', tier: b.tier }
    : { t: 'value', by: second.by, value };
}

/** The share of failed calls of all: by how often they are called, since the numbers of calls may be of a sample here and of all there. */
function shareOf(of: readonly MapBox[]): number {
  const isRated = of.every((b) => b.rate !== null);
  const weight = (b: MapBox): number => (isRated ? (b.rate ?? 0) : b.count);
  const all = of.reduce((n, b) => n + weight(b), 0);
  return all === 0 ? 0 : of.reduce((n, b) => n + b.failed * weight(b), 0) / all;
}

/** One box of several; of one that one. */
function joined(j: JoinedBy, of: readonly MapBox[]): MapBox {
  const [first] = of;
  if (first !== undefined && of.length === 1) return first;
  const sorted = [...of].sort(byNeed);
  const rates = of.flatMap((b) => b.rate ?? []);
  const count = of.reduce((n, b) => n + b.count, 0);
  return {
    key: joinKey(j),
    value: null,
    attribute: null,
    recorded: j.t !== 'outside',
    tier: of.reduce<number | null>(
      (t, b) => (b.tier === null ? t : Math.min(t ?? b.tier, b.tier)),
      null,
    ),
    count,
    rate: rates.length === 0 ? null : rates.reduce((a, b) => a + b, 0),
    failed: shareOf(of),
    // Percentiles don't add up.
    p95: null,
    usual: null,
    sampled: of.some((b) => b.sampled),
    times: null,
    look: sorted[0]?.look ?? null,
    few: sorted[0]?.look === null && of.some(isHinted),
    seen: null,
    untold: null,
    of: sorted,
    joined: j,
    gone: false,
    away: 0,
  };
}

/** Lines between what the boxes became; those within one box say nothing, but for a box that calls itself. */
function linesOf(lines: readonly MapLine[], into: ReadonlyMap<string, string>): MapLine[] {
  const sets = new Map<string, MapLine[]>();
  for (const l of lines) {
    const [from, to] = [into.get(l.from), into.get(l.to)];
    if (from === undefined || to === undefined) continue;
    if (from === to && from.startsWith('+')) continue;
    const own = { ...l, from, to };
    const set = sets.get(`${from}\n${to}`);
    if (set === undefined) sets.set(`${from}\n${to}`, [own]);
    else set.push(own);
  }
  return [...sets.values()].flatMap((of) => {
    const [first] = of;
    if (first === undefined || of.length === 1) return of;
    const sum = (some: readonly MapLine[], f: (l: MapLine) => number): number =>
      some.reduce((n, l) => n + f(l), 0);
    // Of those of which it is known.
    const told = of.filter((l) => l.waited !== null);
    const [count, known] = [sum(of, (l) => l.count), sum(told, (l) => l.count)];
    return [
      {
        ...first,
        count,
        rate: of.every((l) => l.rate === null) ? null : sum(of, (l) => l.rate ?? 0),
        failed: count === 0 ? 0 : sum(of, (l) => l.failed * l.count) / count,
        waited: known === 0 ? null : sum(told, (l) => (l.waited ?? 0) * l.count) / known,
      },
    ];
  });
}

/**
 * `data` in at most `most` boxes. `single`: keys that stay single before all others, the first ones first: what is chosen and
 * those beside it. `was`: what was single before this answer; it stays so after what needs a look.
 */
export function fold(
  data: MapData,
  second: Second | null,
  single: readonly string[],
  was: ReadonlySet<string> = new Set(),
  most = MOST_BOXES,
): MapData {
  const { boxes, lines } = data;
  if (boxes.length <= most) return data;
  const place = new Map(single.map((k, i) => [k, i]));
  const wanted = (b: MapBox): number =>
    place.get(b.key) ??
    (b.look !== null
      ? place.size
      : b.few || b.seen !== null
        ? place.size + 1
        : was.has(b.key)
          ? place.size + 2
          : Infinity);
  const alone = boxes
    .filter((b) => wanted(b) < Infinity)
    .sort((a, b) => wanted(a) - wanted(b) || byNeed(a, b))
    .slice(0, most - ROOM);
  const isAlone = new Set(alone);
  const sets = new Map<string, { by: JoinedBy; of: MapBox[] }>();
  for (const b of boxes) {
    if (isAlone.has(b)) continue;
    const by = joinedBy(b, second);
    const set = sets.get(joinKey(by));
    if (set === undefined) sets.set(joinKey(by), { by, of: [b] });
    else set.of.push(b);
  }
  // The smallest are joined once more, until all fit.
  const sized = [...sets.values()].sort(
    (a, b) => b.of.length - a.of.length || (joinKey(a.by) < joinKey(b.by) ? -1 : 1),
  );
  const room = most - alone.length;
  const kept = sized.length <= room ? sized : sized.slice(0, room - 1);
  const rest = sized.slice(kept.length).flatMap((s) => s.of);
  const made = [
    ...alone,
    ...kept.map((s) => joined(s.by, s.of)),
    ...(rest.length === 0 ? [] : [joined({ t: 'rest' }, rest)]),
  ];
  const into = new Map(
    made.flatMap((b) =>
      b.of.length === 0 ? [[b.key, b.key] as const] : b.of.map((x) => [x.key, b.key] as const),
    ),
  );
  return laidOut({ boxes: made, lines: linesOf(lines, into) }, boxes);
}

/** How far each is from the entry now that they are joined. `before`: the boxes as they were. */
function laidOut({ boxes, lines }: MapData, before: readonly MapBox[]): MapData {
  const at = new Map(boxes.map((b, i) => [b.key, i]));
  const begins = boxes.map((b) =>
    (b.of.length === 0 ? [b] : b.of).reduce((n, x) => n + (x.tier === 0 ? x.count : 0), 0),
  );
  const tiers = tiersOf(
    boxes.length,
    lines.map((l) => ({ from: at.get(l.from) ?? 0, to: at.get(l.to) ?? 0, calls: l.count })),
    begins,
  );
  const known = new Set(before.flatMap((b) => (b.tier === null ? [] : [b.key])));
  return {
    boxes: boxes.map((b, i) =>
      (b.of.length === 0 ? [b] : b.of).some((x) => known.has(x.key))
        ? { ...b, tier: tiers[i] ?? 0 }
        : b,
    ),
    lines,
  };
}

/** The part of `data` that is about these boxes. */
export const part = ({ boxes, lines }: MapData, keys: ReadonlySet<string>): MapData => ({
  boxes: boxes.filter((b) => keys.has(b.key)),
  lines: lines.filter((l) => keys.has(l.from) && keys.has(l.to)),
});

/** Members of a joined box, the ones in need of a look first, then the busiest. */
export const members = (b: MapBox): readonly MapBox[] =>
  [...b.of].sort((x, y) => byNeed(x, y) || byRate(x, y));
