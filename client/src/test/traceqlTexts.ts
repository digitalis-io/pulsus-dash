/** Made-up TraceQL for property tests: what controls ask for, queries as people write them, and any mix of tokens. */
import type { Field } from '../traces/query/field';
import type { Condition, Count, Measure } from '../traces/query/read';
import { areAlike, type Value } from '../traces/query/value';

type Random = () => number;
export const pick = <T>(r: Random, from: readonly T[]): T =>
  from[Math.floor(r() * from.length)] as T;
export const some = <T>(r: Random, least: number, most: number, one: () => T): T[] =>
  Array.from({ length: least + Math.floor(r() * (most - least + 1)) }, one);

const KEYS = [
  'region',
  'attempt',
  'note',
  'hall.no',
  'a b',
  'a-b/c',
  'ratio',
  'big',
  'ok',
  'why',
  'é"\\',
  '$HOME',
  '1st',
];
const TEXTS = [
  'north',
  'north-2',
  'south',
  '',
  '1',
  '7',
  'true',
  'nil',
  'error',
  '5ms',
  'a|b',
  'a.b',
  'say "hi"',
  'C:\\temp',
  'two\nlines',
  'x`y',
  '$HOME',
  '${x}',
  '} && {',
  '(b)',
  '\u0001\u007f',
  'é🚀',
  '.*',
  ' ',
  '//',
];
const NUMBERS = ['1', '2', '7', '-3', '0', '9007199254740993'];
const FLOATS = ['0.5', '-0.25', '1', '1000000000000000000000', '0.0000001'];
const TIMES = ['0s', '1us', '604ms', '2.84s', '1m', '25h', '1.500005ms', '90061.5s'];
const NAMES = ['GET /a.b', 'GET /aXb', 'read', 'read (all)', 'a|b', 'alone'];

const field = (r: Random): Field => ({
  scope: pick(r, ['resource', 'span', 'event', 'scope', 'any'] as const),
  key: pick(r, KEYS),
});
const text = (value: string): Value => ({ type: 'string', value });

const anyValue = (r: Random): Value =>
  pick<() => Value>(r, [
    () => text(pick(r, TEXTS)),
    () => ({ type: 'int', value: pick(r, NUMBERS) }),
    () => ({ type: 'float', value: pick(r, FLOATS) }),
    () => ({ type: 'bool', value: pick(r, ['true', 'false']) }),
  ])();

/** Values, each once. */
const several = (r: Random, one: () => Value | null): (Value | null)[] => {
  const out = new Map<string, Value | null>();
  for (const v of some(r, 1, 3, one)) out.set(JSON.stringify(v), v);
  return [...out.values()];
};

/** What a control may ask for, each value in its one form. */
export function anyCondition(r: Random): Condition {
  const not = r() < 0.4;
  const bound = (of: () => Value) => ({ value: of(), closed: r() < 0.5 });
  const size = (): Value =>
    pick<Value>(r, [
      { type: 'int', value: pick(r, NUMBERS) },
      { type: 'float', value: pick(r, FLOATS) },
    ]);
  const range = (f: Field, of: () => Value): Condition => {
    const [min, max] = [bound(of), bound(of)];
    return { kind: 'range', field: f, ...pick(r, [{ min }, { max }, { min, max }]) };
  };
  return pick<() => Condition>(r, [
    () => ({ kind: 'first' }),
    () => {
      const values = several(r, () => (r() < 0.2 ? null : anyValue(r)));
      // Another one than a text and a number can't be asked for.
      return { kind: 'is', field: field(r), not: not && areAlike(values), values };
    },
    () => ({
      kind: 'is',
      field: { intrinsic: pick(r, ['name', 'rootName'] as const) },
      not,
      values: several(r, () => text(pick(r, NAMES))),
    }),
    () => ({
      kind: 'is',
      field: { intrinsic: 'status' },
      not,
      values: several(r, () => ({ type: 'keyword', value: pick(r, ['error', 'ok', 'unset']) })),
    }),
    () => ({
      kind: 'is',
      field: { intrinsic: 'kind' },
      not,
      values: several(r, () => ({
        type: 'keyword',
        value: pick(r, ['server', 'client', 'producer', 'consumer', 'internal', 'unspecified']),
      })),
    }),
    () => ({
      kind: 'contains',
      field: r() < 0.5 ? field(r) : { intrinsic: 'name' },
      not,
      text: pick(
        r,
        TEXTS.filter((x) => x !== ''),
      ),
    }),
    () =>
      range({ intrinsic: pick(r, ['duration', 'trace:duration'] as const) }, () => ({
        type: 'duration',
        value: pick(r, TIMES),
      })),
    () => range(field(r), size),
  ])();
}

export function anyCount(r: Random): Count {
  const of = (): Field => (r() < 0.5 ? { intrinsic: 'duration' } : field(r));
  const measure = pick<() => Measure>(r, [
    () => ({ of: pick(r, ['rate', 'count'] as const) }),
    () => ({ of: pick(r, ['sum', 'avg', 'min', 'max', 'histogram'] as const), field: of() }),
    () => ({
      of: 'quantile',
      field: of(),
      at: some(r, 1, 3, () => pick(r, [0, 0.5, 0.95, 0.999, 1])),
    }),
  ])();
  return {
    measure,
    by: some(r, 0, 3, () =>
      r() < 0.3 ? { intrinsic: pick(r, ['name', 'kind', 'status'] as const) } : field(r),
    ),
    keep: r() < 0.5 ? null : { which: pick(r, ['top', 'bottom'] as const), n: pick(r, [1, 5, 20]) },
  };
}

const SPACES = ['', '', ' ', '  ', '\n  ', '\t'];

/** A condition as someone may type it: other spellings, spaces, brackets, and forms that no control has. */
function typedCondition(r: Random, depth: number): string {
  const s = () => pick(r, SPACES);
  const join = (...x: string[]) => x.map((y) => y + s()).join('');
  const own = pick(r, [
    '.region',
    'span.region',
    'resource."a b"',
    'span.a-b/c',
    '.attempt',
    'span.attempt',
    'resource.hall.no',
    'resource."region"',
    '.ratio',
    'event.why',
    '.note',
  ]);
  return pick(r, [
    () =>
      join(
        own,
        pick(r, ['=', '!=']),
        pick(r, [
          '"north"',
          '`north`',
          '"\\x6eorth"',
          '1',
          '"1"',
          '1.0',
          '.5',
          '-3',
          '007',
          'true',
          'nil',
          '"$HOME"',
          '""',
        ]),
      ),
    () =>
      join(
        own,
        pick(r, ['=~', '!~']),
        pick(r, [
          '"north|south"',
          '"north.*"',
          '`.*orth.*`',
          '"(?s).*l.*"',
          '"nor[t]h"',
          '"a\\\\|b"',
          '"$region"',
          '"two|"',
        ]),
      ),
    () => join(own, pick(r, ['>', '>=', '<', '<=']), pick(r, ['0', '1', '-3', '0.5', '.25'])),
    () =>
      join(
        pick(r, ['duration', 'span:duration', 'trace:duration', 'traceDuration']),
        pick(r, ['>', '>=', '<', '<=', '=', '!=']),
        pick(r, ['604ms', '1h30m', '1.5s', '.5ms', '1000us', '60s']),
      ),
    () =>
      join(
        pick(r, ['status', 'span:status']),
        pick(r, ['=', '!=']),
        pick(r, ['error', 'ok', 'unset']),
      ),
    () =>
      join(
        pick(r, ['kind', 'span:kind']),
        pick(r, ['=', '!=']),
        pick(r, ['server', 'client', 'internal']),
      ),
    () =>
      join(
        pick(r, ['name', 'span:name', 'rootName', 'trace:rootName', 'statusMessage']),
        pick(r, ['=', '!=', '=~', '!~']),
        pick(r, ['"read"', '"GET /a.b"', '`read|b`', '"read.*"']),
      ),
    () => join('nestedSetParent', pick(r, ['<', '=', '>']), pick(r, ['0', '-1', '1'])),
    () => 'true',
    () => (depth < 2 ? `(${typedConditions(r, depth + 1)})` : 'true'),
  ])();
}

const typedConditions = (r: Random, depth: number): string =>
  some(r, 1, 3, () => typedCondition(r, depth)).reduce(
    (a, b) => `${a} ${r() < (depth === 0 ? 0.15 : 0.5) ? '||' : '&&'}${pick(r, SPACES)}${b}`,
  );

const typedTail = (r: Random): string =>
  pick(r, [
    () => '| rate()',
    () => '|count_over_time( ) by(name,resource."a b")|topk( 5 )',
    () => '| quantile_over_time(duration, .5, 0.95) by (.region)',
    () => '| histogram_over_time(span:duration)',
    () => '| select(name, .region)',
    () => '| avg_over_time(span.attempt) | bottomk(3)',
  ])();

/** A query that someone may have typed; the source may refuse it all the same. */
export const typedQuery = (r: Random): string =>
  [
    some(r, 1, r() < 0.3 ? 3 : 1, () =>
      r() < 0.1 ? '{}' : `{${pick(r, SPACES)}${typedConditions(r, 0)}}`,
    ).join(pick(r, [' && ', '&&'])),
    r() < 0.4 ? pick(r, SPACES) + typedTail(r) : '',
  ].join('');

/** A query about the first steps of requests, with anything after its braces. */
export function firstQuery(r: Random): string {
  const more = some(r, 0, 2, () =>
    pick(r, [' && duration > 604ms', ' && duration<=60s', ` && ${typedCondition(r, 1)}`]),
  );
  const own = `{ nestedSetParent < 0${more.join('')} }`;
  const query =
    r() < 0.3 ? pick(r, [`${own} && { .region = "south" }`, `{ .region != nil } && ${own}`]) : own;
  return r() < 0.5
    ? query
    : `${query} ${pick(r, [typedTail(r), '| count() > 2', '| avg(duration) > 1s'])}`;
}

const PIECES = [
  '{',
  '}',
  '{ ',
  ' }',
  '(',
  ')',
  '&&',
  '||',
  '|',
  '>>',
  '!',
  '=',
  '!=',
  '=~',
  '<',
  '"',
  '`',
  '\\',
  '"a"',
  '`b`',
  '.a',
  'span.b',
  'resource.',
  'name',
  'status',
  'error',
  'nil',
  '1',
  '-',
  '5ms',
  '$x',
  '${y}',
  '//',
  '/*',
  '#',
  "'",
  'é',
  '\n',
  ' ',
  ',',
  'by',
  'rate()',
  'topk(1)',
  'nestedSetParent',
  '< 0',
];

/** Any text: a query cut off or with something put in, or a heap of pieces. */
export function anyText(r: Random): string {
  if (r() < 0.3) return some(r, 0, 12, () => pick(r, PIECES)).join(pick(r, ['', ' ']));
  const q = typedQuery(r);
  if (r() < 0.4) return q;
  const at = Math.floor(r() * (q.length + 1));
  return r() < 0.5 ? q.slice(0, at) : q.slice(0, at) + pick(r, PIECES) + q.slice(at);
}
