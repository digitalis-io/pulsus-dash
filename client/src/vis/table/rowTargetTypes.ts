/**
 * The table row Inspector target's types (T25-002 `tableRow`, T22-026; #414), apart from
 * `rowTarget.ts` so the Inspector's types reach no table model code.
 */
import type { Labels, State } from '../../data/frames';
import type { Unit } from '../../i18n/format';

export interface TableRowField {
  readonly id: string;
  readonly header: string;
  readonly text: string;
  /** A number or time cell's value; null for text and empty cells. */
  readonly value: number | null;
  /** What the Inspector has beside the text of a value mapping, `· 0` (T28-005); null without one. */
  readonly beside: string | null;
  readonly unit: Unit | null;
  readonly state: State | null;
}

export interface TableRowTarget {
  readonly panelId: string | null;
  readonly title: string;
  readonly key: string;
  /** A joined row's series keys; null for the other rows. */
  readonly members: readonly string[] | null;
  /** A time row's interval; null for the other rows. */
  readonly interval: { readonly fromMs: number; readonly toMs: number } | null;
  readonly fields: readonly TableRowField[];
  /** The worst state of all its cells, those of texts too, as the table counts it (`rowWorst`); null for none. */
  readonly worst: State | null;
  /** The row's label cells (series and joined rows); empty for a time row. */
  readonly labels: Labels;
}
