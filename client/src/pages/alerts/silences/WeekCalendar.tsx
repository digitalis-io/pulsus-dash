/**
 * The week with the silence of the form in it, and the others behind it (ALR-078). It is dragged to another time or day, and its
 * lower edge to another end; the arrows do the same. A press on a free place moves it there. All times are of the form's zone.
 */
import { useRef, useState, type JSX } from 'react';
import type { Silence, SilenceWindow } from '../../../api/silences';
import { useDrag } from '../../../alerts/silences/drag';
import { ts } from '../../../alerts/silences/t';
import {
  fromSchedule,
  heldStart,
  placed,
  windowsIn,
  type When,
} from '../../../alerts/silences/when';
import { monthName, timesText, weekdayShort, windowText } from '../../../alerts/silences/words';
import { DAY_MIN, dateOf, localOf, momentOf, weekdayOf } from '../../../alerts/silences/zoned';
import { formatHourMinute } from '../../../i18n/format';
import { Button } from '../../../kit/Button';
import { cx } from '../../../kit/cx';
import { Pic, Placed, valueOf } from './parts';
import { useWidth } from '../shared/useWidth';
import styles from './When.module.css';

/** A phone has room for three days. */
const PHONE = 520;
const HOUR_STEP = 2;

/** The part of a window that lies on a day: from and to in parts of it. */
interface Piece {
  readonly col: number;
  readonly from: number;
  readonly to: number;
  /** It began on an earlier day in sight. */
  readonly goesOn: boolean;
}

function piecesOf(w: SilenceWindow, first: number, cols: number, zone: string): Piece[] {
  const [a, b] = [localOf(w.start, zone), localOf(w.end, zone)];
  const out: Piece[] = [];
  for (let day = Math.max(a.day, first); day <= Math.min(b.day, first + cols - 1); day++) {
    const from = day === a.day ? a.min : 0;
    const to = day === b.day ? b.min : DAY_MIN;
    if (to <= from) continue;
    out.push({
      col: day - first,
      from: from / DAY_MIN,
      to: to / DAY_MIN,
      goesOn: day !== a.day && day > first,
    });
  }
  return out;
}

/** The other silences on the days in sight, those at one time side by side. */
function othersIn(
  silences: readonly Silence[],
  first: number,
  cols: number,
  zone: string,
  now: number,
) {
  const from = momentOf(first, 0, zone, 'start');
  const to = momentOf(first + cols, 0, zone, 'end');
  const all = silences.flatMap((s) => {
    if (s.schedule === undefined || s.window === undefined) return [];
    const { window: next } = s;
    return windowsIn(fromSchedule(s.schedule, zone), now, Math.max(from, next.start), to)
      .map((w) => (w.start < next.end && w.end > next.start ? next : w))
      .flatMap((w) => piecesOf(w, first, cols, zone).map((piece) => ({ s, w, piece })));
  });
  return Array.from({ length: cols }, (_, col) => {
    const mine = all.filter((o) => o.piece.col === col).sort((a, b) => a.piece.from - b.piece.from);
    const ends: number[] = [];
    const laned = mine.map((o) => {
      const free = ends.findIndex((e) => e <= o.piece.from);
      const lane = free < 0 ? ends.length : free;
      ends[lane] = o.piece.to;
      return { ...o, lane };
    });
    return laned.map((o) => {
      const beside = laned.filter((q) => q.piece.from < o.piece.to && q.piece.to > o.piece.from);
      return { ...o, lanes: Math.max(...beside.map((q) => q.lane)) + 1 };
    });
  }).flat();
}

/** How the name stands in a block, by its width in px and its part of the day: across, down it (in lines where they fit), or in its tooltip alone. */
function nameIn(width: number, high: number): 'lines' | 'line' | 'down' | 'downs' | 'none' {
  if (width > 70) return high > 0.08 ? 'lines' : high > 0.03 ? 'line' : 'none';
  if (high >= 0.08) return width > 34 ? 'downs' : width > 14 ? 'down' : 'none';
  return width > 44 && high > 0.03 ? 'line' : 'none';
}

export interface Shown {
  /** The first day in sight. */
  readonly first: number;
  readonly set: (day: number) => void;
}

/** The first day that brings the silence in sight, a day before it when it has one. */
export const firstShown = (w: When, now: number): number =>
  Math.max(localOf(now, w.zone).day, localOf(heldStart(w, now), w.zone).day - 1);

/** The month in sight and the way to another week, for the head of the card. */
export function WeekSteps(p: {
  readonly shown: Shown;
  readonly zone: string;
  readonly now: number;
}): JSX.Element {
  const { first, set } = p.shown;
  const today = localOf(p.now, p.zone).day;
  const [a, b] = [dateOf(first), dateOf(first + 6)];
  const from = monthName(a.month);
  const to = `${monthName(b.month)} ${String(b.year)}`;
  const isBack = first <= today;
  return (
    <>
      <b className={cx(styles['months'])} aria-live="polite">
        {a.month === b.month ? to : ts('cal.to', { from, to })}
      </b>
      <Button
        variant="ghost"
        className={cx(styles['weekStep'])}
        aria-label={ts('cal.before')}
        isDisabled={isBack}
        onPress={() => {
          set(Math.max(today, first - 7));
        }}
      >
        <Pic name="left" />
      </Button>
      <Button
        isDisabled={isBack}
        onPress={() => {
          set(today);
        }}
      >
        {ts('cal.today')}
      </Button>
      <Button
        variant="ghost"
        className={cx(styles['weekStep'])}
        aria-label={ts('cal.after')}
        onPress={() => {
          set(first + 7);
        }}
      >
        <Pic name="right" />
      </Button>
    </>
  );
}

export function WeekCalendar(p: {
  readonly when: When;
  readonly now: number;
  readonly begun: boolean;
  /** It mutes nothing before that: now, or the end that a time would have had that somebody ended. */
  readonly notBefore: number;
  readonly reason: string;
  readonly others: readonly Silence[];
  readonly shown: Shown;
  readonly onChange: (w: When) => void;
}): JSX.Element {
  const { when: w, now, shown } = p;
  const { zone } = w;
  const { first } = shown;
  const box = useRef<HTMLDivElement>(null);
  const days = useRef<HTMLDivElement>(null);
  const width = useWidth(box, 600);
  const cols = width < PHONE ? 3 : 7;
  const col = 1 / cols;
  const today = localOf(now, zone).day;
  const [panned, setPanned] = useState<number | null>(null);

  const from = momentOf(first, 0, zone, 'start');
  const to = momentOf(first + cols, 0, zone, 'end');
  const size = (): DOMRect => days.current?.getBoundingClientRect() ?? new DOMRect(0, 0, 1, 1);
  /** Its next time comes in sight: that is the one that was moved, or one before it, which may begin at once. */
  const show = (next: When): void => {
    const { day } = localOf(heldStart(next, now), zone);
    if (day < first) shown.set(Math.max(today, day));
    else if (day >= first + cols) shown.set(day - cols + 1);
  };
  /** While it is dragged the week stands still as long as a time of it is there. */
  const change = (next: When): void => {
    p.onChange(next);
    if (windowsIn(next, now, Math.max(from, now), to, 1).length === 0) show(next);
  };
  const drag = useDrag({
    when: w,
    now,
    begun: p.begun,
    onChange: change,
    onDone: show,
    far: (dx, dy) => {
      const r = size();
      return {
        days: Math.round(dx / (r.width * col)),
        minutes: (dy / r.height) * DAY_MIN,
      };
    },
    onPress: (e) => {
      const r = size();
      const day = first + Math.floor((e.clientX - r.left) / (r.width * col));
      const min = Math.floor((((e.clientY - r.top) / r.height) * DAY_MIN) / 30) * 30;
      if (e.clientX < r.left || min < 0) return;
      const at = momentOf(day, Math.min(min, DAY_MIN - 30), zone, 'start');
      if (at <= now) return;
      const next = placed(w, at, now);
      p.onChange(next);
      show(next);
    },
    onPan: (dx, done) => {
      const from = panned ?? first;
      if (panned === null) setPanned(first);
      shown.set(Math.max(today, from - Math.round(dx / (size().width * col))));
      if (done) setPanned(null);
    },
  });

  // A time of it that is over is none that it will mute.
  const own = windowsIn(w, now, Math.max(from, now, p.notBefore), to)
    .map((x) => (p.notBefore > now && x.start < p.notBefore ? { ...x, start: p.notBefore } : x))
    .flatMap((x) => piecesOf(x, first, cols, zone).map((piece) => ({ x, piece })));
  const others = othersIn(p.others, first, cols, zone, now);
  const nowAt = localOf(now, zone);
  return (
    <div
      ref={box}
      className={cx(styles['week'])}
      role="group"
      aria-label={ts('cal.week')}
      onPointerDown={drag.onPointerDown}
      onPointerMove={drag.onPointerMove}
      onPointerUp={drag.onPointerUp}
      onPointerCancel={drag.onPointerCancel}
    >
      {Array.from({ length: cols }, (_, i) => {
        const day = first + i;
        return (
          <Placed
            key={day}
            className={cx(styles['date'])}
            at={{ '--x': i * col, '--w': col }}
            data-today={day === today ? '' : undefined}
          >
            <small>{weekdayShort(weekdayOf(day))}</small>
            <b>{dateOf(day).date}</b>
          </Placed>
        );
      })}
      <div ref={days} className={cx(styles['days'])}>
        {Array.from({ length: 24 / HOUR_STEP }, (_, i) => (
          <Placed
            key={i}
            className={cx(styles['hour'])}
            at={{ '--y': (i * HOUR_STEP) / 24 }}
            aria-hidden="true"
          >
            <span>{`${String(i * HOUR_STEP).padStart(2, '0')}:00`}</span>
          </Placed>
        ))}
        {Array.from({ length: cols }, (_, i) => (
          <Placed
            key={i}
            className={cx(styles['column'])}
            at={{ '--x': i * col, '--w': col }}
            data-weekend={weekdayOf(first + i) > 4 ? '' : undefined}
          />
        ))}
        {others.map((o) => {
          const text = `${o.s.reason}: ${windowText(o.w, now, zone)}`;
          const name = nameIn((width * col) / o.lanes, o.piece.to - o.piece.from);
          return (
            <Placed
              key={`${o.s.uid} ${String(o.w.start)} ${String(o.piece.col)}`}
              className={cx(styles['other'])}
              at={{
                '--x': (o.piece.col + o.lane / o.lanes) * col,
                '--w': col / o.lanes,
                '--y': o.piece.from,
                '--h': o.piece.to - o.piece.from,
              }}
              title={text}
              data-other=""
              data-name={name}
            >
              {name !== 'none' && o.s.reason}
            </Placed>
          );
        })}
        {own.map(({ x, piece }, i) => {
          const isFirst = i === 0;
          return (
            <Placed
              key={i}
              className={cx(styles['block'])}
              at={{
                '--x': piece.col * col,
                '--w': col,
                '--y': piece.from,
                '--h': piece.to - piece.from,
              }}
              title={windowText(x, now, zone)}
              data-block={x.start}
              data-fixed={p.begun ? '' : undefined}
              data-thin={piece.to - piece.from < 0.055 ? '' : undefined}
              {...(isFirst
                ? {
                    role: 'slider',
                    tabIndex: 0,
                    'aria-label': ts('cal.block'),
                    ...valueOf(x.start, now),
                    'aria-valuetext': windowText(x, now, zone),
                    onKeyDown: (e) => {
                      const min = { ArrowUp: -15, ArrowDown: 15 }[e.key] ?? 0;
                      const day = { ArrowLeft: -1, ArrowRight: 1 }[e.key] ?? 0;
                      drag.onKey(e, day, min, x.start);
                    },
                  }
                : { 'aria-hidden': true })}
            >
              {!piece.goesOn && (
                <span className={cx(styles['words'])}>
                  <b>
                    {width * col > 120 ? timesText(x, now, zone) : formatHourMinute(x.start, zone)}
                  </b>
                  <small>{p.reason}</small>
                </span>
              )}
              <span className={cx(styles['grip'])} data-edge="end" />
            </Placed>
          );
        })}
        {nowAt.day >= first && nowAt.day < first + cols && (
          <Placed
            className={cx(styles['nowLine'])}
            at={{ '--x': (nowAt.day - first) * col, '--w': col, '--y': nowAt.min / DAY_MIN }}
            aria-hidden="true"
          />
        )}
      </div>
    </div>
  );
}
