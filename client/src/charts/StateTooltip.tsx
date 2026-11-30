/**
 * The state timeline's readout lines (T21 §4.2, T21-003): the part at the pointer (its glyph, text
 * and raw value, "(in other)" for a member of "other (n)"), what is drawn there ("Shown as", with
 * "(reduced: n parts)" on a reduction mark), the run's interval and, on a reduction, its first 8
 * member runs and "+k more". Rendered inside `ChartTooltip`'s card; hidden from assistive
 * technology, which reads the same facts in the crosshair slider's value text.
 */
import type { Unit } from '../engine/api';
import { formatDate, formatTime, formatValue, formatZoneShort } from '../i18n/format';
import { t } from '../i18n/t';
import { cx } from '../kit/cx';
import { StateEncoding } from '../theme/stateEncoding';
import styles from './ChartFrame.module.css';
import { partText, shownText, type Segment } from './stateText';

function Glyph({ state }: { readonly state: Segment['part']['state'] }) {
  if (state === null) return <span className={cx(styles['swatch'])} />;
  const e = StateEncoding[state];
  return (
    <span className={cx(styles['glyph'], e.className)} aria-hidden="true">
      {e.glyph}
    </span>
  );
}

export function StateLines({
  item,
  unit,
  timeZone: tz,
}: {
  readonly item: Segment;
  readonly unit: Unit;
  readonly timeZone: string;
}) {
  const d = item.displayed;
  const range = (from: number, to: number): string =>
    `${formatTime(from, tz)} – ${formatTime(to, tz)}`;
  const more = d.memberCount - d.members.length;
  return (
    <>
      <div className={cx(styles['time'])} data-time="">
        {`${formatDate(item.atMs, tz)}, ${formatTime(item.atMs, tz)} ${formatZoneShort(tz, item.atMs)}`}
      </div>
      <div className={cx(styles['row'])} data-row="" data-part="">
        <Glyph state={item.part.state} />
        <span className={cx(styles['name'])} data-name="">
          {partText(item.part)}
        </span>
        <span className={cx(styles['value'])} data-value="">
          {item.part.value === null ? '' : formatValue(item.part.value, unit)}
        </span>
      </div>
      {(item.reason === 'reduced' || d.text !== item.part.text) && (
        <div className={cx(styles['row'])} data-shown="">
          <span className={cx(styles['name'])}>
            {t('chart.state.shownAs', { text: shownText(item) })}
          </span>
        </div>
      )}
      {d.members.map((m, k) => (
        <div
          key={`${String(m.fromMs)}:${String(k)}`}
          className={cx(styles['row'], styles['member'])}
          data-member=""
        >
          <Glyph state={m.state} />
          <span className={cx(styles['name'])}>{m.text}</span>
          <span className={cx(styles['value'])}>{range(m.fromMs, m.toMs)}</span>
        </div>
      ))}
      {more > 0 && (
        <div className={cx(styles['range'])} data-more="">
          {t('chart.state.more', { k: more })}
        </div>
      )}
      <div className={cx(styles['range'])} data-run="">
        {range(item.run.fromMs, item.run.toMs)}
      </div>
    </>
  );
}
