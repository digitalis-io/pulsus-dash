/** Stub (plan #411 §3.2). */
import type { DataPanelSpec } from '../../api/types';

export type DrawnScale = 'linear' | 'log2' | 'log10' | 'symlog';
export interface StyleSectionProps {
  readonly vis: DataPanelSpec['vis'];
  readonly implicitNulls: 'gap' | 'zero' | null;
  readonly drawnLeftScale: DrawnScale;
  readonly errorAt: (suffix: string) => string | null;
  readonly readOnly: boolean;
  readonly onVis: (next: DataPanelSpec['vis'], o?: { typing: true }) => void;
}
export function StyleSection(_p: StyleSectionProps) {
  return null;
}
