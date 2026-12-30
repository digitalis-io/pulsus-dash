import { describe, expect, it } from 'vitest';
import type { components } from '../../../api/gen/schema';
import {
  boxNotice,
  levelValues,
  nearestNames,
  readBox,
  type KnownField,
  type KnownFields,
} from './box';
import { editQuery } from './edit';

const field = (
  name: string,
  source: KnownField['source'],
  type: KnownField['type'] = 'string',
  lines = 100,
  values: string[] = [],
): KnownField => ({
  name,
  source,
  type,
  lines,
  parsers: source === 'line' ? ['json'] : [],
  values: values.map((value) => ({ value })),
});
const KNOWN: KnownFields = {
  complete: true,
  level: { field: 'detected_level', source: 'metadata', parsers: [] },
  fields: [
    field('detected_level', 'metadata', 'string', 100, ['info', 'ERROR', 'err']),
    field('app', 'label'),
    field('status', 'line', 'int'),
    field('status', 'metadata', 'int', 3),
    field('later', 'metadata', 'int', 3),
    field('later', 'label', 'int', 30),
    field('twice', 'metadata'),
    field('TWICE', 'metadata'),
    field('took', 'line', 'duration'),
    field('upstream', 'line'),
    field('user_id', 'line'),
    field('http_route', 'line'),
  ],
};

/** Each word as it was taken: `as: what`. */
const read = (text: string, known: KnownFields | null = KNOWN) => {
  const r = readBox(text, known);
  if (r.kind === 'query') return `query: ${r.text}`;
  return r.items.map((i) => {
    const sign = 'not' in i && i.not ? '-' : '';
    switch (i.as) {
      case 'text':
        return `${sign}text: ${i.text}${i.because === null ? '' : ` (${[i.because, ...i.near].join(' ')})`}`;
      case 'field':
        return `${sign}${i.field.source} ${i.field.name}: ${i.values.join('; ')}${i.anyCase ? ' (any case)' : ''}`;
      case 'range':
        return `${i.field.name}: ${i.bound.op}${i.bound.value}`;
      case 'unknown':
        return `unknown: ${i.name}, near ${i.near.join('; ')}`;
      case 'no-range':
        return `no range, but ${i.instead}`;
      case 'conflict':
        return `conflict: ${i.text}`;
      default:
        return `${i.as}: ${i.name}`;
    }
  });
};
const run = (box: string, query = '{app="shop"}') => {
  const r = readBox(box, KNOWN);
  if (r.kind === 'query') return r.text;
  const e = editQuery(query, r.edits);
  return e.ok ? e.text : e.reason;
};

describe('unit:logql-reader box', () => {
  it('leaves out a slash before a filter: the key to the box, typed into it', () => {
    expect(read('/level:error timeout')).toEqual([
      'metadata detected_level: error; err (any case)',
      'text: timeout',
    ]);
    expect(read(' /-app:"a b"')).toEqual(['-label app: a b']);
    expect(read('/took:>1s')).toEqual(['took: >1s']);
    expect(read('/statuscode:ok')).toEqual(['unknown: statuscode, near status']);
    expect(read('/level:error', null)).toEqual(['no-fields: level']);
    expect(run('/level:error')).toBe('{app="shop"} | detected_level=~"(?i)error|err"');
  });

  it('keeps a slash of a path, and one that is not the first', () => {
    for (const path of [
      '/api/v1',
      '/level',
      '/level:',
      '/api/v1:80',
      '/level:error/x',
      '//level:x',
    ]) {
      expect(read(path)).toEqual([`text: ${path}`]);
    }
    expect(read('/colour:red')).toEqual(['text: /colour:red (no-field)']);
    expect(read('"/level:error"')).toEqual(['text: /level:error']);
    expect(read('timeout /level:error')).toEqual(['text: timeout', 'text: /level:error']);
  });

  it('takes the answer of the API as it is', () => {
    const answer: Pick<components['schemas']['LogqlFieldsResponse'], 'fields' | 'level'> = {
      fields: [
        {
          name: 'a',
          source: 'line',
          parsers: ['json'],
          type: 'int',
          lines: 1,
          distinct: 1,
          values: [],
        },
      ],
      level: { field: 'b', source: 'line', parsers: ['json'], lines: 1 },
    };
    const known: KnownFields = { ...answer, complete: true };
    expect(read('a:1', known)).toEqual(['line a: 1']);
  });

  it.each<[string, string, string[] | string]>([
    ['words', 'timeout  payments', ['text: timeout', 'text: payments']],
    ['a text in quotes', '"connection refused" x', ['text: connection refused', 'text: x']],
    [
      'quotes in quotes',
      String.raw`"say \"hi\" C:\new \\"`,
      [String.raw`text: say "hi" C:\new ` + '\\'],
    ],
    ['quotes not closed yet', '"connection ref', ['text: connection ref']],
    ['quotes within a word', 'a"b 5" "a"b', ['text: a"b', 'text: 5"', 'text: "a"b']],
    ['nothing in quotes', '"" x', ['text: x']],
    ['words left out', '-debug -"health check"', ['-text: debug', '-text: health check']],
    [
      'a minus that leaves nothing out',
      '-5 --force - -',
      ['text: -5', 'text: --force', 'text: -', 'text: -'],
    ],

    ['a field', 'upstream:payments', ['line upstream: payments']],
    ['a field left out', '-app:web', ['-label app: web']],
    ['several values', 'app:a,"b, c",d', ['label app: a; b, c; d']],
    ['a value in quotes', 'upstream:"a b" x', ['line upstream: a b', 'text: x']],
    ['a value with a colon', 'upstream:db:5432', ['line upstream: db:5432']],
    ['the source that more lines have', 'status:500', ['line status: 500']],
    ['the same, listed last', 'later:1', ['label later: 1']],
    ['another case', 'Status:500', ['line status: 500']],
    ['another case, of two', 'Twice:x', ['unknown: Twice, near twice; TWICE']],
    ['dots for lines', 'http.route:/pay', ['line http_route: /pay']],
    [
      'the level, as the lines write it',
      'level:error',
      ['metadata detected_level: error; err (any case)'],
    ],
    ['a level no line has', '-level:WARN', ['-metadata detected_level: warn; warning (any case)']],
    ['a level of its own', 'level:verbose', ['metadata detected_level: verbose (any case)']],
    [
      'the level by its field’s name',
      'detected_level:Error',
      ['metadata detected_level: error; err (any case)'],
    ],
    ['a comparison of levels', 'level:>=warn', ['text: level:>=warn (no-number)']],
    ['numbers above', 'status:>=500', ['status: >=500']],
    ['numbers not above', '-status:>500', ['no range, but status:<=500']],
    ['a duration', 'took:<1.5s', ['took: <1.5s']],

    [
      'an address',
      'https://example.test/a?b=c:d',
      ['text: https://example.test/a?b=c:d (address)'],
    ],
    [
      'a time',
      '14:05 14:05:33.120 2026-12-29T10:00:00Z',
      ['text: 14:05', 'text: 14:05:33.120', 'text: 2026-12-29T10:00:00Z'],
    ],
    [
      'a host and a port',
      'localhost:8080 10.0.0.1:80',
      ['text: localhost:8080 (no-field)', 'text: 10.0.0.1:80'],
    ],
    ['a name in code', 'std::string', ['text: std::string']],
    ['a word with a colon', 'Error: x', ['text: Error: (no-field)', 'text: x']],
    ['no such field', 'colour:red,blue', ['text: colour:red,blue (no-field)']],
    ['no such field, quotes', 'colour:"dark red"', ['text: colour:"dark red" (no-field)']],
    [
      'a comparison of words',
      'upstream:>5 status:>x status:>10s',
      [
        'text: upstream:>5 (no-number)',
        'text: status:>x (no-number)',
        'text: status:>10s (no-number)',
      ],
    ],
    ['a field like another', 'statuscode:500', ['text: statuscode:500 (no-field status)']],
    [
      'a host like a field',
      'apphost:8080 user@host:22',
      ['text: apphost:8080 (no-field app)', 'text: user@host:22 (no-field)'],
    ],
    ['a word for a field like another', 'statuscode:ok', ['unknown: statuscode, near status']],
    ['a number for a field', 'app:8080', ['label app: 8080']],
    [
      'a path of one letter',
      'c:\\Users\\x C:/tmp',
      ['text: c:\\Users\\x (address)', 'text: C:/tmp (address)'],
    ],
    ['a slip', 'upstraem:x', ['unknown: upstraem, near upstream']],
    ['a field without a value', 'status: 500', ['no-value: status', 'text: 500']],
    ['only commas', 'status:,', ['no-value: status']],
    ['a sign without a number', 'status:>', ['no-value: status']],

    ['a query', ' {app="shop"} |= "x" ', 'query: {app="shop"} |= "x"'],
    ['a query being typed', '{', 'query: {'],
    ['an empty selector', '{}', 'query: {}'],
    ['a piece of JSON', '{"a": 1}', ['text: {"a":', 'text: 1}']],
    ['a query that counts', 'sum(rate({app="shop"}[5m]))', 'query: sum(rate({app="shop"}[5m]))'],
    ['words like a function', 'rate (x) {y}', ['text: rate', 'text: (x)', 'text: {y}']],
  ])('takes %s', (_name, text, want) => {
    expect(read(text)).toEqual(want);
  });

  it('guesses nothing while the fields aren’t loaded', () => {
    expect(read('timeout status:500 http://x a::b', null)).toEqual([
      'text: timeout',
      'no-fields: status',
      'text: http://x (address)',
      'text: a::b',
    ]);
    const r = readBox('status:500 x', null);
    expect(r.kind === 'search' && r.edits).toEqual([{ do: 'text', values: ['x'] }]);
  });

  it('turns the words into edits', () => {
    expect(run('timeout -debug upstream:payments')).toBe(
      '{app="shop"} |= "timeout" != "debug" | json | upstream="payments"',
    );
    expect(run('level:error app:web')).toBe('{app="web"} | detected_level=~"(?i)error|err"');
    expect(run('-level:trace')).toBe('{app="shop"} | detected_level!~"(?i)trace"');
    expect(run('status:500 status:502 -upstream:a,b')).toBe(
      '{app="shop"} | json | status=~"500|502" | upstream!~"a|b"',
    );
    expect(run('status:>=500 status:<600')).toBe(
      '{app="shop"} | json | status>=500 and status<600',
    );
    expect(run('slow app:web', '')).toBe('{app="web"} |= "slow"');
    expect(run('statuscode:ok')).toBe('{app="shop"}');
    expect(run('statuscode:500')).toBe('{app="shop"} |= "statuscode:500"');
  });

  it('tells what it didn’t take as it may have been meant', () => {
    const notices = (text: string, known: KnownFields | null = KNOWN) => {
      const r = readBox(text, known);
      return r.kind === 'query' ? [] : r.items.map(boxNotice);
    };
    expect(notices('statuscode:x status: colour:red http://x status:>x timeout status:5')).toEqual([
      'There is no field statuscode. Did you mean status?',
      'Which status? Write a value after the colon.',
      '“colour:red” is searched for as text: there is no field colour.',
      '“http://x” is searched for as text: it is an address or a path.',
      '“status:>x” is searched for as text: status can’t be compared with that.',
      null,
      null,
    ]);
    expect(notices('statuscode:x', { ...KNOWN, complete: false })).toEqual([
      'No field statuscode was found in the lines looked at. Did you mean status?',
    ]);
    expect(notices('status:1', null)).toEqual([
      'The fields aren’t known yet, so status can’t be looked up.',
    ]);
  });

  it('keeps all that is asked of one field, or says what can’t be', () => {
    expect(run('status:404 status:>=500')).toBe(
      '{app="shop"} | json | status="404" or status>=500',
    );
    expect(run('status:>=500 status:<600 status:404 -status:503')).toBe(
      '{app="shop"} | json | status="404" or (status>=500 and status<600) | status!="503"',
    );
    expect(run('status:>=500 status:>400')).toBe(
      '{app="shop"} | json | status>=500 and status>400',
    );
    expect(run('status:500,502 -status:500')).toBe('{app="shop"} | json | status="502"');
    expect(run('status:500 -status:404')).toBe('{app="shop"} | json | status="500"');
    expect(run('level:info,error -level:err')).toBe(
      '{app="shop"} | detected_level=~"(?i)info|informational|notice"',
    );
    for (const box of [
      'status:500 -status:500',
      'timeout -timeout',
      'level:ERROR -level:err',
      'status:>500 status:<400',
      'took:>1m took:<=1000ms',
      'status:>5 status:<=5',
      'status:<=5 status:>5',
    ]) {
      const r = readBox(`${box} x`, KNOWN);
      if (r.kind === 'query') throw new Error(box);
      expect([box, r.items.map((i) => i.as)]).toEqual([box, ['conflict', 'conflict', 'text']]);
      expect(r.edits).toEqual([{ do: 'text', values: ['x'] }]);
    }
    const said = (box: string) => {
      const r = readBox(box, KNOWN);
      return r.kind === 'query' ? [] : r.items.map(boxNotice);
    };
    expect(said('status:500 -status:500')[0]).toBe(
      '“status:500” isn’t used: with the rest of the box no line could pass.',
    );
    expect(said('-status:>500')).toEqual([
      '“-status:>500” isn’t used. Write status:<=500: lines without status have neither.',
    ]);
  });

  it('takes no comparison for a value', () => {
    expect(read('status:500,>600 status:500,">600" status:>600,500')).toEqual([
      'text: status:500,>600 (no-number)',
      'line status: 500; >600',
      'text: status:>600,500 (no-number)',
    ]);
  });

  it('asks nothing twice, and tells the ends of a range apart', () => {
    const edits = (box: string) => {
      const r = readBox(box, KNOWN);
      return r.kind === 'query' ? null : r.edits;
    };
    const status = { name: 'status', source: 'line', parsers: ['json'] };
    expect(edits('status:500 -status:502')).toEqual([
      { do: 'only', field: status, values: ['500'] },
    ]);
    for (const box of ['status:>=5 status:>5 status:<=5', 'status:>5 status:>=5 status:<=5'])
      expect([box, edits(box)]).toEqual([box, []]);
    expect(edits('status:>=5 status:<=5')).toHaveLength(1);
  });

  it('finds a number as the server lists it too', () => {
    const known: KnownFields = {
      complete: true,
      fields: [
        field('ratio', 'line', 'float'),
        { ...field('own', 'line', 'float'), parsers: ['logfmt'] },
      ],
    };
    expect(read('ratio:1.50,2.00,1.5,10 own:1.50', known)).toEqual([
      'line ratio: 1.50; 1.5; 2.00; 2.0; 10; 10.0',
      'line own: 1.50',
    ]);
  });

  it('says when a text that looks like a query is searched for', () => {
    const notice = (box: string) => {
      const r = readBox(box, KNOWN);
      return r.kind === 'query' ? 'query' : r.notice === null ? null : r.items[0]?.as;
    };
    for (const box of [
      '{"level":"error","msg":"bo',
      '{"a":1}\n{"a":2}',
      "{'a': 1}",
      '{Name:foo Age:3}',
      '{ "a b" : 1 }',
      '{a=1, b=2}',
      '{app}',
      '# why\n{app="x"}',
    ]) {
      expect([box, notice(box)]).toEqual([box, 'text']);
    }
    for (const box of [
      '{',
      '{}',
      '{ app',
      '{app=',
      '{app=~"x',
      '{app="x" foo',
      '{ app = `x`} | nonsense',
      '{app!',
    ]) {
      expect([box, notice(box)]).toEqual([box, 'query']);
    }
    expect(notice('timeout')).toBeNull();
    expect(notice('#5 failed')).toBeNull();
  });

  it('ranks like names', () => {
    const names = ['status', 'status_text', 'state', 'user_id', 'request_id', 'ip', 'host'];
    expect(nearestNames('statusCode', names)).toEqual(['status']);
    expect(nearestNames('stauts', names)).toEqual(['status', 'state']);
    expect(nearestNames('statustext', names)).toEqual(['status_text', 'status']);
    expect(nearestNames('user', names)).toEqual(['user_id']);
    expect(nearestNames('id', names)).toEqual([]);
    expect(nearestNames('text', names)).toEqual(['status_text']);
    expect(nearestNames('ipp', names)).toEqual([]);
    expect(nearestNames('localhost', ['host'])).toEqual([]);
    expect(nearestNames('x'.repeat(5000), names)).toEqual([]);
  });

  it('knows how lines write a level', () => {
    expect(levelValues('ERR')).toEqual(['error', 'err']);
    expect(levelValues('fatal')).toContain('critical');
    expect(levelValues('Verbose')).toEqual(['verbose']);
  });
});
