/** One change on one version of the policy (#764 §3.4). */
import { describe, expect, it } from 'vitest';
import type { PolicyRoute, PolicyTree } from '../../api/types';
import { withIds } from '../../api/stub/routing';
import { applyChange, changeOn, landed, nodeAt, sameTree, since, type Change } from './change';
import { formOf, newForm, type RouteForm } from './form';

const m = (name: string, value: string) => ({ name, op: '=' as const, value });
const team = (value: string, over: PolicyRoute = {}): PolicyRoute => ({
  matchers: [m('team', value)],
  ...over,
});

/** Everything a form does not show, at each level, with members this client does not know. */
const RICH = withIds({
  receiver: 'ops',
  ownerOfOrigin: false,
  later: { a: 1 },
  inhibitRules: [{ name: 'quiet', sourceMatchers: [m('severity', 'SEV1')], equal: ['team'] }],
  routes: [
    team('payments', {
      name: 'pay',
      ownerOfOrigin: true,
      groupBy: ['@incident'],
      later: [1],
      routes: [{ matchers: [m('severity', 'SEV1')], receiver: 'pager', later: 'x' }, team('deep')],
    } as PolicyRoute),
    team('search', { groupBy: [] }),
    team('infra'),
  ],
} as PolicyTree);

const idAt = (t: PolicyTree, ...at: number[]): string => nodeAt(t, at)?.id ?? '';
const formAt = (t: PolicyTree, over: Partial<RouteForm>, ...at: number[]): RouteForm => ({
  ...formOf(nodeAt(t, at) ?? {}),
  ...over,
});
const PAY = [0];

/** One change of each kind on `t`. */
function kinds(t: PolicyTree): Record<Exclude<Change['kind'], 'import'>, Change> {
  return {
    add: changeOn(t, {
      kind: 'add',
      parent: null,
      form: { ...newForm(), matchers: [m('team', 'new')] },
    }),
    edit: changeOn(t, {
      kind: 'edit',
      route: idAt(t, ...PAY),
      form: formAt(t, { receiver: 'pager' }, ...PAY),
    }),
    move: changeOn(t, { kind: 'move', route: idAt(t, 2), to: 0 }),
    delete: changeOn(t, { kind: 'delete', route: idAt(t, ...PAY) }),
  };
}

function tree(t: PolicyTree, c: Change): PolicyTree {
  const r = applyChange(t, c);
  if (!r.ok) throw new Error(r.why);
  return r.tree;
}
const why = (t: PolicyTree, c: Change): string => {
  const r = applyChange(t, c);
  return r.ok ? 'applies' : r.why;
};
/** `t` as another session left it: its ids are the server's. */
const theirs = (t: PolicyTree, change: (routes: PolicyRoute[], t: PolicyTree) => void) => {
  const copy = structuredClone(t);
  change((copy.routes ??= []), copy);
  return withIds(copy);
};

describe('applyChange (#764 §3.4)', () => {
  it('keeps everything the form does not write', () => {
    const before = JSON.stringify(RICH);
    const c = kinds(RICH);
    // An untouched form writes nothing, on any route and on the root.
    for (const at of [[], [0], [0, 0], [1], [2]]) {
      const route = at.length === 0 ? null : idAt(RICH, ...at);
      const same = changeOn(RICH, { kind: 'edit', route, form: formAt(RICH, {}, ...at) });
      expect(sameTree(tree(RICH, same), RICH)).toBe(true);
    }
    const edited = tree(RICH, c.edit);
    const want = structuredClone(RICH);
    Object.assign(want.routes?.[0] ?? {}, { receiver: 'pager' });
    expect(edited).toEqual(want);
    const cleared = tree(
      RICH,
      changeOn(RICH, {
        kind: 'edit',
        route: null,
        form: formAt(RICH, { receiver: null, groupWait: '30s' }),
      }),
    );
    expect('receiver' in cleared).toBe(false);
    expect({ ...cleared, receiver: 'ops', groupWait: undefined }).toEqual({
      ...RICH,
      groupWait: undefined,
    });
    expect(tree(RICH, c.add).routes?.slice(0, 3)).toEqual(RICH.routes);
    expect(tree(RICH, c.add).routes?.[3]).toEqual({
      matchers: [m('team', 'new')],
      continue: false,
      groupBy: ['@incident'],
    });
    expect(tree(RICH, c.move).routes).toEqual([2, 0, 1].map((i) => RICH.routes?.[i]));
    expect(tree(RICH, c.delete)).toEqual({ ...RICH, routes: RICH.routes?.slice(1) });
    const inside = changeOn(RICH, { kind: 'add', parent: idAt(RICH, 0), form: newForm() });
    expect(applyChange(RICH, inside)).toMatchObject({ ok: true, at: [0, 2] });
    expect(JSON.stringify(RICH)).toBe(before);
  });

  it('goes onto a version where another route was added', () => {
    const now = theirs(RICH, (r) => r.unshift(team('first')));
    const c = kinds(RICH);
    expect([c.add, c.edit, c.delete].map((x) => why(now, x))).toEqual(Array(3).fill('applies'));
    expect(tree(now, c.edit).routes?.[1]?.receiver).toBe('pager');
    // The siblings are the subject of a move.
    expect(why(now, c.move)).toBe('changed');
  });

  it('asks when what it is about changed, or is gone', () => {
    const c = kinds(RICH);
    const edited = theirs(RICH, (r) => Object.assign(r[0] ?? {}, { receiver: 'theirs' }));
    expect([c.edit, c.delete, c.move].map((x) => why(edited, x))).toEqual(Array(3).fill('changed'));
    expect(applyChange(edited, c.edit)).toMatchObject({ theirs: { receiver: 'theirs' } });
    expect(why(edited, c.add)).toBe('applies');
    const rooted = theirs(RICH, (_, t) => Object.assign(t, { receiver: 'theirs' }));
    expect(why(rooted, c.add)).toBe('changed');
    const deleted = theirs(RICH, (r) => r.shift());
    expect([c.edit, c.delete].map((x) => why(deleted, x))).toEqual(['gone', 'gone']);
    const relabelled = theirs(RICH, (r) => Object.assign(r[0] ?? {}, team('other')));
    expect(why(relabelled, c.edit)).toBe('gone');
    // Reordered siblings change where an edited route stands, not the route.
    const reordered = theirs(RICH, (r) => r.reverse());
    expect([c.edit, c.delete, c.move].map((x) => why(reordered, x))).toEqual([
      'applies',
      'applies',
      'changed',
    ]);
  });

  it('a route added inside a deleted one asks, inside an edited one does not', () => {
    const c = kinds(RICH);
    const now = theirs(RICH, (r) => r[0]?.routes?.push(team('inner')));
    expect(why(now, c.delete)).toBe('changed');
    expect(why(now, c.edit)).toBe('applies');
    expect(tree(now, c.edit).routes?.[0]?.routes).toHaveLength(3);
  });

  it('asks where equal labels tell two routes apart only by order', () => {
    const t = withIds({ routes: [team('a', { receiver: 'x' }), team('a', { receiver: 'y' })] });
    const now = theirs(t, (r) => r.reverse());
    const second = idAt(t, 1);
    for (const c of [
      changeOn(t, { kind: 'edit', route: second, form: formAt(t, { name: 'n' }, 1) }),
      changeOn(t, { kind: 'delete', route: second }),
      changeOn(t, { kind: 'move', route: second, to: 0 }),
      changeOn(t, { kind: 'add', parent: second, form: newForm() }),
    ]) {
      expect(why(t, c)).toBe('applies');
      expect(why(now, c)).toBe('changed');
    }
  });
});

describe('import (#764 part B)', () => {
  it('replaces all of one version, and only of that one', () => {
    const next = withIds({ routes: [team('a')] });
    const c = changeOn(RICH, {
      kind: 'import',
      file: { name: 'f.yaml', yaml: '', n: 1 },
      tree: next,
      diff: {
        routes: { added: [], removed: [], changed: [] },
        inhibitRules: { added: [], removed: [], changed: [] },
      },
      ignored: [],
    });
    expect(applyChange(RICH, c)).toEqual({ ok: true, tree: next, at: [] });
    const deep = theirs(RICH, (r) => r[0]?.routes?.push(team('inner')));
    expect(why(deep, c)).toBe('changed');
    expect(landed(RICH, next, c)).toBe(true);
    expect(landed(RICH, deep, c)).toBe(false);
  });
});

describe('sameTree', () => {
  it('reads an absent member as what it means', () => {
    expect(sameTree({ a: { id: 'x', continue: false, name: '' } }, { a: {} })).toBe(true);
    expect(sameTree({ groupBy: [] }, {})).toBe(false);
    expect(sameTree({ ownerOfOrigin: false }, {})).toBe(false);
    expect(sameTree({ b: 1, a: 2 }, { a: 2, b: 1 })).toBe(true);
    expect(sameTree([1, 2], [2, 1])).toBe(false);
  });
});

describe('landed (#764 §4.3)', () => {
  it('finds a save whose answer was lost, under a newer version', () => {
    for (const c of Object.values(kinds(RICH))) {
      // Someone else then saved the root.
      const now = theirs(tree(RICH, c), (_, t) => Object.assign(t, { repeatInterval: '2h' }));
      expect(landed(RICH, now, c), c.kind).toBe(true);
      const without = theirs(RICH, (_, t) => Object.assign(t, { repeatInterval: '2h' }));
      expect(landed(RICH, without, c), c.kind).toBe(false);
    }
    const root = changeOn(RICH, {
      kind: 'edit',
      route: null,
      form: formAt(RICH, { receiver: 'z' }),
    });
    expect(landed(RICH, withIds(tree(RICH, root)), root)).toBe(true);
    expect(landed(RICH, RICH, root)).toBe(false);
  });

  it('is not fooled by an equal route that was there before', () => {
    const form = { ...newForm(), matchers: [m('team', 'a')] };
    const t = withIds({ routes: [team('a', { groupBy: ['@incident'] }), team('b')] });
    const add = changeOn(t, { kind: 'add', parent: null, form });
    const edit = changeOn(t, { kind: 'edit', route: idAt(t, 1), form });
    for (const c of [add, edit]) {
      expect(landed(t, t, c)).toBe(false);
      expect(landed(t, withIds(tree(t, c)), c)).toBe(true);
    }
  });
});

describe('since (#764 review r2 #3)', () => {
  const t = withIds({ routes: [team('a'), team('b')] });
  /** Route 1 becomes equal to route 2, and a name is typed after that. */
  const form = formAt(t, { matchers: [m('team', 'b')] }, 0);
  const sent = changeOn(t, { kind: 'edit', route: idAt(t, 0), form });
  const typed: Change = { ...sent, form: { ...form, name: 'later' } };
  const now = withIds(tree(t, sent));

  it('goes on with the route that was edited, not with its equal', () => {
    expect(since(t, now, sent, typed)).toMatchObject({ kind: 'edit', route: idAt(now, 0) });
    // A change elsewhere in that version does not matter.
    const root = theirs(now, (_, x) => Object.assign(x, { repeatInterval: '2h' }));
    expect(since(t, root, sent, typed)).toMatchObject({ route: idAt(root, 0) });
  });

  it('an added route is the last of its equals', () => {
    const add = changeOn(t, { kind: 'add', parent: null, form });
    const after = withIds(tree(t, add));
    const more: Change = { ...add, form: { ...form, name: 'later' } };
    expect(since(t, after, add, more)).toMatchObject({ kind: 'edit', route: idAt(after, 2) });
  });

  it('does not guess between equals that someone else moved', () => {
    const shifted = theirs(now, (r) => r.unshift(team('c')));
    expect(landed(t, shifted, sent)).toBe(true);
    expect(since(t, shifted, sent, typed)).toBeNull();
    expect(since(t, shifted, sent, sent)).toBeUndefined();
    // One that has no equal is found wherever it is.
    const other = changeOn(t, {
      kind: 'edit',
      route: idAt(t, 0),
      form: { ...form, matchers: [m('team', 'z')] },
    });
    const alone = theirs(tree(t, other), (r) => r.unshift(team('c')));
    const more: Change = { ...other, form: { ...other.form, name: 'later' } };
    expect(since(t, alone, other, more)).toMatchObject({ route: idAt(alone, 1) });
  });
});
