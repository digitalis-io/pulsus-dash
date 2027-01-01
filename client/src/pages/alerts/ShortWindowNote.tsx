/** Says by a query that its window is too short for its data, and offers a longer one (`alerts/shortWindows.ts`). */
import type { JSX } from 'react';
import type { ShortWindow } from '../../alerts/shortWindows';
import { ta } from '../../alerts/t';
import { formatSpan } from '../../i18n/span';
import { Button } from '../../kit/Button';
import { cx } from '../../kit/cx';
import { StateEncoding } from '../../theme/stateEncoding';
import styles from './Alerts.module.css';

export function ShortWindowNote(p: {
  readonly short: readonly ShortWindow[];
  /** What the press also means, such as that the chart keeps its own query. */
  readonly note?: string;
  readonly onUse: () => void;
}): JSX.Element | null {
  const w = p.short[0];
  if (w === undefined) return null;
  const values = {
    ref: w.ref,
    metric: w.metric,
    every: formatSpan(0, w.everyMs),
    window: w.text,
    n: w.samples,
  };
  // With several windows the press changes them all.
  const better = [...new Set(p.short.map((x) => x.better))].join(', ');
  const all = p.short.length > 1;
  return (
    <div
      className={cx(styles['shortWindow'], StateEncoding.watch.className)}
      role="status"
      data-short-window={w.ref}
    >
      <p>
        {ta(w.samples < 2 ? 'alerts.short.one' : 'alerts.short.some', values)}
        {p.note === undefined ? '' : ` ${p.note}`}
      </p>
      <Button
        aria-label={ta(all ? 'alerts.short.useAllOf' : 'alerts.short.useOf', {
          ref: w.ref,
          better,
        })}
        onPress={p.onUse}
      >
        {all ? ta('alerts.short.useAll') : ta('alerts.short.use', { better })}
      </Button>
    </div>
  );
}
