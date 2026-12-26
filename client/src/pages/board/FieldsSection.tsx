import type { JSX } from 'react';
import type { DataPanelSpec } from '../../api/types';
import type { FieldCard } from '../../boards/fieldsEditor';
import type { FieldInfo } from '../../vis/fields';

export interface FieldsSectionProps {
  readonly vis: DataPanelSpec['vis'];
  readonly cards: readonly FieldCard[];
  readonly onCards: (next: readonly FieldCard[]) => void;
  readonly fields: readonly FieldInfo[] | null;
  readonly refs: readonly string[];
  readonly errorAt: (suffix: string) => string | null;
  readonly readOnly: boolean;
  readonly asked: boolean;
  readonly onVis: (next: DataPanelSpec['vis'], o?: { typing: true }) => void;
}

export function FieldsSection(_p: FieldsSectionProps): JSX.Element | null {
  return null;
}
