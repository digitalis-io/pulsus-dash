/**
 * One change to the notification policy (#764 §3.4): made on the version shown, and applied again to
 * the version stored when someone else saved meanwhile. `base` is what the change was made on; where
 * it is no longer so, nothing is applied and the user is asked.
 *
 * A route's id comes from its matchers and its parents', and siblings with equal matchers get theirs
 * by order, so `base` also holds such twins of the route and of its parents.
 */
import type { PolicyImport, PolicyRoute, PolicyTree } from '../../api/types';
import { membersOf, type RouteForm } from './form';

/** `null` is the root: the alerts that match no route. */
export type RouteId = string | null;
/** A file chosen to replace the policy; `n` tells one choice from the next. */
export interface PolicyFile {
  readonly name: string;
  readonly yaml: string;
  readonly n: number;
}
export type Change = { readonly base: unknown } & (
  | { readonly kind: 'add'; readonly parent: RouteId; readonly form: RouteForm }
  | { readonly kind: 'edit'; readonly route: RouteId; readonly form: RouteForm }
  | { readonly kind: 'move'; readonly route: string; readonly to: number }
  | { readonly kind: 'delete'; readonly route: string }
  /** The whole policy, as the server read it from a file. */
  | ({ readonly kind: 'import'; readonly file: PolicyFile; readonly tree: PolicyTree } & Pick<
      PolicyImport,
      'diff' | 'ignored'
    >)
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

/** A tree without ids and without what an absent member says too; [] and false can mean something. */
function plain(v: unknown): unknown {
  if (Array.isArray(v)) return v.map(plain);
  if (typeof v !== 'object' || v === null) return v;
  const out: [string, unknown][] = [];
  for (const [k, x] of Object.entries(v).sort(([a], [b]) => (a < b ? -1 : 1))) {
    const means = k === 'groupBy' || k === 'ownerOfOrigin';
    const empty = x === false || x === '' || (Array.isArray(x) && x.length === 0);
    if (k !== 'id' && x !== undefined && (means || !empty)) out.push([k, plain(x)]);
  }
  return Object.fromEntries(out);
}

export function sameTree(a: unknown, b: unknown): boolean {
  return JSON.stringify(plain(a)) === JSON.stringify(plain(b));
}

/** A route's own members, without the routes inside it. */
const own = (r: PolicyRoute | undefined): unknown => ({
  ...r,
  routes: undefined,
  inhibitRules: undefined,
});

/** The place of the route a change is about: the parent of a new one. */
const targetOf = (tree: PolicyTree, c: NewChange): readonly number[] | null =>
  c.kind === 'import' ? [] : placeOf(tree, c.kind === 'add' ? c.parent : c.route);

function baseOf(tree: PolicyTree, c: NewChange, at: readonly number[]): unknown {
  const node = nodeAt(tree, at);
  const parent = nodeAt(tree, at.slice(0, -1));
  const twins = at.map((_, d) => {
    const route = nodeAt(tree, at.slice(0, d + 1));
    const same = (nodeAt(tree, at.slice(0, d))?.routes ?? []).filter((r) =>
      sameTree(r.matchers, route?.matchers),
    );
    return same.length > 1 ? same.map(own) : [];
  });
  const about =
    c.kind === 'delete' || c.kind === 'import'
      ? node
      : c.kind === 'move'
        ? parent?.routes
        : own(node);
  return structuredClone([about, twins]);
}

/** The change as made on `tree`. */
export function changeOn<C extends NewChange>(tree: PolicyTree, c: C): C & { base: unknown } {
  return { ...c, base: baseOf(tree, c, targetOf(tree, c) ?? []) };
}

/** Writes a form's members into a route; everything else in it stays. */
function write(r: PolicyRoute, form: RouteForm, root: boolean): void {
  for (const [k, v] of Object.entries(membersOf(form, root))) {
    if (v === undefined) Reflect.deleteProperty(r, k);
    else Object.assign(r, { [k]: v });
  }
}

export function applyChange(t: PolicyTree, c: Change): Applied {
  const at = targetOf(t, c);
  if (at === null) return { ok: false, why: 'gone', theirs: null };
  if (!sameTree(baseOf(t, c, at), c.base)) {
    return { ok: false, why: 'changed', theirs: nodeAt(t, at) ?? null };
  }
  if (c.kind === 'import') return { ok: true, tree: structuredClone(c.tree), at };
  const tree = structuredClone(t);
  const node = nodeAt(tree, at) ?? {};
  if (c.kind === 'edit') {
    write(node, c.form, at.length === 0);
    return { ok: true, tree, at };
  }
  if (c.kind === 'add') {
    const route: PolicyRoute = {};
    write(route, c.form, false);
    const routes = (node.routes ??= []);
    routes.push(route);
    return { ok: true, tree, at: [...at, routes.length - 1] };
  }
  const siblings = nodeAt(tree, at.slice(0, -1))?.routes ?? [];
  siblings.splice(at.at(-1) ?? 0, 1);
  if (c.kind === 'delete') return { ok: true, tree, at };
  siblings.splice(c.to, 0, node);
  return { ok: true, tree, at: [...at.slice(0, -1), c.to] };
}

/** A route's children that have the form's members. */
function alike(tree: PolicyTree, parent: RouteId, form: RouteForm): readonly PolicyRoute[] {
  const at = placeOf(tree, parent);
  const mine = membersOf(form, false);
  return at === null
    ? []
    : (nodeAt(tree, at)?.routes ?? []).filter((r) =>
        sameTree(Object.fromEntries(Object.keys(mine).map((k) => [k, Reflect.get(r, k)])), mine),
      );
}

/** The ids of a tree's routes, in the order they are tried. */
export const idsOf = ({ routes = [] }: PolicyRoute): string[] =>
  routes.flatMap((r) => [r.id ?? '', ...idsOf(r)]);

/** The route a new or an edited one is inside, by id. */
function parentOf(before: PolicyTree, c: Change): RouteId {
  if (c.kind === 'add') return c.parent;
  return nodeAt(before, (targetOf(before, c) ?? []).slice(0, -1))?.id ?? null;
}

/**
 * The route that `sent`, a form, made or changed, in the version it landed in. Undefined: it has
 * equals beside it, and someone else changed these routes too, so nothing tells which one it is.
 */
export function madeIn(before: PolicyTree, now: PolicyTree, sent: Change): RouteId | undefined {
  if (!('form' in sent)) return undefined;
  if (sent.kind === 'edit' && sent.route === null) return null;
  const parent = parentOf(before, sent);
  const done = applyChange(before, sent);
  const siblings = nodeAt(now, placeOf(now, parent) ?? [])?.routes ?? [];
  if (done.ok && sameTree(nodeAt(done.tree, done.at.slice(0, -1))?.routes, siblings)) {
    return siblings[done.at.at(-1) ?? 0]?.id;
  }
  const [one, ...more] = alike(now, parent, sent.form);
  return more.length === 0 ? one?.id : undefined;
}

/**
 * After `sent` landed in `now`: `c`, as typed since, as an edit of the route it made. Undefined:
 * nothing was typed since. Null: it cannot be told which route that is.
 */
export function since(
  before: PolicyTree,
  now: PolicyTree,
  sent: Change,
  c: Change,
): Change | null | undefined {
  if (!('form' in sent) || !('form' in c) || sameTree(sent.form, c.form)) return undefined;
  const route = madeIn(before, now, sent);
  return route === undefined ? null : changeOn(now, { kind: 'edit', route, form: c.form });
}

/** Whether a save whose answer was lost is in `now`, by what it changed in `before`. */
export function landed(before: PolicyTree, now: PolicyTree, c: Change): boolean {
  const at = targetOf(before, c) ?? [];
  if (c.kind === 'import') return sameTree(now, c.tree);
  if (c.kind === 'delete') return placeOf(now, c.route) === null;
  const parent = parentOf(before, c);
  if (c.kind === 'move') {
    const done = applyChange(before, c);
    const there = placeOf(now, parent);
    return (
      done.ok &&
      there !== null &&
      sameTree(nodeAt(done.tree, at.slice(0, -1))?.routes, nodeAt(now, there)?.routes)
    );
  }
  if (c.kind === 'edit' && c.route === null) {
    const mine = membersOf(c.form, true);
    return sameTree(
      Object.fromEntries(Object.keys(mine).map((k) => [k, Reflect.get(now, k)])),
      mine,
    );
  }
  return alike(now, parent, c.form).length > alike(before, parent, c.form).length;
}
