/**
 * Panel header notes with the header badge's look. A saved instant panel that runs over the range
 * (#551 §4; T22-020): Instant is PromQL's, so a LogQL panel with `queryType: 'instant'` runs its
 * range (log) query and says so. Nothing when `shown` is false.
 */
import type { JSX } from 'react';
import { tp } from '../../boards/t';
import { t } from '../../i18n/t';
import { cx } from '../../kit/cx';
import styles from './Board.module.css';

export function PanelInstantNote({ shown }: { readonly shown: boolean }): JSX.Element | null {
  if (!shown) return null;
  return (
    <span role="note" className={cx(styles['panelBadge'])} data-instant-note="">
      {t('panel.instant.logql')}
    </span>
  );
}

/** The header note of a panel that is drawn without settings that only a newer version knows (#888). */
export function PanelNewerNote({ shown }: { readonly shown: boolean }): JSX.Element | null {
  if (!shown) return null;
  const text = tp('panel.cut');
  return (
    <span
      role="note"
      title={text}
      className={cx(styles['panelBadge'], styles['rankNote'])}
      data-newer-note=""
    >
      {text}
    </span>
  );
}

/**
 * The header note of a line whose fields mix units on one axis (#421, T27-006): a third unit
 * dimension stays on the left axis, so its ticks read another unit than some series. Nothing when
 * `shown` is false.
 */
export function PanelUnitsNote({ shown }: { readonly shown: boolean }): JSX.Element | null {
  if (!shown) return null;
  return (
    <span role="note" className={cx(styles['panelBadge'])} data-units-note="">
      {t('panel.fields.mixedUnits')}
    </span>
  );
}

/**
 * The header note of a minimum step or data interval that sets nothing (ADR-0092): each of `names` is
 * a variable whose value is no duration from 15 s to 1 d. Nothing without one.
 */
export function PanelStepNote({
  names,
}: {
  readonly names: readonly string[];
}): JSX.Element | null {
  if (names.length === 0) return null;
  const text = names.map((name) => tp('step.bad', { name })).join(' · ');
  return (
    <span
      role="note"
      aria-label={text}
      title={text}
      className={cx(styles['panelBadge'], styles['rankNote'])}
      data-step-note=""
    >
      {text}
    </span>
  );
}
