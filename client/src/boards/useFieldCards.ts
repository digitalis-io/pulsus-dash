import { useState } from 'react';
import type { DataPanelSpec } from '../api/types';
import type { FieldCard } from './fieldsEditor';

export function useFieldCards(
  _vis: DataPanelSpec['vis'],
): [readonly FieldCard[], (next: readonly FieldCard[]) => void] {
  return useState<readonly FieldCard[]>([]);
}
