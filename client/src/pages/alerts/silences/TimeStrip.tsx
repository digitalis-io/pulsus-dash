/** A strip of time with the silence on it, in the short form: it is dragged, or its ends are; the fields beside it say the same. */
import { useRef, useState, type JSX } from 'react';
import { useDrag } from '../../../alerts/silences/drag';
import { ts } from '../../../alerts/silences/t';
import {
  endOf,
  heldStart,
  placed,
  startOf,
  windowsIn,
  type When,
} from '../../../alerts/silences/when';
import { dateText, longText, weekdayShort, windowText } from '../../../alerts/silences/words';
import {
  DAY,
  dateOf,
  HOUR,
  localOf,
  MIN,
  momentOf,
  weekdayOf,
} from '../../../alerts/silences/zoned';
import { formatHourMinute } from '../../../i18n/format';
import { cx } from '../../../kit/cx';
import { Placed, valueOf } from './parts';
import { useWidth } from '../shared/useWidth';
import styles from './When.module.css';

interface View {
  readonly from: number;
  readonly span: number;
}

/** The time in view: the silence with room around it, and of a repeating one its next times. */
function fit(w: When, now: number): View {
  const [start, end] = [startOf(w, now), endOf(w, now)];
  const r = w.repeat;
  if (r !== null) {
    const days = { day: 5, week: 15 * Math.min(3, r.every), month: 100 * Math.min(2, r.every) };
    const span = days[r.unit] * DAY;
    return { from: Math.max(heldStart(w, now), now) - span * 0.05, span };
  }
  const span = Math.max(6 * HOUR, (end - start) * 2.6);
  // Now is in sight while it begins soon.
  const from = start - now < span * 0.5 ? Math.min(start, now) - span * 0.12 : start - span * 0.2;
  return { from, span };
}

const STEPS = [
  MIN * 30,
  HOUR,
  2 * HOUR,
  3 * HOUR,
  6 * HOUR,
  12 * HOUR,
  DAY,
  2 * DAY,
  7 * DAY,
  14 * DAY,
  28 * DAY,
];

export function TimeStrip(p: {
  readonly when: When;
  readonly now: number;
  readonly onChange: (w: When) => void;
}): JSX.Element {
  const { when: w, now } = p;
  const { zone } = w;
  const box = useRef<HTMLDivElement>(null);
  const width = useWidth(box, 390);
  const [view, setView] = useState(() => fit(w, now));
  const kind = `${w.repeat?.unit ?? ''} ${String(w.repeat?.every)}`;
  const [seen, setSeen] = useState(kind);
  const drag = useDrag({
    when: w,
    now,
    begun: false,
    onChange: p.onChange,
    far: (dx) => ({ days: 0, minutes: ((dx / width) * view.span) / MIN }),
    onPress: (e) => {
      const left = box.current?.getBoundingClientRect().left ?? 0;
      const at = view.from + ((e.clientX - left) / width) * view.span;
      const start = Math.round(at / (15 * MIN)) * 15 * MIN;
      if (start > now) p.onChange(placed(w, start, now));
    },
  });
  // While it is dragged the time under it stands still; then it is brought in sight again.
  const [start, end] = [startOf(w, now), endOf(w, now)];
  const next = Math.max(heldStart(w, now), now);
  const isIn =
    (w.repeat !== null && next >= view.from && next < view.from + view.span) ||
    (w.repeat === null &&
      start >= view.from &&
      end <= view.from + view.span &&
      (end - start) * 8 > view.span / 4);
  if (!drag.dragging && (seen !== kind || !isIn)) {
    setSeen(kind);
    const to = fit(w, now);
    if (to.from !== view.from || to.span !== view.span) setView(to);
  }

  const to = view.from + view.span;
  const x = (ms: number): number => (ms - view.from) / view.span;
  const step = STEPS.find((s) => (s / view.span) * width >= (s < DAY ? 58 : 72)) ?? 28 * DAY;
  const ticks: { readonly at: number; readonly text: string; readonly day: boolean }[] = [];
  const days: { readonly at: number; readonly text: string }[] = [];
  const first = localOf(view.from, zone).day;
  const last = localOf(to, zone).day;
  const every = Math.max(1, Math.round(step / DAY));
  for (let day = step >= 7 * DAY ? first - weekdayOf(first) : first; day <= last; day++) {
    const midnight = momentOf(day, 0, zone, 'start');
    if (step >= DAY) {
      if ((day - first) % every !== 0 && step < 7 * DAY) continue;
      if (
        step >= 7 * DAY &&
        (weekdayOf(day) !== 0 || Math.floor((day + 3) / 7) % (every / 7) !== 0)
      )
        continue;
      const { date } = dateOf(day);
      const text =
        step >= 7 * DAY ? dateText(day, day) : `${weekdayShort(weekdayOf(day))} ${String(date)}`;
      ticks.push({ at: midnight, text, day: false });
      continue;
    }
    for (let min = 0; min < 1440; min += step / MIN) {
      const at = momentOf(day, min, zone, 'start');
      // An hour that a clock change leaves out is the one after it.
      if (at >= view.from && at < to && ticks.at(-1)?.at !== at) {
        ticks.push({ at, text: formatHourMinute(at, zone), day: min === 0 });
      }
    }
    const next = momentOf(day + 1, 0, zone, 'start');
    // Its name stands in the part of it that is in sight, when that has the room, and clear of "now".
    const from = Math.max(midnight, view.from);
    const isNowThere = now >= from && x(now) - x(from) < 90 / width;
    const at = isNowThere ? now + (40 / width) * view.span : from;
    if ((x(Math.min(next, to)) - x(at)) * width > 84) {
      days.push({ at, text: `${weekdayShort(weekdayOf(day))} ${dateText(day, day)}` });
    }
  }
  /** The text of a tick is never cut by the edge, nor crossed by the line of now. */
  const hasRoom = (at: number): boolean => {
    const toNow = (x(now) - x(at)) * width;
    return (1 - x(at)) * width > 44 && !(toNow > 0 && toNow < 40);
  };
  // A time of it that is over is none that it will mute.
  const windows = windowsIn(w, now, Math.max(view.from, now), to, 60);
  return (
    <div
      ref={box}
      className={cx(styles['strip'])}
      onPointerDown={drag.onPointerDown}
      onPointerMove={drag.onPointerMove}
      onPointerUp={drag.onPointerUp}
      onPointerCancel={drag.onPointerCancel}
    >
      {ticks.map((t) => (
        <Placed
          key={t.at}
          className={cx(styles['tick'])}
          at={{ '--x': x(t.at) }}
          data-day={t.day ? '' : undefined}
          aria-hidden="true"
        >
          {hasRoom(t.at) && <span>{t.text}</span>}
        </Placed>
      ))}
      {days.map((d) => (
        <Placed
          key={d.text}
          className={cx(styles['dayName'])}
          at={{ '--x': x(d.at) }}
          aria-hidden="true"
        >
          {d.text}
        </Placed>
      ))}
      {windows.map((q, i) => {
        const px = ((q.end - q.start) / view.span) * width;
        const text = windowText(q, now, zone);
        return (
          <Placed
            key={i}
            className={cx(styles['block'])}
            at={{ '--x': x(q.start), '--w': (q.end - q.start) / view.span }}
            data-block={q.start}
            title={text}
            {...(i === 0
              ? {
                  role: 'slider',
                  tabIndex: 0,
                  'aria-label': ts('cal.block'),
                  ...valueOf(q.start, now),
                  'aria-valuetext': text,
                  onKeyDown: (e) => {
                    const by = view.span > 4 * DAY ? 60 : 15;
                    const dir =
                      { ArrowLeft: -1, ArrowDown: -1, ArrowRight: 1, ArrowUp: 1 }[e.key] ?? 0;
                    drag.onKey(e, 0, dir * by, q.start);
                  },
                }
              : { 'aria-hidden': true })}
          >
            {px > 26 && <span className={cx(styles['grip'])} data-edge="start" />}
            {px > 92 && longText(q.end - q.start)}
            {px > 26 && <span className={cx(styles['grip'])} data-edge="end" />}
          </Placed>
        );
      })}
      {now >= view.from && now < to && (
        <Placed className={cx(styles['nowLine'])} at={{ '--x': x(now) }} aria-hidden="true">
          <span>{ts('when.now').toLowerCase()}</span>
        </Placed>
      )}
    </div>
  );
}
