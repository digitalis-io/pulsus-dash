import type { JSX } from 'react';
import { severityState } from '../../../alerts/condition';
import { cx } from '../../../kit/cx';
import { StateEncoding } from '../../../theme/stateEncoding';
import styles from '../Alerts.module.css';

/** A severity as a glyph and its text in the severity's state (never colour alone). */
export function SeverityTag({ severity }: { readonly severity: string }): JSX.Element {
  const sev = (['SEV1', 'SEV2', 'SEV3', 'SEV4'] as const).find((x) => x === severity);
  const e = StateEncoding[sev === undefined ? 'unknown' : severityState(sev)];
  return (
    <span className={cx(styles['sevTag'], e.className)} data-severity={severity}>
      <span aria-hidden="true">{e.glyph}</span>
      {severity}
    </span>
  );
}
