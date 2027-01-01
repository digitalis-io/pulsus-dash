/**
 * The requests of the stub, one every four seconds, each made up from the second it began. Four in ten are answered from
 * a cache in some 10 ms, the others take most of a second. On every other day, from minute 20 to 40 of an hour, one in
 * three is slow: three attempts of the fraud check time out. So such a day has another one before it that is as usual. One
 * request in 41 fails at its first step.
 */
import type { TraceAttribute, TraceKeyAttribute, TraceValue } from '../../traces';
import { attributeText } from '../../traces';

const EVERY = 4;
export const MS = 1e6;
/** The most requests the stub looks at, the newest ones; past it an answer says that it is cut. */
const MOST = 25_000;

export const PLACE: TraceKeyAttribute = { scope: 'resource', key: 'service.name' };
export const REGION: TraceKeyAttribute = { scope: 'resource', key: 'cloud.region' };
/** A number: `attempt = "3"` finds nothing. */
export const ATTEMPT: TraceKeyAttribute = { scope: 'span', key: 'attempt' };
/** The region the fixtures are written with comes first: the slow requests are there. */
export const REGIONS = ['eu-west', 'eu-north', 'us-east'] as const;

export const isSame = (a: TraceAttribute, b: TraceAttribute): boolean =>
  attributeText(a) === attributeText(b);

export const text = (value: string): TraceValue => ({ type: 'string', value });
export const whole = (n: number): TraceValue => ({ type: 'int', value: String(n) });
/** The places say that they are made up, as those of the fixtures do. */
export const placeValue = (name: string): TraceValue => text(`made-up-${name}`);

export interface Made {
  readonly sec: number;
  readonly slow: boolean;
  /** Whether the first step failed. */
  readonly failed: boolean;
  readonly ns: number;
  readonly region: string;
}

/** The duration of the two fixtures the requests are drawn after, in ms: `typical` and `quick`. */
export const DREW = { slow: 2840, quick: 818 };

/** A number from 0 to 1 that is always the same for `n`. */
function chance(n: number): number {
  let t = Math.imul(n ^ 0x9e3779b9, 0x85ebca6b);
  t = Math.imul(t ^ (t >>> 13), 0xc2b2ae35);
  return ((t ^ (t >>> 16)) >>> 0) / 2 ** 32;
}

/** Most are near `ms`, a few far from it. */
const about = (ms: number, n: number): number =>
  ms * Math.exp(1.1 * (chance(n) + chance(n + 7e8) + chance(n + 9e8) - 1.5));

export function madeAt(sec: number): Made {
  const n = sec / EVERY;
  const slow =
    n % 3 === 0 && Math.floor(sec / 1200) % 3 === 1 && Math.floor(sec / 86_400) % 2 === 1;
  const cached = chance(n + 5e8) < 0.4;
  const ms = slow ? 2050 + 2600 * chance(n) ** 1.5 : about(cached ? 9 : 560, n);
  const ns = Math.round(ms * MS);
  return { sec, slow, failed: n % 41 === 0, ns, region: REGIONS[n % 3] ?? '' };
}

/** When the request of a second began, in ms: within the second, so that no slice of time begins with it. */
export const msOf = (sec: number): number => sec * 1000 + 500;

/** The requests of a time in ms, the most recent first, and whether there were more. */
export function requests(from: number, to: number, most = MOST) {
  const of: Made[] = [];
  for (let s = Math.floor(to / 1000 / EVERY) * EVERY; msOf(s) >= from; s -= EVERY) {
    if (msOf(s) > to) continue;
    if (of.length >= most) return { of, truncated: true };
    of.push(madeAt(s));
  }
  return { of, truncated: false };
}

/** A step of a request that an attribute tells apart. */
export interface Call {
  readonly value: TraceValue | null;
  readonly ns: number;
  readonly failed: boolean;
}

/** The places, how many calls they are from the entry, and how long their steps take, in ms: as usual, and when slow. */
export const PLACES: readonly (readonly [name: string, tier: number, ms: number, slow: number])[] =
  [
    ['edge', 0, 818, 2840],
    ['checkout', 1, 776, 2798],
    ['cart', 2, 52, 52],
    ['pricing', 2, 88, 88],
    ['inventory', 2, 302, 302],
    ['payments', 2, 240, 2262],
    ['fraud', 3, 33, 599],
    ['orders', 2, 116, 116],
  ];

/** The steps of `r` that `by` tells apart; one without a value for an attribute the stub doesn't know. */
export function callsOf(r: Made, by: TraceAttribute | undefined): readonly Call[] {
  const scale = r.ns / ((r.slow ? DREW.slow : DREW.quick) * MS);
  const all = { value: null, ns: r.ns, failed: r.failed };
  if (by === undefined) return [all];
  if (isSame(by, REGION)) return [{ ...all, value: text(r.region) }];
  if (isSame(by, ATTEMPT)) {
    const ns = Math.round((r.slow ? 604 : 38) * MS * scale);
    return (r.slow ? [1, 2, 3] : [1]).map((n) => ({ value: whole(n), ns, failed: r.slow }));
  }
  if (!isSame(by, PLACE)) return [all];
  return PLACES.flatMap(([name, tier, ms, slow]) => {
    const call = {
      value: placeValue(name),
      ns: Math.round((r.slow ? slow : ms) * MS * scale),
      failed: tier === 0 ? r.failed : name === 'fraud' && r.slow,
    };
    return name === 'fraud' && r.slow ? [call, call, call] : [call];
  });
}

/** Who held the request, and until when in ms: read from the fixtures. */
const HELD: Readonly<
  Record<'slow' | 'quick', readonly (readonly [place: string, until: number])[]>
> = (() => {
  const before = [
    ['edge', 30],
    ['checkout', 44],
    ['cart', 96],
    ['checkout', 100],
    ['inventory', 402],
    ['checkout', 412],
    ['payments', 448],
  ] as const;
  return {
    quick: [
      ...before,
      ['fraud', 481],
      ['payments', 652],
      ['checkout', 658],
      ['orders', 774],
      ['checkout', 806],
      ['edge', 818],
    ],
    slow: [
      ...before,
      ['fraud', 1047],
      ['payments', 1132],
      ['fraud', 1731],
      ['payments', 1896],
      ['fraud', 2495],
      ['payments', 2674],
      ['checkout', 2680],
      ['orders', 2796],
      ['checkout', 2828],
      ['edge', 2840],
    ],
  };
})();

export function stripOf(r: Made): [TraceValue, number, number][] {
  const drew = r.slow ? DREW.slow : DREW.quick;
  let from = 0;
  return HELD[r.slow ? 'slow' : 'quick'].map(([place, until]) => {
    const at = from;
    from = Math.round((until / drew) * r.ns);
    return [placeValue(place), at, from];
  });
}

/** How long each value held `r`, in ns. */
export function heldBy(r: Made): ReadonlyMap<string, number> {
  const out = new Map<string, number>();
  for (const [v, from, to] of stripOf(r)) out.set(v.value, (out.get(v.value) ?? 0) + to - from);
  return out;
}
