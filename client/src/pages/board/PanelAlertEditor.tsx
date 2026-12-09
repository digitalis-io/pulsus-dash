/** The panel's alert window (#527 §4.2). Stub until the implementation lands. */
import type { ReactNode } from 'react';
import type { AuthoringRequest } from '../../alerts/authoring';
import type { PanelSource } from '../../alerts/fromPanel';
import type { AlertSeed } from '../../alerts/seed';
import type { Clocks } from '../../alerts/submission';

export interface PanelAlertEditorProps {
  readonly request: Exclude<AuthoringRequest, { kind: 'promote' }>;
  readonly src: PanelSource;
  readonly seed: AlertSeed;
  readonly tenant: string;
  readonly body: ReactNode;
  readonly onClose: () => void;
  readonly clocks?: Clocks;
}

export function PanelAlertEditor(_p: PanelAlertEditorProps) {
  return null;
}
