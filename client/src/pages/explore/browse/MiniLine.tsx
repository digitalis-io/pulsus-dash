/** A small line without axes: how a thing went lately, not how much it was. It takes the colour of the text around it. */
import { useId, useMemo, type JSX } from 'react';
import { cx } from '../../../kit/cx';
import styles from './browse.module.css';
import { miniPath, SIDE } from './miniPath';

export interface MiniLineProps {
  /** Evenly apart; null: a gap. */
  readonly points: readonly (number | null)[];
  /** Small changes look small (`miniPath`). */
  readonly isCalm?: boolean;
  /** A soft fill under it, for a large one. */
  readonly filled?: boolean;
}

export function MiniLine({ points, isCalm = false, filled = false }: MiniLineProps): JSX.Element {
  const id = useId();
  const { line, area } = useMemo(() => miniPath(points, isCalm), [points, isCalm]);
  return (
    <svg
      className={cx(styles['miniLine'])}
      viewBox={`0 0 ${String(SIDE)} ${String(SIDE)}`}
      preserveAspectRatio="none"
      aria-hidden="true"
      data-mini-line=""
    >
      {filled && (
        <>
          <linearGradient id={id} x1="0" y1="0" x2="0" y2="1">
            <stop offset="0" className={cx(styles['miniTop'])} />
            <stop offset="1" className={cx(styles['miniFoot'])} />
          </linearGradient>
          <path d={area} fill={`url(#${id})`} />
        </>
      )}
      <path d={line} className={cx(styles['miniStroke'])} />
    </svg>
  );
}
