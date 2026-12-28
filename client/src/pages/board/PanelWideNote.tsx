/**
 * The header note of a panel that takes every value of a label (#888 A3f, SRF-017): All of the variable is
 * its listed values, and they are too many to send. Nothing without one.
 */
import type { JSX } from 'react';
import { tp } from '../../boards/t';
import type { WideAll } from '../../boards/usePanelRuns';
import { MAX_SELECTION_VALUES } from '../../boards/resolveVariables';
import { cx } from '../../kit/cx';
import styles from './Board.module.css';

export function PanelWideNote({ all }: { readonly all: readonly WideAll[] }): JSX.Element | null {
  if (all.length === 0) return null;
  const text = all
    .map(({ label, listed }) =>
      tp(listed > MAX_SELECTION_VALUES ? 'variables.wide.panel' : 'variables.wide.panelLong', {
        label,
      }),
    )
    .join(' ');
  return (
    <span
      role="note"
      aria-label={text}
      title={text}
      className={cx(styles['panelBadge'], styles['rankNote'])}
      data-wide-note=""
    >
      {text}
    </span>
  );
}
