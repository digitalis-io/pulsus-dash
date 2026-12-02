/**
 * The fixed-view hint (owner decision 2026-12-01, T27 §4.3): the Waterfall look's camera is fixed,
 * so a pan there (a Shift + drag, a right or middle drag, two fingers, Shift + an arrow) shows
 * "View is fixed in Waterfall" over the chart for 1 s. It fades with the wheel hint's style (no
 * fade under reduced motion); the polite live region speaks it as it shows.
 */
import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react';
import { t } from '../i18n/t';
import { cx } from '../kit/cx';
import styles from './WheelHint.module.css';

export const FIXED_VIEW_HINT_MS = 1000;

/** `show` for the frame's `viewFixedHint` event; `hint` goes inside the positioned frame. */
export function useFixedViewHint(): { show: () => void; hint: ReactNode } {
  const [visible, setVisible] = useState(false);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);

  const show = useCallback(() => {
    setVisible(true);
    if (timer.current !== null) clearTimeout(timer.current);
    timer.current = setTimeout(() => {
      timer.current = null;
      setVisible(false);
    }, FIXED_VIEW_HINT_MS);
  }, []);

  useEffect(
    () => () => {
      if (timer.current !== null) clearTimeout(timer.current);
      timer.current = null;
    },
    [],
  );

  const text = t('chart.view3dFixed');
  const hint = (
    <>
      <div
        className={cx(styles['hint'])}
        data-view-fixed-hint=""
        data-visible={visible ? 'true' : 'false'}
        aria-hidden="true"
      >
        {text}
      </div>
      <span className={cx(styles['srOnly'])} aria-live="polite">
        {visible ? text : ''}
      </span>
    </>
  );
  return { show, hint };
}
