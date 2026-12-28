/**
 * Every API call goes through this (#60, ADR-0089). Each names the user the page was loaded for, so a
 * page of one person never acts as another who has signed in in the same browser since. A call that
 * the server refuses for want of a session is held, not failed: the server did nothing with it, so it
 * goes out again, a save too, once the same person is back (`app/sessionEnd.ts`).
 */

/** Why the server refused: nobody is signed in, or somebody else is. */
export type SessionEnd = 'signed_out' | 'user_changed';

/** The id of everybody while sign-in is off (the server's local principal). */
export const LOCAL_USER = 'local';
export const USER_HEADER = 'X-Pulsus-User';
/** Another tab may just have changed the password: this browser has a new cookie in a moment. */
const AGAIN_MS = 250;

export interface SessionGate {
  /** `ms`: the most that one attempt may take; the time a call is held doesn't count. */
  readonly fetch: (request: Request, ms?: number) => Promise<Response>;
  /** The user the page was loaded for; null until the bootstrap has said so. */
  user(): string | null;
  /** The page is this user's from now on. */
  become(user: string): void;
  isShut(): boolean;
  /** Holds every call from now on, and says so once (`onShut`). */
  shut(why: SessionEnd): void;
  /** Sends what is held. */
  open(): void;
  /** Signed out: no call is sent or answered any more, so nothing of the user is written behind it. */
  readonly end: () => void;
}

/** Why the server refused for want of the page's session; null for any other answer. */
export async function refusal(r: Response): Promise<SessionEnd | null> {
  if (r.status !== 401) return null;
  try {
    const { error } = (await r.clone().json()) as {
      error?: { code?: string; hint?: { reason?: string } };
    };
    if (error?.code !== 'unauthenticated') return null;
    return error.hint?.reason === 'user_changed' ? 'user_changed' : 'signed_out';
  } catch {
    return null;
  }
}

/** `p`, or the signal's reason once it is aborted. */
function orAborted<T>(p: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise((resolve, reject) => {
    const gone = (): void => {
      // eslint-disable-next-line @typescript-eslint/prefer-promise-reject-errors -- fetch's own rejection
      reject(signal.reason);
    };
    if (signal.aborted) gone();
    signal.addEventListener('abort', gone, { once: true });
    void p.then((v) => {
      signal.removeEventListener('abort', gone);
      resolve(v);
    });
  });
}

const never = new Promise<never>(() => undefined);

export interface GateEvents {
  /** The calls are held from now on. */
  readonly onShut: (why: SessionEnd) => void;
  /** The page belongs to this user. */
  readonly onUser: (user: string) => void;
  /** The commit of the server that answered; null when it didn't say. */
  readonly onVersion?: (commit: string | null) => void;
}

export function createSessionGate(
  { onShut, onUser, onVersion }: GateEvents,
  send: (request: Request) => Promise<Response> = (r) => fetch(r),
): SessionGate {
  let user: string | null = null;
  let ended = false;
  /** While shut: resolves as it opens. */
  let held: { readonly wait: Promise<void>; readonly go: () => void } | null = null;

  const shut = (why: SessionEnd): void => {
    if (held !== null || ended) return;
    let go = (): void => undefined;
    const wait = new Promise<void>((resolve) => {
      go = resolve;
    });
    held = { wait, go };
    onShut(why);
  };

  /**
   * One attempt: a request of its own with the text of the body, since a body can be sent once only. Not
   * `clone()`: that keeps the body as a stream, which developer tools and browser tests can't read.
   */
  const attempt = async (request: Request, body: string | null, ms?: number): Promise<Response> => {
    const copy = new Request(request, {
      ...(body === null ? {} : { body }),
      ...(ms === undefined ? {} : { signal: AbortSignal.timeout(ms) }),
    });
    if (user !== null) copy.headers.set(USER_HEADER, user);
    const r = await send(copy);
    onVersion?.(r.headers.get('X-Pulsus-Version'));
    return ended ? never : r;
  };

  return {
    async fetch(request, ms) {
      const text = /^(?:GET|HEAD)$/.test(request.method) ? '' : await request.text();
      const body = text === '' ? null : text;
      for (;;) {
        if (held !== null) await orAborted(held.wait, request.signal);
        if (ended) return never;
        const first = await attempt(request, body, ms);
        if ((await refusal(first)) === null) return first;
        const pause = new Promise<void>((resolve) => {
          setTimeout(resolve, AGAIN_MS);
        });
        await orAborted(pause, request.signal);
        const second = await attempt(request, body, ms);
        const why = await refusal(second);
        if (why === null) return second;
        shut(why);
      }
    },
    user: () => user,
    become(id) {
      user = id;
      onUser(id);
    },
    isShut: () => held !== null,
    shut,
    open() {
      const h = held;
      held = null;
      h?.go();
    },
    end: () => {
      ended = true;
    },
  };
}
