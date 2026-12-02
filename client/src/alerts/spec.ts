/** The alert rule spec (T16 §5.3, #524 Part A). Stub. */
import type { FieldError } from '../api/types';

export type RuleSpecResult =
  | { readonly ok: true; readonly spec: AlertRuleSpec }
  | { readonly ok: false; readonly fields: FieldError[] };

export interface AlertRuleSpec {
  readonly title: string;
}

export function checkRuleSpecBytes(_bytes: Uint8Array): FieldError[] {
  return [];
}

export function checkRuleSpecText(_text: string): FieldError[] {
  return [];
}

export function checkRuleSpec(_value: unknown): FieldError[] {
  return [];
}

export function parseRuleSpecBytes(_bytes: Uint8Array): RuleSpecResult {
  return { ok: false, fields: [] };
}
