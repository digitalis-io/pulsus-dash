/** What the tabs of one browser tell each other about the session they share (#60). No cookie, no name. */
export const SESSION_CHANNEL = 'pulsus-dash.session';

/** The id of the user who has signed in, or null: signed out. */
export interface SessionNews {
  readonly user: string | null;
}

export interface SessionChannel {
  tell(user: string | null): void;
}

/** Without `BroadcastChannel` a tab finds out by its next request. */
export function sessionChannel(hear: (user: string | null) => void): SessionChannel {
  if (typeof BroadcastChannel !== 'function') return { tell: () => undefined };
  const c = new BroadcastChannel(SESSION_CHANNEL);
  c.onmessage = (e: MessageEvent<Partial<SessionNews> | null>) => {
    const user = e.data?.user;
    if (user === null || typeof user === 'string') hear(user);
  };
  return {
    tell(user) {
      c.postMessage({ user } satisfies SessionNews);
    },
  };
}
