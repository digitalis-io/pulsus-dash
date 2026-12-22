/**
 * Reads the alert history (#792 §4.1). The first page every 5 s while the tab is in front and the range
 * ends now, and at once on a return to the tab; every third time also what runs further down. An
 * answer to another question, or older than the one shown, changes nothing. A search goes from page
 * to page until a match, the end or Stop. What a page showed is kept for its history entry for 30
 * minutes, so Back finds it again.
 */
import { focusManager } from '@tanstack/react-query';
import { useCallback, useEffect, useEffectEvent, useLayoutEffect, useRef, useState } from 'react';
import type { Api } from '../../api/Api';
import type { AlertEventPage, AlertEventQuery } from '../../api/types';
import { useApi } from '../../app/providers';
import { useClock } from '../../state/useTimeContext';
import {
  emptyList,
  PAGE,
  place,
  reaches,
  showHeld,
  takeAgain,
  takeFirst,
  takeMore,
  type EventList,
} from './eventList';

/** How often the first page is read, and every how many reads what runs further down is too. */
export const POLL_MS = 5_000;
const DEEP = 3;
/** The pages that a search without a match goes on through by itself. */
const FOLLOW = 5;
/** The largest page, for what runs further down, and the most of them. */
const LARGE = 200;
const LARGE_PAGES = 10;
const KEEP_MS = 30 * 60_000;
const KEEP_ENTRIES = 20;

/** The filters and the range asked for. `from` stays as it was resolved until they change. */
export interface Asked {
  /** What the question was made from: the same key is the same question. */
  readonly key: string;
  readonly from: number;
  /** Absent: the range ends now. */
  readonly to?: number;
  readonly filter: Pick<AlertEventQuery, 'state' | 'severity' | 'rule' | 'labels' | 'q'>;
}

export interface View {
  readonly asked: Asked;
  readonly list: EventList;
  /** When the rows were last known to be so; null before the first answer. */
  readonly at: number | null;
  /** Why the newest read failed. */
  readonly failed: unknown;
  readonly searching: boolean;
  /** Why the search ended before its time. */
  readonly searchFailed: unknown;
}

const begin = (asked: Asked): View => ({
  asked,
  list: emptyList(`${asked.key}|${String(asked.from)}`),
  at: null,
  failed: null,
  searching: false,
  searchFailed: null,
});

/** What the page showed when it was left. */
export interface Place {
  readonly scroll: number;
  /** The row in use, and whether it had the focus. */
  readonly row: string | null;
  readonly focused: boolean;
}
interface Kept extends Place {
  readonly view: View;
  readonly at: number;
}
const kept = new WeakMap<Api, Map<string, Kept>>();

function keep(api: Api, entry: string, k: Kept): void {
  const all = kept.get(api) ?? new Map<string, Kept>();
  kept.set(api, all);
  all.delete(entry);
  all.set(entry, k);
  for (const [key, old] of all) {
    if (all.size > KEEP_ENTRIES || k.at - old.at > KEEP_MS) all.delete(key);
  }
}

function find(api: Api, entry: string, key: string, now: number): Kept | null {
  const k = kept.get(api)?.get(entry);
  return k !== undefined && k.view.asked.key === key && now - k.at <= KEEP_MS ? k : null;
}

export interface EventsState {
  readonly view: View;
  /** The rows of the question before, while this one has no answer yet. */
  readonly before: View | null;
  /** Where the user was in these rows when they left them; null for a new list. */
  readonly back: Place | null;
  readonly show: () => void;
  readonly retry: () => void;
  readonly search: () => void;
  readonly stop: () => void;
}

export function useEventList(p: {
  readonly entry: string;
  /** Counts Refresh now: each starts the question afresh. */
  readonly refreshed: number;
  readonly key: string;
  readonly ask: (now: number) => Asked;
  /** The list is scrolled, or something in it is in use: new events wait. */
  readonly inUse: () => boolean;
  readonly leave: () => Place;
}): EventsState {
  const { entry, refreshed, key } = p;
  const api = useApi();
  const clock = useClock();
  const start = (): { readonly view: View; readonly back: Place | null } => {
    const k = find(api, entry, key, clock.now());
    return k === null
      ? { view: begin(p.ask(clock.now())), back: null }
      : { view: { ...k.view, searching: false }, back: k };
  };
  const [state, setState] = useState(() => ({
    ...start(),
    before: null as View | null,
    entry,
    refreshed,
  }));
  const { view } = state;
  if (view.asked.key !== key || state.refreshed !== refreshed || state.entry !== entry) {
    const same = view.asked.key === key && state.refreshed === refreshed;
    const last = view.at === null ? state.before : view;
    setState(
      same
        ? { ...state, entry }
        : {
            ...(state.refreshed === refreshed
              ? start()
              : { view: begin(p.ask(clock.now())), back: null }),
            before: last,
            entry,
            refreshed,
          },
    );
  }

  const { id } = view.list;
  const { asked } = view;
  const [turn, setTurn] = useState(0);
  const seq = useRef(view.list.seq);
  const latest = useRef(view);
  useEffect(() => {
    latest.current = view;
  });
  /** Changes this question's view; another one's is left alone. */
  const change = useCallback(
    (f: (v: View) => View): void => {
      setState((s) => (s.view.list.id === id ? { ...s, view: f(s.view) } : s));
    },
    [id],
  );
  const inUse = useEffectEvent(p.inUse);
  const read = useCallback(
    (
      more: Pick<AlertEventQuery, 'limit' | 'cursor'>,
      signal: AbortSignal,
      prior?: AlertEventPage,
    ) =>
      api.listAlertEvents(
        {
          from: asked.from,
          ...(asked.to === undefined ? {} : { to: asked.to }),
          ...asked.filter,
          ...more,
        },
        prior,
        signal,
      ),
    [api, asked],
  );

  const searching = useRef<AbortController | null>(null);
  const search = useCallback(
    async (from: string | undefined, pages: number): Promise<void> => {
      if (from === undefined || searching.current !== null) return;
      const stop = new AbortController();
      searching.current = stop;
      change((v) => ({ ...v, searching: true, searchFailed: null }));
      let error: unknown = null;
      try {
        let cursor: string | undefined = from;
        for (let i = 0; i < pages && cursor !== undefined; i += 1) {
          const n = (seq.current += 1);
          const at = cursor;
          const page: AlertEventPage = await read({ limit: PAGE, cursor: at }, stop.signal);
          if (stop.signal.aborted) break;
          change((v) => ({ ...v, list: takeMore(v.list, { id, seq: n, page }, at) }));
          if (page.items.length > 0) break;
          cursor = page.nextCursor;
        }
      } catch (e) {
        if (!stop.signal.aborted) error = e;
      }
      if (searching.current === stop) searching.current = null;
      change((v) => ({ ...v, searching: false, searchFailed: error }));
    },
    [change, id, read],
  );

  useEffect(() => {
    const live = asked.to === undefined;
    let stop = new AbortController();
    let timer: number | undefined;
    let prior: AlertEventPage | undefined;
    let reads = 0;
    let over = false;

    /** Reads again what still runs below the first page. */
    const deeper = async (first: AlertEventPage, signal: AbortSignal): Promise<void> => {
      let to = reaches(first);
      let cursor = first.nextCursor;
      const lowest = Math.min(
        ...latest.current.list.rows
          .filter((r) => r.event.end === undefined && !r.gone)
          .map((r) => place(r.event)),
      );
      for (let i = 0; i < LARGE_PAGES && cursor !== undefined && lowest <= to; i += 1) {
        const n = (seq.current += 1);
        const page: AlertEventPage = await read({ limit: LARGE, cursor }, signal);
        if (signal.aborted) return;
        const after = to;
        change((v) => ({ ...v, list: takeAgain(v.list, { id, seq: n, page }, after) }));
        to = reaches(page);
        cursor = page.nextCursor;
      }
    };
    const poll = async (): Promise<void> => {
      window.clearTimeout(timer);
      stop.abort();
      stop = new AbortController();
      const { signal } = stop;
      const n = (seq.current += 1);
      try {
        const page = await read({ limit: PAGE }, signal, prior);
        if (signal.aborted) return;
        prior = page;
        const follow = !inUse();
        change((v) => ({
          ...v,
          list: takeFirst(v.list, { id, seq: n, page }, follow),
          at: clock.now(),
          failed: null,
        }));
        if (reads === 0 && latest.current.list.seq === 0 && page.items.length === 0) {
          void search(page.nextCursor, FOLLOW);
        }
        if (reads > 0 && reads % DEEP === 0) await deeper(page, signal);
      } catch (e) {
        if (signal.aborted) return;
        change((v) => ({ ...v, failed: e }));
      }
      reads += 1;
      if (live && !over && focusManager.isFocused()) {
        timer = window.setTimeout(() => void poll(), POLL_MS);
      }
    };
    void poll();
    const off = focusManager.subscribe((on) => {
      if (on) void poll();
      else window.clearTimeout(timer);
    });
    return () => {
      over = true;
      off();
      window.clearTimeout(timer);
      stop.abort();
      searching.current?.abort();
      searching.current = null;
    };
  }, [id, asked, turn, clock, change, read, search]);

  // What is shown is kept for this history entry when the page, or the entry, is left: in a layout
  // effect, while the rows are still in the document.
  const leave = useEffectEvent((left: string): void => {
    if (latest.current.at !== null) {
      keep(api, left, { ...p.leave(), view: latest.current, at: clock.now() });
    }
  });
  useLayoutEffect(
    () => () => {
      leave(entry);
    },
    [entry],
  );

  return {
    view,
    before: view.at === null ? state.before : null,
    back: state.back,
    show: useCallback(() => {
      // A list that starts afresh is not the one that is being searched: a page found for that one
      // would leave a hole in this one.
      if (latest.current.list.fresh !== null) searching.current?.abort();
      change((v) => ({ ...v, list: showHeld(v.list) }));
    }, [change]),
    retry: useCallback(() => {
      setTurn((n) => n + 1);
    }, []),
    search: () => void search(view.list.cursor, Infinity),
    stop: useCallback(() => {
      searching.current?.abort();
    }, []),
  };
}
