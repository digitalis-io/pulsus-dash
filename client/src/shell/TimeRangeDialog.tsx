/**
 * The time range dialog (IA-020, IA-023, T08-008), loaded lazily by `TimeRangePicker`. In DOM order:
 * quick ranges, From and To fields, a range calendar in the Context's zone, the zone select (the
 * browser's, UTC or the URL's, #294), Apply, and the
 * share controls (`ShareLinkControls`). Apply validates both fields and focuses the first invalid
 * one.
 */
import {
  fromAbsolute,
  toCalendarDate,
  toZoned,
  type CalendarDate,
  type DateValue,
} from '@internationalized/date';
import { useRef, useState } from 'react';
import {
  Button as AriaButton,
  CalendarCell,
  CalendarGrid,
  Heading,
  ListBox,
  ListBoxItem,
  RangeCalendar,
  type Key,
  type RangeValue,
  type Selection,
} from 'react-aria-components';
import {
  browserTimeZone,
  formatZone,
  QUICK_RANGES,
  quickRangeLabel,
  quickRangeOf,
} from '../i18n/format';
import { t } from '../i18n/start';
import { Button } from '../kit/Button';
import { Select } from '../kit/Select';
import { TextField } from '../kit/TextField';
import {
  parseTimeExpr,
  printTimeExpr,
  resolveTimeExpr,
  timeExprErrorMessage,
} from '../state/timeExpr';
import type { TimeContext } from '../state/useTimeContext';
import { ShareLinkControls } from './ShareLinkControls';
import styles from './TimeRangeDialog.module.css';
import { cx } from '../kit/cx';

function startOfDayIso(d: CalendarDate, timeZone: string): string {
  return printTimeExpr({ kind: 'absolute', ms: toZoned(d, timeZone).toDate().getTime() });
}

function calendarRange(fromMs: number, toMs: number, timeZone: string): RangeValue<CalendarDate> {
  const start = toCalendarDate(fromAbsolute(fromMs, timeZone));
  const end = toCalendarDate(fromAbsolute(Math.max(fromMs, toMs - 1), timeZone));
  return { start, end };
}

/** The zone select's id for the browser's zone (no `tz` in the URL). */
const BROWSER = 'browser';

/**
 * The zone choices (#294): the browser's, UTC, and the URL's zone when it is another (a board's
 * saved zone, or a shared link's).
 */
function zoneOptions(current: string | null, atMs: number): { id: string; label: string }[] {
  const out = [
    { id: BROWSER, label: t('time.zone.browser', { zone: formatZone(browserTimeZone(), atMs) }) },
    { id: 'UTC', label: 'UTC' },
  ];
  if (current !== null && current !== 'UTC') out.push({ id: current, label: current });
  return out;
}

export interface TimeRangeDialogProps {
  time: TimeContext;
  onClose: () => void;
}

export function TimeRangeDialog({ time, onClose }: TimeRangeDialogProps) {
  const { search, window, timeZone, anchorMs, dispatch, zoneParam, setZone } = time;
  const [from, setFrom] = useState(search.from);
  const [to, setTo] = useState(search.to);
  const [fromError, setFromError] = useState<string | null>(null);
  const [toError, setToError] = useState<string | null>(null);
  const [range, setRange] = useState(() => calendarRange(window.fromMs, window.toMs, timeZone));
  const fromRef = useRef<HTMLInputElement>(null);
  const toRef = useRef<HTMLInputElement>(null);

  const quick = quickRangeOf(search);

  const onQuick = (keys: Selection): void => {
    if (keys !== 'all') {
      const [key] = [...keys];
      if (typeof key === 'string') dispatch({ type: 'setRange', from: `now-${key}`, to: 'now' });
    }
    onClose();
  };

  const onCalendar = (r: RangeValue<DateValue> | null): void => {
    if (r === null) return;
    const start = toCalendarDate(r.start);
    const end = toCalendarDate(r.end);
    setRange({ start, end });
    setFrom(startOfDayIso(start, timeZone));
    setTo(startOfDayIso(end.add({ days: 1 }), timeZone));
    setFromError(null);
    setToError(null);
  };

  const apply = (): void => {
    const f = parseTimeExpr(from.trim());
    const tt = parseTimeExpr(to.trim());
    setFromError(f.ok ? null : timeExprErrorMessage(f.error));
    setToError(tt.ok ? null : timeExprErrorMessage(tt.error));
    if (!f.ok) {
      fromRef.current?.focus();
      return;
    }
    if (!tt.ok) {
      toRef.current?.focus();
      return;
    }
    const fromMs = resolveTimeExpr(f.expr, anchorMs, timeZone);
    const toMs = resolveTimeExpr(tt.expr, anchorMs, timeZone);
    if (fromMs >= toMs) {
      setToError(t('time.toNotAfterFrom'));
      toRef.current?.focus();
      return;
    }
    dispatch({ type: 'setRange', from: printTimeExpr(f.expr), to: printTimeExpr(tt.expr) });
    onClose();
  };

  const selected: Key[] = quick === null ? [] : [quick];

  return (
    <div className={cx(styles['dialog'])}>
      <ListBox
        aria-label={t('time.quickRanges')}
        selectionMode="single"
        selectedKeys={selected}
        onSelectionChange={onQuick}
        autoFocus
        className={cx(styles['quick'])}
      >
        {QUICK_RANGES.map((q) => (
          <ListBoxItem key={q} id={q} className={cx(styles['option'])}>
            {quickRangeLabel(q)}
          </ListBoxItem>
        ))}
      </ListBox>
      <div className={cx(styles['custom'])}>
        <div className={cx(styles['fields'])}>
          <TextField
            label={t('time.from')}
            value={from}
            onChange={setFrom}
            error={fromError}
            mono
            inputRef={fromRef}
            autoComplete="off"
            spellCheck="false"
          />
          <TextField
            label={t('time.to')}
            value={to}
            onChange={setTo}
            error={toError}
            mono
            inputRef={toRef}
            autoComplete="off"
            spellCheck="false"
          />
        </div>
        <RangeCalendar
          aria-label={t('time.calendar')}
          value={range}
          onChange={onCalendar}
          defaultFocusedValue={range.start}
          className={cx(styles['calendar'])}
        >
          <div className={cx(styles['calendarHeader'])}>
            <AriaButton
              slot="previous"
              aria-label={t('time.previous')}
              className={cx(styles['nav'])}
            >
              ‹
            </AriaButton>
            <Heading className={cx(styles['heading'])} />
            <AriaButton slot="next" aria-label={t('time.next')} className={cx(styles['nav'])}>
              ›
            </AriaButton>
          </div>
          <CalendarGrid className={cx(styles['grid'])}>
            {(date) => <CalendarCell date={date} className={cx(styles['cell'])} />}
          </CalendarGrid>
        </RangeCalendar>
        <div className={cx(styles['zone'])}>
          <Select<string>
            label={t('time.zone.label')}
            value={zoneParam ?? BROWSER}
            options={zoneOptions(zoneParam, anchorMs)}
            onChange={(z) => {
              setZone(z === BROWSER ? null : z);
            }}
          />
        </div>
        <div className={cx(styles['actions'])}>
          <Button variant="primary" onPress={apply}>
            {t('time.apply')}
          </Button>
        </div>
        <ShareLinkControls />
      </div>
    </div>
  );
}
