/**
 * The Explore keys of the URL search (IA-022, plan #63 §3.5): `q` (the query), `vis` (an override
 * of the auto vis), `rate` (`off` turns the rate rewrite off) and `rank` (a stable top-k's
 * statistic, #543; mean, the default, is omitted) and `shown` (how many series show, VIZ-153). With `contextSearch.ts` this is
 * the only reader and writer of these keys (ADR-0017). Reading defaults and canonicalises; writing
 * omits default values and keeps every pair sorted by key, as `readContextSearch` sorts the rest.
 */
import { RANK_BY, type RankBy } from '../boards/rank';
import { SHOWN, type Shown } from '../boards/shown';
import type { VisParam } from '../vis/autovis';
import {
  contextSearchString,
  readContextSearch,
  type SearchEnv,
  type SearchParamPair,
} from './contextSearch';

export interface ExploreParams {
  readonly q: string;
  /** The queries beside the first one, in their order; absent: none (`promParams.ts`). */
  readonly more?: readonly string[];
  readonly vis: VisParam;
  readonly rate: 'auto' | 'off';
  readonly rank: RankBy;
  /** How many of the series show; absent: nobody has chosen. */
  readonly shown?: Shown;
}

export const DEFAULT_EXPLORE: ExploreParams = Object.freeze({
  q: '',
  vis: 'auto',
  rate: 'auto',
  rank: 'mean',
});

export const EXPLORE_KEYS: readonly string[] = ['q', 'rank', 'vis', 'rate', 'shown'];
/** The kinds of chart that the address takes. */
export const VIS_VALUES = [
  'line',
  'bars',
  'heatmap',
  'stat',
  'barchart',
  'pie',
  'stateTimeline',
] as const satisfies readonly VisParam[];

/**
 * `q`: the first value, and `more` the others; `vis`: the first valid value, else `auto`; `rate`: `off` if the first value
 * is; `rank`: the first value when it is one, else `mean`; `shown`: the first value when it is one.
 */
export function readExploreParams(rest: readonly SearchParamPair[]): ExploreParams {
  const values = (key: string) => rest.filter(([k]) => k === key).map(([, v]) => v);
  const vis = values('vis').flatMap((v) => VIS_VALUES.find((k) => k === v) ?? [])[0] ?? 'auto';
  const [q = '', ...more] = values('q');
  const shown = SHOWN.find((s) => s === values('shown')[0]);
  return {
    q,
    ...(more.length > 0 ? { more } : {}),
    vis,
    rate: values('rate')[0] === 'off' ? 'off' : 'auto',
    rank: RANK_BY.find((r) => r === values('rank')[0]) ?? 'mean',
    ...(shown === undefined ? {} : { shown }),
  };
}

/** `rest` without its explore pairs, plus `p`'s non-default keys, sorted by key (stable). */
export function writeExploreParams(
  rest: readonly SearchParamPair[],
  p: ExploreParams,
): SearchParamPair[] {
  const out: SearchParamPair[] = rest.filter(([k]) => !EXPLORE_KEYS.includes(k));
  // One of several can be blank: it is there, and nothing is chosen for it yet.
  if (p.q !== '' || p.more !== undefined)
    for (const q of [p.q, ...(p.more ?? [])]) out.push(['q', q]);
  if (p.vis !== 'auto') out.push(['vis', p.vis]);
  if (p.rate === 'off') out.push(['rate', 'off']);
  if (p.rank !== 'mean') out.push(['rank', p.rank]);
  if (p.shown !== undefined) out.push(['shown', p.shown]);
  // Array.prototype.sort is stable; `<` compares UTF-16 code units, as `readContextSearch`.
  return out.sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
}

/** The canonical search for `search` with its explore keys, or `null` when it is canonical. */
export function normalisedExploreSearch(search: string, env: SearchEnv): string | null {
  const r = readContextSearch(new URLSearchParams(search), env);
  const c = contextSearchString(r.search, writeExploreParams(r.rest, readExploreParams(r.rest)));
  return c === search ? null : c;
}
