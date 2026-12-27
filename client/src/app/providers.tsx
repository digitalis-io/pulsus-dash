/**
 * Application-wide providers and the hooks that read them: the API, the clock, the time zone, the
 * query cache, the board preferences (Starred and Recent, plan #61 Part C §3.8), the page's range
 * store slot (#304: the store is made in the route chunks) and React Aria's locale.
 */
import {
  QueryClientProvider,
  useQueryClient,
  useSuspenseQuery,
  type QueryClient,
} from '@tanstack/react-query';
import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useState,
  useSyncExternalStore,
  type ReactNode,
} from 'react';
import { I18nProvider } from 'react-aria-components';
import type { Api } from '../api/Api';
import { StubApi } from '../api/StubApi';
import type { Session } from '../api/types';
import type { RangeStore } from '../data/rangeStore';
import { createBoardPrefs, type BoardPrefs } from '../boards/prefs';
import { TimeZoneContext } from '../state/timeZone';
import { ClockContext } from '../state/useTimeContext';
import { HeldContext } from './can';
import { sessionQuery, type RouterDeps } from './router';

/**
 * The default outside a provider is a StubApi for the stub build and the unit tests; the `http`
 * build always provides the API (`main.tsx`), so its default is `null` and the StubApi is
 * tree-shaken out of the production bundle (#752).
 */
export const ApiContext = createContext<Api | null>(
  import.meta.env.VITE_API_MODE === 'http' ? null : new StubApi(),
);

export function useApi(): Api {
  const api = useContext(ApiContext);
  if (api === null) throw new Error('useApi: no ApiContext provider');
  return api;
}

/** The signed-in session; the tenant loader has already put it in the cache. */
export function useSession(): Session {
  return useSuspenseQuery(sessionQuery(useApi())).data;
}

/**
 * Set by the error page's Retry; read by the shell when it mounts, so focus moves to `main` after a
 * successful retry (§4.3 of plan #57).
 */
export interface ShellFocusRequest {
  request: () => void;
  /** True once after `request()`. */
  consume: () => boolean;
}

export function createShellFocusRequest(): ShellFocusRequest {
  let pending = false;
  return {
    request() {
      pending = true;
    },
    consume() {
      const p = pending;
      pending = false;
      return p;
    },
  };
}

const ShellFocusContext = createContext<ShellFocusRequest>(createShellFocusRequest());

export function useShellFocusRequest(): ShellFocusRequest {
  return useContext(ShellFocusContext);
}

const BoardPrefsContext = createContext<BoardPrefs | null>(null);

/** The app's one `BoardPrefs` (stamped views, the cross-tab channel). */
export function useBoardPrefs(): BoardPrefs {
  const prefs = useContext(BoardPrefsContext);
  if (prefs === null) throw new Error('useBoardPrefs outside Providers');
  return prefs;
}

/**
 * The page's range store slot (#304): the store itself lives in the board and Explore route chunks
 * (`data/useRangeStore.ts`), so none of its code is in the initial bundle. `ensure` creates it on
 * first use, through the caller's factory and wiring; the providers' unmount undoes the wiring.
 */
export interface RangeStoreSlot {
  readonly api: Api;
  readonly queryClient: QueryClient;
  /** The store, once created (or the one a test injected). */
  current(): RangeStore | null;
  ensure(
    create: (api: Api) => RangeStore,
    wire: (store: RangeStore, qc: QueryClient) => () => void,
  ): RangeStore;
  dispose(): void;
}

function createRangeStoreSlot(
  api: Api,
  qc: QueryClient,
  injected: RangeStore | null,
): RangeStoreSlot {
  let store = injected;
  let unwire: (() => void) | null = null;
  return {
    api,
    queryClient: qc,
    current: () => store,
    ensure(create, wire) {
      store ??= create(api);
      unwire ??= wire(store, qc);
      // Fault builds with `?probe=1` (#613): the e2e suite drops the store's data to check that the
      // engine releases every chunk (a release build has neither this block nor the global).
      if (
        import.meta.env.VITE_ENGINE_FAULTS === '1' &&
        typeof location !== 'undefined' &&
        new URLSearchParams(location.search).get('probe') === '1'
      ) {
        (globalThis as { __dashProbeRangeStore?: unknown }).__dashProbeRangeStore = store;
      }
      return store;
    },
    dispose() {
      unwire?.();
      unwire = null;
    },
  };
}

const RangeStoreContext = createContext<RangeStoreSlot | null>(null);

/** The page's range store slot; null outside `Providers`. */
export function useRangeStoreSlot(): RangeStoreSlot | null {
  return useContext(RangeStoreContext);
}

/** The range store if it exists (a provider that only drops a tenant's data); null otherwise. */
export function useOptionalRangeStore(): RangeStore | null {
  return useContext(RangeStoreContext)?.current() ?? null;
}

/**
 * What the user may do (`useCan`), as soon as the session is there. It only looks at the cache: an observer
 * of the query, mounted twice by StrictMode, would cancel the session's request.
 */
function HeldProvider({ children }: { children: ReactNode }) {
  const client = useQueryClient();
  const subscribe = useCallback(
    (changed: () => void) => client.getQueryCache().subscribe(changed),
    [client],
  );
  const held = useSyncExternalStore(
    subscribe,
    () => client.getQueryData<Session>(['session'])?.permissions,
  );
  return <HeldContext.Provider value={held}>{children}</HeldContext.Provider>;
}

export function Providers({
  deps,
  children,
  rangeStore,
}: {
  deps: RouterDeps;
  children: ReactNode;
  /** The page's range store (#304); tests inject one, the app makes its own. */
  rangeStore?: RangeStore;
}) {
  const [slot] = useState(() =>
    createRangeStoreSlot(deps.api, deps.queryClient, rangeStore ?? deps.rangeStore ?? null),
  );
  useEffect(
    () => () => {
      slot.dispose();
    },
    [slot],
  );
  const [focus] = useState(createShellFocusRequest);
  const [prefs] = useState(() => createBoardPrefs(deps.api, deps.queryClient));
  // One effect, so a StrictMode replay (setup, cleanup, setup) reconnects what it disposed.
  useEffect(() => {
    const close = prefs.connect();
    return () => {
      close();
      prefs.dispose();
    };
  }, [prefs]);
  return (
    <I18nProvider locale="en-GB">
      <QueryClientProvider client={deps.queryClient}>
        <ApiContext.Provider value={deps.api}>
          <ClockContext.Provider value={deps.clock}>
            <TimeZoneContext.Provider value={deps.timeZone}>
              <ShellFocusContext.Provider value={focus}>
                <BoardPrefsContext.Provider value={prefs}>
                  <RangeStoreContext.Provider value={slot}>
                    <HeldProvider>{children}</HeldProvider>
                  </RangeStoreContext.Provider>
                </BoardPrefsContext.Provider>
              </ShellFocusContext.Provider>
            </TimeZoneContext.Provider>
          </ClockContext.Provider>
        </ApiContext.Provider>
      </QueryClientProvider>
    </I18nProvider>
  );
}
