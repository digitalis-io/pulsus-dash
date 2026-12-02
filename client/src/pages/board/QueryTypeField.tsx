/** Stub (#551). */
import type { JSX } from 'react';

export interface QueryTypeFieldProps {
  readonly value: 'range' | 'instant' | undefined;
  readonly hint: 'reduced' | 'histogram';
  readonly error: string | null;
  readonly readOnly: boolean;
  readonly lang: 'promql' | 'logql';
  readonly onChange: (v: 'instant' | undefined) => void;
}

export function QueryTypeField(_p: QueryTypeFieldProps): JSX.Element | null {
  return null;
}
