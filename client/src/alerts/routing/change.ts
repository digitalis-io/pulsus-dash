/**
 * One change to the notification policy (#764 §3.4): made on the version shown, and applied again to
 * the version stored when someone else saved meanwhile. `base` is what the change was made on; where
 * it is no longer so, nothing is applied and the user is asked.
 *
 * A route's id comes from its matchers and its parents', and siblings with equal matchers get theirs
 * by order, so `base` also holds such twins of the route and of its parents.
 */
import type { PolicyRoute, PolicyTree } from '../../api/types';
import type { RouteForm } from './form';

/** `null` is the root: everything else. */
export type RouteId = string | null;
export type Change = { readonly base: unknown } & (
  | { readonly kind: 'add'; readonly parent: RouteId; readonly form: RouteForm }
  | { readonly kind: 'edit'; readonly route: RouteId; readonly form: RouteForm }
  | { readonly kind: 'move'; readonly route: string; readonly to: number }
  | { readonly kind: 'delete'; readonly route: string }
);
type NewChange<C = Change> = C extends unknown ? Omit<C, 'base'> : never;

export type Applied =
  | { readonly ok: true; readonly tree: PolicyTree; readonly at: readonly number[] }
  | { readonly ok: false; readonly why: 'gone' | 'changed'; readonly theirs: PolicyRoute | null };

/** The route at a place, or the root as one. */
export function nodeAt(tree: PolicyTree, at: readonly number[]): PolicyRoute | undefined {
  let n: PolicyRoute | undefined = tree;
  for (const i of at) n = n?.routes?.[i];
  return n;
}

/** The place of a route by its id. */
export function placeOf(tree: PolicyTree, id: RouteId): readonly number[] | null {
  if (id === null) return [];
  const find = (n: PolicyRoute, at: readonly number[]): readonly number[] | null => {
    for (const [i, r] of (n.routes ?? []).entries()) {
      const hit = r.id === id ? [...at, i] : find(r, [...at, i]);
      if (hit !== null) return hit;
    }
    return null;
  };
  return find(tree, []);
}

export function sameTree(a: unknown, b: unknown): boolean {
  return a === b;
}

/** The change as made on `tree`. */
export function changeOn<C extends NewChange>(_: PolicyTree, c: C): C & { base: unknown } {
  return { ...c, base: null };
}

export function applyChange(_t: PolicyTree, _c: Change): Applied {
  return { ok: false, why: 'gone', theirs: null };
}

export function landed(before: PolicyTree, now: PolicyTree, _c: Change): boolean {
  return before === now;
}
