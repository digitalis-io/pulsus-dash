/**
 * The number in the head of a list that is narrowed by what is chosen: "17 of 556", as on every query page. How many there are
 * is known from when nothing was chosen; where that wasn't seen, or the list has one that wasn't among them, it is "17" alone.
 */
import { useState } from 'react';
import { tw } from '../../../i18n/messages.queryFrame';

export function useOfAll(p: {
  /** What the list is of: another range, source or attribute has other ones. */
  readonly of: string;
  /** Each by its name; null: they aren't there, or not all of them. */
  readonly keys: readonly string[] | null;
  /** Nothing is chosen that narrows them. */
  readonly isAll: boolean;
}): string | null {
  const { of, keys, isAll } = p;
  const [all, setAll] = useState<{
    readonly of: string;
    readonly keys: readonly string[];
    readonly names: ReadonlySet<string>;
  } | null>(null);
  if (isAll && keys !== null && (all?.of !== of || all.keys !== keys))
    setAll({ of, keys, names: new Set(keys) });
  if (keys === null) return null;
  const n = keys.length;
  const isPart = all?.of === of && n < all.names.size && keys.every((k) => all.names.has(k));
  return isPart ? tw('of', { n, all: all.names.size }) : String(n);
}
