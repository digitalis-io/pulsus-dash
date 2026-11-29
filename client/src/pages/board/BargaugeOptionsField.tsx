/**
 * The bar gauge's options in the panel editor (T22 §4.7.9). Stub (tests first).
 */
import type { JSX } from 'react';
import type { VisOptions } from '../../api/types';
import type { OptionKey } from '../../boards/options';

export interface BargaugeOptionsFieldProps {
  readonly options: VisOptions | undefined;
  readonly errorAt: (key: OptionKey) => string | null;
  readonly readOnly: boolean;
  readonly onChange: (o: VisOptions | undefined) => void;
}

export function BargaugeOptionsField(p: BargaugeOptionsFieldProps): JSX.Element {
  void p;
  return <fieldset data-bargauge-options="" />;
}
