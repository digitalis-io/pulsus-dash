/**
 * What was before a trace: how long its steps usually take, and what changed shortly before. Both are read once the picture
 * stands, and neither is missed when it doesn't come.
 */
import { useQuery } from '@tanstack/react-query';
import { useMemo } from 'react';
import type { TraceAttribute } from '../../../api/traces';
import { attributeText } from '../../../api/traces';
import { useApi } from '../../../app/providers';
import { to } from '../../../i18n/messages.tracesOne';
import { took } from '../../../traces/draw/took';
import { FLAG, type TraceColumns, type TraceFacts } from '../../../traces/read/protocol';

const HOUR = 3_600_000;
/** The usual is the median of a day, of so many steps at least. */
const DAY = 24 * HOUR;
const LEAST = 100;

export interface Live {
  /** The text of our event. */
  readonly text: string;
  /** "11 min" before the trace. */
  readonly when: string;
  /** For the lane it names. */
  readonly note: string;
}

export interface Before {
  readonly usual: (i: number) => number | null;
  readonly live: Live | null;
}

export const startMs = (c: Pick<TraceColumns, 'startNs'>): number =>
  Number(c.startNs.slice(0, -6) || '0');

/** Whether `text` has `value` as a word of its own. */
export function names(text: string, value: string): boolean {
  if (value === '') return false;
  const [all, one] = [text.toLowerCase(), value.toLowerCase()];
  const inWord = /[\p{L}\p{N}_-]/u;
  for (let at = all.indexOf(one); at >= 0; at = all.indexOf(one, at + 1)) {
    const [before = '', after = ''] = [all[at - 1], all[at + one.length]];
    if (!inWord.test(before) && !inWord.test(after)) return true;
  }
  return false;
}

const isName = (by: TraceAttribute): boolean => 'intrinsic' in by && by.intrinsic === 'name';

export function useBefore(
  tenant: string,
  cols: TraceColumns,
  facts: TraceFacts,
  stands: boolean,
): Before {
  const api = useApi();
  const start = startMs(cols);
  const { by, lanes, sentence } = facts;
  const top = sentence.t === 'held' ? (lanes[sentence.by.lane]?.value ?? null) : null;

  const groups = useQuery({
    queryKey: ['traceUsual', tenant, start, attributeText(by)],
    enabled: stands && start > DAY,
    staleTime: Infinity,
    retry: false,
    queryFn: async ({ signal }) => {
      const traces = await api.traces();
      return traces.groups(
        tenant,
        {
          query: '{ }',
          from: start - DAY,
          to: start,
          by: isName(by) ? [by] : [{ intrinsic: 'name' }, by],
          usual: false,
          points: 0,
        },
        signal,
      );
    },
  });
  const events = useQuery({
    queryKey: ['traceEvents', tenant, start],
    enabled: stands && start > HOUR,
    staleTime: Infinity,
    retry: false,
    queryFn: ({ signal }) =>
      api.listAnnotations(tenant, { fromMs: start - HOUR, toMs: start }, signal),
  });

  const usual = useMemo(() => {
    const medians = new Map<string, number>();
    for (const row of groups.data?.rows ?? []) {
      const [name, value = null] = row.values;
      if (name == null || row.count < LEAST || row.p50_ns == null) continue;
      medians.set(JSON.stringify([name.value, value?.value ?? null]), row.p50_ns);
    }
    return (i: number): number | null => {
      // Beside the duration of a whole step only (T23-042).
      const ended = ((cols.flags[i] ?? 0) & FLAG.running) === 0;
      if ((cols.madeUp && i === 0) || !ended || cols.end[i] === cols.start[i]) return null;
      const lane = lanes[facts.laneOf[i] ?? 0];
      // Of a lane of several values nobody knows which one it is.
      if (lane === undefined || (lane.more > 0 && !isName(by))) return null;
      const name = cols.names[cols.name[i] ?? 0] ?? '';
      return medians.get(JSON.stringify([name, isName(by) ? null : lane.value])) ?? null;
    };
  }, [groups.data, cols, facts, lanes, by]);

  const live = useMemo(() => {
    if (top === null) return null;
    const found = (events.data?.items ?? [])
      .filter((e) => e.at >= start - HOUR && e.at <= start && names(e.text, top))
      .sort((a, b) => b.at - a.at)[0];
    if (found === undefined) return null;
    const when = took(Math.max(1000, start - found.at) * 1e6);
    return { text: found.text, when, note: to('lane.live', { when }) };
  }, [events.data, top, start]);

  return useMemo(() => ({ usual, live }), [usual, live]);
}
