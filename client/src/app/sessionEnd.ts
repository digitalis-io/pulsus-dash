/**
 * What an open page does when its session ends (#60, ADR-0089). Without unsaved changes it reloads, and the
 * server sends the sign-in page. With some it is covered by the sign-in card and stays as it is beneath;
 * once the same person is back the held calls go out, a save too, and the page is where it was.
 */
import type { QueryClient } from '@tanstack/react-query';
import type { Session } from '../api/types';
import { createSessionGate, LOCAL_USER, type SessionEnd } from '../api/sessionGate';
import { t } from '../i18n/start';
import { clearUserKeys, ownStorage, RELOADED_KEY } from '../state/storageKeys';
import { hasUnsaved, letUnsavedGo, onUnsaved } from '../state/unsaved';
import { sessionChannel, type SessionChannel } from '../signin/channel';
import { chunkLoader } from './chunkLoader';
import { server } from './serverVersion';
import { coverPage, type PageCover } from './pageCover';
import styles from './pageCover.module.css';

/** A page that has just reloaded for this doesn't do it again: two servers may disagree for a moment. */
const RELOAD_AGAIN_MS = 10_000;

const veil = chunkLoader(() => import('../signin/veil'));

/** Tests replace them. */
export const go = {
  reload: (): void => {
    location.reload();
  },
  /** A new document at the start page; Back doesn't return to this one. */
  home: (): void => {
    location.replace('/');
  },
};

let queryClient: QueryClient | null = null;
let channel: SessionChannel | null = null;
let cover: PageCover | null = null;
let form: { destroy(): void } | null = null;

export const sessionGate = createSessionGate({
  onShut,
  onUser: (user) => {
    ownStorage(user === LOCAL_USER ? null : user);
  },
  onVersion: server.heard,
});

const signedIn = (): boolean => {
  const user = sessionGate.user();
  return user !== null && user !== LOCAL_USER;
};

function mayReload(): boolean {
  try {
    const now = Date.now();
    const last = Number(sessionStorage.getItem(RELOADED_KEY));
    if (Math.abs(now - last) < RELOAD_AGAIN_MS) return false;
    sessionStorage.setItem(RELOADED_KEY, String(now));
    return true;
  } catch {
    return false;
  }
}

/** On as `user`, whose page it is or becomes. */
function carryOn(user: string): void {
  form?.destroy();
  form = null;
  cover?.lift();
  cover = null;
  sessionGate.become(user);
  // Asked again first: what a query had held is dropped for its new call, so none goes out twice.
  void queryClient?.invalidateQueries();
  sessionGate.open();
}

function leave(): void {
  letUnsavedGo();
  go.reload();
}

function onShut(why: SessionEnd): void {
  const user = sessionGate.user();
  if (user !== null && !hasUnsaved() && mayReload()) {
    go.reload();
    return;
  }
  const over = coverPage();
  cover = over;
  const session = queryClient?.getQueryData<Session>(['session']);
  const show = (): void => {
    veil.load().then(
      ({ signInVeil }) => {
        if (cover !== over) return;
        over.el.replaceChildren();
        const f = signInVeil(over.el, {
          page: user === null ? null : signedIn() && session !== undefined ? session.user : 'local',
          why,
          onSignedIn: (id) => {
            channel?.tell(id);
            // Nobody's page yet, or somebody else's now: it starts anew.
            if (user === null || (signedIn() && id !== user)) leave();
            else carryOn(id);
          },
          onOff: () => {
            if (user === null) leave();
            else carryOn(LOCAL_USER);
          },
          onLeave: leave,
        });
        form = f;
        f.focus();
      },
      () => {
        if (cover === over) plain(over.el, show);
      },
    );
  };
  show();
}

/** The form can't be loaded: somebody signs in in another tab. */
function plain(el: HTMLElement, again: () => void): void {
  const box = document.createElement('div');
  box.className = styles['plain'] ?? '';
  const say = document.createElement('p');
  say.setAttribute('role', 'alert');
  say.textContent = t('session.elsewhere');
  const button = document.createElement('button');
  button.type = 'button';
  button.textContent = t('session.continue');
  button.onclick = () => {
    const user = sessionGate.user();
    // Whose session it is now: asked without a name, since a page from before sign-in was turned on or
    // off goes on as whoever that is.
    fetch('/api/dash/v1/bootstrap')
      .then(async (r) => {
        if (!r.ok) {
          again();
          return;
        }
        const { id } = ((await r.json()) as { principal: { id: string } }).principal;
        if (user === null) leave();
        else if (id === user || user === LOCAL_USER || id === LOCAL_USER) carryOn(id);
        else again();
      })
      .catch(again);
  };
  box.append(say, button);
  el.replaceChildren(box);
  button.focus();
}

/**
 * Signed out: nothing of the user stays, neither here nor in the other tabs. `others`: the session in this
 * browser is somebody else's by now, and it goes on; so do their tabs and what the browser keeps for them.
 */
export function leaveSignedOut(others = false): void {
  sessionGate.end();
  if (others) {
    letUnsavedGo();
    go.home();
    return;
  }
  channel?.tell(null);
  clearUserKeys();
  // What the page still writes until the browser leaves it.
  addEventListener('pagehide', clearUserKeys);
  letUnsavedGo();
  go.home();
}

/** Once per page, before its first call. */
export function installSession(client: QueryClient): void {
  queryClient = client;
  channel = sessionChannel((user) => {
    const mine = sessionGate.user();
    if (sessionGate.isShut()) {
      if (user !== null && user === mine) carryOn(user);
      else if (user !== null && mine === null) leave();
    } else if (signedIn() && user !== mine) {
      sessionGate.shut(user === null ? 'signed_out' : 'user_changed');
    }
  });
  // Back to this page from the browser's memory: the session may have ended since.
  addEventListener('pageshow', (e) => {
    if (e.persisted && signedIn()) go.reload();
  });
  // While the form can still be loaded.
  onUnsaved(() => {
    if (hasUnsaved() && signedIn()) veil.load().catch(() => undefined);
  });
}
