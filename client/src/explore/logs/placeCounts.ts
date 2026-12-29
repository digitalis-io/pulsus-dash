/**
 * How many lines and errors each place of the log page's start has (concept of the query pages, §4). One query counts them
 * all. When that covers too many streams, which is refused at once, the names are halved until those that are too much on
 * their own are found: they are left out, and from then on not asked for again.
 */
import { useQuery } from '@tanstack/react-query';
import type { Api } from '../../api/Api';
import { useApi } from '../../app/providers';
import type { SeriesFrame } from '../../data/frames';
import { levelValues } from '../../editor/lang/logql/box';
import { listPattern, quote } from '../../editor/lang/logql/literals';
import { refusedFor } from './choices';
import type { LogFieldsAsk } from './useLogFields';

export interface PlaceCount {
  readonly lines: number;
  readonly errors: number;
}

/** Reads at most, most of them refused in a moment. */
const MOST_READS = 16;
/** Over a longer time counting everything takes too long for a page to begin with. */
const LONGEST_MS = 86_400_000;
const WIDTH_PX = 600;
const TIMEOUT_MS = 10_000;

const ERRORS = new Set([...levelValues('error'), ...levelValues('critical')]);

/** Places that are too much on their own, by tenant and label: they are so at any time. */
const tooBig = new Map<string, Set<string>>();

function add(counts: Map<string, PlaceCount>, label: string, series: readonly SeriesFrame[]): void {
  for (const s of series) {
    const place = s.labels[label] ?? '';
    const level = (s.labels['detected_level'] ?? s.labels['level'] ?? '').toLowerCase();
    // The first step ends where the range begins.
    const n = s.values.subarray(1).reduce((sum, v) => (v > 0 ? sum + v : sum), 0);
    const { lines, errors } = counts.get(place) ?? { lines: 0, errors: 0 };
    counts.set(place, { lines: lines + n, errors: errors + (ERRORS.has(level) ? n : 0) });
  }
}

/** Counts the lines of `names`; those that can't be counted are not in the answer. */
export async function countPlaces(
  api: Pick<Api, 'queryLogs'>,
  a: Pick<LogFieldsAsk, 'tenant' | 'window' | 'filters'>,
  label: string,
  names: readonly string[],
  signal: AbortSignal,
): Promise<ReadonlyMap<string, PlaceCount>> {
  const key = `${a.tenant} ${label}`;
  const big = tooBig.get(key) ?? new Set<string>();
  tooBig.set(key, big);
  const counts = new Map<string, PlaceCount>();
  const groups = [names.filter((n) => !big.has(n))];
  for (let reads = 0; reads < MOST_READS; reads++) {
    const group = groups.shift();
    if (group === undefined) break;
    if (group.length === 0) continue;
    const query = `sum by (${label}, level, detected_level) (count_over_time({${label}=~${quote(listPattern(group))}}[$__interval]))`;
    try {
      const r = await api.queryLogs(
        a.tenant,
        { query, ...a.window, filters: a.filters, widthPx: WIDTH_PX, timeoutMs: TIMEOUT_MS },
        signal,
      );
      if (r.kind === 'series' && !r.completeness.truncated) add(counts, label, r.series);
    } catch (e) {
      if (signal.aborted) throw e;
      // Any other failure would come again: what is counted by now is shown.
      if (refusedFor(e) !== 'streams') break;
      const [only] = group;
      const half = Math.ceil(group.length / 2);
      if (group.length === 1 && only !== undefined) big.add(only);
      else groups.push(group.slice(0, half), group.slice(half));
    }
  }
  return counts;
}

/** The counts of `names`; null until all are there, and where they aren't counted. */
export function usePlaceCounts(
  ask: LogFieldsAsk,
  label: string | null,
  names: readonly string[] | null,
): ReadonlyMap<string, PlaceCount> | null {
  const api = useApi();
  const { data } = useQuery({
    queryKey: ['logPlaces', ask.tenant, label, ask.range, ask.epoch, ask.filters, names],
    enabled:
      label !== null &&
      names !== null &&
      names.length > 0 &&
      ask.window.toMs - ask.window.fromMs <= LONGEST_MS,
    staleTime: 60_000,
    retry: false,
    queryFn: ({ signal }) => countPlaces(api, ask, label ?? '', names ?? [], signal),
  });
  return data ?? null;
}
