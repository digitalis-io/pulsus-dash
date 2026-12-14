/** The rule editor's notification preview drawer (#709 §4.3): not yet implemented. */
import type { JSX } from 'react';
import type { PreviewFiringChoice, RuleMeta } from '../../alerts/notificationPreview';
import type { AlertRule, PreviewDraft } from '../../api/types';

export interface NotificationPreviewDrawerProps {
  readonly head: AlertRule | null;
  readonly dirty: boolean;
  readonly draft: PreviewDraft | null;
  readonly meta: RuleMeta;
  readonly backtest: readonly PreviewFiringChoice[];
  readonly onClose: () => void;
}

export default function NotificationPreviewDrawer(_p: NotificationPreviewDrawerProps): JSX.Element {
  return <aside role="dialog" aria-modal="false" />;
}
