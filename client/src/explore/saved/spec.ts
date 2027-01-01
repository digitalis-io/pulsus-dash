/**
 * A saved query (SRF-083, T09-022): what the address of a query page asks for, in named fields, and back. All goes through the
 * readers and writers of `state/`, so what they take for the usual is what isn't written here. What is said is refused by the
 * server (`savedQueries.*`), with its place; nothing is left out here to get past it. Pure.
 */
import type { SavedQuery, SavedQuerySpec } from '../../api/savedQueries';
import { FILTER_PARAM, readBoardParams, withFilter } from '../../state/boardParams';
import {
  contextSearchString,
  type ContextSearch,
  type SearchParamPair,
} from '../../state/contextSearch';
import { readExploreParams, VIS_VALUES, writeExploreParams } from '../../state/exploreParams';
import { readLogsParams, writeLogsParams } from '../../state/logsParams';
import { readPromAsks, writePromAsks } from '../../state/promParams';
import { withSaved } from '../../state/savedParam';

type Pairs = readonly SearchParamPair[];

/** What opening one needs. */
type Opened = Pick<SavedQuery, 'uid' | 'etag' | 'spec'>;

type Ref = SavedQuerySpec['queries'][number]['ref'];
const REFS = ['A', 'B', 'C', 'D', 'E', 'F'] as const satisfies readonly Ref[];
const refOf = (letter: string): Ref => REFS.find((r) => r === letter) ?? 'A';

/** Blank to the page or to the server, whose white space has U+0085 too. */
const isBlank = (text: string): boolean => /^[\s\u0085]*$/.test(text);

/** `{ [key]: of }` if anything stands in it. */
const some = <K extends string, V extends object>(key: K, of: V): { readonly [P in K]?: V } =>
  Object.keys(of).length === 0 ? {} : ({ [key]: of } as { readonly [P in K]: V });

const filtersOf = (rest: Pairs) =>
  readBoardParams(rest).filters.map(({ key, value }) => ({ name: key, value }));

/** What the PromQL page is asked for, as it is saved; blank queries are left out. Null: nothing is asked. */
export function promSpecOf(rest: Pairs): SavedQuerySpec | null {
  const { queries, cmp, line } = readPromAsks(rest);
  const { vis, rank } = readExploreParams(rest);
  const asked = queries.filter((x) => !isBlank(x.text));
  const kind = VIS_VALUES.find((k) => k === vis);
  if (asked.length === 0) return null;
  return {
    lang: 'promql',
    queries: asked.map((x) => ({
      ref: refOf(x.letter),
      text: x.text,
      ...(x.raw ? { rate: false } : {}),
      ...(x.hidden ? { hidden: true } : {}),
    })),
    ...some('filters', filtersOf(rest)),
    ...some('chart', {
      ...(kind === undefined ? {} : { vis: kind }),
      ...(rank === 'mean' ? {} : { rankBy: rank }),
      ...(cmp === null ? {} : { compare: cmp }),
      ...(line === null ? {} : { limit: line }),
    }),
  };
}

/** The same of the LogQL page. */
export function logSpecOf(rest: Pairs): SavedQuerySpec | null {
  const { q, dir, dedupe, mode, patternBaseline } = readLogsParams(rest);
  if (isBlank(q)) return null;
  return {
    lang: 'logql',
    queries: [{ ref: 'A', text: q }],
    ...some('filters', filtersOf(rest)),
    ...some('lines', {
      ...(dir === 'forward' ? { order: 'oldest' as const } : {}),
      ...(dedupe === 'off' ? {} : { dedupe }),
      ...(mode === 'lines' ? {} : { view: mode }),
      ...(patternBaseline === '7d' ? {} : { baseline: patternBaseline }),
    }),
  };
}

/** `rest` with what `spec` asks for in place of what the page was asked for. */
function pairsOf(spec: SavedQuerySpec, rest: Pairs): Pairs {
  const { queries, filters = [], chart = {}, lines = {} } = spec;
  const filtered = filters.reduce<Pairs>(
    (all, f) => withFilter(all, f.name, f.value),
    rest.filter(([k]) => k !== FILTER_PARAM),
  );
  if (spec.lang === 'logql')
    return writeLogsParams(filtered, {
      ...readLogsParams(rest),
      q: queries[0]?.text ?? '',
      dir: lines.order === 'oldest' ? 'forward' : 'backward',
      dedupe: lines.dedupe ?? 'off',
      mode: lines.view ?? 'lines',
      patternBaseline: lines.baseline ?? '7d',
    });
  // The queries and their `rate` are of `writePromAsks`, which goes last.
  const drawn = writeExploreParams(filtered, {
    q: '',
    rate: 'auto',
    vis: chart.vis ?? 'auto',
    rank: chart.rankBy ?? 'mean',
  });
  return writePromAsks(drawn, {
    queries: queries.map((x) => ({
      letter: x.ref,
      text: x.text,
      raw: x.rate === false,
      hidden: x.hidden === true,
    })),
    cmp: chart.compare ?? null,
    line: chart.limit ?? null,
  });
}

/** The search that opens `q`, with its name. What isn't saved stays as it is: the time range, the refresh, how lines are read. */
export function addressOf(
  q: Opened,
  now: { readonly search: ContextSearch; readonly rest: Pairs },
): string {
  return contextSearchString(now.search, withSaved(pairsOf(q.spec, now.rest), q));
}

/** Whether the page still asks for what was saved. Both are read out of an address, so neither order nor what is as usual counts. A side that asks for nothing isn't a query: false. */
export function isAsSaved(spec: SavedQuerySpec, rest: Pairs): boolean {
  const read = spec.lang === 'promql' ? promSpecOf : logSpecOf;
  const [was, is] = [read(pairsOf(spec, [])), read(rest)];
  return was !== null && is !== null && JSON.stringify(was) === JSON.stringify(is);
}

/** Whether both open the same. */
export const isSameSpec = (a: SavedQuerySpec, b: SavedQuerySpec): boolean =>
  a.lang === b.lang && isAsSaved(a, pairsOf(b, []));

export const traceSpecOf = (_: Pairs): SavedQuerySpec | null => null;
export const specOf = { promql: promSpecOf, logql: logSpecOf, traceql: traceSpecOf } as const;
