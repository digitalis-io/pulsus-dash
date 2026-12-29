/**
 * Whether the server has been updated since this page was loaded (#423, T11-016). A release builds the page and the
 * server from one commit, and each answer to a user who is signed in names the server's. The servers behind one
 * address are updated one after another, so another commit counts only once none of the page's own has come for a
 * while. Nor does one that lags behind take it back: that needs the page's own alone for as long. A rollback counts too. A page built without a commit (development) never says so.
 */
const WAIT_MS = 120_000;

/** The commit this page was built from, undefined in development. Read here only: each reading puts it into the bundle. */
export const COMMIT = import.meta.env.VITE_GIT_SHA;

export interface ServerVersion {
  /** An answer came, from a server of this commit; null when it didn't say. */
  readonly heard: (commit: string | null) => void;
  readonly isOther: () => boolean;
  readonly subscribe: (changed: () => void) => () => void;
}

export function serverVersion(
  own: string | undefined,
  now: () => number = Date.now,
): ServerVersion {
  let other = false;
  /** The first of the answers that say otherwise than `other`, with none since that agrees. */
  let since: number | null = null;
  const listeners = new Set<() => void>();
  return {
    heard(commit) {
      if (!own || !commit) return;
      if ((commit !== own) === other) {
        since = null;
        return;
      }
      since ??= now();
      if (now() - since < WAIT_MS) return;
      other = !other;
      since = null;
      for (const changed of listeners) changed();
    },
    isOther: () => other,
    subscribe(changed) {
      listeners.add(changed);
      return () => listeners.delete(changed);
    },
  };
}

export const server = serverVersion(COMMIT);
