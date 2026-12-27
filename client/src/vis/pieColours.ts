import type { CategoryRow } from '../data/frames';
export function withPartColours(rows: readonly CategoryRow[]): CategoryRow[] {
  return [...rows];
}
