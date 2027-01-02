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
export function inOrder(labels: Labels, names: readonly string[], _shown?: unknown): ShownLabel[] {
  return names
    .flatMap((name): ShownLabel[] => {
      const value = labels[name] ?? '';
      if (value === '') return [];
      const isLong = LAST.has(name) && (value.length > LONG_MAX || value.startsWith('/'));
      return [{ name, value: cutMiddle(value, isLong ? LONG_MAX : VALUE_MAX), isLong }];
    })
    .sort(
      (a, b) =>
        Number(a.isLong) - Number(b.isLong) ||
        placeOf(a.name) - placeOf(b.name) ||
        (a.name < b.name ? -1 : a.name > b.name ? 1 : 0),
    );
}

export const shownValues =
  (_all: readonly Labels[], _most?: number) =>
  (_name: string, value: string): string =>
    cutMiddle(value);
