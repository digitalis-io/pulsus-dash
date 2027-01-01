/** Variables (#888 M6; SRF-017): what each becomes with a list of values, with none, and without an answer. */
import { describe, expect, it } from 'vitest';
import type { BoardVariable } from '../api/types';
import { checkBoardSpec } from '../boards/spec';
import { resolveVariables } from '../boards/resolveVariables';
import { convertText, NO_EXTRAS } from './queries';
import { customEntries, planVariables, type Answers } from './variables';

type Lists = Record<string, readonly string[] | null>;
const answers = (a: Lists): Answers => new Map(Object.entries(a));
const variable = (name: string, type: string, query: unknown, more: object = {}) => ({
  raw: { name, type, query, ...more },
  at: `/${name}`,
});
const none = new Map<string, 'text' | 'open'>();

/** One query variable, and what a matcher on it becomes. */
function one(query: unknown, list: readonly string[] | null, more: object = {}, type = 'query') {
  const p = planVariables(
    [variable('v', type, query, more)],
    answers({ v: list, 'v (label)': null }),
    none,
  );
  expect(p.questions).toEqual([]);
  const v = p.variables[0];
  if (v?.def != null) {
    const spec = { title: 'x', panels: [], sections: [], variables: [v.def] };
    expect(checkBoardSpec(spec)).toEqual([]);
  }
  const text = (m: string): string =>
    convertText(`sum(x{${m}})`, 'promql', p.plans, NO_EXTRAS, '').text.slice(6, -2);
  return {
    def: v?.def ?? null,
    codes: (v?.notes ?? []).map((n) => n.code),
    eq: text('l="$v"'),
    plan: p.plans.get('v'),
  };
}
/** The regular expression or values that a panel sends when the board opens. */
function opens(def: BoardVariable | null, list: readonly string[]): unknown {
  if (def === null) return null;
  const s = resolveVariables(
    [def],
    new Map(),
    new Map([[def.name, { status: 'ready', values: list, truncated: false }]]),
  ).get(def.name);
  return s?.kind === 'ready' ? s.value : s?.kind;
}

describe('label values', () => {
  it('a list: the same query, the saved selection, and All as the source has it', () => {
    const r = one('label_values(up, pod)', ['a', 'b'], {
      current: { value: 'b' },
      sort: 2,
      refresh: 2,
      label: 'Pod',
    });
    expect(r.def).toEqual({
      name: 'v',
      label: 'Pod',
      kind: 'query',
      query: { lang: 'promql', text: 'label_values(up, pod)' },
      multi: false,
      includeAll: false,
      default: ['b'],
      sort: 'alphaDesc',
      refresh: 'timeChange',
    });
    expect(r.codes).toEqual([]);
    expect(r.eq).toBe('l="$v"');
    // No longer listed, or none: the first, as in the source.
    expect(
      one('label_values(up, pod)', ['a', 'b'], { current: { value: 'gone' } }).def?.default,
    ).toBeUndefined();
    expect(
      one('label_values(up, pod)', ['a', '$b'], { current: { value: '$b' } }).def?.default,
    ).toEqual(['$$b']);
    // Numbers by size, which is not the order of the answer.
    expect(one('label_values(up, pod)', ['10', '9'], { sort: 3 }).def?.default).toEqual(['9']);
  });

  it('All: the custom value, the filter, or the values that it lists', () => {
    const all = (q: string, more: object = {}) => {
      const r = one(q, ['a', 'b'], {
        includeAll: true,
        multi: true,
        current: { value: ['$__all'] },
        ...more,
      });
      return [r.def?.allMode ?? r.def?.allValue, r.codes, r.eq, r.def?.default];
    };
    expect(all('label_values(up, pod)', { allValue: 'a.*' })).toEqual([
      'a.*',
      [],
      'l=~"$v"',
      ['$__all'],
    ]);
    expect(all('label_values(up, pod)', { regex: '/^a/' })).toEqual([
      'a.*',
      ['varFilter'],
      'l=~"$v"',
      ['$__all'],
    ]);
    const listed = ['listed', [], 'l=~"$v"', ['$__all']];
    expect(all('label_values(pod)')).toEqual(listed);
    expect(all('label_values(m{job="x"}, pod)')).toEqual(listed);
    // A value of its own that is too long to carry.
    expect(all('label_values(up, pod)', { allValue: 'x'.repeat(5000) })).toEqual([
      '.+',
      ['varAllWide'],
      'l=~"$v"',
      ['$__all'],
    ]);
  });

  it('a listed All that is too long, or unknown', () => {
    const of = (list: readonly string[] | null) =>
      one('label_values(up, pod)', list, { includeAll: true, current: { value: '$__all' } });
    const pods = (n: number, tail = '') =>
      Array.from({ length: n }, (_, i) => `p${String(i)}${tail}`);
    expect([of(pods(200)).def?.allMode, of(pods(200)).codes]).toEqual(['listed', []]);
    expect([of(pods(201)).def?.allMode, of(pods(201)).codes]).toEqual(['listed', ['varAllWide']]);
    expect(of(pods(150, 'x'.repeat(500))).codes).toEqual(['varAllWide']);
    expect([of(null).def?.allMode, of(null).codes]).toEqual(['listed', ['varUnchecked']]);
  });

  it('a filter becomes a matcher, or is said when it can’t', () => {
    const q = (query: string, regex: string) => {
      const r = one(query, ['a'], { regex });
      return [r.def?.query?.text, r.codes];
    };
    expect(q('label_values(up, pod)', '/^a.*$/')).toEqual([
      'label_values(up{pod=~"a.*"}, pod)',
      ['varFilter'],
    ]);
    expect(q('label_values(up{x="1"}, pod)', 'a|b')).toEqual([
      'label_values(up{x="1", pod=~".*(?:^a|b\\x24).*"}, pod)',
      ['varFilter'],
    ]);
    expect(q('label_values(up{}, pod)', '/a\\.b$/')).toEqual([
      'label_values(up{pod=~".*a\\\\.b"}, pod)',
      ['varFilter'],
    ]);
    expect(q('label_values(pod)', '/a/')).toEqual([
      'label_values({pod=~".*a.*"}, pod)',
      ['varFilter'],
    ]);
    expect(q('label_values(up, pod)', '/^(?!a)/')).toEqual([
      'label_values(up, pod)',
      ['varFilterDropped'],
    ]);
    expect(q('label_values(up, pod)', '/a/i')).toEqual([
      'label_values(up, pod)',
      ['varFilterDropped'],
    ]);
    expect(q('label_values(up, pod)', '/.*/')).toEqual(['label_values(up, pod)', []]);
    // A very long one, and one of more states than there may be.
    for (const x of [
      `/(a)${'b'.repeat(5_000)}/`,
      `/${'([^a])'.repeat(100)}[a/`,
      '/((((a|b){16}){16}){16})/',
    ])
      expect(q('label_values(up, pod)', x)).toEqual([
        'label_values(up, pod)',
        ['varFilterDropped'],
      ]);
  });

  it('a filter that keeps a part gives a fixed list', () => {
    const r = one('label_values(up, pod)', ['web-1', 'web-2', 'db-1', 'x'], {
      regex: '/^(\\w+)-\\d$/',
      includeAll: true,
      multi: true,
      current: { value: ['$__all'] },
    });
    expect(r.def).toMatchObject({
      kind: 'custom',
      values: ['web', 'db'],
      allMode: 'listed',
      default: ['$__all'],
    });
    expect(r.codes).toEqual(['varFixedList']);
    expect(
      one('label_values(up, pod)', ['web-1'], { regex: '/(?<value>web)/' }).def?.values,
    ).toEqual(['web']);
    // Without an answer: the saved options, then the saved value, then nothing is known.
    const saved = { regex: '/(a)/', options: [{ value: '$__all' }, { value: 'o' }] };
    expect(one('label_values(up, pod)', null, saved).def?.values).toEqual(['o']);
    expect(
      one('label_values(up, pod)', null, { regex: '/(a)/', current: { value: 'c' } }).def?.values,
    ).toEqual(['c']);
    const gone = one('label_values(up, pod)', null, { regex: '/(a)/' });
    expect([gone.def, gone.codes, gone.eq]).toEqual([null, ['varUnresolved'], 'l=~".*"']);
  });

  it('nothing listed is not the same as not asked', () => {
    // The answer []: the source finds the series without the label, and so does this.
    const empty = one('label_values(up, cluster)', [], { hide: 2 });
    expect(empty.def).toMatchObject({ includeAll: true, allValue: '.*', default: ['$__all'] });
    expect([empty.codes, empty.eq]).toEqual([['varEmpty'], 'l=~"$v"']);
    expect(opens(empty.def, [])).toEqual({ all: '.*' });
    // The answer null: the variable as it is, and a note. Never a sum over clusters that were not checked.
    const unknown = one('label_values(up, cluster)', null, { hide: 2 });
    expect(unknown.def).toMatchObject({ includeAll: false, kind: 'query' });
    expect(unknown.def?.allValue).toBeUndefined();
    expect([unknown.codes, unknown.eq]).toEqual([['varUnchecked', 'varHidden'], 'l="$v"']);
    expect(opens(unknown.def, ['c1', 'c2'])).toEqual({ values: ['c1'] });
  });

  it('other queries', () => {
    const r = one('query_result(up{job="n"})', ['a'], { regex: '/.*instance="([^"]*)".*/' });
    expect([r.def?.query?.text, r.codes]).toEqual([
      'label_values(up{job="n"}, instance)',
      ['varQuery'],
    ]);
    expect(one('metrics(a_.*)', ['a_b']).def?.query?.text).toBe(
      'label_values({__name__=~".*a_.*"}, __name__)',
    );
    expect(one('label_names()', null, { options: [{ value: 'pod' }] })).toMatchObject({
      def: { kind: 'custom', values: ['pod'] },
      codes: ['varFixedList'],
    });
    // Greedy up to the last quote, or two labels: not one label's values.
    expect(one('query_result(up)', null, { regex: '/instance="(.*)"/' }).def).toBeNull();
    expect(one('query_result(sum(up))', null, { regex: '/instance="([^"]*)"/' }).def).toBeNull();
    // A log source keeps its label and its stream.
    const logs = one({ label: 'app', stream: '{env="x"}', type: 1 }, ['a'], {
      datasource: { type: 'loki' },
    });
    expect(logs.def?.query).toEqual({ lang: 'logql', text: 'label_values({env="x"}, app)' });
    // Never asked again in the source: the saved list.
    expect(
      one('label_values(up, pod)', ['new'], { refresh: 0, options: [{ value: 'old' }] }).def,
    ).toMatchObject({ kind: 'custom', values: ['old'] });
  });

  it('the sum under All is the source’s, for a fixed list and for a filter', () => {
    const series = ['a', 'a.b', 'aXb', 'b', 'c'];
    const sum = (def: BoardVariable | null, all: readonly string[]): string[] => {
      const v = opens(def, all) as { all: string } | { values: string[] };
      if ('values' in v) return series.filter((s) => v.values.includes(s));
      const re = new RegExp(`^(?:${v.all})$`);
      return series.filter((s) => re.test(s));
    };
    const custom = one('a.b,b', null, { includeAll: true, current: { value: '$__all' } }, 'custom');
    expect(sum(custom.def, [])).toEqual(['a.b', 'b']);
    const filter = one('label_values(up, l)', ['a', 'a.b', 'aXb'], {
      regex: '/^a/',
      includeAll: true,
      current: { value: '$__all' },
    });
    expect(sum(filter.def, ['a', 'a.b', 'aXb'])).toEqual(['a', 'a.b', 'aXb']);
  });
});

describe('variables with values of their own', () => {
  it('custom', () => {
    expect(customEntries('a, b\\,c ,d : 4,, e:5')).toEqual([
      { value: 'a', named: false },
      { value: 'b,c', named: false },
      { value: '4', named: true },
      { value: 'e:5', named: false },
    ]);
    const r = one(
      'one : 1,two : 2',
      null,
      { multi: true, current: { value: ['2', '9'] } },
      'custom',
    );
    expect(r.def).toMatchObject({
      kind: 'custom',
      values: ['1', '2'],
      default: ['2'],
      sort: 'none',
    });
    expect(r.codes).toEqual(['varNames']);
    expect(r.plan).toMatchObject({ bare: true, several: true, value: '2' });
    const many = one(
      Array.from({ length: 300 }, (_, i) => `v${String(i)}`).join(),
      null,
      { current: { value: 'v250' } },
      'custom',
    );
    expect(many.def?.values).toHaveLength(200);
    expect(many.def?.default).toEqual(['v250']);
    expect(many.codes).toEqual(['varCut']);
  });

  it('custom with regular expressions: written in when nobody can pick, else said', () => {
    expect(one('.*', null, { hide: 2 }, 'custom')).toMatchObject({
      def: null,
      codes: ['varRegexWritten'],
      plan: { as: 'text', value: '.*', fixed: true },
    });
    expect(
      one(
        'a.*,b',
        null,
        { hide: 2, includeAll: true, multi: true, current: { value: ['$__all'] } },
        'custom',
      ).plan?.value,
    ).toBe('(a.*|b)');
    expect(one('a.*,b', null, {}, 'custom').codes).toEqual(['varRegexValues']);
    expect(one('10.0.0.1,b', null, {}, 'custom').codes).toEqual([]);
  });

  it('constant, interval, text box, switch', () => {
    expect(one('shop', null, {}, 'constant')).toMatchObject({
      def: { kind: 'constant', values: ['shop'] },
      codes: [],
      eq: 'l="$v"',
    });
    expect(one('a.*', null, {}, 'constant')).toMatchObject({ def: null, eq: 'l="a.*"' });
    expect(one('', null, {}, 'constant')).toMatchObject({ def: null, eq: 'l=""' });
    const i = one(
      '1m,auto,5m',
      null,
      { auto: true, current: { value: '$__auto_interval_v' } },
      'interval',
    );
    expect([i.def?.values, i.def?.default, i.codes, i.plan?.bare]).toEqual([
      ['1m', '5m'],
      undefined,
      ['varAuto'],
      true,
    ]);
    expect(one('dflt', null, { current: { value: '' } }, 'textbox')).toMatchObject({
      def: { kind: 'text', default: ['dflt'] },
      codes: [],
      eq: 'l="$v"',
    });
    expect(
      one(
        '',
        null,
        { enabledValue: 'on', disabledValue: 'off', current: { value: 'off' } },
        'switch',
      ).def,
    ).toMatchObject({ values: ['on', 'off'], default: ['off'] });
  });

  it('without a place here', () => {
    expect(one('prometheus', null, { current: { value: 'm' } }, 'datasource')).toMatchObject({
      def: null,
      codes: ['varSource'],
    });
    expect(one(null, null, { filters: [] }, 'adhoc').codes).toEqual(['varAdhoc']);
    expect(one(null, null, { filters: [{ key: 'a' }] }, 'adhoc').codes).toEqual(['varAdhocSet']);
    expect(one('x', null, {}, 'alien').codes).toEqual(['varKind', 'varUnresolved']);
  });
});

describe('questions', () => {
  const vs = [
    variable('pod', 'query', 'label_values(up{ns="$ns", c="$cluster"}, pod)'),
    variable('ns', 'query', 'label_values(up{c="$cluster"}, ns)', {
      includeAll: true,
      allValue: 'n.*',
      current: { value: '$__all' },
    }),
    variable('cluster', 'query', 'label_values(cluster)', { hide: 2 }),
  ];
  const ask = (a: Lists) =>
    planVariables(vs, answers(a), none).questions.map((q) => [q.name, q.query, q.vars]);

  it('come in the order of their use, each with the values of those before it', () => {
    expect(ask({})).toEqual([['cluster', 'label_values(cluster)', {}]]);
    expect(ask({ cluster: ['c1', 'c2'] })).toEqual([
      ['ns', 'label_values(up{c="$cluster"}, ns)', { cluster: { values: ['c1'] } }],
    ]);
    expect(ask({ cluster: [] })).toEqual([
      ['ns', 'label_values(up{c=~"$cluster"}, ns)', { cluster: { all: '.*' } }],
    ]);
    expect(ask({ cluster: ['c1'], ns: ['n1'] })).toEqual([
      [
        'pod',
        'label_values(up{ns=~"$ns", c="$cluster"}, pod)',
        { ns: { all: 'n.*' }, cluster: { values: ['c1'] } },
      ],
    ]);
    expect(ask({ cluster: ['c1'], ns: ['n1'], pod: ['p'] })).toEqual([]);
    // Nothing is asked with a value that isn't known.
    expect(ask({ cluster: null })).toEqual([]);
    expect(planVariables(vs, answers({}), none).variables.map((v) => v.source)).toEqual([]);
    expect(
      planVariables(vs, answers({ cluster: null, ns: null, pod: null }), none).variables.map(
        (v) => v.source,
      ),
    ).toEqual(['cluster', 'ns', 'pod']);
  });

  it('an All of listed values asks with them, or as widely as it can when they aren’t known', () => {
    const chain = [
      variable('ns', 'query', 'label_values(up, ns)', {
        includeAll: true,
        current: { value: '$__all' },
      }),
      variable('pod', 'query', 'label_values(up{ns="$ns"}, pod)'),
    ];
    const asked = (ns: readonly string[] | null) =>
      planVariables(chain, answers({ ns }), none).questions.map((q) => q.vars);
    expect(asked(['b', 'a'])).toEqual([{ ns: { values: ['a', 'b'] } }]);
    const many = Array.from({ length: 201 }, (_, i) => String(i));
    expect(asked(many)).toEqual([{ ns: { all: '.+' } }]);
    expect(asked(null)).toEqual([{ ns: { all: '.+' } }]);
  });

  it('a cycle ends', () => {
    const p = planVariables(
      [
        variable('a', 'query', 'label_values(up{b="$b"}, a)', { current: { value: 'x' } }),
        variable('b', 'query', 'label_values(up{a="$a"}, b)'),
        variable('c', 'query', 'label_values(up{c="$c"}, c)'),
      ],
      answers({ b: ['1'], c: ['1'] }),
      none,
    );
    expect(p.questions).toEqual([]);
    expect(p.variables.map((v) => [v.source, v.def?.kind])).toEqual([
      ['c', undefined],
      ['a', 'custom'],
      ['b', 'query'],
    ]);
  });

  it('names that a board refuses are changed, and stay apart', () => {
    const p = planVariables(
      [
        variable('__x', 'custom', 'a'),
        variable('v_x', 'custom', 'b'),
        variable('a'.repeat(80), 'custom', 'c'),
      ],
      answers({}),
      none,
    );
    expect(p.variables.map((v) => v.def?.name)).toEqual(['v_x', 'v_x_2', `v_${'a'.repeat(58)}`]);
  });
});
