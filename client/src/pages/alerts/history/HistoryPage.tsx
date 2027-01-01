/**
 * Alerts › History (#792 §4.1; ALR-105): what alerted in the range, newest first. It never says what
 * the stored data doesn't prove: Resolved only for a recovery, No alerts only when nothing is
 * unknown, and a failed read is never an empty list. The list reads by itself; while it is
 * scrolled or in use, new alerts wait behind "3 new alerts · Show".
 */
import {
  useCallback,
  useLayoutEffect,
  useRef,
  useState,
  type JSX,
  type KeyboardEvent,
  type MouseEvent,
} from 'react';
import type { PressEvent } from 'react-aria-components';
import { useLocation } from 'react-router';
import { isApiError, type AlertEventPage, type EventState } from '../../../api/types';
import { HUES } from '../../../alerts/hues';
import { keyOf, type EventList, type Row } from '../../../alerts/history/eventList';
import { th } from '../../../alerts/history/t';
import { ts } from '../../../alerts/silences/t';
import {
  useEventList,
  type Asked,
  type Place,
  type View,
} from '../../../alerts/history/useEventList';
import { formatDate, formatMoment } from '../../../i18n/format';
import { Button } from '../../../kit/Button';
import { cx } from '../../../kit/cx';
import { EmptyState } from '../../../kit/EmptyState';
import { Section } from '../../../kit/Section';
import { usePageTitle } from '../../../shell/PageTitle';
import { useShellRoute } from '../../../shell/useShellRoute';
import { contextSearchString, LINK_NOTICE_KEY } from '../../../state/contextSearch';
import { printTimeExpr, resolveTimeString } from '../../../state/timeExpr';
import {
  NO_HISTORY_FILTER,
  useHistoryParams,
  writeHistoryParams,
  type HistoryParams,
} from '../../../state/useHistoryParams';
import { useClock, useTimeContext } from '../../../state/useTimeContext';
import { StateEncoding } from '../../../theme/stateEncoding';
import pages from '../../pages.module.css';
import { EventRow } from './EventRow';
import { Filters } from './Filters';
import styles from './History.module.css';
import { ShareButton } from './ShareButton';

/** What is open over the page: new events wait while it is. */
const OPEN = '[role="dialog"], [role="listbox"], [role="menu"]';
const DAY_MS = 24 * 3_600_000;
/** Nearer to the top than this, the list is at its top. */
const TOP_PX = 8;

const rowsIn = (grid: HTMLElement | null): HTMLElement[] => [
  ...(grid?.querySelectorAll<HTMLElement>('[data-event]') ?? []),
];

function filterOf(p: HistoryParams): Asked['filter'] {
  return {
    ...(p.state === 'all' ? {} : { state: [p.state] satisfies EventState[] }),
    ...(p.severity === 'all' ? {} : { severity: [p.severity] }),
    ...(p.rules.length === 0 ? {} : { rule: p.rules }),
    ...(p.labels.length === 0 ? {} : { labels: p.labels }),
    ...(p.q === '' ? {} : { q: p.q }),
  };
}

/** The labels of each rule's events by name, those whose values differ first. */
function namesByRule(l: EventList): ReadonlyMap<string, readonly string[]> {
  const values = new Map<string, Map<string, Set<string>>>();
  for (const { event: e } of l.rows) {
    const names = values.get(e.rule.uid) ?? new Map<string, Set<string>>();
    values.set(e.rule.uid, names);
    for (const [n, v] of Object.entries(e.labels)) {
      names.set(n, (names.get(n) ?? new Set()).add(v));
    }
  }
  return new Map(
    [...values].map(([uid, names]) => [
      uid,
      [...names]
        .sort(([a, x], [b, y]) => Number(y.size > 1) - Number(x.size > 1) || (a < b ? -1 : 1))
        .map(([n]) => n),
    ]),
  );
}

type Moment = (ms: number) => string;

function rangeText(from: number, to: number, now: number, tz: string): string {
  const [a, b] = [formatMoment(from, now, tz), formatMoment(to, now, tz)];
  // The day once, when both are on it.
  const day = formatDate(from, tz) === formatDate(to, tz);
  return `${a}–${day ? b.slice(-5) : b}`;
}

type Line =
  | { readonly kind: 'row'; readonly row: Row }
  | { readonly kind: 'gap'; readonly gap: Gap }
  | { readonly kind: 'began' };
type Gap = NonNullable<AlertEventPage['gaps']>[number];

/**
 * The rows with the hours without alerting among them, and where the range begins. A gap stands above
 * the first event that began before its end; below the last event only as far as the list was read,
 * as what is not loaded may lie above it.
 */
function linesOf(l: EventList, from: number): Line[] {
  const out: Line[] = [];
  const gaps = [...(l.head?.gaps ?? [])];
  const gapsAbove = (ms: number): void => {
    while (gaps[0] !== undefined && gaps[0].to > ms) {
      out.push({ kind: 'gap', gap: gaps[0] });
      gaps.shift();
    }
  };
  let began = false;
  for (const row of l.rows) {
    const { startsBefore, start } = row.event;
    if (!startsBefore) gapsAbove(start);
    if (!began && (startsBefore || start < from)) {
      began = true;
      out.push({ kind: 'began' });
    }
    out.push({ kind: 'row', row });
  }
  gapsAbove(l.cursor === undefined ? -Infinity : (l.searchedTo ?? Infinity));
  return out;
}

function List(p: {
  readonly view: View;
  readonly busy: boolean;
  readonly now: number;
  readonly to: number;
  readonly timeZone: string;
  readonly current: string | null;
  readonly onCurrent: (key: string) => void;
}): JSX.Element {
  const { list, asked } = p.view;
  const { tenant } = useShellRoute();
  const grid = useRef<HTMLDivElement>(null);
  const names = namesByRule(list);
  const keys = list.rows.map((r) => keyOf(r.event));
  const stop = p.current !== null && keys.includes(p.current) ? p.current : keys[0];

  const onKeyDown = (e: KeyboardEvent<HTMLDivElement>): void => {
    if (e.altKey || e.ctrlKey || e.metaKey) return;
    const rows = rowsIn(grid.current);
    const focus = document.activeElement;
    // A button in a row counts as the row.
    const at = rows.findIndex((r) => r.contains(focus));
    // The list itself has the focus after a button in or beside it went.
    if (at < 0 && focus !== grid.current) return;
    if (rows[at] === focus && (e.key === 'Enter' || e.key === ' ')) {
      e.preventDefault();
      rows[at].querySelector<HTMLElement>(e.key === 'Enter' ? 'a' : '[data-more]')?.click();
      return;
    }
    if (at >= 0 && (e.key === 'ArrowRight' || e.key === 'ArrowLeft')) {
      e.preventDefault();
      // The row, then the buttons at its end.
      const row = rows[at];
      const stops = [
        row,
        ...(row?.querySelectorAll<HTMLElement>('[data-silence], [data-share]') ?? []),
      ];
      const now = Math.max(0, stops.indexOf(focus as HTMLElement));
      stops[
        Math.min(Math.max(now + (e.key === 'ArrowLeft' ? -1 : 1), 0), stops.length - 1)
      ]?.focus();
      return;
    }
    const next = { ArrowDown: at + 1, ArrowUp: at - 1, Home: 0, End: rows.length - 1 }[e.key];
    if (next === undefined) return;
    e.preventDefault();
    rows[Math.min(Math.max(next, 0), rows.length - 1)]?.focus();
  };

  // The cells whose hover text must show lie above the link that covers their row: a click on them
  // is the link's.
  const onClick = (e: MouseEvent<HTMLDivElement>): void => {
    const at = e.target as Element;
    if (at.closest('a, button') !== null) return;
    // It was the end of selecting text.
    if (window.getSelection()?.isCollapsed === false) return;
    const { ctrlKey, metaKey, shiftKey } = e;
    at.closest('[data-event]')
      ?.querySelector('a')
      ?.dispatchEvent(
        new window.MouseEvent('click', {
          bubbles: true,
          cancelable: true,
          ctrlKey,
          metaKey,
          shiftKey,
        }),
      );
  };

  return (
    <div
      ref={grid}
      role="grid"
      tabIndex={-1}
      aria-label={th('history.list')}
      aria-busy={p.busy}
      className={cx(styles['list'])}
      onClick={onClick}
      onKeyDown={onKeyDown}
    >
      <div role="row" className={cx(styles['head'])}>
        {(['started', 'state', 'lasted', 'rule', 'when', 'ack'] as const).map((c) => (
          <span key={c} role="columnheader">
            {th(`history.col.${c}`)}
          </span>
        ))}
        {(['form.silence', 'share.one'] as const).map((id) => (
          <span key={id} role="columnheader">
            <span className={cx(styles['srOnly'])}>{id === 'share.one' ? th(id) : ts(id)}</span>
          </span>
        ))}
      </div>
      {linesOf(list, asked.from).map((l) => {
        if (l.kind === 'row') {
          const key = keyOf(l.row.event);
          return (
            <EventRow
              key={key}
              row={l.row}
              tenant={tenant}
              from={asked.from}
              to={p.to}
              now={p.now}
              ranUntil={Math.min(p.now, list.head?.staleSince ?? Infinity)}
              timeZone={p.timeZone}
              names={names.get(l.row.event.rule.uid) ?? []}
              current={key === stop}
              onFocus={p.onCurrent}
            />
          );
        }
        const gap = l.kind === 'gap' ? l.gap : null;
        return (
          <div
            key={gap === null ? 'began' : `gap ${String(gap.from)}`}
            role="row"
            className={cx(
              styles['line'],
              gap !== null && styles['gap'],
              gap !== null && StateEncoding.unknown.className,
            )}
          >
            <span role="gridcell" aria-colspan={8}>
              {gap === null ? (
                th(list.head?.historyFrom === undefined ? 'history.began' : 'history.beganKept')
              ) : (
                <>
                  <span aria-hidden="true">⊘ </span>
                  {th('history.gap', { range: rangeText(gap.from, gap.to, p.now, p.timeZone) })}
                </>
              )}
            </span>
          </div>
        );
      })}
    </div>
  );
}

/** The rules that should be checked and aren't; nothing when that is said of all of them. */
function overdue(l: EventList): string | null {
  const n = l.head?.overdue ?? 0;
  if (n === 0 || l.head?.staleSince !== undefined) return null;
  return n === 1 ? th('history.overdue.one') : th('history.overdue', { n });
}

/** What isn't known of the time before the rows, for the end of the list. */
function before(l: EventList, moment: Moment): string[] {
  const h = l.head;
  return [
    ...(h?.gapsKnownFrom === undefined
      ? []
      : [th('history.unproven.gaps', { time: moment(h.gapsKnownFrom) })]),
    ...(h?.historyFrom === undefined
      ? []
      : [th('history.unproven.kept', { time: moment(h.historyFrom) })]),
  ];
}

/** Why a list without a row doesn't prove that there was no alert; empty when it does. */
function unknowns(l: EventList, now: number, tz: string, moment: Moment): string[] {
  const h = l.head;
  if (h === null) return [];
  const out: string[] = [];
  if (h.staleSince !== undefined) {
    out.push(th('history.unproven.stale', { time: moment(h.staleSince) }));
  }
  const late = overdue(l);
  if (late !== null) out.push(late);
  if (h.noRules === true) out.push(th('history.unproven.noRules'));
  for (const g of h.gaps ?? []) {
    out.push(th('history.unproven.gap', { range: rangeText(g.from, g.to, now, tz) }));
  }
  out.push(...before(l, moment));
  if (l.beforeCapped) out.push(th('history.capped'));
  return out;
}

const tooLong = (e: unknown): boolean =>
  isApiError(e, 'invalid') && e.fields.some((f) => f.messageKey === 'history.window.tooLong');

export function HistoryPage(): JSX.Element {
  usePageTitle(th('history.title'));
  const { search, rest, timeZone, manualEpoch, dispatch } = useTimeContext();
  const clock = useClock();
  const { params, set } = useHistoryParams();
  const location = useLocation();
  const page = useRef<HTMLDivElement>(null);
  const filter = filterOf(params);
  const key = JSON.stringify([search.from, search.to, timeZone, filter]);
  const grid = (): HTMLElement | null =>
    page.current?.querySelector<HTMLElement>('[role="grid"]') ?? null;
  const focused = (): boolean =>
    document.activeElement !== grid() && grid()?.contains(document.activeElement) === true;
  /** The row in use, of the rows that `of` brought back. */
  const [used, setUsed] = useState<{ readonly of: Place | null; readonly row: string } | null>(
    null,
  );
  const s = useEventList({
    entry: location.key,
    refreshed: manualEpoch,
    key,
    ask: (now) => ({
      key,
      from: resolveTimeString(search.from, now, timeZone),
      ...(search.to === 'now' ? {} : { to: resolveTimeString(search.to, now, timeZone) }),
      filter,
    }),
    inUse: () => window.scrollY > TOP_PX || focused() || document.querySelector(OPEN) !== null,
    leave: () => ({ scroll: window.scrollY, row: current, focused: focused() }),
  });

  // Back: the rows are here again, and the user where they were in them.
  const { back } = s;
  const current = used !== null && used.of === back ? used.row : (back?.row ?? null);
  useLayoutEffect(() => {
    if (back === null) return;
    const row = rowsIn(page.current).find((r) => r.dataset['event'] === back.row);
    if (back.focused) row?.focus({ preventScroll: true });
    window.scrollTo(0, back.scroll);
  }, [back]);

  // The rows of the filters before stay, dimmed, until these have an answer.
  const waiting = s.view.at === null && s.view.failed === null;
  const view = waiting && s.before !== null ? s.before : s.view;
  const { list } = view;
  const now = view.at ?? 0;
  const moment = useCallback<Moment>((ms) => formatMoment(ms, now, timeZone), [now, timeZone]);
  /** The list as it is shown: its filters, and the times that it was read for. */
  const viewUrl = (): string => {
    const { asked, at } = s.view;
    const iso = (ms: number): string => printTimeExpr({ kind: 'absolute', ms });
    const range = { ...search, from: iso(asked.from), to: iso(asked.to ?? at ?? clock.now()) };
    const filters = writeHistoryParams(rest, params);
    return window.location.origin + location.pathname + contextSearchString(range, filters);
  };
  /** What a message's link has to say (`app/alertLinks.ts`). */
  const fromLink = rest.find(([k]) => k === LINK_NOTICE_KEY)?.[1];
  // The end of today, picked in the calendar, is still to come.
  const to = Math.min(view.asked.to ?? now, now);
  const head = list.head;
  /** When the state of the alerts was last known, if that isn't now. */
  const checked = head?.staleSince ?? (view.failed === null ? null : view.at);
  const firing = head?.firingNow ?? 0;
  const anyFilter = Object.keys(filter).length > 0;

  // The focus stays where the user is: when a pressed button goes, the one in its place gets it, or
  // the list; after Show, the first row. A row that a pointer didn't pick would count as in use.
  const pressed = useRef<Element | null>(null);
  const shown = useRef<'row' | 'list' | null>(null);
  useLayoutEffect(() => {
    const to = page.current;
    if (to === null) return;
    if (shown.current !== null) {
      const row = rowsIn(to)[0];
      const target = shown.current === 'row' ? row : grid();
      // Without a row the search goes on: a row that it finds later doesn't take the focus.
      shown.current = null;
      if (row !== undefined) {
        target?.focus({ preventScroll: true });
        return;
      }
    }
    const lost = document.activeElement === null || document.activeElement === document.body;
    if (!lost || pressed.current === null || pressed.current.isConnected) return;
    const next =
      to.querySelector<HTMLElement>('[data-search] button') ??
      grid() ??
      to.querySelector<HTMLElement>('button');
    next?.focus({ preventScroll: true });
    pressed.current = next;
  });
  const onSearch = (e: PressEvent): void => {
    pressed.current = e.target;
    s.search();
  };
  const onStop = (e: PressEvent): void => {
    pressed.current = e.target;
    s.stop();
  };
  const onShow = (e: PressEvent): void => {
    pressed.current = e.target;
    shown.current = e.pointerType === 'keyboard' || e.pointerType === 'virtual' ? 'row' : 'list';
    s.show();
    window.scrollTo(0, 0);
  };
  const n = list.fresh === null ? list.held.length : list.fresh.page.items.length;
  const news =
    n === 0
      ? list.fresh !== null
        ? th('history.new.unread')
        : null
      : list.fresh !== null
        ? th('history.new.many', { n })
        : n === 1
          ? th('history.new.one')
          : th('history.new', { n });

  const searched = list.searchedTo === undefined ? null : moment(list.searchedTo);
  const reasons = unknowns(list, now, timeZone, moment);
  const missing =
    head?.noRules === true ? th('history.unproven.noRules') : head === null ? null : overdue(list);
  // An empty list gives its reasons itself.
  const saidBelow = view.at === null || (list.rows.length === 0 && list.cursor === undefined);
  let body: JSX.Element;
  if (view.at === null && view.failed !== null) {
    body = (
      <div role="alert">
        <EmptyState title={th(tooLong(view.failed) ? 'history.failed.tooLong' : 'history.failed')}>
          <Button onPress={s.retry}>{th('history.retry')}</Button>
        </EmptyState>
      </div>
    );
  } else if (view.at === null) {
    body = (
      <p className={cx(pages['muted'])} aria-busy="true">
        {th('history.loading')}
      </p>
    );
  } else if (list.rows.length > 0) {
    body = (
      <List
        view={view}
        busy={waiting}
        now={now}
        to={to}
        timeZone={timeZone}
        current={current}
        onCurrent={(row) => {
          setUsed({ of: back, row });
        }}
      />
    );
  } else if (list.cursor !== undefined) {
    body = view.searching ? (
      <></>
    ) : (
      <div data-search="">
        <EmptyState title={th('history.noMatch', { time: searched ?? moment(view.asked.from) })}>
          <div className={cx(styles['why'])}>
            <p>{th('history.noMatch.hint')}</p>
            <Button onPress={onSearch}>{th('history.keep')}</Button>
          </div>
        </EmptyState>
      </div>
    );
  } else {
    const range = { from: moment(view.asked.from), to: moment(to) };
    body = (
      <EmptyState
        title={
          reasons.length > 0
            ? th('history.unproven')
            : th(anyFilter ? 'history.none.filtered' : 'history.none', range)
        }
      >
        <div className={cx(styles['why'])}>
          {firing === 0 && (
            <p className={cx(pages['muted'])}>{th('history.asOf', { time: moment(now) })}</p>
          )}
          {reasons.length > 0 && (
            <ul className={cx(styles['reasons'])}>
              {reasons.map((r) => (
                <li key={r}>{r}</li>
              ))}
            </ul>
          )}
          {to - view.asked.from < DAY_MS && (
            <Button
              onPress={() => {
                dispatch({ type: 'setRange', from: 'now-24h', to: 'now' });
              }}
            >
              {th('history.lastDay')}
            </Button>
          )}
        </div>
      </EmptyState>
    );
  }

  // In the head of the list, which stays in sight; without a list, above what is said instead.
  const about =
    firing > 0 ? (
      <span className={cx(styles['firing'], StateEncoding.failing.className)}>
        <span aria-hidden="true">●</span>{' '}
        {checked === null
          ? th('history.firing', { n: firing })
          : th('history.firing.stale', { n: firing, time: moment(checked) })}
      </span>
    ) : (
      th('history.asOf', { time: moment(now) })
    );
  const toFiring =
    firing > 0 && !(params.state === 'firing' && search.to === 'now') ? (
      <Button
        variant="ghost"
        onPress={() => {
          set({ ...NO_HISTORY_FILTER, state: 'firing' }, { replace: false, live: true });
        }}
      >
        {th('history.firing.show')}
      </Button>
    ) : undefined;
  const fresh = news !== null && (
    <>
      {news}
      <Button variant="primary" onPress={onShow}>
        {th('history.new.show')}
      </Button>
    </>
  );

  return (
    <div ref={page} className={cx(pages['page'], styles['page'])}>
      <Filters params={params} set={set} events={list.rows.map((r) => r.event)}>
        <ShareButton label={th('share.view')} text={th('share.view')} url={viewUrl} />
      </Filters>
      {(fromLink === 'missing' || fromLink === 'several') && (
        <p
          role="status"
          className={cx(styles['notice'], styles['stale'], StateEncoding.unknown.className)}
        >
          <span aria-hidden="true">{fromLink === 'missing' ? '⊘' : '●'}</span>
          {th(`history.link.${fromLink}`)}
        </p>
      )}
      {head?.staleSince !== undefined && (
        <p
          role="status"
          className={cx(styles['notice'], styles['stale'], StateEncoding.unknown.className)}
        >
          <span aria-hidden="true">⊘</span>
          {th('history.stale', { time: moment(head.staleSince) })}
        </p>
      )}
      {!saidBelow && missing !== null && (
        <p
          role="status"
          className={cx(styles['notice'], styles['stale'], StateEncoding.unknown.className)}
        >
          <span aria-hidden="true">⊘</span>
          {missing}
        </p>
      )}
      {view.at !== null && view.failed !== null && (
        <div role="status" className={cx(styles['notice'])}>
          {th('history.old', { time: moment(view.at) })}
          <Button variant="ghost" onPress={s.retry}>
            {th('history.retry')}
          </Button>
        </div>
      )}
      {view.at !== null && list.rows.length > 0 ? (
        <Section
          hue={HUES.events}
          title={th('history.title')}
          count={about}
          undo={toFiring}
          news={fresh}
          isPadded
        >
          <div className={cx(waiting && s.before !== null && styles['waiting'])}>{body}</div>
        </Section>
      ) : (
        <>
          {view.at !== null && (firing > 0 || news !== null) && (
            <div className={cx(styles['status'])}>
              {about}
              {toFiring}
              <div role="status" className={cx(styles['news'])}>
                {fresh}
              </div>
            </div>
          )}
          <div className={cx(waiting && s.before !== null && styles['waiting'])}>{body}</div>
        </>
      )}
      {view.at !== null && (
        <div className={cx(styles['foot'])} aria-live="polite" data-search="">
          {view.searching ? (
            <>
              <span>{th('history.searching', { time: searched ?? moment(to) })}</span>
              <Button onPress={onStop}>{th('history.stop')}</Button>
            </>
          ) : view.searchFailed !== null ? (
            <>
              <span>{th('history.failed')}</span>
              <Button onPress={onSearch}>{th('history.retry')}</Button>
            </>
          ) : (
            list.rows.length > 0 && (
              <>
                {list.cursor !== undefined && (
                  <Button onPress={onSearch}>{th('history.more')}</Button>
                )}
                {searched !== null && <span>{th('history.searched', { time: searched })}</span>}
                {list.beforeCapped && <span>{th('history.capped')}</span>}
                {list.cursor === undefined &&
                  before(list, moment).map((text) => <span key={text}>{text}</span>)}
              </>
            )
          )}
        </div>
      )}
    </div>
  );
}
