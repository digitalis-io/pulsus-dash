/** When a silence holds (ALR-078): its start, its end and how it repeats, each a control. */
import { parseDate } from '@internationalized/date';
import { useRef, useState, type JSX, type ReactNode } from 'react';
import {
  Button as AriaButton,
  Calendar,
  CalendarCell,
  CalendarGrid,
  DialogTrigger,
  Heading,
  ToggleButton,
} from 'react-aria-components';
import { ts } from '../../../alerts/silences/t';
import {
  daysOfMonth,
  endOf,
  firstDay,
  fromNow,
  lengthOf,
  LENGTHS,
  sameOnDay,
  startOf,
  withEnd,
  withEvery,
  withLast,
  withLength,
  withOnDay,
  withStart,
  withUnit,
  withWeekday,
  type Unit,
  type When,
} from '../../../alerts/silences/when';
import {
  dayTextCap,
  momentText,
  onDayText,
  timesText,
  weekdayName,
  weekdayShort,
} from '../../../alerts/silences/words';
import { DAY_MIN, dayOfIso, isoOf, localOf, momentOf } from '../../../alerts/silences/zoned';
import type { SilenceWindow } from '../../../api/silences';
import { Button } from '../../../kit/Button';
import { cx } from '../../../kit/cx';
import { Dialog } from '../../../kit/Dialog';
import { Popover } from '../../../kit/Popover';
import { SegmentedControl } from '../../../kit/SegmentedControl';
import { Pic } from './parts';
import styles from './When.module.css';

/** As far ahead as a silence may begin. */
const AHEAD = 366;
const STEP = 30;

/** A day, chosen in a month. */
export function DayField(p: {
  readonly label: string;
  readonly day: number;
  readonly text: string;
  readonly min: number;
  readonly max: number;
  readonly onChange: (day: number) => void;
}): JSX.Element {
  const [open, setOpen] = useState(false);
  const day = Math.max(p.day, p.min);
  return (
    <DialogTrigger isOpen={open} onOpenChange={setOpen}>
      <Button className={cx(styles['field'])} aria-label={`${p.label}: ${p.text}`}>
        <Pic name="calendar" />
        {p.text}
      </Button>
      <Popover placement="bottom start">
        <Dialog aria-label={p.label} className={cx(styles['month'])}>
          <Calendar
            aria-label={p.label}
            autoFocus
            value={parseDate(isoOf(day))}
            minValue={parseDate(isoOf(p.min))}
            maxValue={parseDate(isoOf(Math.max(p.min, p.max)))}
            onChange={(d) => {
              setOpen(false);
              p.onChange(dayOfIso(d.toString()));
            }}
          >
            <div className={cx(styles['monthHead'])}>
              <AriaButton
                slot="previous"
                className={cx(styles['monthStep'])}
                aria-label={ts('month.before')}
              >
                <Pic name="left" />
              </AriaButton>
              <Heading className={cx(styles['monthName'])} />
              <AriaButton
                slot="next"
                className={cx(styles['monthStep'])}
                aria-label={ts('month.after')}
              >
                <Pic name="right" />
              </AriaButton>
            </div>
            <CalendarGrid className={cx(styles['monthGrid'])}>
              {(date) => <CalendarCell date={date} className={cx(styles['monthDay'])} />}
            </CalendarGrid>
          </Calendar>
        </Dialog>
      </Popover>
    </DialogTrigger>
  );
}

/** `9`, `09:30`, `9.30` or `0930` in minutes. */
export function minutesTyped(text: string): number | null {
  const m = /^(\d{1,2})(?:[:.h ]?(\d{2}))?$/.exec(text.trim());
  if (m === null) return null;
  const [h, min] = [Number(m[1]), Number(m[2] ?? 0)];
  return h < 24 && min < 60 ? h * 60 + min : null;
}

const clock = (min: number): string =>
  `${String(Math.floor(min / 60)).padStart(2, '0')}:${String(min % 60).padStart(2, '0')}`;

/** A time of the day: typed, moved by the arrows, or picked from the half hours. What isn't a time goes back. */
export function TimeField(p: {
  readonly label: string;
  readonly min: number;
  readonly onChange: (min: number) => void;
}): JSX.Element {
  const input = useRef<HTMLInputElement>(null);
  const [typed, setTyped] = useState<string | null>(null);
  const [open, setOpen] = useState(false);
  const take = (): void => {
    const min = typed === null ? null : minutesTyped(typed);
    setTyped(null);
    if (min !== null && min !== p.min) p.onChange(min);
  };
  const step = (by: number): void => {
    const now = (typed === null ? null : minutesTyped(typed)) ?? p.min;
    setTyped(null);
    p.onChange((((now + by) % DAY_MIN) + DAY_MIN) % DAY_MIN);
  };
  const nearest = Math.floor(p.min / STEP);
  return (
    <>
      <input
        ref={input}
        className={cx(styles['time'])}
        aria-label={p.label}
        value={typed ?? clock(p.min)}
        autoComplete="off"
        inputMode="numeric"
        spellCheck={false}
        onChange={(e) => {
          setTyped(e.target.value);
        }}
        onFocus={(e) => {
          e.target.select();
        }}
        onClick={() => {
          setOpen(true);
        }}
        onBlur={() => {
          setOpen(false);
          take();
        }}
        onKeyDown={(e) => {
          if (e.key === 'Enter') {
            e.preventDefault();
            setOpen(false);
            take();
          } else if (e.key === 'Escape' && (open || typed !== null)) {
            // Only what is being done here, not the dialog around it.
            e.stopPropagation();
            setOpen(false);
            setTyped(null);
          } else if (e.key === 'ArrowUp' || e.key === 'ArrowDown') {
            e.preventDefault();
            step(e.key === 'ArrowUp' ? -15 : 15);
          }
        }}
      />
      {/* For the pointer: the keyboard types, or goes by the arrows. */}
      <Popover
        isNonModal
        triggerRef={input}
        placement="bottom start"
        isOpen={open}
        onOpenChange={setOpen}
        className={cx(styles['halves'])}
      >
        <div
          aria-hidden="true"
          ref={(el) => {
            const at = el?.children[Math.max(0, nearest - 2)];
            if (at instanceof HTMLElement && el !== null) el.scrollTop = at.offsetTop;
          }}
        >
          {Array.from({ length: DAY_MIN / STEP }, (_, i) => (
            <button
              key={i}
              type="button"
              tabIndex={-1}
              className={cx(styles['half'])}
              data-on={i === nearest ? '' : undefined}
              onPointerDown={(e) => {
                // The field keeps the focus.
                e.preventDefault();
              }}
              onClick={() => {
                setTyped(null);
                setOpen(false);
                p.onChange(i * STEP);
              }}
            >
              {clock(i * STEP)}
            </button>
          ))}
        </div>
      </Popover>
    </>
  );
}

function Row(p: { readonly label: string; readonly children: ReactNode }): JSX.Element {
  return (
    <div className={cx(styles['row'])} role="group" aria-label={p.label}>
      <span className={cx(styles['rowName'])} aria-hidden="true">
        {p.label}
      </span>
      <div className={cx(styles['controls'])}>{p.children}</div>
    </div>
  );
}

const UNITS = ['none', 'day', 'week', 'month'] as const;
type UnitChoice = (typeof UNITS)[number];

export function WhenFields(p: {
  readonly when: When;
  readonly now: number;
  /** It has begun, so its start stays. */
  readonly begun: boolean;
  /** The usual lengths too: the short form has them above. */
  readonly lengths: boolean;
  readonly onChange: (w: When) => void;
}): JSX.Element {
  const { when: w, now, onChange } = p;
  const r = w.repeat;
  const { zone } = w;
  const [start, end] = [startOf(w, now), endOf(w, now)];
  const [s, e] = [localOf(start, zone), localOf(end, zone)];
  const today = localOf(now, zone).day;
  const length = lengthOf(w, now);
  const isNow = r === null && w.start === null;
  const months = r?.unit === 'month' ? daysOfMonth(r) : [];
  return (
    <div className={cx(styles['rows'])}>
      <Row label={ts('when.starts')}>
        {p.begun && r === null ? (
          <span className={cx(styles['begun'])}>
            {ts('when.began', { time: momentText(start, now, zone) })}
          </span>
        ) : (
          <>
            <ToggleButton
              className={cx(styles['option'])}
              isSelected={isNow}
              isDisabled={r !== null}
              onChange={() => {
                if (!isNow) onChange(fromNow(w, now));
              }}
            >
              {ts('when.now')}
            </ToggleButton>
            <DayField
              label={ts('when.startDay')}
              day={s.day}
              text={dayTextCap(start, now, zone)}
              min={Math.min(today, s.day)}
              max={today + AHEAD}
              onChange={(day) => {
                onChange(withStart(w, momentOf(day, s.min, zone, 'start'), now));
              }}
            />
            <TimeField
              label={ts('when.startTime')}
              min={s.min}
              onChange={(min) => {
                onChange(withStart(w, momentOf(s.day, min, zone, 'start'), now));
              }}
            />
          </>
        )}
      </Row>
      <Row label={ts('when.ends')}>
        {p.lengths && (
          <span className={cx(styles['lengths'])}>
            {LENGTHS.map((l) => (
              <ToggleButton
                key={l}
                className={cx(styles['option'])}
                isSelected={length === l}
                onChange={() => {
                  onChange(withLength(w, l, now));
                }}
              >
                {ts(l === 'morning' ? 'length.morning.short' : `length.${l}`)}
              </ToggleButton>
            ))}
          </span>
        )}
        <span className={cx(styles['pair'])}>
          {(r === null || e.day !== s.day) && (
            <DayField
              label={ts('when.endDay')}
              day={e.day}
              text={dayTextCap(end, now, zone)}
              min={s.day}
              max={s.day + (r === null ? 31 : 7)}
              onChange={(day) => {
                onChange(withEnd(w, momentOf(day, e.min, zone, 'end'), now));
              }}
            />
          )}
          <TimeField
            label={ts('when.endTime')}
            min={e.min}
            onChange={(min) => {
              // Of a repeating one the time alone is said, the next one after the start; unless it lasts a day or more.
              const day = r === null || r.to - r.from >= DAY_MIN ? e.day : s.day;
              onChange(withEnd(w, momentOf(day, min, zone, 'end'), now));
            }}
          />
        </span>
      </Row>
      <Row label={ts('when.repeats')}>
        <SegmentedControl<UnitChoice>
          label={ts('when.repeats')}
          value={r?.unit ?? 'none'}
          options={UNITS.map((id) => ({
            id,
            label: ts(id === 'none' ? 'when.never' : `when.${id}`),
          }))}
          onChange={(u) => {
            onChange(withUnit(w, u === 'none' ? null : u, now));
          }}
        />
        {r?.unit === 'week' && (
          <span className={cx(styles['weekdays'])} role="group" aria-label={ts('when.weekdays')}>
            {[0, 1, 2, 3, 4, 5, 6].map((d) => (
              <ToggleButton
                key={d}
                className={cx(styles['option'], styles['weekday'])}
                isSelected={r.weekdays.includes(d)}
                onChange={() => {
                  onChange(withWeekday(w, d));
                }}
              >
                <span aria-hidden="true">{weekdayShort(d).charAt(0)}</span>
                <span className={cx(styles['srOnly'])}>{weekdayName(d)}</span>
              </ToggleButton>
            ))}
          </span>
        )}
        {r?.unit === 'month' && (
          <SegmentedControl
            label={ts('when.onDay')}
            value={String(months.findIndex((o) => sameOnDay(o, r.on)))}
            options={months.map((o, i) => ({
              id: String(i),
              label: ts(o.kind === 'day' ? 'when.on' : 'when.onThe', { on: onDayText(o) }),
            }))}
            onChange={(i) => {
              const on = months[Number(i)];
              if (on !== undefined) onChange(withOnDay(w, on));
            }}
          />
        )}
      </Row>
      {r !== null && (
        <Row label={ts('when.every')}>
          <Every
            every={r.every}
            unit={r.unit}
            onChange={(n) => {
              onChange(withEvery(w, n));
            }}
          />
          <DayField
            label={ts('when.lastDay')}
            day={r.last}
            text={dayTextCap(momentOf(r.last, DAY_MIN / 2, zone, 'start'), now, zone)}
            min={Math.max(firstDay(r), today)}
            max={today + AHEAD}
            onChange={(day) => {
              onChange(withLast(w, day));
            }}
          />
        </Row>
      )}
    </div>
  );
}

function Every(p: {
  readonly every: number;
  readonly unit: Unit;
  readonly onChange: (n: number) => void;
}): JSX.Element {
  return (
    <>
      <span className={cx(styles['stepper'])}>
        <AriaButton
          className={cx(styles['step'])}
          aria-label={ts('when.fewer')}
          isDisabled={p.every < 2}
          onPress={() => {
            p.onChange(p.every - 1);
          }}
        >
          −
        </AriaButton>
        <span className={cx(styles['number'])} role="status">
          {p.every}
        </span>
        <AriaButton
          className={cx(styles['step'])}
          aria-label={ts('when.more')}
          onPress={() => {
            p.onChange(p.every + 1);
          }}
        >
          +
        </AriaButton>
      </span>
      <span className={cx(styles['quiet'])}>
        {ts(p.every === 1 ? `when.unit.${p.unit}` : `when.units.${p.unit}`)}
      </span>
    </>
  );
}

/** The next times of a repeating one, as the server has worked them out. */
export function NextTimes(p: {
  readonly windows: readonly SilenceWindow[];
  readonly now: number;
  readonly zone: string;
}): JSX.Element {
  return (
    <div className={cx(styles['next'])}>
      <h4>{ts('when.next')}</h4>
      <ul>
        {p.windows.map((x) => (
          <li key={x.start}>
            <b>{dayTextCap(x.start, p.now, p.zone)}</b>
            <span>{timesText(x, p.now, p.zone)}</span>
          </li>
        ))}
      </ul>
    </div>
  );
}
