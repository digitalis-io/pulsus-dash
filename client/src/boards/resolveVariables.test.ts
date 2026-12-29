/** unit:resolve-variables (SRF-017, plan #289 §4.2). */
/// <reference types="node" />
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import type { BoardSpec, BoardVariable } from '../api/types';
import {
  listInputs,
  listQueryBytes,
  resolveVariables,
  selectionBytes,
  selectionNeedsList,
  sortValues,
  type VariableList,
  type VarState,
  type WideUses,
} from './resolveVariables';
import { variableBlock } from './variableBlock';
import { wideUse } from './wideUses';

const CLICKHOUSE = JSON.parse(
  readFileSync(
    join(process.cwd(), '..', 'api', 'fixtures', 'board-spec', 'v9-variables.json'),
    'utf8',
  ),
) as BoardSpec;
const DEFS = CLICKHOUSE.variables ?? [];
const NODE = DEFS[0] as BoardVariable;

const ready = (values: readonly string[], truncated = false): VariableList => ({
  status: 'ready',
  values,
  truncated,
});
const LOADING: VariableList = { status: 'loading' };
const FAILED: VariableList = { status: 'failed', error: new Error('x') };

function one(
  def: BoardVariable,
  address: readonly string[] | undefined,
  list: VariableList | undefined,
): VarState | undefined {
  const a = new Map<string, readonly string[]>(address === undefined ? [] : [[def.name, address]]);
  const l = new Map<string, VariableList>(list === undefined ? [] : [[def.name, list]]);
  return resolveVariables([def], a, l).get(def.name);
}

const valueOf = (s: VarState | undefined) => (s?.kind === 'ready' ? s.value : s?.kind);

describe('unit:resolve-variables', () => {
  it('the ClickHouse board without an address is All (.+)', () => {
    const states = resolveVariables(DEFS, new Map(), new Map([['node', ready(['n1', 'n2'])]]));
    expect(states.get('node')).toEqual({
      kind: 'ready',
      value: { all: '.+' },
      display: 'All',
      selection: { all: true },
    });
    // The custom env takes its first sorted value (sort none: as written); the constant its value.
    expect(valueOf(states.get('env'))).toEqual({ values: ['prod'] });
    expect(valueOf(states.get('dc'))).toEqual({ values: ['eu-west-1'] });
  });

  it('includeAll without allValue is .*, with the list truncated or loading too', () => {
    const def: BoardVariable = { ...NODE };
    delete def.allValue;
    for (const list of [ready(['a'], true), LOADING, ready(['a'])]) {
      expect(valueOf(one(def, undefined, list))).toEqual({ all: '.*' });
    }
  });

  it('the address over the default', () => {
    expect(valueOf(one(NODE, ['n2'], ready(['n1', 'n2'])))).toEqual({ values: ['n2'] });
    const s = one(NODE, ['n2', 'n3'], ready(['n1']));
    expect(s).toEqual({
      kind: 'ready',
      value: { values: ['n2', 'n3'] },
      display: 'n2 +1',
      selection: { values: ['n2', 'n3'] },
    });
  });

  it('a single-select variable takes the first address value', () => {
    const env = DEFS[1] as BoardVariable;
    expect(valueOf(one(env, ['a', 'b'], undefined))).toEqual({ values: ['a'] });
  });

  it('a constant ignores the address', () => {
    const dc = DEFS[2] as BoardVariable;
    expect(valueOf(one(dc, ['x'], undefined))).toEqual({ values: ['eu-west-1'] });
  });

  it('an empty list without an address or default is unset', () => {
    const def: BoardVariable = { ...NODE };
    delete def.default;
    expect(one(def, undefined, ready([]))).toEqual({ kind: 'unset' });
    expect(one(def, undefined, LOADING)).toEqual({ kind: 'loading' });
    expect(valueOf(one(def, undefined, ready(['b', 'a'])))).toEqual({ values: ['a'] });
  });

  it('a failed list: ready from the address, failed without one or a default', () => {
    expect(valueOf(one(NODE, ['n1'], FAILED))).toEqual({ values: ['n1'] });
    const def: BoardVariable = { ...NODE };
    delete def.default;
    expect(one(def, undefined, FAILED)?.kind).toBe('failed');
  });

  it('a dependent of an unset, failed or too-large variable waits', () => {
    const a: BoardVariable = { ...NODE, name: 'a', label: 'A' };
    delete a.default;
    const b: BoardVariable = {
      ...NODE,
      name: 'b',
      label: 'B',
      query: { lang: 'promql', text: 'label_values(up{a=~"$a"}, b)' },
    };
    for (const list of [ready([]), FAILED]) {
      const s = resolveVariables([a, b], new Map(), new Map([['a', list]]));
      expect(s.get('b')).toEqual({ kind: 'waiting', on: 'a' });
    }
    // #649: a dependent whose own selection is chosen (here its default) does not wait for a list
    // that loads; one that takes its first listed value does.
    const loading = resolveVariables([a, b], new Map(), new Map([['a', LOADING]]));
    expect(valueOf(loading.get('b'))).toEqual({ all: '.+' });
    const bFirst: BoardVariable = { ...b };
    delete bFirst.default;
    const loadingFirst = resolveVariables([a, bFirst], new Map(), new Map([['a', LOADING]]));
    expect(loadingFirst.get('b')).toEqual({ kind: 'loading' });
    const many = Array.from({ length: 201 }, (_, i) => `v${String(i)}`);
    const tooMany = resolveVariables([a, b], new Map([['a', many]]), new Map());
    expect(tooMany.get('a')?.kind).toBe('tooMany');
    expect(tooMany.get('b')).toEqual({ kind: 'waiting', on: 'a' });
  });

  // #649: which selections need the fetched value list. Only a query variable whose value is its
  // first listed value (no address value and no usable default) does; All is sent as its regex
  // (`allValue`, else `.*`) and never expanded, so it needs no list, with or without `allValue`.
  it.each<
    [
      string,
      Partial<BoardVariable> | 'noDefault' | 'noAllValue',
      readonly string[] | undefined,
      boolean,
    ]
  >([
    ['All with allValue (default)', {}, undefined, false],
    ['All without allValue (default)', 'noAllValue', undefined, false],
    ['All from the address', 'noDefault', ['$__all'], false],
    ['a literal from the address', 'noDefault', ['n1'], false],
    ['a literal default', { default: ['n1'] }, undefined, false],
    ['no address and no default', 'noDefault', undefined, true],
    [
      '$__all without includeAll and no default',
      { includeAll: false, default: ['$__all'] },
      undefined,
      true,
    ],
    ['an empty address and no default', 'noDefault', [], true],
  ])('selectionNeedsList: %s', (_name, patch, address, needs) => {
    const def: BoardVariable = { ...NODE };
    if (patch === 'noDefault') delete def.default;
    else if (patch === 'noAllValue') delete def.allValue;
    else Object.assign(def, patch);
    expect(selectionNeedsList(def, address)).toBe(needs);
  });

  it('selectionNeedsList: custom and constant variables never fetch a list', () => {
    const env = DEFS[1] as BoardVariable;
    const dc = DEFS[2] as BoardVariable;
    expect(selectionNeedsList(env, undefined)).toBe(false);
    expect(selectionNeedsList(dc, undefined)).toBe(false);
  });

  it('the Kubernetes cascade on All: every variable is ready while all three lists load (#649)', () => {
    const ns: BoardVariable = { ...NODE, name: 'namespace', label: 'Namespace' };
    const node: BoardVariable = {
      ...NODE,
      name: 'node',
      query: { lang: 'promql', text: 'label_values(kube_pod_info{namespace=~"$namespace"}, node)' },
    };
    const pod: BoardVariable = {
      ...NODE,
      name: 'pod',
      label: 'Pod',
      query: {
        lang: 'promql',
        text: 'label_values(kube_pod_info{namespace=~"$namespace", node=~"$node"}, pod)',
      },
    };
    const lists = new Map([
      ['namespace', LOADING],
      ['node', LOADING],
      ['pod', LOADING],
    ]);
    const s = resolveVariables([ns, node, pod], new Map(), lists);
    for (const n of ['namespace', 'node', 'pod']) expect(valueOf(s.get(n))).toEqual({ all: '.+' });
    // A URL selection is ready too, with its upstream on All and loading.
    const url = resolveVariables([ns, node, pod], new Map([['pod', ['p1']]]), lists);
    expect(valueOf(url.get('pod'))).toEqual({ values: ['p1'] });
  });

  it('sorts: numbers by value, the rest last in code-unit order', () => {
    expect(sortValues(['10', '9', 'x'], 'numAsc')).toEqual(['9', '10', 'x']);
    expect(sortValues(['10', '9', 'x', 'b'], 'numDesc')).toEqual(['10', '9', 'b', 'x']);
    expect(sortValues(['b', 'B', 'a'], 'alphaAsc')).toEqual(['B', 'a', 'b']);
    expect(sortValues(['b', 'B', 'a'], 'alphaDesc')).toEqual(['b', 'a', 'B']);
    expect(sortValues(['b', 'a'], 'none')).toEqual(['b', 'a']);
  });

  it('a listed $__all is the literal, not All', () => {
    const def: BoardVariable = { ...NODE };
    delete def.default;
    expect(valueOf(one(def, undefined, ready(['$__all', 'b'])))).toEqual({ values: ['$__all'] });
    expect(valueOf(one(NODE, ['$$__all'], ready([])))).toEqual({ values: ['$__all'] });
    expect(valueOf(one(NODE, ['$__all'], ready([])))).toEqual({ all: '.+' });
  });

  it('200 values are ready, 201 too many', () => {
    const vs = Array.from({ length: 201 }, (_, i) => `v${String(i)}`);
    expect(one(NODE, vs.slice(0, 200), ready([]))?.kind).toBe('ready');
    expect(one(NODE, vs, ready([]))?.kind).toBe('tooMany');
  });

  it('65 536 selection bytes are ready, 65 537 too many', () => {
    const es = Array.from(
      { length: 200 },
      (_, i) => '\u{1F600}'.repeat(80) + String(i).padStart(3, '0'),
    );
    let n = selectionBytes(es);
    for (let i = 0; n < 65_536; i++, n++) es[i % 200] = `${es[i % 200] ?? ''}z`;
    expect(selectionBytes(es)).toBe(65_536);
    expect(one(NODE, es, ready([]))?.kind).toBe('ready');
    es[0] = `${es[0] ?? ''}z`;
    expect(selectionBytes(es)).toBe(65_537);
    expect(one(NODE, es, ready([]))?.kind).toBe('tooMany');
    expect(selectionBytes(['é'])).toBe(6);
  });

  it('an undefined name is its first raw address value, else unset', () => {
    const s = resolveVariables([], new Map([['x', ['$a', 'b']]]), new Map(), ['x', 'y']);
    expect(s.get('x')).toEqual({
      kind: 'ready',
      value: '$a',
      display: '$a',
      selection: { values: ['$a'] },
    });
    expect(s.get('y')).toEqual({ kind: 'unset' });
  });
});

// unit:all-listed (#888 A3f): All as the values the list holds.
describe('unit:all-listed: all as listed', () => {
  const POD: BoardVariable = {
    name: 'pod',
    label: 'Pod',
    kind: 'query',
    query: { lang: 'promql', text: 'label_values(up, pod)' },
    multi: true,
    includeAll: true,
    allMode: 'listed',
    default: ['$__all'],
    sort: 'none',
    refresh: 'load',
  };
  const all = { display: 'All', selection: { all: true } };
  const pods = (n: number, tail = '') =>
    Array.from({ length: n }, (_, i) => `p${String(i).padStart(3, '0')}${tail}`);

  it('1 to 200 values are sent, in one order whatever the list has', () => {
    const three = { kind: 'ready', value: { values: ['B', 'a', 'b'] }, ...all };
    expect(one(POD, undefined, ready(['b', 'a', 'B']))).toEqual(three);
    expect(one(POD, ['$__all'], ready(['a', 'B', 'b']))).toEqual(three);
    expect(one({ ...POD, sort: 'alphaDesc' }, undefined, ready(['a', 'b', 'B']))).toEqual(three);
    expect(one(POD, undefined, ready(['a']))).toEqual({
      kind: 'ready',
      value: { values: ['a'] },
      ...all,
    });
    expect(valueOf(one(POD, undefined, ready(pods(200))))).toEqual({ values: pods(200) });
    // A picked value is that value.
    expect(valueOf(one(POD, ['x'], ready(['a'])))).toEqual({ values: ['x'] });
  });

  it('a list that can’t be sent is wide: over 200, over 65 536 bytes, or cut', () => {
    const wide = (n: number) => ({ kind: 'ready', value: { all: '.+' }, ...all, wide: n });
    expect(one(POD, undefined, ready(pods(201)))).toEqual(wide(201));
    expect(one(POD, undefined, ready(pods(100, 'x'.repeat(660))))).toEqual(wide(100));
    expect(one(POD, undefined, ready(pods(1000), true))).toEqual(wide(1000));
    expect(one(POD, undefined, ready(['a'], true))).toEqual(wide(0));
    expect(one(POD, undefined, ready([], true))).toEqual(wide(0));
  });

  it('no value, loading and failed are never the pattern', () => {
    expect(one(POD, undefined, ready([]))).toEqual({ kind: 'empty', selection: { all: true } });
    const loading = { kind: 'loading', selection: { all: true } };
    expect(one(POD, undefined, LOADING)).toEqual(loading);
    expect(one(POD, undefined, undefined)).toEqual(loading);
    expect(one(POD, undefined, FAILED)?.kind).toBe('failed');
  });

  it('a custom variable: its own values', () => {
    const def: BoardVariable = {
      name: 'env',
      label: '',
      kind: 'custom',
      values: ['b', 'a'],
      multi: false,
      includeAll: true,
      allMode: 'listed',
      sort: 'none',
    };
    expect(valueOf(one(def, ['$__all'], undefined))).toEqual({ values: ['a', 'b'] });
    expect(valueOf(one(def, undefined, undefined))).toEqual({ values: ['b'] });
  });

  it('selectionNeedsList: All needs its list', () => {
    expect(selectionNeedsList(POD, undefined)).toBe(true);
    expect(selectionNeedsList(POD, ['$__all'])).toBe(true);
    expect(selectionNeedsList(POD, ['a'])).toBe(false);
  });

  const using = (text: string): BoardVariable => ({
    ...POD,
    name: 'c',
    query: { lang: 'promql', text },
  });
  const states = (
    text: string,
    list: VariableList | undefined,
    wide?: WideUses,
    more: readonly BoardVariable[] = [],
    lists: readonly (readonly [string, VariableList])[] = [],
  ) =>
    resolveVariables(
      [POD, ...more, using(text)],
      new Map(),
      new Map([...(list === undefined ? [] : [['pod', list] as const]), ...lists]),
      [],
      wide,
    );

  it('a variable whose query uses it waits for an empty one, and for one that is still open', () => {
    const c = using('label_values(x{pod=~"$pod"}, c)').query?.text ?? '';
    const own = [['c', ready(['1'])]] as const;
    expect(states(c, ready(['a']), 'failed', [], own).get('c')).toMatchObject({ kind: 'ready' });
    expect(states(c, ready([]), 'failed', [], own).get('c')).toEqual({
      kind: 'waiting',
      on: 'pod',
    });
    expect(states(c, LOADING, 'failed', [], own).get('c')?.kind).toBe('loading');
    // A fault goes before the empty one.
    const job: BoardVariable = { ...POD, name: 'job' };
    const two = 'label_values(x{pod=~"$pod", job=~"$job"}, c)';
    const with2 = (l: VariableList) =>
      states(two, ready([]), 'failed', [job], [['job', l], ...own]).get('c');
    expect(with2(FAILED)).toEqual({ kind: 'waiting', on: 'job' });
    expect(with2(LOADING)?.kind).toBe('loading');
    expect(with2(ready(['1']))).toEqual({ kind: 'waiting', on: 'pod' });
  });

  it('a wide one in another variable’s query: only where that is checked', () => {
    const whole = 'label_values(x{pod=~"$pod"}, c)';
    const part = 'label_values(x{pod!~"$pod"}, c)';
    const own = [['c', ready(['1'])]] as const;
    const c = (text: string, w: WideUses) => states(text, ready(pods(201)), w, [], own).get('c');
    expect(c(whole, wideUse)?.kind).toBe('ready');
    expect(c(part, wideUse)).toEqual({ kind: 'waiting', on: 'pod', tooLong: true });
    expect(c(whole, 'failed')).toEqual({ kind: 'waiting', on: 'pod', tooLong: true });
    expect(c(whole, 'loading')?.kind).toBe('loading');
  });

  it('the size of a metric list’s query is that of its URL', () => {
    const of = (text: string, values: string[]) =>
      listQueryBytes(text, new Map([['pod', { values }]]));
    expect(listQueryBytes('a{b="c"}', new Map())).toBe(encodeURIComponent('a{b="c"}').length);
    // `(?-i:(?:` and `))`, then `a\\.b|é`.
    expect(of('$pod', ['a.b', 'é'])).toBe('%28%3F-i%3A%28%3F%3Aa%5C%5C.b%7C%C3%A9%29%29'.length);
    // Each use holds the list again.
    expect(of('$pod$pod', ['a'])).toBe(2 * of('$pod', ['a']));
  });

  it('200 long values: too long for a metric list’s URL, not for a log one', () => {
    const list = ready(pods(200, 'x'.repeat(41)));
    const inputs = (lang: 'promql' | 'logql', text: string, l = list) => {
      const def = { ...using(text), query: { lang, text } };
      return listInputs(def, new Map([['pod', one(POD, undefined, l) as VarState]]), wideUse);
    };
    const whole = 'label_values(x{pod=~"$pod"}, c)';
    expect(inputs('promql', whole)).toMatchObject({ block: null, every: ['pod'] });
    expect(inputs('promql', whole).vars.get('pod')).toEqual({ all: '.+' });
    const part = inputs('promql', 'label_values(x{pod!~"$pod"}, c)');
    expect(part.block).toEqual({ kind: 'waiting', on: 'pod', tooLong: true });
    const logs = inputs('logql', 'label_values({pod!~"$pod"}, c)');
    expect(logs).toMatchObject({ block: null, every: [] });
    expect(logs.vars.get('pod')).toHaveProperty('values');
    // Short ones go as they are.
    const short = inputs('promql', whole, ready(pods(200)));
    expect(short).toMatchObject({ block: null, every: [] });
    // Values that somebody picked stay what they were, whatever their size.
    const picked = one(POD, pods(200, 'x'.repeat(41)), ready([])) as VarState;
    expect(listInputs(using(whole), new Map([['pod', picked]]), wideUse).every).toEqual([]);
  });

  it('of two lists the longest is too long first; a short one stays a list', () => {
    const job: BoardVariable = { ...POD, name: 'job' };
    const earlier = (jobs: string[]) =>
      new Map([
        ['job', one(job, undefined, ready(jobs)) as VarState],
        ['pod', one(POD, undefined, ready(pods(200, 'x'.repeat(41)))) as VarState],
      ]);
    const of = (text: string, jobs = ['j1', 'j2']) =>
      listInputs(using(text), earlier(jobs), wideUse);
    for (const op of ['!~', '=~']) {
      const r = of(`label_values(x{job${op}"$job", pod=~"$pod"}, c)`);
      expect(r).toMatchObject({ block: null, every: ['pod'] });
      expect(r.vars.get('job')).toEqual({ values: ['j1', 'j2'] });
    }
    // The long one can't be every value: it is the one to name.
    expect(of('label_values(x{job!~"$job", pod!~"$pod"}, c)').block).toEqual({
      kind: 'waiting',
      on: 'pod',
      tooLong: true,
    });
    // Both too long.
    const both = of('label_values(x{job=~"$job", pod=~"$pod"}, c)', pods(200, 'y'.repeat(60)));
    expect([...both.every].sort()).toEqual(['job', 'pod']);
    // Uses count: the shorter list, used twice, takes more.
    const twice = of(
      'label_values(x{job=~"$job", a=~"$job", b=~"$job", pod=~"$pod"}, c)',
      pods(100, 'y'.repeat(41)),
    );
    expect(twice.every).toContain('job');
  });
});

// unit:board-newer-values (#888, board spec v40 on).
describe('unit:board-newer-values: a variable of an unknown kind', () => {
  const LATER = {
    ...NODE,
    name: 'later',
    label: 'Later',
    kind: 'future',
  } as unknown as BoardVariable;
  const NEWER = { kind: 'failed', error: null, newer: true };

  it('has no value, whatever the address, its default or a list say', () => {
    expect(one(LATER, undefined, undefined)).toEqual(NEWER);
    expect(one(LATER, ['x'], undefined)).toEqual(NEWER);
    expect(one({ ...LATER, default: ['x'], values: ['x'] }, undefined, ready(['x']))).toEqual(
      NEWER,
    );
    expect(selectionNeedsList(LATER, undefined)).toBe(false);
  });

  it('what uses it says so, also behind a variable that waits for it', () => {
    const after: BoardVariable = {
      ...NODE,
      name: 'after',
      query: { lang: 'promql', text: 'label_values(up{a="$later"}, b)' },
    };
    const states = resolveVariables([LATER, after, NODE], new Map(), new Map());
    expect(states.get('after')).toEqual({ kind: 'waiting', on: 'later' });
    const labels = new Map([['later', 'Later']]);
    const block = (text: string) => variableBlock(text, new Map(), states, labels);
    expect(block('up{a="$later"}')).toMatchObject({ newer: 'Later', missing: [], loading: false });
    expect(block('up{a="$after"}')).toMatchObject({ newer: 'Later', missing: [], loading: false });
    // Another one that has no value is still named, and one without a fault isn't.
    expect(block('up{a="$other", b="$later"}')).toMatchObject({
      newer: 'Later',
      missing: ['other'],
    });
    expect(block('up').newer).toBeNull();
  });
});

// unit:text-variable (#888; SRF-017): a text variable has its value at once, from the address, else its default.
describe('unit:text-variable states', () => {
  const Q: BoardVariable = { name: 'q', label: 'Search', kind: 'text' };
  const at = (raw: readonly string[] | undefined, more: Partial<BoardVariable> = {}) =>
    one({ ...Q, ...more }, raw, undefined);

  it('plain: the text as a value, the empty one too', () => {
    expect(at(undefined)).toEqual({
      kind: 'ready',
      value: { values: [''] },
      display: '',
      selection: { values: [''] },
      text: 'plain',
    });
    expect(valueOf(at(['a.b']))).toEqual({ values: ['a.b'] });
    expect(valueOf(at(['$$x']))).toEqual({ values: ['$x'] });
    expect(valueOf(at(['$$__all']))).toEqual({ values: ['$__all'] });
    expect(valueOf(at(['a\nb\u0000']))).toEqual({ values: ['ab'] });
  });

  it('the address over the default, its empty text too', () => {
    const d = { default: ['$$err'] };
    expect(valueOf(at(undefined, d))).toEqual({ values: ['$err'] });
    expect(valueOf(at([''], d))).toEqual({ values: [''] });
    // All is no text: the default applies.
    expect(valueOf(at(['$__all'], d))).toEqual({ values: ['$err'] });
  });

  it('a pattern is one group', () => {
    const p = { pattern: true };
    expect(at(['a|b'], p)).toEqual({
      kind: 'ready',
      value: { all: '(?:a|b)' },
      display: 'a|b',
      selection: { values: ['a|b'] },
      text: 'pattern',
    });
    expect(valueOf(at(undefined, p))).toEqual({ all: '(?:)' });
  });

  it('a text that would leave its group is not sent, and the panel says why', () => {
    const states = resolveVariables(
      [
        { ...Q, pattern: true },
        { ...NODE, name: 'pod', query: { lang: 'promql', text: 'label_values(up{a=~"$q"}, pod)' } },
      ],
      new Map([['q', ['a)|(b']]]),
      new Map([['pod', ready(['x'])]]),
    );
    expect(states.get('q')).toEqual({
      kind: 'failed',
      error: null,
      pattern: 'unopened',
      selection: { values: ['a)|(b'] },
    });
    const labels = new Map([['q', 'Search']]);
    for (const text of ['x{a=~"$q"}', 'x{pod=~"$pod"}'])
      expect(variableBlock(text, new Map(), states, labels)).toMatchObject({
        badPattern: 'Search',
        missing: [],
      });
  });
});

