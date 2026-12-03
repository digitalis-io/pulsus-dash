/** The rule preview's request and hook (#528 §3.6): a stub until the editor lands. */
import type { PreviewDraft, RulePreview } from '../api/types';
import type { RuleDraft } from './draft';

/** The preview draft of `d`, each query at the text it last ran (`runTexts`, else its text). */
export function previewDraft(
  d: RuleDraft,
  runTexts: Readonly<Record<string, string>> = {},
): PreviewDraft {
  void d;
  void runTexts;
  return { kind: '', queries: [], condition: { ref: '' }, interval: '' };
}

export interface RulePreviewRun {
  readonly data: RulePreview | null;
  readonly error: unknown;
  readonly fetching: boolean;
}

export function useRulePreviewRun(
  binding: string,
  draft: PreviewDraft | null,
  window: { readonly fromMs: number; readonly toMs: number },
): RulePreviewRun {
  void binding;
  void draft;
  void window;
  return { data: null, error: null, fetching: false };
}
