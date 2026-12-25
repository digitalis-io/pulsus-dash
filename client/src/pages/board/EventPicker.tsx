/**
 * The alerts that a chart's mark stands for (#793; #792 §4.3), a chunk of its own: read when the mark is
 * pressed. One: its page. Several: a list to choose from (↑ ↓, Enter, Escape). None, or a failed read,
 * says so, with the rule's history at that time.
 */
import { useEffect, useRef, useState, type JSX, type KeyboardEvent } from 'react';
import { Link, useNavigate } from 'react-router';
import type { AlertEvent, EventState } from '../../api/types';
import { eventPath, historyOf, refOf } from '../../alerts/history/address';
import { cutBy, healthOf, lasted, recovered, stateWord } from '../../alerts/history/eventText';
import { th } from '../../alerts/history/t';
import { useApi } from '../../app/providers';
import { formatMoment } from '../../i18n/format';
import { px } from '../../charts/valueY';
import { Button } from '../../kit/Button';
import { cx } from '../../kit/cx';
import { Dialog } from '../../kit/Dialog';
import { Popover } from '../../kit/Popover';
import { useShellRoute } from '../../shell/useShellRoute';
import { printTimeExpr } from '../../state/timeExpr';
import { useTimeZone } from '../../state/timeZone';
import { useClock } from '../../state/useTimeContext';
import { StateEncoding } from '../../theme/stateEncoding';
import styles from './EventPicker.module.css';

/** What to ask the history for: the alerts of a span, or those that begin or end at a mark. */
export interface EventAsk {
  readonly rules: readonly string[];
  readonly from: number;
  /** Null: until now. */
  readonly to: number | null;
  readonly states: readonly EventState[];
  /** Only alerts that ran in one of these, in its state. */
  readonly spans?: readonly {
    readonly rule: string;
    readonly from: number;
    readonly to: number | null;
    readonly state: AlertEvent['state'];
  }[];
  /** Only alerts that begin (`onset`) or end at one of these. */
  readonly marks?: readonly {
    readonly rule: string;
    readonly atMs: number;
    readonly kind: 'onset' | 'resolved';
  }[];
}

/** The most alerts listed; the history has the rest. */
const MOST = 50;
/** An answer that is faster shows no word of the reading. */
const QUICK_MS = 250;

/** Whether the mark stands for the alert: the question can cover what lies between two spans too. */
function stands({ marks, spans }: EventAsk, e: AlertEvent): boolean {
  const { uid } = e.rule;
  if (marks !== undefined) {
    return marks.some(
      (m) =>
        m.rule === uid &&
        (m.kind === 'onset' ? !e.startsBefore && e.start === m.atMs : e.end === m.atMs),
    );
  }
  return (
    spans?.some(
      (s) =>
        s.rule === uid &&
        s.state === e.state &&
        e.start < (s.to ?? Infinity) &&
        (e.end ?? Infinity) > s.from,
    ) ?? true
  );
}

type Found = { readonly events: readonly AlertEvent[]; readonly more: boolean } | 'failed';

export interface EventPickerProps {
  readonly ask: EventAsk;
  /** Where it was pressed, CSS px of the chart. */
  readonly x: number;
  readonly y: number;
  readonly onClose: () => void;
}

export default function EventPicker(p: EventPickerProps): JSX.Element {
  const { ask, x, y, onClose } = p;
  const api = useApi();
  const clock = useClock();
  const navigate = useNavigate();
  const { tenant } = useShellRoute();
  const tz = useTimeZone();
  const [found, setFound] = useState<Found | null>(null);
  const [slow, setSlow] = useState(false);
  const [turn, setTurn] = useState(0);
  const anchor = useRef<HTMLSpanElement>(null);
  const list = useRef<HTMLUListElement>(null);
  const close = useRef(onClose);
  useEffect(() => {
    close.current = onClose;
  });
  useEffect(() => {
    if (anchor.current === null) return;
    anchor.current.style.left = px(x);
    anchor.current.style.top = px(y);
  }, [x, y]);
  useEffect(() => {
    const stop = new AbortController();
    const wait = window.setTimeout(() => {
      setSlow(true);
    }, QUICK_MS);
    const { rules, from, to, states: state } = ask;
    api
      .listAlertEvents(
        {
          rule: rules,
          from,
          // The server refuses an end that is still to come.
          ...(to === null || to >= clock.now() ? {} : { to }),
          state,
          // Of what lies between two marks nothing is shown, but it is counted.
          limit: ask.marks === undefined ? MOST : 200,
        },
        undefined,
        stop.signal,
      )
      .then(
        ({ items, nextCursor }) => {
          if (stop.signal.aborted) return;
          const those = items.filter((e) => stands(ask, e));
          const events = those.slice(0, MOST);
          const more = nextCursor !== undefined || those.length > MOST;
          const [one] = events;
          if (one !== undefined && events.length === 1 && !more) {
            close.current();
            void navigate(eventPath(tenant, refOf(one)));
          } else setFound({ events, more });
        },
        () => {
          if (!stop.signal.aborted) setFound('failed');
        },
      );
    return () => {
      window.clearTimeout(wait);
      stop.abort();
    };
  }, [api, ask, clock, navigate, tenant, turn]);
  const events = found === null || found === 'failed' ? [] : found.events;
  const first = events[0];
  useEffect(() => {
    if (first === undefined) return undefined;
    // After the dialog's own first focus.
    const id = requestAnimationFrame(() => {
      list.current?.querySelector('a')?.focus();
    });
    return () => {
      cancelAnimationFrame(id);
    };
  }, [first]);
  const onKeyDown = (e: KeyboardEvent<HTMLElement>): void => {
    const step = { ArrowDown: 1, ArrowUp: -1 }[e.key];
    if (step === undefined) return;
    e.preventDefault();
    const links = [...(list.current?.querySelectorAll('a') ?? [])];
    const i = links.findIndex((a) => a === document.activeElement);
    links[Math.min(Math.max(i + step, 0), links.length - 1)]?.focus();
  };
  const now = clock.now();
  const moment = (ms: number): string => formatMoment(ms, now, tz);
  const iso = (ms: number): string => printTimeExpr({ kind: 'absolute', ms });
  const history = historyOf(tenant, ask.rules, {
    from: iso(ask.from),
    to: ask.to === null ? 'now' : iso(ask.to),
  });
  return (
    <>
      <span ref={anchor} className={cx(styles['anchor'])} aria-hidden="true" />
      <Popover
        wash
        triggerRef={anchor}
        placement="top"
        isOpen={found !== null || slow}
        onOpenChange={(open) => {
          if (!open) onClose();
        }}
      >
        <Dialog aria-label={th('chart.pick')} className={cx(styles['list'])}>
          <p className={cx(styles['title'])}>{th('chart.pick')}</p>
          {found === null ? (
            <p role="status">{th('chart.reading')}</p>
          ) : (
            events.length === 0 && (
              <p role="status">
                {th(found === 'failed' ? 'chart.failed' : found.more ? 'chart.many' : 'chart.none')}
              </p>
            )
          )}
          {events.length > 0 && (
            <ul ref={list} className={cx(styles['events'])}>
              {events.map((e) => {
                const word = stateWord(e);
                const cut = cutBy(e);
                const path = eventPath(tenant, refOf(e));
                const start = e.startsBefore
                  ? th('history.before', { time: moment(e.start) })
                  : moment(e.start);
                return (
                  <li key={path}>
                    <Link
                      to={path}
                      onKeyDown={onKeyDown}
                      className={cx(
                        styles['event'],
                        StateEncoding[recovered(e) ? 'ok' : healthOf(e)].className,
                      )}
                    >
                      <span className={cx(styles['state'])}>
                        {word.glyph !== null && <span aria-hidden="true">{word.glyph} </span>}
                        {word.text}
                        {cut !== null && ` · ${cut}`}
                      </span>
                      <span className={cx(styles['when'])}>
                        {e.end === undefined
                          ? th('event.since', { time: start })
                          : `${start}–${formatMoment(e.end, e.start, tz)} · ${lasted(e.end - e.start)}`}
                      </span>
                      <span className={cx(styles['what'])}>
                        {ask.rules.length > 1 && <b>{e.rule.title} </b>}
                        {e.isPlaceholder
                          ? th('history.wholeRule')
                          : Object.entries(e.labels)
                              .map(([n, v]) => `${n}=${v}`)
                              .join(' ')}
                      </span>
                    </Link>
                  </li>
                );
              })}
            </ul>
          )}
          {found !== null && (
            <div className={cx(styles['foot'])}>
              {events.length === 0 && !(found !== 'failed' && found.more) && (
                <Button
                  onPress={() => {
                    setFound(null);
                    setTurn(turn + 1);
                  }}
                >
                  {th('history.retry')}
                </Button>
              )}
              {(found === 'failed' || found.more || events.length === 0) && (
                <Link to={history} className={cx(styles['all'])}>
                  {th('chart.all')}
                </Link>
              )}
            </div>
          )}
        </Dialog>
      </Popover>
    </>
  );
}
