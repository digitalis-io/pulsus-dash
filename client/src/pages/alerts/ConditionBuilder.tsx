/** The Condition card (#528 §4.1): a stub until the editor lands. */
import type { JSX } from 'react';
import type { RuleDraft } from '../../alerts/draft';

export interface ConditionBuilderProps {
  readonly draft: RuleDraft;
  readonly onChange: (patch: Partial<RuleDraft>) => void;
  readonly errorOf: (pointer: string) => string | null;
}

export function ConditionBuilder(p: ConditionBuilderProps): JSX.Element | null {
  void p;
  return null;
}
