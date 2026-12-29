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
      `| ${pick(r, [
        'line_format "{{.a}}"',
        'label_format a=b',
        'drop a="1"',
        'drop a',
        'drop status, level',
        'keep a, status',
        'keep level',
        'label_format x=status',
        'keep a, status="1"',
        'decolorize',
      ])}`,
  ])();

/** A query that the grammar takes; its selector always has a label with a value. */
export function goodQuery(r: Random): string {
  const matcher = () => `${pick(r, NAMES)}${pick(r, ['=', '!=', '=~', '!~'])}${text(r)}`;
  const matchers = [`svc${pick(r, SPACES)}=${pick(r, SPACES)}"shop"`, ...many(r, 2, matcher)];
  const stages: string[] = [];
  for (const one of many(r, 5, () => stage(r))) {
    // After a `keep` or `drop` that ends in a name, `!= "x"` is a condition of that name.
    const taken = /(?:keep|drop) [a-z, ]+$/.test(stages.at(-1) ?? '') && one.trim().startsWith('!');
    if (!taken) stages.push(one);
  }
  return `${pick(r, SPACES)}{${pick(r, SPACES)}${matchers.join(pick(r, [',', ', ', ' , ']))}${pick(r, SPACES)}}${stages.join('')}${pick(r, SPACES)}`;
}

/** A query over the fields of `madeLine`, with few names and values, so that its parts meet each other. */
export function smallQuery(r: Random): string {
  const name = () => pick(r, ['status', 'a_b', 'msg', 'level', 'status']);
  const value = () => pick(r, ['1', '2', 'x', '5']);
  const condition = () =>
    pick(r, [
      () => `${name()}${pick(r, ['=', '!='])}"${value()}"`,
      () => `${name()}${pick(r, ['=~', '!~'])}"${value()}|${value()}"`,
      () => `status${pick(r, ['>', '<=', '='])}2`,
    ])();
  const one = () =>
    pick(r, [
      () => ['| json'],
      () => ['| json', `| ${condition()}`],
      () => ['| json', '| json status="a_b"'],
      () => [],
    ])();
  const later = () =>
    pick(r, [
      () => `| ${condition()}`,
      () => `| ${condition()} and ${condition()}`,
      () => `| ${condition()} or ${condition()}`,
      () => `| (${condition()} or ${condition()}), ${condition()}`,
      () => `| ${pick(r, ['drop', 'keep'])} ${name()}`,
      () => `| ${pick(r, ['drop', 'keep'])} ${name()}, ${name()}="${value()}"`,
      () =>
        `| label_format ${pick(r, ['code=status', 'status=a_b', 'status=msg,msg=status', 'level=msg'])}`,
      () => `${pick(r, ['|=', '!=', '|~', '!~'])} "${value()}"`,
      () => `${pick(r, ['|=', '!='])} "${value()}"`,
      () => '| line_format "{{.msg}}"',
      () => '| json',
    ])();
  return ['{svc="shop"}', ...one(), ...many(r, 4, () => later())].join(pick(r, [' ', '\n  ']));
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
