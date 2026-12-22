/**
 * One alert event of the history (#792 §4.1): when it began, its state or what ended it, how long it
 * lasted, its rule and labels, where it lies in the range, and its ack. Only an alert that ended by
 * itself says Resolved. Its title leads to its rule at its time, until events have a page of their own.
 */
import { useLayoutEffect, useRef, useState, type JSX } from 'react';
import { Link } from 'react-router';
import type { AlertEvent } from '../../../api/types';
import { eventWindow, ruleOf } from '../../../alerts/history/address';
import { keyOf, type Row } from '../../../alerts/history/eventList';
import { th } from '../../../alerts/history/t';
import { severityHealth, STATE_GLYPH } from '../../../alerts/stateMarks';
import { preloadRoute } from '../../../app/routeModules';
import { formatDate, formatMoment, formatTime } from '../../../i18n/format';
import { Button } from '../../../kit/Button';
import { cx } from '../../../kit/cx';
import { contextSearchString, type ContextSearch } from '../../../state/contextSearch';
import { StateEncoding, type State } from '../../../theme/stateEncoding';
import styles from './History.module.css';

const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;

/** `45 s`, `19 min`, `2 h 5 min`, `3 d 4 h`. */
export function lasted(ms: number): string {
  if (ms < MIN) return `${String(Math.max(0, Math.floor(ms / 1000)))} s`;
  const two = (a: number, au: string, b: number, bu: string): string =>
    `${String(a)} ${au}${b === 0 ? '' : ` ${String(b)} ${bu}`}`;
  if (ms < HOUR) return `${String(Math.floor(ms / MIN))} min`;
  if (ms < DAY) return two(Math.floor(ms / HOUR), 'h', Math.floor((ms % HOUR) / MIN), 'min');
  return two(Math.floor(ms / DAY), 'd', Math.floor((ms % DAY) / HOUR), 'h');
}

/** The health of an event's mark: its severity's while it fires, Unknown for no data and errors. */
const healthOf = (e: AlertEvent): State =>
  e.state === 'firing' ? severityHealth(e.severity) : 'unknown';

function StateCell({
  e,
  gone,
  moment,
}: {
  readonly e: AlertEvent;
  /** It ran when it was last told, and isn't known to run now. */
  readonly gone: boolean;
  readonly moment: (ms: number) => string;
}): JSX.Element {
  const glyph = STATE_GLYPH[e.state];
  const name = th(`history.state.${e.state}`);
  if (e.end === undefined && gone) {
    return (
      <span className={cx(styles['state'], styles['ended'])} data-state="was">
        {th(`history.was.${e.state}`)}
      </span>
    );
  }
  if (e.end === undefined) {
    return (
      <span className={cx(styles['state'], styles['running'])} data-state={e.state}>
        <span aria-hidden="true">{glyph}</span>
        <span>{name}</span>
      </span>
    );
  }
  const time = moment(e.end);
  const cause = e.endedBy === undefined ? null : th(`history.end.${e.endedBy}`);
  if (e.state === 'firing' && (e.endedBy === 'resolved' || e.endedBy === 'normal')) {
    return (
      <span
        className={cx(styles['state'], styles['resolved'], StateEncoding.ok.className)}
        data-state="resolved"
      >
        <span aria-hidden="true">✓</span>
        <span>{th('history.over', { what: th('history.end.resolved'), time })}</span>
      </span>
    );
  }
  if (e.state === 'firing') {
    return (
      <span className={cx(styles['state'], styles['ended'])} data-state="interrupted">
        {th('history.over', { what: cause ?? '', time })}
      </span>
    );
  }
  // No data and errors have no recovery of their own to claim; a pause or a deletion is named.
  const cut = e.endedBy === 'paused' || e.endedBy === 'ruleDeleted';
  return (
    <span className={cx(styles['state'], styles['over'])} data-state={`${e.state}-over`}>
      <span aria-hidden="true">{glyph}</span>
      <span>{th('history.to', { what: name, time })}</span>
      {cut && <span className={cx(styles['cause'])}>{cause}</span>}
    </span>
  );
}

/** Where the event lies in the range: the part of the track that it took. */
function When({
  e,
  from,
  to,
  now,
}: {
  readonly e: AlertEvent;
  readonly from: number;
  readonly to: number;
  readonly now: number;
}): JSX.Element {
  const at = (ms: number): number => Math.min(Math.max((ms - from) / (to - from), 0), 1);
  const [a, b] = [e.startsBefore ? 0 : at(e.start), at(e.end ?? now)];
  const took = useRef<HTMLSpanElement>(null);
  useLayoutEffect(() => {
    took.current?.style.setProperty('--from', String(a));
    took.current?.style.setProperty('--length', String(b - a));
  }, [a, b]);
  return (
    <span className={cx(styles['track'])} aria-hidden="true">
      <span ref={took} />
    </span>
  );
}

export interface EventRowProps {
  readonly row: Row;
  readonly tenant: string;
  readonly search: ContextSearch;
  readonly from: number;
  readonly to: number;
  /** When the rows were last known to be so: what runs has lasted until then. */
  readonly now: number;
  /** Until when what runs is known to have run: alerting may have stopped before `now`. */
  readonly ranUntil: number;
  readonly timeZone: string;
  /** The label names, those that tell the rule's events apart first. */
  readonly names: readonly string[];
  /** The list's one tab stop. */
  readonly current: boolean;
  readonly onFocus: (key: string) => void;
}

/** The labels shown; the rest is in "+n". */
const LABELS = 3;

export function EventRow(p: EventRowProps): JSX.Element {
  const { event: e, gone } = p.row;
  const key = keyOf(e);
  const moment = (ms: number): string => formatMoment(ms, p.now, p.timeZone);
  const full = (ms: number): string =>
    `${formatDate(ms, p.timeZone)}, ${formatTime(ms, p.timeZone)}`;
  const to = ruleOf(p.tenant, e);
  // How long a run that was not told again has lasted isn't known.
  const long = gone && e.end === undefined ? '–' : lasted((e.end ?? p.ranUntil) - e.start);
  const names = p.names.filter((n) => Object.hasOwn(e.labels, n));
  const text = (n: string): string => `${n}=${e.labels[n] ?? ''}`;
  const running = e.end === undefined;
  const [all, setAll] = useState(false);
  const rest = names.length - LABELS;
  return (
    <div
      role="row"
      className={cx(styles['row'], StateEncoding[healthOf(e)].className)}
      data-event={key}
      data-running={running && !gone ? '' : undefined}
      data-severity={e.state === 'firing' ? e.severity : undefined}
      data-gone={gone ? '' : undefined}
      tabIndex={p.current ? 0 : -1}
      onFocus={() => {
        p.onFocus(key);
      }}
    >
      <div role="gridcell" className={cx(styles['started'])} title={full(e.start)}>
        {e.startsBefore
          ? th('history.before', { time: formatDate(e.start, p.timeZone) })
          : moment(e.start)}
      </div>
      <div role="gridcell" className={cx(styles['stateCell'])}>
        <StateCell e={e} gone={gone} moment={moment} />
        {gone && <span className={cx(styles['note'])}>{th('history.gone')}</span>}
      </div>
      <div role="gridcell" className={cx(styles['lasted'])}>
        {e.startsBefore ? th('history.atLeast', { time: long }) : long}
      </div>
      <div role="gridcell" className={cx(styles['what'])}>
        <span className={cx(styles['titleLine'])}>
          {to === null ? (
            <span className={cx(styles['title'])} title={e.rule.title}>
              {e.rule.title}
            </span>
          ) : (
            <Link
              to={{
                pathname: to,
                search: contextSearchString({ ...p.search, ...eventWindow(e, p.now) }),
              }}
              className={cx(styles['title'], styles['open'])}
              title={e.rule.title}
              tabIndex={-1}
              onPointerEnter={() => {
                preloadRoute('alertRule');
              }}
            >
              {e.rule.title}
            </Link>
          )}
          <span className={cx(styles['severity'])}>{e.severity}</span>
          {e.rule.deleted && <span className={cx(styles['chip'])}>{th('history.deleted')}</span>}
          {e.silenced && <span className={cx(styles['chip'])}>{th('history.silenced')}</span>}
        </span>
        <span className={cx(styles['labelLine'])}>
          <span
            className={cx(styles['labels'])}
            title={names.map(text).join('\n')}
            data-labels=""
            data-all={all ? '' : undefined}
          >
            {e.isPlaceholder && <span>{th('history.wholeRule')}</span>}
            {(all ? names : names.slice(0, LABELS)).map((n) => (
              <span key={n} className={cx(styles['label'])}>
                <span className={cx(styles['labelName'])}>{n}=</span>
                {e.labels[n]}
              </span>
            ))}
          </span>
          {rest > 0 && (
            <>
              {!all && (
                <span className={cx(styles['srOnly'])}>
                  {names.slice(LABELS).map(text).join(', ')}
                </span>
              )}
              <Button
                variant="ghost"
                excludeFromTabOrder
                className={cx(styles['more'])}
                aria-label={
                  all
                    ? th('history.more.hide')
                    : rest === 1
                      ? th('history.more.show.one')
                      : th('history.more.show', { n: rest })
                }
                data-more=""
                onPress={() => {
                  setAll(!all);
                }}
              >
                {all ? th('history.more.fewer') : th('history.more.labels', { n: rest })}
              </Button>
            </>
          )}
        </span>
      </div>
      <div role="gridcell" className={cx(styles['when'])}>
        {!(gone && running) && <When e={e} from={p.from} to={p.to} now={p.ranUntil} />}
      </div>
      <div role="gridcell" className={cx(styles['ack'])} data-acked={e.ackedAt !== undefined}>
        {e.ackedAt === undefined ? (
          <>
            <span aria-hidden="true">–</span>
            <span className={cx(styles['srOnly'])}>{th('history.unacked')}</span>
          </>
        ) : (
          <span title={full(e.ackedAt)}>
            {/* The column says it where there are columns. */}
            <span className={cx(styles['ackWord'])}>{th('history.col.ack')} </span>
            {moment(e.ackedAt)}
          </span>
        )}
      </div>
    </div>
  );
}
