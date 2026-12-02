/** Stub (plan #411 §3.2). */
import type { DataPanelSpec } from '../../api/types';
import type { DrawnScale } from './StyleSection';

export function AxesGroup(_p: {
  readonly vis: DataPanelSpec['vis'];
  readonly readOnly: boolean;
  readonly drawnLeftScale: DrawnScale;
  readonly errorAt: (suffix: string) => string | null;
  readonly onEdit: (next: DataPanelSpec['vis'], control: string, o?: { typing: true }) => void;
}) {
  return null;
}
