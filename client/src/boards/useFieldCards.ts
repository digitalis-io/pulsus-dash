/**
 * The Overrides section's cards (#565 part A), held by the panel editor: they outlive the section,
 * so a kind change keeps a draft, and the editor asks before it closes on one. A change of the
 * stored overrides from outside replaces the stored cards (`reconcile`).
 */
import { useState } from 'react';
import type { DataPanelSpec } from '../api/types';
import { reconcile, type FieldCard } from './fieldsEditor';

export function useFieldCards(
  vis: DataPanelSpec['vis'],
): [readonly FieldCard[], (next: readonly FieldCard[]) => void] {
  const stored = vis.fields?.overrides;
  const [cards, setCards] = useState<readonly FieldCard[]>(() => reconcile([], stored));
  const [seen, setSeen] = useState(stored);
  if (seen === stored) return [cards, setCards];
  setSeen(stored);
  const next = reconcile(cards, stored);
  if (next !== cards) setCards(next);
  return [next, setCards];
}
