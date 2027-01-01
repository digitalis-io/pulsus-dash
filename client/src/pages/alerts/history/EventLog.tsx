/** Under an alert's chart (#792 §4.2): what happened, whom it was told to, and the charts and the rule. */
import { useId, type JSX, type ReactNode } from 'react';
import { Link } from 'react-router';
import type { AlertEventDetail } from '../../../api/types';
import { boardAt, eventPath, eventWindow, refOf, ruleOf } from '../../../alerts/history/address';
import { healthOf, logText, outcomeOf, TOLD_LATE_MS } from '../../../alerts/history/eventText';
import { idOf } from '../../../alerts/history/eventMessages';
import { th } from '../../../alerts/history/t';
import type { MessagesRead } from '../../../alerts/history/useEvent';
import { formatDate, formatTime, formatValue } from '../../../i18n/format';
import { Button } from '../../../kit/Button';
import { cx } from '../../../kit/cx';
import { contextSearchString } from '../../../state/contextSearch';
import { StateEncoding, type State } from '../../../theme/stateEncoding';
import pages from '../../pages.module.css';
import { KindIcon } from '../shared/KindIcon';
import styles from './Event.module.css';
import { STEP, type Moment } from './EventPage';

function Card(p: { readonly title: string; readonly children: ReactNode }): JSX.Element {
  const id = useId();
  return (
    <section className={cx(styles['card'])} aria-labelledby={id}>
      <div className={cx(styles['cardHead'])}>
        <h2 id={id}>{p.title}</h2>
      </div>
      {p.children}
    </section>
  );
}

interface LogRow {
  readonly at: number;
  readonly text: string;
  readonly value?: string | undefined;
  /** Lit where the state is the alert's own, or a recovery. */
  readonly health: State | null;
}

/** What is listed: the run's rows that say something, below its rule's deletion, which writes none. */
function rowsOf(e: AlertEventDetail): readonly LogRow[] {
  const rows = e.log.flatMap((r): LogRow[] => {
    const text = logText(e, r);
    if (text === null) return [];
    const over =
      r.at === e.end &&
      (e.endedBy === 'resolved' || (e.endedBy === 'normal' && e.state !== 'firing'));
    const own = r.kind === 'state' && r.to === e.state && r.at !== e.end;
    const health = over ? 'ok' : own ? healthOf(e) : null;
    return [{ at: r.at, text, health, value: r.kind === 'state' ? r.value : undefined }];
  });
  if (e.end === undefined || e.endedBy !== 'ruleDeleted') return rows;
  return [{ at: e.end, text: th('history.end.ruleDeleted'), health: null }, ...rows];
}

/** The rows of the run as a line in time, newest first; a day is named where it changes. */
export function EventLog(p: {
  readonly e: AlertEventDetail;
  readonly timeZone: string;
  readonly now: number;
}): JSX.Element {
  const { e, timeZone } = p;
  const rows = rowsOf(e);
  return (
    <Card title={th('event.log')}>
      <ol className={cx(styles['log'])}>
        {rows.map((r, i) => {
          const day = formatDate(r.at, timeZone);
          return (
            <li
              key={`${String(r.at)} ${String(i)}`}
              className={cx(styles['step'], r.health !== null && StateEncoding[r.health].className)}
              data-lit={r.health === null ? undefined : ''}
            >
              <time dateTime={new Date(r.at).toISOString()}>
                {day !== formatDate(rows[i - 1]?.at ?? p.now, timeZone) && (
                  <span className={cx(styles['day'])}>{day} </span>
                )}
                {formatTime(r.at, timeZone)}
              </time>
              <span className={cx(styles['stepText'])}>{r.text}</span>
              {r.value !== undefined && (
                <span className={cx(styles['stepValue'])}>
                  {formatValue(Number(r.value), { kind: 'none' })}
                </span>
              )}
            </li>
          );
        })}
      </ol>
      {e.logTruncated && <p className={cx(styles['quiet'])}>{th('event.log.cut')}</p>}
    </Card>
  );
}

/** Why there is no message to list, by the first that holds at the time that they were read. */
function none(p: {
  readonly e: AlertEventDetail;
  readonly now: number;
  readonly told: boolean;
}): string | null {
  const { e, now } = p;
  if (p.told) return null;
  const early = e.end === undefined || now - e.start < TOLD_LATE_MS;
  return th(early ? 'event.messages.yet' : 'event.messages.none');
}

export function EventMessages(p: {
  readonly e: AlertEventDetail;
  readonly read: MessagesRead;
  readonly tenant: string;
  readonly moment: Moment;
}): JSX.Element {
  const { e, moment, read } = p;
  const { data } = read;
  if (data === null) {
    return (
      <Card title={th('event.messages')}>
        {read.error === null ? (
          <p className={cx(styles['quiet'])} aria-busy="true">
            {th('event.messages.loading')}
          </p>
        ) : (
          <div role="status" className={cx(styles['failed'])}>
            <p>{th('event.messages.failed')}</p>
            <Button onPress={read.retry}>{th('history.retry')}</Button>
          </div>
        )}
      </Card>
    );
  }
  const told = data.toldBefore;
  const nobody = data.items.length > 0 ? null : none({ e, now: data.at, told: told !== undefined });
  return (
    <Card title={th('event.messages')}>
      {read.error !== null && <p className={cx(styles['quiet'])}>{th('event.messages.failed')}</p>}
      {told !== undefined && (
        <p className={cx(styles['told'])}>
          <span>
            {th(`event.told.${told.cause}`, {
              time: moment(told.at),
              start: moment(told.startsAt),
            })}
          </span>{' '}
          <Link
            className={cx(pages['link'])}
            to={eventPath(p.tenant, { ...refOf(e), at: told.event })}
            state={STEP}
          >
            {th('event.told.open')}
          </Link>
        </p>
      )}
      {nobody !== null && <p className={cx(styles['quiet'])}>{nobody}</p>}
      {data.items.length > 0 && (
        <ul className={cx(styles['messages'])}>
          {data.items.map((m) => {
            const o = outcomeOf(m, data.unread.includes(idOf(m)));
            const starts = m.startsAt ?? e.start;
            const earlier = starts < e.start;
            const sent = earlier
              ? th(m.sentAs === 'firing' ? 'event.sent.earlier' : 'event.sent.resolved', {
                  time: moment(starts),
                })
              : th(m.sentAs === 'firing' ? 'event.sent.firing' : 'event.sent.over');
            return (
              <li key={idOf(m)} className={cx(styles['message'])}>
                <KindIcon kind={m.integration.kind} small off={m.contactPoint.deleted} />
                <span className={cx(styles['to'])}>
                  <span className={cx(styles['name'])}>{m.contactPoint.name}</span>
                  <span className={cx(styles['sent'])}>
                    {sent}
                    {m.contactPoint.deleted && ` · ${th('event.sent.nobody')}`}
                  </span>
                </span>
                <span className={cx(styles['outcome'])}>
                  <span
                    className={cx(
                      styles['became'],
                      o.health !== null && StateEncoding[o.health].className,
                    )}
                    data-lit={o.health === null ? undefined : ''}
                  >
                    {o.glyph !== null && <span aria-hidden="true">{o.glyph} </span>}
                    <span>{o.text}</span>
                  </span>
                  <span className={cx(styles['sent'])}>
                    {moment(m.finishedAt ?? m.at)}
                    {m.attempts > 1 && ` · ${th('event.tries', { n: m.attempts })}`}
                  </span>
                </span>
              </li>
            );
          })}
        </ul>
      )}
      {read.older !== null && (
        <div className={cx(styles['failed'])}>
          <Button isPending={read.olderPending} onPress={read.older}>
            {th('event.messages.older')}
          </Button>
          <p role="status">{read.olderFailed && th('event.messages.older.failed')}</p>
        </div>
      )}
    </Card>
  );
}

export function EventLinks(p: {
  readonly e: AlertEventDetail;
  readonly tenant: string;
  readonly now: number;
}): JSX.Element {
  const { e } = p;
  const search = contextSearchString({ ...eventWindow(e, p.now), refresh: 'off' });
  const rule = ruleOf(p.tenant, e);
  const version =
    e.headVersion === undefined || e.headVersion === e.ruleVersion
      ? th('event.rule', { v: e.ruleVersion })
      : th('event.rule.now', { v: e.ruleVersion, now: e.headVersion });
  return (
    <Card title={th('event.links')}>
      <ul className={cx(styles['links'])}>
        {e.panels.map(({ board, panel }) => (
          <li key={`${board.uid} ${panel.id}`}>
            <Link
              className={cx(styles['go'])}
              to={boardAt(p.tenant, board.uid, panel.id, e, p.now)}
            >
              <span className={cx(styles['name'])}>
                {panel.title === '' ? board.title : panel.title}
              </span>
              <span className={cx(styles['sent'])}>{board.title}</span>
            </Link>
          </li>
        ))}
        {rule !== null && (
          <li>
            <Link className={cx(styles['go'])} to={{ pathname: rule, search }}>
              <span className={cx(styles['name'])}>{version}</span>
            </Link>
          </li>
        )}
      </ul>
      {e.panels.length === 0 && <p className={cx(styles['quiet'])}>{th('event.noPanels')}</p>}
      {rule === null && <p className={cx(styles['quiet'])}>{th('event.rule.deleted')}</p>}
    </Card>
  );
}
