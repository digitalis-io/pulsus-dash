/**
 * Windows in a rule's queries that are too short for how often their data arrives: `rate(x[1m])` of a counter that is
 * recorded every 30 s often finds one sample, and then nothing. How often it arrives is asked with one small read per
 * metric, through the rule preview, so with the rule's own tenant, variables and filters. Only said, never changed.
 */
import { useQueries } from '@tanstack/react-query';
import { useEffect, useMemo, useState } from 'react';
import type { PreviewDraft, RulePreview } from '../api/types';
import { useApi } from '../app/providers';
import type { PromReading } from '../editor/lang/promql/read';
import type { DraftQuery, QueryRef, RuleDraft } from './draft';

const MIN = 60_000;
/** The stretch in which the samples are counted. */
const COUNTED = 10 * MIN;
/** A window holds at least so many samples: two, one that comes late, and one at the edge. */
export const ENOUGH = 4;
/** The most metrics that are asked about. */
const MOST = 4;
/** The functions that say nothing of a single sample. */
const NEED_TWO = new Set(
  'rate irate increase delta idelta deriv predict_linear double_exponential_smoothing'.split(' '),
);
/** How often data is usually recorded, in seconds: a count is never quite even. */
const USUAL_EVERY = [5, 10, 15, 20, 30, 60, 120, 300, 600];
/** The windows that people write, in minutes. */
const USUAL_WINDOWS: readonly (readonly [minutes: number, text: string])[] = [
  [1, '1m'],
  [5, '5m'],
  [10, '10m'],
  [15, '15m'],
  [30, '30m'],
  [60, '1h'],
  [120, '2h'],
  [360, '6h'],
  [720, '12h'],
  [1_440, '1d'],
];

const UNIT: Readonly<Record<string, number>> = {
  ms: 1,
  s: 1_000,
  m: MIN,
  h: 60 * MIN,
  d: 1_440 * MIN,
  w: 7 * 1_440 * MIN,
};

/** A window as written, such as `1m` or `1m30s`, in ms; null with a variable or anything else. */
export function windowMs(text: string): number | null {
  if (!/^(?:\d+(?:ms|[smhdw]))+$/.test(text)) return null;
  let ms = 0;
  for (const [, n = '', unit = ''] of text.matchAll(/(\d+)(ms|[smhdw])/g)) {
    ms += Number(n) * (UNIT[unit] ?? 0);
  }
  return ms > 0 ? ms : null;
}

/** A window of a query: what is read through it, and where its length stands. */
export interface WindowUse {
  readonly ref: QueryRef;
  readonly metric: string;
  /** The selector without the window. */
  readonly of: string;
  readonly text: string;
  readonly ms: number;
  readonly from: number;
  readonly to: number;
}

/** The windows of a query whose function needs more than one sample. */
export function windowsOf(ref: QueryRef, r: PromReading): WindowUse[] {
  const out: WindowUse[] = [];
  for (const { node } of r.steps) {
    if (node.kind !== 'range' || !NEED_TWO.has(node.fn) || node.of.kind !== 'selector') continue;
    const { from, to } = node.window;
    const text = r.text.slice(from, to);
    const ms = windowMs(text);
    const of = r.text.slice(node.of.core.from, node.of.core.to);
    if (ms !== null && ms < COUNTED) {
      out.push({ ref, metric: node.of.metric ?? of, of, text, ms, from, to });
    }
  }
  return out;
}

/**
 * Holds for the series of `of` whose samples lie evenly in the ten minutes: as many in one half as in the other, but for one. Of a
 * series that began or went on the way the count says nothing of how often its data arrives.
 */
const even = (of: string): string =>
  `abs(count_over_time(${of}[5m]) - count_over_time(${of}[5m] offset 5m)) <= 1`;

/** The read that says how often the data of `of` arrives: the middle one of its series' counts. */
export function countDraft(d: RuleDraft, of: string): PreviewDraft {
  const { vars, varAll, filters } = d.keep;
  return {
    ...(d.tenant === undefined ? {} : { tenant: d.tenant }),
    kind: 'threshold',
    queries: [
      {
        ref: 'A',
        lang: 'promql',
        text: `quantile(0.5, count_over_time(${of}[10m]) and (${even(of)}))`,
        rate: 'off',
        planStepMs: MIN,
      },
    ],
    condition: { ref: 'A' },
    interval: '1m',
    ...(vars === undefined ? {} : { vars }),
    ...(varAll === undefined ? {} : { varAll }),
    ...(filters === undefined ? {} : { filters }),
  };
}

/** How often the data arrives by such a read, in ms; null when it found none. */
export function everyOf(p: RulePreview): number | null {
  const n = Math.max(
    0,
    ...p.series.flatMap((s) => [...s.values].filter((v) => Number.isFinite(v))),
  );
  if (n < 1) return null;
  const s = COUNTED / 1_000 / n;
  const usual = USUAL_EVERY.find((u) => Math.abs(u - s) <= u * 0.15);
  return 1_000 * (usual ?? Math.round(s));
}

/** A query's window that is too short, and the one to take instead. */
export interface ShortWindow extends WindowUse {
  readonly everyMs: number;
  readonly samples: number;
  readonly better: string;
}

/** What to say of a window whose data arrives every `everyMs`; null when it is long enough. */
export function shortWindow(w: WindowUse, everyMs: number): ShortWindow | null {
  if (w.ms >= ENOUGH * everyMs) return null;
  const better = USUAL_WINDOWS.find(([m]) => m * MIN >= ENOUGH * everyMs)?.[1];
  if (better === undefined) return null;
  return { ...w, everyMs, samples: Math.floor(w.ms / everyMs), better };
}

/** The query with each of its short windows made longer; null when it has changed since. */
export function lengthened(q: DraftQuery, short: readonly ShortWindow[]): string | null {
  let text = q.text;
  for (const w of [...short].sort((a, b) => b.from - a.from)) {
    if (text.slice(w.from, w.to) !== w.text) return null;
    text = text.slice(0, w.from) + w.better + text.slice(w.to);
  }
  return text;
}

type Reader = (text: string) => PromReading;

/** The short windows of the draft's PromQL queries as they last ran, by ref. `on` false: nothing is asked. */
export function useShortWindows(
  draft: RuleDraft,
  runTexts: Readonly<Record<string, string>>,
  on: boolean,
): ReadonlyMap<QueryRef, readonly ShortWindow[]> {
  const api = useApi();
  const [read, setRead] = useState<Reader | null>(null);
  const has =
    on &&
    draft.lang === 'promql' &&
    draft.queries.some((q) => q.kind === 'query' && /\[\s*\d/.test(runTexts[q.ref] ?? ''));
  useEffect(() => {
    if (!has || read !== null) return undefined;
    let live = true;
    import('../editor/lang/promql/read').then(
      (m) => {
        if (live) setRead(() => m.readProm);
      },
      () => undefined, // without the grammar nothing is said
    );
    return () => {
      live = false;
    };
  }, [has, read]);
  const windows = useMemo(
    () =>
      !has || read === null
        ? []
        : draft.queries.flatMap((q) =>
            q.kind === 'query' ? windowsOf(q.ref, read(runTexts[q.ref] ?? '')) : [],
          ),
    [has, read, draft.queries, runTexts],
  );
  const asked = [...new Set(windows.map((w) => w.of))].slice(0, MOST);
  const answers = useQueries({
    queries: asked.map((of) => {
      const body = countDraft(draft, of);
      return {
        queryKey: ['ruleDataEvery', JSON.stringify(body)],
        queryFn: async ({ signal }: { readonly signal: AbortSignal }) => {
          const to = Date.now();
          return everyOf(await api.previewAlertRule({ draft: body, from: to - MIN, to }, signal));
        },
        retry: false,
        staleTime: 10 * MIN,
      };
    }),
  });
  const out = new Map<QueryRef, ShortWindow[]>();
  for (const w of windows) {
    const every = answers[asked.indexOf(w.of)]?.data ?? null;
    const short = every === null ? null : shortWindow(w, every);
    if (short !== null) out.set(w.ref, [...(out.get(w.ref) ?? []), short]);
  }
  return out;
}
