/**
 * The page of one alert (#792 §4.2; ALR-105), where the history, messages and shared links lead: what it is
 * and what became of it, its chart, whom it was told to, what happened, and where to look next. It says
 * nothing that the stored data doesn't prove, and each of its three reads fails alone.
 */
import { useCallback, useEffect, useRef, type JSX, type RefObject } from 'react';
import { useCan } from '../../../app/can';
import { Link, useLocation, useNavigate, useParams } from 'react-router';
import { isApiError, type AlertEventDetail, type AlertEventRef } from '../../../api/types';
import { eventPath, eventUrl, eventWindow, readEventPath } from '../../../alerts/history/address';
import {
  conditionText,
  cutBy,
  healthOf,
  lasted,
  recovered,
  runbookLink,
  stateWord,
} from '../../../alerts/history/eventText';
import { th } from '../../../alerts/history/t';
import {
  useAck,
  useEvent,
  useEventMessages,
  useEventRefresh,
} from '../../../alerts/history/useEvent';
import { formatDate, formatMoment, formatValue } from '../../../i18n/format';
import { Bar, ChipRow } from '../../../kit/Bar';
import { Button } from '../../../kit/Button';
import { ButtonLink } from '../../../kit/ButtonLink';
import { cx } from '../../../kit/cx';
import { EmptyState } from '../../../kit/EmptyState';
import { panelCard } from '../../../kit/panelCard';
import litRow from '../../../kit/row.module.css';
import { usePageTitle } from '../../../shell/PageTitle';
import { useShellRoute } from '../../../shell/useShellRoute';
import { useRangeOf } from '../../../state/useRangeOf';
import { useTimeContext } from '../../../state/useTimeContext';
import { StateEncoding } from '../../../theme/stateEncoding';
import pages from '../../pages.module.css';
import styles from './Event.module.css';
import { EventChart } from './EventChart';
import { EventLinks, EventLog, EventMessages } from './EventLog';
import { SilenceButton } from '../silences/SilenceButton';
import { ShareButton } from './ShareButton';

export type Moment = (ms: number) => string;
/** The state of a link from one alert to another: the focus goes with it, to the head. */
export const STEP = { step: true } as const;
const plain = (v: number): string => formatValue(v, { kind: 'none' });

/** The page without an alert: why, and a way on. */
function Nothing(p: { readonly children: string; readonly retry?: () => void }): JSX.Element {
  const { tenant } = useShellRoute();
  return (
    <div className={cx(pages['page'])}>
      <div role="alert">
        <EmptyState title={p.children}>
          <div className={cx(styles['actions'])}>
            {p.retry !== undefined && <Button onPress={p.retry}>{th('history.retry')}</Button>}
            <Link className={cx(pages['link'])} to={`/t/${tenant}/alerts/history`}>
              {th('event.toList')}
            </Link>
          </div>
        </EmptyState>
      </div>
    </div>
  );
}

/** The time that the kept history begins at, when the alert lies before it. */
function expired(error: unknown): number | null {
  if (!isApiError(error, 'notFound')) return null;
  const hint = error.detail.hint as { reason?: unknown; oldest?: unknown } | undefined;
  const { reason, oldest } = hint ?? {};
  return reason === 'history.event.outOfRetention' && typeof oldest === 'number' ? oldest : null;
}

/**
 * The row over the page: the way back and to the alerts beside this one; at the right what can be done, and under it what came of
 * an ack.
 */
function Top(p: {
  readonly e: AlertEventDetail;
  readonly at: AlertEventRef;
  readonly tenant: string;
  readonly moment: Moment;
}): JSX.Element {
  const { e } = p;
  const { list, beside, pathAt } = useBeside(p.tenant, p.at);
  const navigate = useNavigate();
  const ack = useAck(p.at);
  const mayAck = useCan('alert.ack');
  const maySilence = useCan('alert.silence');
  const runs = e.end === undefined;
  const acked = e.ackedAt !== undefined;
  return (
    <>
      <Bar
        label={th('event.actions')}
        chosen={
          <nav aria-label={th('event.beside')}>
            <ChipRow>
              {typeof list === 'number' && (
                <Button
                  variant="ghost"
                  onPress={() => {
                    void navigate(-list);
                  }}
                >
                  {th('event.back')}
                </Button>
              )}
              {e.previous !== undefined && (
                <ButtonLink variant="ghost" replace state={beside} to={pathAt(e.previous.at)}>
                  {th('event.older')}
                </ButtonLink>
              )}
              {e.next !== undefined && (
                <ButtonLink variant="ghost" replace state={beside} to={pathAt(e.next.at)}>
                  {th('event.newer')}
                </ButtonLink>
              )}
            </ChipRow>
          </nav>
        }
        actions={
          <>
            <span className={cx(styles['ackText'])} data-acked={acked}>
              {e.ackedAt === undefined
                ? th('event.unacked')
                : th('event.acked', { time: p.moment(e.ackedAt) })}
            </span>
            <ShareButton
              label={th('share.one')}
              text={th('share.one')}
              url={() => eventUrl(p.tenant, e)}
            />
            <SilenceButton
              as="page"
              isOver={!runs || e.rule.deleted}
              target={{ rule: e.rule, instance: e.instance, labels: e.labels }}
              {...(maySilence ? {} : { describedBy: 'ack-role' })}
            />
            {runs && (e.canAck || !mayAck) && (
              <Button
                variant={acked ? 'ghost' : 'primary'}
                isDisabled={!mayAck}
                {...(mayAck ? {} : { 'aria-describedby': 'ack-role' })}
                isPending={ack.isPending}
                onPress={() => {
                  ack.mutate({ since: e.start, acked: !acked });
                }}
              >
                {th(acked ? 'event.unack' : 'event.ack')}
              </Button>
            )}
          </>
        }
      />
      {runs && !(mayAck && maySilence) && (
        <p id="ack-role" className={cx(styles['ackNote'])}>
          {th('event.ack.role')}
        </p>
      )}
      <p role="status" className={cx(styles['ackNote'])}>
        {ack.error !== null &&
          th(isApiError(ack.error, 'conflict') ? 'event.ack.moved' : 'event.ack.failed')}
      </p>
    </>
  );
}

/** How far back the list is, and how one goes to another alert of this rule without adding to that. */
function useBeside(tenant: string, at: AlertEventRef) {
  const { state } = useLocation() as { state: unknown };
  const list = (state as { list?: unknown } | null)?.list;
  return {
    list,
    beside: { ...(typeof list === 'number' ? { list } : {}), ...STEP },
    // The whole page is another alert's after a step: without this the keyboard would start from the top.
    isStep: (state as { step?: unknown } | null)?.step === true,
    pathAt: (then: number): string => eventPath(tenant, { ...at, at: then }),
  };
}

/** Shows the element while the page's header cuts the title: a phone has no pointer to read the rest by. */
function useCutAbove(title: string): RefObject<HTMLParagraphElement | null> {
  const ref = useRef<HTMLParagraphElement>(null);
  useEffect(() => {
    const h1 = document.querySelector('header h1');
    if (h1 === null) return undefined;
    const look = (): void => {
      ref.current?.toggleAttribute('data-cut-above', h1.scrollWidth > h1.clientWidth);
    };
    // The header has the title a moment later than the page.
    const id = requestAnimationFrame(look);
    const sizes = new ResizeObserver(look);
    sizes.observe(h1);
    return () => {
      cancelAnimationFrame(id);
      sizes.disconnect();
    };
  }, [title]);
  return ref;
}

function Head(p: {
  readonly e: AlertEventDetail;
  readonly at: AlertEventRef;
  readonly now: number;
  readonly tenant: string;
  readonly timeZone: string;
  readonly moment: Moment;
}): JSX.Element {
  const { e, now, moment } = p;
  const { beside, isStep: stepped, pathAt } = useBeside(p.tenant, p.at);
  const head = useRef<HTMLElement>(null);
  useEffect(() => {
    if (stepped) head.current?.focus({ preventScroll: true });
  }, [stepped]);
  const name = useCutAbove(e.rule.title);
  const running = e.end === undefined;
  const word = stateWord(e);
  const cut = cutBy(e);
  // What runs is known to have run until the last evaluation, not until now, once those have stopped.
  const until = e.end ?? (e.stale ? (e.lastEvalAt ?? now) : now);
  const long = lasted(until - e.start);
  const spanOf = e.startsBefore ? 'event.span.before' : 'event.span';
  const start = e.startsBefore ? formatDate(e.start, p.timeZone) : moment(e.start);
  const condition = conditionText(e, plain);
  const runbook = runbookLink(e);
  const value = e.value === undefined ? null : Number(e.value);
  return (
    <section
      ref={head}
      tabIndex={-1}
      aria-label={e.rule.title}
      className={cx(
        panelCard,
        styles['head'],
        litRow['litCard'],
        StateEncoding[recovered(e) ? 'ok' : healthOf(e)].className,
      )}
      data-running={running ? '' : undefined}
      data-recovered={recovered(e) ? '' : undefined}
      data-cut={!running && !recovered(e) ? '' : undefined}
      data-severity={e.state === 'firing' ? e.severity : undefined}
    >
      {/* First of all: whoever comes from a message must not take it for over. */}
      {e.next !== undefined && e.next.at !== e.end && (
        <p className={cx(styles['again'])}>
          <span className={cx(styles['againText'])}>
            {th('event.again', { time: moment(e.next.at) })}
          </span>
          <Link replace state={beside} to={pathAt(e.next.at)} className={cx(pages['link'])}>
            {th('event.told.open')}
          </Link>
        </p>
      )}
      {/* The header names the rule where it has the room. */}
      <p ref={name} className={cx(styles['rule'])}>
        {e.rule.title}
      </p>
      <div className={cx(styles['top'])}>
        <span className={cx(styles['state'])} data-state={e.state}>
          {word.glyph !== null && <span aria-hidden="true">{word.glyph}</span>}
          <span>{word.text}</span>
        </span>
        <span className={cx(styles['long'])}>
          {e.startsBefore ? th('history.atLeast', { time: long }) : long}
        </span>
        <span className={cx(styles['when'])}>
          {running
            ? th('event.since', { time: start })
            : th(spanOf, { from: start, to: moment(e.end) })}
        </span>
        {cut !== null && <span className={cx(styles['cause'])}>{cut}</span>}
        <span className={cx(styles['severity'])}>{e.severity}</span>
        {e.rule.deleted && <span className={cx(styles['chip'])}>{th('history.deleted')}</span>}
        {e.silenced && <span className={cx(styles['chip'])}>{th('history.silenced')}</span>}
      </div>
      {running && e.stale && e.lastEvalAt !== undefined && (
        <p className={cx(styles['stale'], StateEncoding.unknown.className)}>
          <span aria-hidden="true">⊘ </span>
          {th('event.stale', { state: word.text, time: moment(e.lastEvalAt) })}
        </p>
      )}
      <div className={cx(styles['middle'])}>
        {(value !== null || condition !== null) && (
          <div className={cx(styles['reading'])}>
            {value !== null && (
              <span className={cx(styles['value'])}>
                {plain(value)} <small>{th('event.value')}</small>
              </span>
            )}
            {condition !== null && <span className={cx(styles['condition'])}>{condition}</span>}
          </div>
        )}
        <div className={cx(styles['says'])}>
          {e.summary !== undefined && <p className={cx(styles['summary'])}>{e.summary}</p>}
          {e.description !== undefined && (
            <p className={cx(styles['description'])}>{e.description}</p>
          )}
          {runbook !== null ? (
            <a
              className={cx(pages['link'])}
              href={runbook}
              target="_blank"
              rel="noreferrer noopener"
            >
              {th('event.runbook')}
            </a>
          ) : (
            e.runbookUrl !== undefined && (
              <p className={cx(styles['description'])}>
                {th('event.runbook')}: <code>{e.runbookUrl}</code>
              </p>
            )
          )}
        </div>
      </div>
      <div className={cx(styles['bottom'])}>
        <ul className={cx(styles['labels'])}>
          {e.isPlaceholder && <li>{th('history.wholeRule')}</li>}
          {Object.entries(e.labels)
            .sort(([a], [b]) => (a < b ? -1 : 1))
            .map(([n, v]) => (
              <li key={n} className={cx(styles['label'])}>
                <span>{n}=</span>
                {v}
              </li>
            ))}
        </ul>
        {e.next !== undefined && e.next.at === e.end && (
          <Link replace state={beside} to={pathAt(e.next.at)} className={cx(pages['link'])}>
            {th('event.next')}
          </Link>
        )}
      </div>
    </section>
  );
}

function Loaded(p: {
  readonly e: AlertEventDetail;
  readonly at: AlertEventRef;
  readonly now: number;
  readonly tenant: string;
}): JSX.Element {
  const { e, now } = p;
  const { search, timeZone, window: shown, dispatch } = useTimeContext();
  const running = e.end === undefined;
  const whole = eventWindow(e, now);
  const ready = useRangeOf(whole, running);
  const moment = useCallback<Moment>((ms) => formatMoment(ms, now, timeZone), [now, timeZone]);
  const messages = useEventMessages(p.at, e.end);
  // A running event's own range begins earlier the longer it runs: any that holds it all will do.
  const all = running
    ? search.to === 'now' && shown.fromMs <= e.start
    : search.from === whole.from && search.to === whole.to;
  return (
    <>
      <Top e={e} at={p.at} tenant={p.tenant} moment={moment} />
      <Head {...p} timeZone={timeZone} moment={moment} />
      <EventChart
        e={e}
        at={p.at}
        window={ready ? shown : null}
        tenant={p.tenant}
        messages={messages.data}
        onWhole={
          all || !ready
            ? null
            : () => {
                dispatch({ type: 'setRange', ...whole });
              }
        }
      />
      <div className={cx(styles['cards'])}>
        <EventLog e={e} timeZone={timeZone} now={now} />
        <EventMessages e={e} read={messages} tenant={p.tenant} moment={moment} />
        <EventLinks e={e} tenant={p.tenant} now={now} />
      </div>
    </>
  );
}

export function EventPage(): JSX.Element {
  const { tenant } = useShellRoute();
  const { timeZone } = useTimeContext();
  const at = readEventPath(useParams());
  const read = useEvent(at);
  useEventRefresh(at);
  const { data, error } = read;
  usePageTitle(data?.event.rule.title ?? th('event.title'));
  if (at === null) return <Nothing>{th('event.missing')}</Nothing>;
  if (error !== null && (data === null || isApiError(error, 'notFound'))) {
    const oldest = expired(error);
    if (oldest !== null) {
      return <Nothing>{th('event.expired', { time: formatDate(oldest, timeZone) })}</Nothing>;
    }
    // Read again also when it isn't there: a replica of an older release says that of every event.
    const why = isApiError(error, 'notFound') ? 'event.missing' : 'event.failed';
    return <Nothing retry={read.retry}>{th(why)}</Nothing>;
  }
  return (
    <div className={cx(pages['page'], styles['page'])}>
      {data === null ? (
        <p className={cx(pages['muted'])} aria-busy="true">
          {th('event.loading')}
        </p>
      ) : (
        <>
          {error !== null && (
            <div role="status" className={cx(styles['old'])}>
              {th('event.old', { time: formatMoment(data.at, data.at, timeZone) })}
              <Button variant="ghost" onPress={read.retry}>
                {th('history.retry')}
              </Button>
            </div>
          )}
          <Loaded
            key={eventPath(tenant, at)}
            e={data.event}
            at={at}
            now={data.at}
            tenant={tenant}
          />
        </>
      )}
    </div>
  );
}
