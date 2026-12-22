/**
 * The integration kinds the editor has a form for (#763 §3.4): one entry each, so adding a kind is
 * adding an entry (and its strings and icon) here. A kind of the API without an entry is still
 * listed, tested, disabled and removed, and its settings are kept as they are.
 */
import type { FieldDef, FieldIssue, Form, HeaderRow, Json } from './form';
import { tc, type ContactsMessageId } from './t';

export type KindIconName = 'hash' | 'mail' | 'webhook' | 'smartphone' | 'siren' | 'users' | 'plug';

export interface KindDef {
  readonly kind: string;
  readonly label: ContactsMessageId;
  /** What it sends, in the Add menu. */
  readonly what: ContactsMessageId;
  /** Where its values come from. */
  readonly help: ContactsMessageId;
  readonly icon: KindIconName;
  /** `--section-hue-N`: which kind it is, never a state (VL-003). */
  readonly hue: 1 | 2 | 3 | 4 | 5 | 6;
  readonly fields: readonly FieldDef[];
  readonly create: () => Form;
  readonly read: (settings: Json) => Form;
  /** The settings with the form's changes, over the settings as read. */
  readonly write: (form: Form, base: Json) => Json;
  readonly check: (form: Form) => readonly FieldIssue[];
  /** One line about the settings, never a secret beyond its last 4 characters. */
  readonly summary: (form: Form) => string;
}

/** Every kind with a form, in the order the Add menu lists them. */
export const KINDS: readonly KindDef[] = [];

export function kindOf(kind: string): KindDef | undefined {
  return KINDS.find((k) => k.kind === kind);
}

/** The kind's name: a kind without an entry shows its raw name. */
export function kindLabel(kind: string): string {
  const k = kindOf(kind);
  return k === undefined ? kind : tc(k.label);
}

/** The rule text of every field's `.invalid` key, a header's members and a pair's key included. */
export function fieldRules(k: KindDef): ReadonlyMap<string, ContactsMessageId> {
  return new Map();
}

/** An empty header row. */
export function newHeader(id: string): HeaderRow {
  return { id, base: null, name: '', secret: false, value: '', slot: { op: 'none' } };
}
