/**
 * In which order the labels of a series are named, and how much of a long value shows (T27-016): one way for the
 * tooltip's card, the values as text and the table under a chart.
 */
import type { Labels } from '../data/frames';

export const METRIC = '__name__';
/** These first, as people know a container by them. */
const FIRST = ['pod', 'container', 'namespace', 'instance'];
/** These say little and are long: a container's path, hash and runtime name. */
const LAST = new Set(['id', 'image', 'name', 'uid']);

const VALUE_MAX = 72;
const LONG_MAX = 40;

/** A long value without its middle: the ends are what tells paths and ids apart. */
export function cutMiddle(value: string, max = VALUE_MAX): string {
  const all = Array.from(value);
  if (all.length <= max) return value;
  const start = Math.ceil((max - 1) * 0.6);
  return `${all.slice(0, start).join('')}…${all.slice(start + 1 - max).join('')}`;
}

const isLong = (name: string, value: string): boolean =>
  LAST.has(name) && (value.length > LONG_MAX || value.startsWith('/'));

/** How many letters beside what differs are kept with it, and how few there may be at the ends. */
const BESIDE = 4;
const ENDS_LEAST = 2;

/**
 * `values`, which one cut would make the same, with what differs in them: all of it, or where that is too long for `max` the
 * first place that does, for those that are the same there the next one.
 */
function keepApart(values: readonly string[], max: number): string[] {
  const all = values.map((v) => Array.from(v));
  const [one = []] = all;
  const least = Math.min(...all.map((v) => v.length));
  let from = 0;
  while (from < least && all.every((v) => v[from] === one[from])) from++;
  let after = 0;
  while (after < least - from && all.every((v) => v.at(-1 - after) === one.at(-1 - after))) after++;
  const most = Math.max(...all.map((v) => v.length)) - from - after;
  // Both ends and two marks beside it.
  const room = max - most - 2;
  if (room < ENDS_LEAST) {
    const head = Math.floor((max - 2) / 4);
    const wide = max - 2 - 2 * head;
    const at = Math.max(0, from - Math.min(BESIDE, Math.floor(wide / 4)));
    const places = all.map((v) => v.slice(at, at + wide).join(''));
    const cut = (v: readonly string[], place: string): string =>
      `${v.slice(0, Math.min(head, at)).join('')}…${place}…${v.slice(-head).join('')}`;
    // Fewer than all: at `from` they aren't all the same.
    return all.map((v, i) => {
      const alike = values.filter((_, k) => places[k] === places[i]);
      const own =
        alike.length < 2 ? undefined : keepApart(alike, max)[alike.indexOf(values[i] ?? '')];
      return own ?? cut(v, places[i] ?? '');
    });
  }
  const beside = Math.min(BESIDE, Math.floor((room - ENDS_LEAST) / 2));
  const left = Math.max(0, from - beside);
  const right = Math.max(0, after - beside);
  const ends = room - 2 * beside;
  const head = Math.ceil(ends * 0.6);
  const tail = ends - head;
  return all.map((v) => {
    const start = left <= head + 1 ? v.slice(0, left) : [...v.slice(0, head), '…'];
    const end =
      right <= tail + 1 ? v.slice(v.length - right) : ['…', ...(tail === 0 ? [] : v.slice(-tail))];
    return [...start, ...v.slice(left, v.length - right), ...end].join('');
  });
}

/** What shows of each of `values`: without its middle where it is long, and never the same for two that aren't. */
function cutApart(values: readonly string[], maxOf: (v: string) => number): Map<string, string> {
  const out = new Map(values.map((v) => [v, cutMiddle(v, maxOf(v))]));
  const same = new Map<string, string[]>();
  for (const [v, cut] of out) same.set(cut, [...(same.get(cut) ?? []), v]);
  for (const group of same.values()) {
    if (group.length < 2) continue;
    const kept = keepApart(group, Math.min(...group.map(maxOf)));
    group.forEach((v, i) => out.set(v, kept[i] ?? v));
  }
  // Whatever still reads the same is whole.
  return new Set(out.values()).size === out.size ? out : new Map(values.map((v) => [v, v]));
}

/** What shows of a label's value among those of `all`; `most`: in so many letters, whatever the label. */
export type Shown = (name: string, value: string) => string;

/** Each label is looked at once, when it is first asked for. */
export function shownValues(all: readonly Labels[], most?: number): Shown {
  const known = new Map<string, ReadonlyMap<string, string>>();
  return (name, value) => {
    let of = known.get(name);
    if (of === undefined) {
      of = cutApart(
        [...new Set(all.flatMap((l) => l[name] ?? []))],
        (v) => most ?? (isLong(name, v) ? LONG_MAX : VALUE_MAX),
      );
      known.set(name, of);
    }
    return of.get(value) ?? value;
  };
}

export interface ShownLabel {
  readonly name: string;
  /** Without its middle where it is long. */
  readonly value: string;
  /** It says little and is long: after all others. */
  readonly isLong: boolean;
}

const placeOf = (name: string): number => {
  const i = name === METRIC ? -1 : FIRST.indexOf(name);
  return i < 0 && name !== METRIC ? FIRST.length : i;
};

/** Those of `names` that `labels` has: the metric, what a container is known by, the others by name, the long ones last. */
export function inOrder(labels: Labels, names: readonly string[], shown: Shown): ShownLabel[] {
  return names
    .flatMap((name): ShownLabel[] => {
      const value = labels[name] ?? '';
      if (value === '') return [];
      return [{ name, value: shown(name, value), isLong: isLong(name, value) }];
    })
    .sort(
      (a, b) =>
        Number(a.isLong) - Number(b.isLong) ||
        placeOf(a.name) - placeOf(b.name) ||
        (a.name < b.name ? -1 : a.name > b.name ? 1 : 0),
    );
}
