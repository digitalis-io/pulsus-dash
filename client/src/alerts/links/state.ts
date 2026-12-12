/** Stub (#674 tests first). */
import type { BoardSpec, RuleLinkReason } from '../../api/types';
import type { RuleLink } from '../spec';
import type { HashQuery } from './hash';

export type BoardHead =
  | { readonly status: 'live'; readonly version: number; readonly spec: BoardSpec }
  | { readonly status: 'deleted'; readonly version: number }
  | { readonly status: 'missing' };

export interface LinkEval {
  readonly state: 'inSync' | 'drifted' | 'unlinked';
  readonly drift?: 'panel' | 'rule' | 'both';
  readonly reason?: RuleLinkReason;
  readonly panelHash?: string;
}

export function evaluateLink(
  _head: BoardHead,
  _link: RuleLink,
  _ruleQueries: readonly HashQuery[],
): LinkEval {
  return { state: 'inSync' };
}
