/** Query texts (#888 M5; T07-031): the server plans what the converter writes, and the answer is the source's. */
import { describe, expect, it } from 'vitest';
import {
  convertText,
  duration,
  durationMs,
  fillIn,
  looksLikeLogs,
  NO_MIN_STEP,
  packed,
  rankOf,
  type MinStep,
  type VarPlan,
} from './queries';
import { functionsAround, promShape } from './promShape';
import { closedToValues, scan } from './refs';

const plan = (over: Partial<VarPlan>): VarPlan => ({
  as: 'variable',
  name: 'v',
  value: 'x',
  several: false,
  bare: false,
  empty: false,
  fixed: false,
  ...over,
});
const plans = new Map<string, VarPlan>([
  ['one', plan({ name: 'one', value: 'o.1' })],
  ['many', plan({ name: 'many', value: 'm.1', several: true })],
  ['none', plan({ name: 'none', value: null, several: true, empty: true })],
  ['open', plan({ as: 'open', name: 'open', value: null })],
  ['text', plan({ as: 'text', name: 'text', value: 'a"b.*' })],
  ['num', plan({ name: 'num', value: '5', bare: true })],
  ['nums', plan({ name: 'nums', value: '5', bare: true, several: true })],
  ['old', plan({ name: 'new', value: 'x' })],
]);
const conv = (q: string, lang: 'promql' | 'logql' = 'promql', min: MinStep = NO_MIN_STEP) =>
  convertText(q, lang, plans, min, '/p');
/** A matcher's conversion inside an aggregation, so that no parentheses are added. */
const matcher = (m: string): string =>
  /^sum\(up\{(.*)\}\)$/s.exec(conv(`sum(up{${m}})`).text)?.[1] ?? '?';
const codes = (
  q: string,
  lang: 'promql' | 'logql' = 'promql',
  min: MinStep = NO_MIN_STEP,
): string[] => conv(q, lang, min).notes.map((n) => n.code);

describe('references', () => {
  it('in a matcher', () => {
    const table: [string, string][] = [
      // One value: as it is written.
      ['l="$one"', 'l="$one"'],
      ["l='${one}'", "l='${one}'"],
      ['l=~"$one.*"', 'l=~"$one.*"'],
      ['l="$one:9100"', 'l="$one:9100"'],
      // Several values or All: a regular expression, with fixed text quoted as one.
      ['l="$many"', 'l=~"$many"'],
      ['l!="$many"', 'l!~"$many"'],
      ["l='$many'", 'l=~"$many"'],
      ['l=`$many`', 'l=~"$many"'],
      ['l = "$many"', 'l =~ "$many"'],
      ['l="$many:9100"', 'l=~"$many:9100"'],
      ['l="a.b-${many}x"', 'l=~"a\\\\.b-${many}x"'],
      ['l="$one-$many"', 'l=~"$one-$many"'],
      ['l=~"$many"', 'l=~"$many"'],
      ['l=~`\\d+$many`', 'l=~`\\d+$many`'],
      // Every way to write one.
      ['l=~"[[many]]"', 'l=~"${many}"'],
      ['l=~"${many:regex}|${many:pipe}|${many:raw}"', 'l=~"${many}|${many}|${many}"'],
      // Lists nothing: any value; the source compares a negative matcher with the empty text.
      ['l="$none"', 'l=~"$none"'],
      ['l!="$none"', 'l!=""'],
      ['l!~"$none|a"', 'l!~"|a"'],
      // Nobody knows its values.
      ['l="$open"', 'l=~".*"'],
      ['l="$open:9100"', 'l=~".*:9100"'],
      ['l!="$open"', 'l!=""'],
      // Written in: quoted for the string, and as a pattern only where the source has it as one.
      ['l="$text"', 'l="a\\"b.*"'],
      ['l=~"$text"', 'l=~"a\\"b.*"'],
      ['l="$text$many"', 'l=~"a\\"b\\\\.\\\\*$many"'],
      // Another name on the board; a name that the board doesn't have is plain text, as in the source.
      ['l="$old"', 'l="$new"'],
      ['l="$old-a"', 'l="$new-a"'],
      ['l=~"${old}a"', 'l=~"${new}a"'],
      ['l=~"^a$"', 'l=~"^a$"'],
      ['l=~"$nobody"', 'l=~"\\x24nobody"'],
      ['a="1", l="$many", b="$one"', 'a="1", l=~"$many", b="$one"'],
    ];
    for (const [from, to] of table) expect(matcher(from), from).toBe(to);
  });

  it('where no picked value may stand, the value of now is written in', () => {
    expect(matcher('l=~"[$many]x"')).toBe('l=~"[m.1]x"');
    expect(matcher('l=~"a{$num}"')).toBe('l=~"a{5}"');
    expect(conv('label_replace(sum(x), "a", "$one", "", "")').text).toBe(
      'label_replace(sum(x), "a", "o.1", "", "")',
    );
    expect(codes('label_replace(sum(x), "a", "$one", "", "")')).toEqual(['valueWritten']);
    expect(conv('sum(${many}_total)').text).toBe('sum(m.1_total)');
    expect(conv('sum by ($one) (x)').text).toBe('sum by (o.1) (x)');
    // Numbers and durations may stand there, one at a time.
    expect(conv('topk($num, sum(x) by (a))').text).toBe('topk($num, sum(x) by (a))');
    expect(conv('sum(rate(x[${num}m]))').text).toBe('sum(rate(x[${num}m]))');
    expect(conv('topk($nums, sum(x) by (a))').text).toBe('topk(5, sum(x) by (a))');
    // Without a value the panel can't be written.
    expect(conv('sum($none)').missing).toBe('none');
    expect(conv('sum($open)').missing).toBe('open');
    // In a string the empty text of a variable that lists nothing is one.
    expect(conv('label_replace(sum(x), "a", "$none", "", "")').text).toContain('"a", ""');
  });

  it('in comments and escapes', () => {
    expect(conv('sum(x) # of $many\n+ 1').text).toBe('sum(x) # of many\n+ 1');
    expect(conv('label_replace(sum(x), "a", "$1 ${1}", "b", "(.*)")').text).toContain('"$1 ${1}"');
  });

  it('in log queries', () => {
    const table: [string, string][] = [
      ['{a="$many"} |= "$many"', '{a=~"$many"} |~ "$many"'],
      ['{a="b"} != "$many" | json | l="$many"', '{a="b"} !~ "$many" | json | l=~"$many"'],
      ['{a="b"} |= "a.$many"', '{a="b"} |~ "a\\\\.$many"'],
      ['{a="b"} | json x="$one"', '{a="b"} | json x="o.1"'],
      ['{a="b"} |~ `$text`', '{a="b"} |~ "a\\"b.*"'],
      ['sum(rate({a="b"}[$num]))', 'sum(rate({a="b"}[5]))'],
      ['{a="b"} | line_format "{{.x}} $one"', '{a="b"} | line_format "{{.x}} o.1"'],
    ];
    for (const [from, to] of table) expect(conv(from, 'logql').text, from).toBe(to);
  });

  it('without the comments of a log query, which the server refuses', () => {
    expect(conv('{a="#1"} # $many\n|= "x" # y', 'logql').text).toBe('{a="#1"} \n|= "x" ');
  });

  it('macros', () => {
    expect(conv('sum(count_over_time({a="b"}[$__auto]))', 'logql').text).toBe(
      'sum(count_over_time({a="b"}[$__interval]))',
    );
    expect(conv('sum(increase(x[$__range]))')).toMatchObject({
      text: 'sum(increase(x[$__range]))',
      notes: [],
    });
    expect(codes('sum(x) * $__interval_ms')).toEqual(['macro']);
    expect(codes('sum(rate({a="b"}[$__rate_interval]))', 'logql')).toEqual(['logWindow']);
  });
});

it('a bare selector is put in parentheses, whatever its name, and a comment does not swallow the last one', () => {
  for (const q of [
    'up',
    'x_total{a="b"}',
    '{__name__="x"}',
    'x offset 5m',
    ' x ',
    'x{a=~"$many"} # all',
  ]) {
    expect(conv(q).text, q).toMatch(/^\([^]*\n\)$/);
    expect(codes(q), q).toContain('bareSelector');
  }
  for (const q of ['rate(x[5m])', 'x + y', 'sum(x)', '-x', '5', 'x[5m]', 'x{'])
    expect(codes(q), q).not.toContain('bareSelector');
  expect(conv('{a="b"}', 'logql').text).toBe('{a="b"}');
});

describe('min steps', () => {
  const step = (
    q: string,
    query: number | null,
    panel: number | null,
    factor = 1,
  ): [string, string[]] => {
    const r = conv(q, 'promql', { query, panel, factor });
    return [r.text, r.notes.map((n) => `${n.level} ${n.code}`)];
  };
  const [rate, inc, int] = [
    'rate(x[$__rate_interval])',
    'increase(x[$__rate_interval])',
    'rate(x[$__interval])',
  ];

  it('of a query: the source has a window of four of them', () => {
    expect(step(rate, 60_000, null)).toEqual(['rate(x[4m])', ['approximated minStepRate']]);
    expect(step(rate, 60_000, 30_000)).toEqual(['rate(x[4m])', ['approximated minStepRate']]);
    // At one scrape both are the same; under it the source's is shorter.
    expect(step(rate, 15_000, null)).toEqual([rate, []]);
    expect(step(rate, 5_000, null)).toEqual([rate, ['approximated minStepWindow']]);
  });

  it('of a panel: the macro stays, for its window grows as the source’s does', () => {
    expect(step(rate, null, 60_000)).toEqual([rate, ['approximated minStepRateLeft']]);
    expect(step(rate, null, 120_000)).toEqual([rate, ['approximated minStepWindow']]);
    expect(step(inc, null, 60_000)).toEqual([inc, ['approximated minStepWindow']]);
    expect(step(rate, null, 15_000)).toEqual([rate, []]);
  });

  it('with $__interval it is written in; without a macro it is only a step', () => {
    expect(step(int, null, 600_000)).toEqual(['rate(x[10m])', ['approximated minStepInterval']]);
    expect(step(int, 90_000, 600_000)).toEqual(['rate(x[90s])', ['approximated minStepInterval']]);
    expect(step('sum(x)', 60_000, null)).toEqual(['sum(x)', ['info minStepDropped']]);
    expect(step(int, null, null)).toEqual([int, []]);
    expect(step(int, null, null, 2)).toEqual([int, ['approximated stepFactor']]);
    expect(step('sum(x)', null, null, 2)).toEqual(['sum(x)', ['info minStepDropped']]);
  });

  it('durations', () => {
    expect(['1m', '>=10s', '1h30m', '90', '500ms', '', 'auto', '0s', '$x'].map(durationMs)).toEqual(
      [60_000, 10_000, 5_400_000, 90_000, 500, null, null, null, null],
    );
    expect([240_000, 90_000, 86_400_000, 500].map(duration)).toEqual(['4m', '90s', '1d', '500ms']);
  });
});

it('a top-k is ranked at every step, as in the source', () => {
  expect(rankOf('topk(5, x)', 'promql')).toEqual({ rankBy: 'step' });
  expect(rankOf('sum(x{a="topk"})', 'promql')).toEqual({});
  expect(rankOf('topk(5, sum(rate({a="b"}[1m])))', 'logql')).toEqual({});
});

describe('what a text says of its result', () => {
  it('its labels, when it is certain', () => {
    const table: [string, string[] | null][] = [
      ['sum by (a, b) (x)', ['a', 'b']],
      ['sum(x) by (a)', ['a']],
      ['sum(x)', []],
      ['sum(x) without (a)', null],
      ['x', null],
      ['topk(5, sum by (a) (x))', ['a']],
      ['sort_desc(sum by (a) (x)) / 2', ['a']],
      ['sum by (a) (x) / sum by (a) (y)', ['a']],
      ['sum by (a, b) (x) / on (a) group_left sum by (a) (y)', ['a', 'b']],
      ['sum by (a, b) (x) / on (a) group_left (c) y', ['a', 'b', 'c']],
      ['x * on (a) y', ['a']],
      ['x / ignoring (b) y', null],
      ['sum by (a, b) (x) / ignoring (b) sum by (a) (y)', ['a']],
      ['histogram_quantile(0.9, sum by (le, a) (rate(x[5m])))', ['a']],
      ['label_replace(sum by (a) (x), "b", "$1", "a", "(.*)")', ['a', 'b']],
      ['count_values by (a) ("v", x)', ['a', 'v']],
      ['sum by (a) (x) or sum by (b) (y)', ['a', 'b']],
      ['sum by (a) (x) unless y', ['a']],
      ['-sum by (a) (x)', ['a']],
      ['round(sum by (a) (x), 0.1)', ['a']],
      ['rate(x[5m])', null],
      ['sum(((', null],
      ['topk($n, sum by (a) (x{b="$c"}))', ['a']],
    ];
    for (const [q, labels] of table) expect(promShape(q).labels, q).toEqual(labels);
  });

  it('whether it is a scalar', () => {
    for (const q of ['5', 'time()', 'time() - 5 * pi()', 'scalar(sum(x)) / 2', '-(3)'])
      expect(promShape(q).scalar, q).toBe(true);
    for (const q of ['x', 'vector(1)', 'time() - x', 'sum(x) > 5'])
      expect(promShape(q).scalar, q).toBe(false);
  });

  it('the function around a range', () => {
    const f = (q: string): string => functionsAround(q, [q.indexOf('$')])[0] ?? '';
    expect(f('sum(increase(x{a=")("}[$__rate_interval]))')).toBe('increase');
    expect(f('rate (x[$i])')).toBe('rate');
    expect(f('max_over_time(rate(x[5m])[1h:$i])')).toBe('max_over_time');
  });

  it('whether it is of logs', () => {
    for (const q of [
      '{a="b"}',
      '{a="b"} |= "x"',
      'sum(count_over_time({a="b"}[5m]))',
      'rate({a="b"} | json [5m])',
    ])
      expect(looksLikeLogs(q).logs, q).toBe(true);
    for (const q of ['up{a="b"}', '{__name__="x"}', 'sum(rate(x{a="} |= "}[5m]))'])
      expect(looksLikeLogs(q).logs, q).toBe(false);
  });
});

it('a packed query keeps its text, its legend and its source apart', () => {
  expect(packed('sum(x) # all', 'a "b"', 'A')).toBe(
    'label_replace(label_replace((sum(x) # all\n), "import_name", "a \\"b\\"", "", ""), "import_ref", "A", "", "")',
  );
  const q = packed('sum by (a, b) (x)', '{{a}}: {{ b }}!', 'B');
  expect(q).toBe(
    'label_replace(label_replace(label_join(label_replace(label_join((sum by (a, b) (x)\n), "import_name", "", "import_name", "a"), "import_name", "\\x24{1}: ", "import_name", "(.*)"), "import_name", "", "import_name", "b"), "import_name", "\\x24{1}!", "import_name", "(.*)"), "import_ref", "B", "", "")',
  );
  expect(promShape(q).labels).toEqual([
    'a',
    'b',
    'import_name',
    'import_name',
    'import_name',
    'import_name',
    'import_ref',
  ]);
  expect(packed('time()', 'now', 'C')).toContain('(vector(time()\n)');
});

it('plain texts are filled in with what is known', () => {
  expect(fillIn('$one of ${many:raw}, $none and $1 or $nobody', plans)).toEqual({
    text: 'o.1 of m.1, $none and $1 or $nobody',
    filled: ['one', 'many'],
    left: ['none', 'nobody'],
  });
});

it('the scan sees what the server’s does', () => {
  const s = scan('sum(x{a="$v", b!~\'${w}\'}[$i]) # $c', 'promql');
  expect(s.refs.map((r) => [r.name, r.place])).toEqual([
    ['v', 'eq'],
    ['w', 're'],
    ['i', 'top'],
    ['c', 'comment'],
  ]);
  expect(s.strings.map((q) => [q.label, q.op?.text])).toEqual([
    ['a', '='],
    ['b', '!~'],
  ]);
  // An escaped quote doesn't end a string, and a $ after a backslash is none.
  expect(scan('x{a="\\"$v", b="\\$w"}', 'promql').refs.map((r) => r.name)).toEqual(['v']);
  for (const [before, closed] of [
    ['a', false],
    ['[a', true],
    ['[a]', false],
    ['[]', true],
    ['[^]a]', false],
    ['a{', true],
    ['a{2}', false],
    ['\\', true],
    ['\\\\', false],
    ['\\Qa', true],
    ['\\Qa\\E', false],
    ['(', false],
  ] as const) {
    expect(closedToValues(before), before).toBe(closed);
  }
});
