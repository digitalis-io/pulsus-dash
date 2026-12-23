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
  keyOf,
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

/** The number of the last request. It never goes back, so rows kept from before are never newer. */
let requests = 0;

/** The filters and the range asked for. `from` stays as it was resolved until they change. */
export interface Asked {
  /** What the question was made from: the same key is the same question. */
  readonly key: string;
  readonly from: number;
  /** Absent: the range ends now; as it does until this time is past. */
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
          // The server refuses an end that is still to come. A cursor carries the end of its own.
          ...(asked.to === undefined || asked.to >= clock.now() || more.cursor !== undefined
            ? {}
            : { to: asked.to }),
          ...asked.filter,
          ...more,
        },
        prior,
        signal,
      ),
    [api, asked, clock],
  );

  const searching = useRef<AbortController | null>(null);
  /** Gives up the search: the list that it was for is not the one shown any more. */
  const halt = useCallback((): void => {
    if (searching.current === null) return;
    searching.current.abort();
    searching.current = null;
    change((v) => ({ ...v, searching: false }));
  }, [change]);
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
          const n = (requests += 1);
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
      if (searching.current !== stop) return;
      searching.current = null;
      change((v) => ({ ...v, searching: false, searchFailed: error }));
    },
    [change, id, read],
  );

  useEffect(() => {
    let stop = new AbortController();
    let timer: number | undefined;
    let prior: AlertEventPage | undefined;
    let reads = 0;
    let over = false;

    /** Reads again what still runs below the first page, down to the last such row. */
    const deeper = async (first: AlertEventPage, signal: AbortSignal): Promise<void> => {
      let page = first;
      let left = latest.current.list.rows
        .filter((r) => r.event.end === undefined && !r.gone)
        .map((r) => r.event);
      for (let i = 0; i < LARGE_PAGES; i += 1) {
        const to = reaches(page);
        const told = new Set(page.items.map(keyOf));
        left = left.filter((e) => place(e) <= to && !told.has(keyOf(e)));
        const cursor = page.nextCursor;
        if (left.length === 0 || cursor === undefined) return;
        const n = (requests += 1);
        page = await read({ limit: LARGE, cursor }, signal);
        if (signal.aborted) return;
        const again = page;
        change((v) => ({ ...v, list: takeAgain(v.list, { id, seq: n, page: again }, to) }));
      }
    };
    const poll = async (): Promise<void> => {
      window.clearTimeout(timer);
      stop.abort();
      stop = new AbortController();
      const { signal } = stop;
      const n = (requests += 1);
      const sent = clock.now();
      // Once more after the end has passed: that read tells the range whole.
      const live = asked.to === undefined || asked.to >= clock.now();
      try {
        const page = await read({ limit: PAGE }, signal, prior);
        if (signal.aborted) return;
        prior = page;
        const follow = !inUse();
        const shown = latest.current.list;
        if (shown.rows.length === 0 && (page.items.length > 0 || page.nextCursor === undefined)) {
          halt();
        }
        change((v) => {
          const list = takeFirst(v.list, { id, seq: n, page, sent }, follow);
          // An answer that was dropped tells nothing about the time.
          return list === v.list ? v : { ...v, list, at: clock.now(), failed: null };
        });
        if (reads === 0 && shown.seq === 0 && page.items.length === 0) {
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
  }, [id, asked, turn, clock, change, halt, read, search]);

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
      const { fresh } = latest.current.list;
      // A page found for the list before would leave a hole in the one that starts afresh.
      if (fresh !== null) halt();
      change((v) => ({ ...v, list: showHeld(v.list) }));
      if (fresh?.page.items.length === 0) void search(fresh.page.nextCursor, FOLLOW);
    }, [change, halt, search]),
    retry: useCallback(() => {
      halt();
      setTurn((n) => n + 1);
    }, [halt]),
    search: () => void search(view.list.cursor, Infinity),
    stop: useCallback(() => {
      searching.current?.abort();
    }, []),
  };
}
