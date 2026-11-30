/**
 * A Clock panel's body (T24-010 to T24-015, T24-017; #199): one named region with a row per zone and
 * the countdown under them. The rows re-render at the wall clock's due times only (`useWallClock`,
 * the page's one scheduler: the next minute, or second with `seconds`, or the countdown's next
 * change). A row is a `group` named `‹label›, ‹time›, ‹date›, ‹day/night›, ‹offset›`; the clock text
 * is not live. The countdown's crossings (15, 5 and 1 min, and `since … (0 s)`; T24-012) are
 * announced politely, never on the first render, and once on a resume after a crossing while the
 * page was hidden.
 */
import { memo, useEffect, useMemo, useRef, useState, type ReactElement } from 'react';
import type { WidgetPanelSpec } from '../../api/types';
import { t } from '../../i18n/t';
import { cx } from '../../kit/cx';
import { Icon } from '../../kit/Icon';
import { boundaryDue, countdownDue, useWallClock } from '../../state/wallClock';
import { useTimeZone } from '../../state/timeZone';
import { clockOptions } from '../spec';
import type { RegionName } from '../text/TextBody';
import styles from './Clock.module.css';
import { countdownAnnounce, countdownRow, zoneRow, type ZoneRow } from './format';

const SECOND = 1_000;
const MINUTE = 60_000;

/** The row's accessible name (T24-017). */
function rowName(r: ZoneRow): string {
  const phase = t(r.night ? 'clock.night' : 'clock.day');
  return r.date === ''
    ? t('clock.rowNoDate', { label: r.label, time: r.time, phase, offset: r.offset })
    : t('clock.row', { label: r.label, time: r.time, date: r.date, phase, offset: r.offset });
}

/** The time type by zone count (T24-015): 32 px for one, 24 px for 2–4, 18 px for more. */
const sizeOf = (n: number): string =>
  n <= 1 ? (styles['one'] ?? '') : n <= 4 ? (styles['few'] ?? '') : (styles['many'] ?? '');

export const ClockBody = memo(function ClockBody({
  panel,
  name,
}: {
  panel: WidgetPanelSpec;
  name: RegionName;
}): ReactElement {
  const o = clockOptions(panel.vis.options);
  const ctx = useTimeZone();
  const to = o.countdown === null ? NaN : Date.parse(o.countdown.to);
  const unit = o.seconds ? SECOND : MINUTE;
  const due = useMemo(() => {
    const tick = boundaryDue(unit);
    if (!Number.isFinite(to)) return tick;
    const count = countdownDue(to);
    return (now: number): number => Math.min(tick(now), count(now));
  }, [unit, to]);
  const now = useWallClock(due);
  const rows = o.zones.map((z) => zoneRow(now, z, ctx, o));
  const first = rows.find((r) => !r.unknown)?.tz ?? ctx;
  const countdown =
    o.countdown === null ? null : countdownRow(now, o.countdown, first, o.hourCycle);
  // T24-012: announce a crossing since the last render, never the first one.
  const [said, setSaid] = useState('');
  const last = useRef<number | null>(null);
  const text = countdown === null ? null : t('clock.countdownRow', countdown);
  useEffect(() => {
    if (!Number.isFinite(to)) {
      last.current = null;
      return;
    }
    const r = to - now;
    const prev = last.current;
    last.current = r;
    if (prev !== null && text !== null && countdownAnnounce(prev, r) !== null) setSaid(text);
  }, [now, to, text]);
  const region =
    'labelledBy' in name ? { 'aria-labelledby': name.labelledBy } : { 'aria-label': name.label };
  return (
    <div
      role="region"
      {...region}
      className={cx(styles['region'], sizeOf(rows.length))}
      data-clock-body=""
    >
      <div className={cx(styles['rows'])}>
        {rows.map((r, i) =>
          r.unknown ? (
            <div
              key={`${String(i)}:${r.tz}`}
              role="group"
              aria-label={r.label}
              className={cx(styles['row'])}
            >
              <p className={cx(styles['unknown'])} data-clock-unknown="">
                {r.label}
              </p>
            </div>
          ) : (
            <div
              key={`${String(i)}:${r.tz}`}
              role="group"
              aria-label={rowName(r)}
              className={cx(styles['row'], r.night ? styles['night'] : undefined)}
              data-clock-row=""
              data-night={r.night ? '' : undefined}
            >
              <span className={cx(styles['phase'])}>
                <Icon name={r.night ? 'moon' : 'sun'} />
              </span>
              <span
                key={r.time}
                className={cx(styles['time'])}
                data-clock-time=""
                aria-hidden="true"
              >
                {r.time}
              </span>
              <span className={cx(styles['meta'])} aria-hidden="true">
                <span className={cx(styles['label'])}>{r.label}</span>
                <span className={cx(styles['detail'])}>
                  {[r.date, r.offset, r.dayDiff].filter((x) => x !== '').join(' · ')}
                </span>
              </span>
            </div>
          ),
        )}
      </div>
      {countdown !== null && (
        <p className={cx(styles['countdown'])} data-clock-countdown="">
          <span className={cx(styles['countdownLabel'])}>{countdown.label}</span>
          <span key={countdown.text} className={cx(styles['countdownText'])}>
            {countdown.text}
          </span>
        </p>
      )}
      <p className={cx(styles['srOnly'])} aria-live="polite" data-clock-announce="">
        {said}
      </p>
    </div>
  );
});
