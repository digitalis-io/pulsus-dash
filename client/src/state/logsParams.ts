/**
 * The Explore › Logs keys of the URL search (IA-022, plan #66 Part C §3.1): `q` (the LogQL query),
 * `dir` (`forward` = oldest first; absent = newest first), `wrap` (`on` wraps the lines),
 * `minimap` (`off` hides the minimap, T26-010), `pretty` (`on` prettifies JSON lines, T26-010) and
 * `dedupe` (`exact`, `numbers` or `signature`, T26-025), `view` (`patterns` shows the patterns,
 * T26-051) and `baseline` (`prev` or `1d`, T26-051).
 * With
 * `contextSearch.ts` this is the only reader and writer of these keys (ADR-0017). Reading defaults
 * and canonicalises; writing omits default values and keeps every pair sorted by key.
 */
import type { PatternBaseline } from '../api/types';
import { dedupeModeOf, type DedupeMode } from '../logs/dedupe';
import { logModeOf, patternBaselineOf, type LogMode } from '../logs/patternMode';
import {
  contextSearchString,
  readContextSearch,
  type SearchEnv,
  type SearchParamPair,
} from './contextSearch';

export interface LogsParams {
  readonly q: string;
  /** `dir=forward` in the URL; absent or any other value = newest first. */
  readonly dir: 'backward' | 'forward';
  /** `wrap=on` in the URL; absent or any other value = off. */
  readonly wrap: boolean;
  /** `minimap=off` in the URL; absent or any other value = on (T26-010). */
  readonly minimap: boolean;
  /** `pretty=on` in the URL; absent or any other value = off (T26-010). */
  readonly prettify: boolean;
  /** `dedupe=exact|numbers|signature` in the URL; absent or any other value = off (T26-025). */
  readonly dedupe: DedupeMode;
  /** `view=patterns` in the URL; absent or any other value = lines (T26-051). */
  readonly mode: LogMode;
  /** `baseline=prev|1d` in the URL; absent or any other value = 7d (T26-051). */
  readonly patternBaseline: PatternBaseline;
}

export const DEFAULT_LOGS: LogsParams = Object.freeze({
  q: '',
  dir: 'backward',
  wrap: false,
  minimap: true,
  prettify: false,
  dedupe: 'off',
  mode: 'lines',
  patternBaseline: '7d',
});

export const LOGS_KEYS: readonly string[] = [
  'q',
  'dir',
  'wrap',
  'minimap',
  'pretty',
  'dedupe',
  'view',
  'baseline',
];

/** First value of each key, as `readExploreParams`. */
export function readLogsParams(rest: readonly SearchParamPair[]): LogsParams {
  const first = (key: string) => rest.find(([k]) => k === key)?.[1];
  return {
    q: first('q') ?? DEFAULT_LOGS.q,
    dir: first('dir') === 'forward' ? 'forward' : 'backward',
    wrap: first('wrap') === 'on',
    minimap: first('minimap') !== 'off',
    prettify: first('pretty') === 'on',
    dedupe: dedupeModeOf(first('dedupe')),
    mode: logModeOf(first('view')),
    patternBaseline: patternBaselineOf(first('baseline')),
  };
}

/** `rest` without `q`, `dir`, `wrap`, `minimap`, `pretty`, `dedupe`, `view`, `baseline`, plus the non-default keys, sorted by key (stable, UTF-16). */
export function writeLogsParams(
  rest: readonly SearchParamPair[],
  p: LogsParams,
): SearchParamPair[] {
  const out: SearchParamPair[] = rest.filter(([k]) => !LOGS_KEYS.includes(k));
  if (p.q !== '') out.push(['q', p.q]);
  if (p.dir === 'forward') out.push(['dir', 'forward']);
  if (p.wrap) out.push(['wrap', 'on']);
  if (!p.minimap) out.push(['minimap', 'off']);
  if (p.prettify) out.push(['pretty', 'on']);
  if (p.dedupe !== 'off') out.push(['dedupe', p.dedupe]);
  if (p.mode !== 'lines') out.push(['view', p.mode]);
  if (p.patternBaseline !== '7d') out.push(['baseline', p.patternBaseline]);
  // Array.prototype.sort is stable; `<` compares UTF-16 code units, as `readContextSearch`.
  return out.sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
}

/** The canonical search, or null when `search` is canonical. */
export function normalisedLogsSearch(search: string, env: SearchEnv): string | null {
  const r = readContextSearch(new URLSearchParams(search), env);
  const c = contextSearchString(r.search, writeLogsParams(r.rest, readLogsParams(r.rest)));
  return c === search ? null : c;
}
