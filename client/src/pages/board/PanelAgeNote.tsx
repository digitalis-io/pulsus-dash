/**
 * The header note "2 h behind" of a panel whose newest value is out of date though its range reaches now (`oldNewest`,
 * #865), against the range's end, so it stays true on a board left open; in the unit subtitle's look; the exact time is its name and tooltip. Nothing otherwise.
 */
import { useMemo, type JSX } from 'react';
import type { PanelVis } from '../../api/types';
import { oldNewest } from '../../boards/newestAge';
import { formatDate, formatTime, formatValue, formatZoneShort } from '../../i18n/format';
import { t } from '../../i18n/t';
import { cx } from '../../kit/cx';
import { useTimeContext } from '../../state/useTimeContext';
import type { ExploreResult } from '../../vis/autovis';
import styles from './Board.module.css';

/** Whole days, hours or minutes: `2 h`. */
function ageText(ms: number): string {
  const unit = [86_400_000, 3_600_000].find((u) => ms >= u) ?? 60_000;
  return formatValue(Math.floor(ms / unit) * unit, { kind: 'time', base: 'ms' });
}

export function PanelAgeNote(p: {
  /** The kind it's drawn as. */
  readonly vis: string | undefined;
  readonly options: PanelVis['options'];
  readonly result: ExploreResult | undefined;
}): JSX.Element | null {
  const { search, timeZone: tz } = useTimeContext();
  const { vis, options, result } = p;
  const old = useMemo(
    () => (search.to === 'now' ? oldNewest(vis, options, result) : null),
    [search.to, vis, options, result],
  );
  if (old === null) return null;
  const { atMs: at, ageMs } = old;
  const age = ageText(ageMs);
  const time = `${formatDate(at, tz)}, ${formatTime(at, tz)} ${formatZoneShort(tz, at)}`;
  const full = t('panel.age.full', { time, age });
  return (
    <span
      role="note"
      aria-label={full}
      title={full}
      className={cx(styles['unit'])}
      data-age-note=""
    >
      {t('panel.age', { age })}
    </span>
  );
}
