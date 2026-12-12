/** Stub (#674 tests first). */
import type { Api } from '../../api/Api';
import { ApiError, type AlertRule, type LinkDrift, type PreviewDraft } from '../../api/types';
import type { AlertRuleSpec } from '../spec';

export type LinkApi = Pick<Api, 'getAlertRuleLinkDrift' | 'getAlertRule' | 'resyncAlertRuleLink'>;

export interface LinkPair {
  readonly drift: LinkDrift;
  readonly head: AlertRule;
}

export const PAIR_TRIES = 3;
export const RESYNC_RETRIES = 4;

export type ResyncOutcome =
  | { readonly kind: 'saved'; readonly rule: AlertRule; readonly changed: boolean }
  | { readonly kind: 'reconfirm'; readonly pair: LinkPair }
  | { readonly kind: 'unlinked'; readonly pair: LinkPair };

export function resyncedSpec(spec: AlertRuleSpec, _drift: LinkDrift): AlertRuleSpec {
  return spec;
}

export function specPreviewDraft(spec: AlertRuleSpec): PreviewDraft {
  return { kind: spec.kind, queries: [], interval: spec.interval, condition: { ref: '' } };
}

export function readLinkPair(
  _api: LinkApi,
  _uid: string,
  _board: string,
  _panel: string,
  _signal?: AbortSignal,
): Promise<LinkPair> {
  return Promise.reject(new ApiError('notImplemented', 'stub'));
}

export function resyncLink(
  _api: LinkApi,
  _uid: string,
  _board: string,
  _panel: string,
  _shown: LinkPair,
): Promise<ResyncOutcome> {
  return Promise.reject(new ApiError('notImplemented', 'stub'));
}
