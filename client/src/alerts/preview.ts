/**
 * The rule preview's request and query (#528 §3.6; ALR-099): the draft's planning members, each
 * query at the text it last ran, sent to `POST …/alerting/rules/preview`, which plans the
 * condition ref as the evaluator's tick does and runs it on the rule's step grid. The client plans
 * nothing. The cache key holds the binding the draft queries, and no placeholder is kept across
 * keys, so a switched tenant never shows the other's series.
 */
import { useQuery } from '@tanstack/react-query';
import { useApi } from '../app/providers';
import type { PreviewDraft, RulePreview } from '../api/types';
import type { RuleDraft } from './draft';

/** The most grid steps a preview runs (the server's cap, `range.too_long`). */
export const MAX_PREVIEW_STEPS = 11_000;

/**
 * The preview draft of `d`: each query at the text it last ran (`runTexts`, else its text). An
 * SLO burn draft goes as kind threshold with its ratio ref (#684 §3.1): the routes plan the ref
 * the evaluator reads, unchanged.
 */
export function previewDraft(
  d: RuleDraft,
  runTexts: Readonly<Record<string, string>> = {},
): PreviewDraft {
  return {
    ...(d.tenant === undefined ? {} : { tenant: d.tenant }),
    kind: d.condition.type === 'noData' ? 'absence' : 'threshold',
    queries: d.queries.map((q) => ({
      ref: q.ref,
      lang: q.kind === 'expression' ? 'expression' : d.lang,
      text: runTexts[q.ref] ?? q.text,
      ...(q.rate === undefined ? {} : { rate: q.rate }),
      ...(q.planStepMs === undefined ? {} : { planStepMs: q.planStepMs }),
      ...(q.scrapeMs === undefined ? {} : { scrapeMs: q.scrapeMs }),
    })),
    condition: { ref: d.condition.ref },
    interval: d.interval,
    ...d.keep,
  };
}

/** A duration of the interval pattern in ms (`1m` → 60 000); null when it does not read. */
export function durationMs(d: string): number | null {
  const m = /^([1-9][0-9]{0,4})([smh])$/.exec(d);
  if (m === null) return null;
  return Number(m[1]) * (m[2] === 's' ? 1_000 : m[2] === 'm' ? 60_000 : 3_600_000);
}

/** The step the preview runs at before any class floor: the condition ref's `planStepMs`, else the interval. */
export function candidateStepMs(d: RuleDraft): number | null {
  const q = d.queries.find((x) => x.ref === d.condition.ref);
  return q?.planStepMs ?? durationMs(d.interval);
}

/** Whether `window` fits the preview's grid at `stepMs` (at most 11 000 steps). */
export function fitsPreview(
  window: { readonly fromMs: number; readonly toMs: number },
  stepMs: number,
): boolean {
  const start = Math.floor(window.fromMs / stepMs) * stepMs;
  const end = Math.ceil(window.toMs / stepMs) * stepMs;
  return (end - start) / stepMs <= MAX_PREVIEW_STEPS;
}

export interface RulePreviewRun {
  /** This key's answer; null before it (never another key's). */
  readonly data: RulePreview | null;
  readonly error: unknown;
  readonly fetching: boolean;
}

/**
 * The preview of `draft` (null: nothing to run) over `window`, under the key
 * `['rulePreview', binding, JSON(body)]`.
 */
export function useRulePreviewRun(
  binding: string,
  draft: PreviewDraft | null,
  window: { readonly fromMs: number; readonly toMs: number },
): RulePreviewRun {
  const api = useApi();
  const body = draft === null ? null : { draft, from: window.fromMs, to: window.toMs };
  const q = useQuery({
    queryKey: ['rulePreview', binding, JSON.stringify(body)],
    queryFn: ({ signal }) => {
      if (body === null) throw new Error('rule preview: no draft');
      return api.previewAlertRule(body, signal);
    },
    enabled: body !== null,
    retry: false,
    staleTime: 30_000,
  });
  return { data: q.data ?? null, error: q.error, fetching: q.isFetching };
}
