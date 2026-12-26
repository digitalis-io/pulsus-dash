/**
 * The header note "2 h ago" of a panel whose newest value is out of date though its range reaches now (`oldNewest`,
 * #865), in the unit subtitle's look; the exact time is its name and tooltip. Nothing otherwise.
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
  const { search, window: w, timeZone: tz } = useTimeContext();
  const { vis, options, result } = p;
  const at = useMemo(
    () => (search.to === 'now' ? oldNewest(vis, options, result, w.toMs) : null),
    [search.to, vis, options, result, w.toMs],
  );
  if (at === null) return null;
  const ago = t('panel.age', { age: ageText(w.toMs - at) });
  const time = `${formatDate(at, tz)}, ${formatTime(at, tz)} ${formatZoneShort(tz, at)}`;
  const full = t('panel.age.full', { time, ago });
  return (
    <span
      role="note"
      aria-label={full}
      title={full}
      className={cx(styles['unit'])}
      data-age-note=""
    >
      {ago}
    </span>
  );
}
