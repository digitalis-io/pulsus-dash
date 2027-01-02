/**
 * What the app keeps in the browser (#60). A person's keys go when they sign out, and when another
 * person's page opens; the device's stay. A key in neither list fails `unit:storage-keys`.
 */

/** How this screen looks, whoever is in front of it. */
export const DEVICE_KEYS = [
  'pulsus-dash.theme',
  'pulsus-dash.motion',
  'pulsus-dash.patterns',
  'pulsus-dash.sidebar',
  'pulsus-dash.sidebarWidth',
  'pulsus-dash.mapView',
  'pulsus-dash.queryFolds',
  'pulsus-dash.queryWidth',
  'pulsus-dash.traceBox',
] as const;

/** Whose the keys below are. In both storages, since each tab has a `sessionStorage` of its own. */
const OWNER_KEY = 'pulsus-dash.user';
/** When the page last reloaded itself because its session had ended (`app/sessionEnd.ts`). */
export const RELOADED_KEY = 'pulsus-dash.reloaded';

export const USER_KEYS = [
  OWNER_KEY,
  RELOADED_KEY,
  'pulsus-dash.boardTree',
  'pulsus-dash.boardTree.view',
  'pulsus-dash.alerts.ownerTeam',
  'pulsus-dash.editor.splits',
  'pulsus-dash.logTextCase',
  'pulsus-dash.grabFormat',
  'pulsus-dash.traceShown',
  'pulsus-dash.mapSplits',
  'pulsus-dash.engine-failed',
  'pulsus-dash.engine-failed-reason',
] as const;

/** `f` on each storage; a blocked one is left out. */
function each(f: (s: Storage) => void): void {
  for (const name of ['localStorage', 'sessionStorage'] as const) {
    try {
      f(globalThis[name]);
    } catch {
      // Blocked: nothing is kept there.
    }
  }
}

function clear(s: Storage): void {
  for (const k of USER_KEYS) s.removeItem(k);
}

/** Signing out. */
export function clearUserKeys(): void {
  each(clear);
}

/** The page is `user`'s: what another person left goes. `null` is everybody, while sign-in is off. */
export function ownStorage(user: string | null): void {
  each((s) => {
    if (s.getItem(OWNER_KEY) === user) return;
    clear(s);
    if (user !== null) s.setItem(OWNER_KEY, user);
  });
}
