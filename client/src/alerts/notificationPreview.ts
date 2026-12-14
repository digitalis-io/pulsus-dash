/**
 * The notification preview's model (#709 §3.5, ALR-013, ALR-099): the firings a preview can
 * render (the backtest's, the rule's past notifications), the request for one, and the debounced
 * run of it. A past notification renders its frozen alerts through the current templates, so its
 * request carries the saved rule alone; a backtested firing carries the draft and its title,
 * owner team, severity, labels, annotations and notify.
 */
import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import type { BacktestData } from './core/simulate';
import type { Figures } from './core/figures';
import type {
  AlertNotificationPage,
  AlertNotificationPreview,
  AlertNotificationPreviewRequest,
  AlertRule,
  IntegrationRef,
  PreviewDraft,
} from '../api/types';
import { useApi } from '../app/providers';
import { specFromDraft, type RuleDraft } from './draft';
import type { LiveSim } from '../pages/board/backtestLive';

/** A firing to preview: a backtested one (its series' labels, `endMs` null while open) or a job. */
export type PreviewFiringChoice =
  | {
      readonly kind: 'backtest';
      readonly labels: Readonly<Record<string, string>>;
      readonly startMs: number;
      readonly endMs: number | null;
    }
  | {
      readonly kind: 'job';
      readonly job: string;
      readonly atMs: number;
      readonly contactPoint: string;
      readonly integrationKind: string;
    };

/** The editor's rule members a draft's preview renders and routes with. */
export interface RuleMeta {
  readonly ownerTeam: string;
  readonly title: string;
  readonly severity: string;
  readonly labels: Readonly<Record<string, string>>;
  readonly annotations: Readonly<Record<string, string>>;
  readonly notify: boolean;
}

/** The editor's draft as a preview's rule members. */
export function ruleMeta(d: RuleDraft): RuleMeta {
  const s = specFromDraft(d);
  return {
    ownerTeam: d.ownerTeam,
    title: d.title,
    severity: d.severity,
    labels: s.labels ?? {},
    annotations: s.annotations ?? {},
    notify: d.notify,
  };
}

/** The most firings a list offers. */
export const MAX_FIRINGS = 50;

/**
 * The backtest's firings, newest first (at most 50): each entry into Firing, with its series'
 * labels (the placeholder's are none) and its end, null while it is open at the window's end.
 */
export function backtestFirings(f: Figures, d: BacktestData): PreviewFiringChoice[] {
  const windowEnd = d.startMs + d.n * d.stepMs;
  const out = f.markers.map((m) => {
    const span = f.spans.find((s) => s.series === m.series && s.from === m.t);
    const labels = m.series >= 0 ? (d.series[m.series]?.labels ?? {}) : {};
    const endMs = span === undefined || span.to >= windowEnd ? null : span.to;
    return { kind: 'backtest' as const, labels, startMs: m.t, endMs };
  });
  out.sort((a, b) => b.startMs - a.startMs);
  return out.slice(0, MAX_FIRINGS);
}

/** The rule's past notifications, one per job (its rows are one per alert), newest first. */
export function pastFirings(page: AlertNotificationPage): PreviewFiringChoice[] {
  const seen = new Set<string>();
  const out: PreviewFiringChoice[] = [];
  for (const n of page.items) {
    if (seen.has(n.job)) continue;
    seen.add(n.job);
    out.push({
      kind: 'job',
      job: n.job,
      atMs: n.at,
      contactPoint: n.contactPoint.uid,
      integrationKind: n.integration.kind,
    });
  }
  return out.slice(0, MAX_FIRINGS);
}

/**
 * The request of a preview: a backtested firing sends the saved rule when the draft is clean
 * (`{uid}`), else the draft with its members (with `uid` when it edits a saved rule); a past job
 * sends `{uid}` alone and never a contact point. Null when the draft does not build, or a job has
 * no saved rule.
 */
export function previewRequest(
  head: AlertRule | null,
  dirty: boolean,
  draft: PreviewDraft | null,
  meta: RuleMeta,
  f: PreviewFiringChoice,
  contactPoint: string | null,
  integration?: IntegrationRef,
): AlertNotificationPreviewRequest | null {
  const extra = integration === undefined ? {} : { integration: { ...integration } };
  if (f.kind === 'job') {
    if (head === null) return null;
    return { rule: { uid: head.uid }, firing: { job: f.job }, ...extra };
  }
  const firing = { backtest: { labels: { ...f.labels }, startMs: f.startMs } };
  const to = contactPoint === null ? {} : { contactPoint };
  if (head !== null && !dirty) return { rule: { uid: head.uid }, firing, ...to, ...extra };
  if (draft === null) return null;
  return {
    rule: {
      ...(head === null ? {} : { uid: head.uid }),
      draft: draft as unknown as NonNullable<AlertNotificationPreviewRequest['rule']['draft']>,
      ownerTeam: meta.ownerTeam,
      title: meta.title,
      severity: meta.severity as 'SEV1' | 'SEV2' | 'SEV3' | 'SEV4',
      labels: { ...meta.labels },
      annotations: { ...meta.annotations },
      notify: meta.notify,
    },
    firing,
    ...to,
    ...extra,
  };
}

/** A preview's run: the last answer (kept while the next loads), whether one is in flight, the error. */
export interface PreviewRun {
  readonly data: AlertNotificationPreview | null;
  readonly loading: boolean;
  readonly error: unknown;
}

/** The debounce of a changed request. */
export const PREVIEW_DEBOUNCE_MS = 400;

/**
 * Runs `req` 400 ms after it last changed (by value); the previous answer stays meanwhile. Only the
 * current request's answer is ever shown: each request takes a new token, and an answer (or a
 * failure) of an aborted or superseded one is dropped, also after a null request (review r2).
 */
export function useNotificationPreview(req: AlertNotificationPreviewRequest | null): PreviewRun {
  const api = useApi();
  const key = req === null ? null : JSON.stringify(req);
  const [run, setRun] = useState<PreviewRun>({ data: null, loading: false, error: null });
  const token = useRef(0);
  useEffect(() => {
    token.current += 1;
    const mine = token.current;
    if (key === null) {
      // No valid request (no firing, a draft that does not build): nothing is shown (review r1 #4).
      // eslint-disable-next-line react-hooks/set-state-in-effect -- the request went away
      setRun({ data: null, loading: false, error: null });
      return undefined;
    }
    const ctl = new AbortController();
    // A new request shows as updating at once; it runs after the debounce.
    setRun((r) => ({ ...r, loading: true }));
    const timer = setTimeout(() => {
      const body = JSON.parse(key) as AlertNotificationPreviewRequest;
      const current = (): boolean => !ctl.signal.aborted && token.current === mine;
      api.previewNotification(body, ctl.signal).then(
        (data) => {
          if (current()) setRun({ data, loading: false, error: null });
        },
        (error: unknown) => {
          if (current()) setRun((r) => ({ data: r.data, loading: false, error }));
        },
      );
    }, PREVIEW_DEBOUNCE_MS);
    return () => {
      clearTimeout(timer);
      ctl.abort();
    };
  }, [api, key]);
  return run;
}

/** The editor's backtest firings: its live figures of `id` over its data (none until both exist). */
export function useBacktestFirings(
  live: LiveSim | null,
  data: BacktestData | null,
  id = 'draft',
): PreviewFiringChoice[] {
  const subscribe = useCallback(
    (cb: () => void) => (live === null ? () => undefined : live.subscribe(cb)),
    [live],
  );
  const get = useCallback(() => (live === null ? null : live.snapshot()), [live]);
  const snap = useSyncExternalStore(subscribe, get, get);
  const f = snap?.result?.figures.get(id) ?? null;
  return useMemo(() => (f === null || data === null ? [] : backtestFirings(f, data)), [f, data]);
}
