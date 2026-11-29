import type { JSX } from 'react';
import type { DataPanelSpec } from '../../api/types';

export function LogDisplayField(_p: {
  readonly vis: DataPanelSpec['vis'];
  readonly errorAt: (key: string) => string | null;
  readonly readOnly: boolean;
  readonly onVis: (next: DataPanelSpec['vis']) => void;
}): JSX.Element {
  return <fieldset />;
}
