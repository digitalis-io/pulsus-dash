/** Made-up LogQL texts for property tests: queries as people write them, cut off anywhere, and any mix of tokens. */
type Random = () => number;

const pick = <T>(r: Random, from: readonly T[]): T => from[Math.floor(r() * from.length)] as T;
const many = (r: Random, max: number, one: () => string): string[] =>
  Array.from({ length: Math.floor(r() * (max + 1)) }, one);

export const NAMES = ['app', 'pod', 'level', 'status', 'json', 'or', 'a_b', 'ip'] as const;
export const VALUES = [
  'x',
  '',
  'a|b',
  'a.b',
  'say "hi"',
  'C:\\temp',
  'a`b',
  'two\nlines',
  'é🚀',
  '$HOME',
  '#{x} | json',
  '}',
  '\u0001',
  '500',
] as const;

const SPACES = ['', '', ' ', '  ', '\n  ', '\t'] as const;

/** A string of a query, in either kind of quotes. */
function text(r: Random): string {
  const v = pick(r, VALUES).replaceAll('$', '');
  return r() < 0.3 && !v.includes('`')
    ? `\`${v}\``
    : JSON.stringify(v).replaceAll('\\u0001', '\\x01');
}

function condition(r: Random, names: readonly string[]): string {
  const s = () => pick(r, SPACES);
  const name = pick(r, names);
  if (r() < 0.25)
    return `${name}${s()}${pick(r, ['>', '>=', '<', '<=', '=', '==', '!='])}${s()}${pick(r, ['5', '1.5s', '10KB'])}`;
  return `${name}${s()}${pick(r, ['=', '!=', '=~', '!~'])}${s()}${text(r)}`;
}

function filter(r: Random, depth: number): string {
  const one = () =>
    depth < 2 && r() < 0.3
      ? `(${filter(r, depth + 1)})`
      : condition(r, depth === 0 ? ['app', 'level', 'status', 'a_b'] : NAMES);
  return [one(), ...many(r, 2, () => `${pick(r, [' and ', ' or ', ', ', ' AND '])}${one()}`)].join(
    '',
  );
}

const stage = (r: Random): string =>
  pick(r, SPACES) +
  pick(r, [
    () =>
      `${pick(r, ['|=', '!=', '|~', '!~'])}${pick(r, SPACES)}${text(r)}${r() < 0.2 ? ` or ${text(r)}` : ''}`,
    () =>
      `| ${pick(r, ['json', 'logfmt', 'json a="b"', 'logfmt --strict', 'unpack', 'pattern "<a> <status>"'])}`,
    () => `| ${filter(r, 0)}`,
    () => `| ${filter(r, 0)}`,
    () =>
      `| ${pick(r, ['line_format "{{.a}}"', 'label_format a=b', 'drop a="1"', 'keep a, status="1"', 'decolorize'])}`,
  ])();

/** A query that the grammar takes; its selector always has a label with a value. */
export function goodQuery(r: Random): string {
  const matcher = () => `${pick(r, NAMES)}${pick(r, ['=', '!=', '=~', '!~'])}${text(r)}`;
  const matchers = [`svc${pick(r, SPACES)}=${pick(r, SPACES)}"shop"`, ...many(r, 2, matcher)];
  return `${pick(r, SPACES)}{${pick(r, SPACES)}${matchers.join(pick(r, [',', ', ', ' , ']))}${pick(r, SPACES)}}${many(r, 5, () => stage(r)).join('')}${pick(r, SPACES)}`;
}

const TOKENS = [
  '{',
  '}',
  '(',
  ')',
  '[',
  ']',
  ',',
  '|',
  '|=',
  '|~',
  '!=',
  '!~',
  '=',
  '=~',
  '>',
  '<=',
  '"',
  '`',
  '"x"',
  '\\',
  '#',
  '$',
  '\n',
  ' ',
  ' ',
  'app',
  'json',
  'or',
  'and',
  'ip',
  'sum',
  'by',
  '5',
  '5m',
  '-',
  '🚀',
  '\ud800',
  '\0',
  ':',
  'status:',
  'http://',
  '{app="x"}',
  '| json',
] as const;

export const soup = (r: Random, max = 40): string => many(r, max, () => pick(r, TOKENS)).join('');

/** Any text: a good query, one with a piece missing or put in, or a mix of tokens. */
export function anyText(r: Random): string {
  if (r() < 0.3) return soup(r);
  const q = goodQuery(r);
  const at = Math.floor(r() * (q.length + 1));
  return pick(r, [
    () => q,
    () => q.slice(0, at),
    () => q.slice(0, at) + soup(r, 3) + q.slice(at),
    () => q.slice(0, at) + q.slice(at + 1 + Math.floor(r() * 4)),
  ])();
}
