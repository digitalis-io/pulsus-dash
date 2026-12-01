/** The panel editor's Rank series by (stub). */
import type { JSX } from 'react';
import type { RankBy } from '../../boards/rank';

export interface RankByFieldProps {
  readonly kind: string;
  readonly text: string;
  readonly value: RankBy | undefined;
  readonly readOnly: boolean;
  readonly onChange: (rankBy: RankBy | undefined) => void;
  readonly label?: string;
}

export function RankByField(_p: RankByFieldProps): JSX.Element | null {
  return null;
}
