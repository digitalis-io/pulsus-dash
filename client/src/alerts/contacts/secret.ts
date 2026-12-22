/**
 * A secret field's state (#763 §3.3, §4.3; ALR-062, T18-020). A saved secret is only its status; a
 * typed one lives in the editor's component state and leaves it once, in the save's body.
 */
import type { components } from '../../api/gen/schema';

export type SecretStatus = components['schemas']['SecretStatus'];

export type SecretDraft =
  /** Nothing saved, nothing typed. */
  | { readonly op: 'none' }
  /** Typed: new (`status` null) or replacing a saved one. Empty with a status: still to be typed. */
  | { readonly op: 'set'; readonly value: string; readonly status: SecretStatus | null }
  /** The saved one stays. */
  | { readonly op: 'keep'; readonly status: SecretStatus }
  /** The saved one is removed by the save. */
  | { readonly op: 'clear'; readonly status: SecretStatus };

export const NO_SECRET: SecretDraft = { op: 'none' };

/** A slot as read: its status when a secret is saved, else nothing. */
export function secretOf(slot: unknown): SecretDraft {
  if (typeof slot !== 'object' || slot === null) return NO_SECRET;
  const status = slot as SecretStatus;
  return status.set ? { op: 'keep', status } : NO_SECRET;
}

/** The slot as written: `undefined` is an omitted member, `null` clears. */
export function wireSecret(
  s: SecretDraft,
): { readonly keep: true } | { readonly value: string } | null | undefined {
  switch (s.op) {
    case 'none':
      return undefined;
    case 'set':
      return { value: s.value };
    case 'keep':
      return { keep: true };
    case 'clear':
      return null;
  }
}

/** Whether a value will be stored after the save. */
export function holdsSecret(s: SecretDraft): boolean {
  return s.op === 'keep' || (s.op === 'set' && s.value !== '');
}

/** The saved secret's status, whatever is being done to it. */
export function savedStatus(s: SecretDraft): SecretStatus | null {
  return s.op === 'none' || s.status?.set !== true ? null : s.status;
}

/** `s` after the user typed `value`: an emptied new field holds nothing. */
export function typed(s: SecretDraft, value: string): SecretDraft {
  const status = s.op === 'none' ? null : s.status;
  return value === '' && status === null ? NO_SECRET : { op: 'set', value, status };
}

/** An empty field that must be typed before the save (Replace, or a saved one that is gone). */
export function needed(status: SecretStatus | null): SecretDraft {
  return { op: 'set', value: '', status: status ?? { set: false } };
}
