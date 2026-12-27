/** How a verdict of the import report looks (#888 part B): a glyph and a colour, never the colour alone. */
import type { JSX } from 'react';
import type { Verdict } from '../../import/report';
import { cx } from '../../kit/cx';
import { StateEncoding } from '../../theme/stateEncoding';
import styles from './ImportReport.module.css';

export const GLYPH: Readonly<Record<Verdict, string>> = {
  exact: '▪',
  approximated: '◐',
  missing: '○',
};
/** Its colour, as that of a state: nothing here is a failure. */
export const TONE: Readonly<Record<Verdict, string>> = {
  exact: StateEncoding.ok.className,
  approximated: StateEncoding.watch.className,
  missing: StateEncoding.degraded.className,
};
/** From best to worst, as a bar shows them. */
export const VERDICTS = ['exact', 'approximated', 'missing'] as const;

export function VerdictMark({ verdict }: { verdict: Verdict }): JSX.Element {
  return (
    <span className={cx(styles['mark'], TONE[verdict])} aria-hidden="true">
      {GLYPH[verdict]}
    </span>
  );
}
