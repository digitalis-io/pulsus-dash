/** Stub (#674 tests first). */
import type { JSX } from 'react';
import type { AlertRule } from '../../api/types';

export interface LinkDriftDialogProps {
  readonly uid: string;
  readonly board: string;
  readonly panel: string;
  readonly where: string;
  readonly view: 'compare' | 'resync';
  readonly resyncBlocked: string | null;
  readonly onResynced: (rule: AlertRule, message: string) => void;
  readonly onClose: () => void;
}

export function LinkDriftDialog(_p: LinkDriftDialogProps): JSX.Element | null {
  return null;
}
