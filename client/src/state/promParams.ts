/**
 * What the PromQL page asks for, in the address (IA-022, SRF-030): its queries (`q`, one after the other) with their letters
 * (`letters`, where one was taken out between them), those that aren't drawn (`hide`), those that draw a counter as it is
 * (`rate=off` for the first, the letters of the others in `rateOff`), an earlier time beside the present (`cmp=1d`) and a line
 * at a limit (`line=90`). Read when the page is, not with the shell. The kind of chart and how a top chooses its lines are
 * `exploreParams.ts`.
 */
import type { SearchParamPair } from './contextSearch';

export interface PromQuery {
  /** A to F: it stays when another one goes. */
  readonly letter: string;
  /** Blank: nothing has been chosen for it yet. */
  readonly text: string;
  /** A bare counter is drawn as it is, without its rate. */
  readonly raw: boolean;
  /** It is neither read nor drawn. */
  readonly hidden: boolean;
}

export interface PromAsks {
  /** At least one, in the order of their letters. */
  readonly queries: readonly PromQuery[];
  /** How long before the present its lines are drawn too; null: they aren't. */
  readonly cmp: string | null;
  /** Where a line shows a limit, in the unit of the chart as the source has it. */
  readonly line: number | null;
}

/** The letters of the queries, and so the most of them. */
export const LETTERS = 'ABCDEF';
export const MOST_QUERIES = LETTERS.length;

const MS: Readonly<Record<string, number>> = {
  ms: 1,
  s: 1000,
  m: 60_000,
  h: 3_600_000,
  d: 86_400_000,
  w: 604_800_000,
  y: 31_536_000_000,
};
/** Nothing is kept for longer. */
const LONGEST = 5 * 31_536_000_000;

/** `1d`, `1h30m` in ms; null: no time before now. */
export function agoMs(text: string): number | null {
  if (!/^(?:\d+(?:ms|[smhdwy]))+$/.test(text)) return null;
  let sum = 0;
  for (const [, n, unit = ''] of text.matchAll(/(\d+)(ms|[smhdwy])/g))
    sum += Number(n) * (MS[unit] ?? 0);
  return sum >= 1000 && sum <= LONGEST ? sum : null;
}

export const PROM_KEYS: readonly string[] = [
  'q',
  'letters',
  'hide',
  'rate',
  'rateOff',
  'cmp',
  'line',
];

const isBlank = (x: { readonly text: string }): boolean => x.text.trim() === '';

/** The letters of `n` queries by what the address says, or the first ones. */
function lettersOf(said: string, n: number): string {
  const own = Array.from(LETTERS)
    .filter((l) => said.includes(l))
    .join('');
  return own === said && own.length === n ? own : LETTERS.slice(0, n);
}

export function readPromAsks(rest: readonly SearchParamPair[]): PromAsks {
  const values = (key: string) => rest.filter(([k]) => k === key).map(([, v]) => v);
  const texts = values('q').slice(0, MOST_QUERIES);
  if (texts.length === 0) texts.push('');
  const [letters = '', hide = '', off = '', cmp = '', line = ''] = [
    'letters',
    'hide',
    'rateOff',
    'cmp',
    'line',
  ].map((key) => values(key)[0] ?? '');
  const own = lettersOf(letters, texts.length);
  return {
    queries: texts.map((text, i) => {
      const letter = own[i] ?? '';
      return {
        letter,
        text,
        raw: i === 0 ? values('rate')[0] === 'off' : off.includes(letter),
        hidden: hide.includes(letter),
      };
    }),
    cmp: agoMs(cmp) === null ? null : cmp,
    line: line.trim() === '' || !Number.isFinite(Number(line)) ? null : Number(line),
  };
}

/** `rest` with `a` in place of what it asked for, sorted by key; what is as usual isn't written. */
export function writePromAsks(rest: readonly SearchParamPair[], a: PromAsks): SearchParamPair[] {
  const out: SearchParamPair[] = rest.filter(([k]) => !PROM_KEYS.includes(k));
  const { queries } = a;
  const letters = (of: (x: PromQuery, i: number) => boolean): string =>
    queries
      .filter(of)
      .map((x) => x.letter)
      .join('');
  const put = (key: string, value: string, usual = '') => {
    if (value !== usual) out.push([key, value]);
  };
  if (queries.length > 1 || !queries.every(isBlank))
    for (const x of queries) out.push(['q', x.text]);
  put(
    'letters',
    letters(() => true),
    LETTERS.slice(0, queries.length),
  );
  put(
    'hide',
    letters((x) => x.hidden),
  );
  put('rate', queries[0]?.raw === true ? 'off' : '');
  put(
    'rateOff',
    letters((x, i) => i > 0 && x.raw),
  );
  put('cmp', a.cmp ?? '');
  put('line', a.line === null ? '' : String(a.line));
  return out.sort((x, y) => (x[0] < y[0] ? -1 : x[0] > y[0] ? 1 : 0));
}
