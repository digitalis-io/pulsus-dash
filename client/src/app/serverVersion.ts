/**
 * Whether the server has been updated since this page was loaded (#423, T11-016). A release builds the page and the
 * server from one commit, and each answer to a user who is signed in names the server's. The servers behind one
 * address are updated one after another, so another commit counts only once none of the page's own has come for a
 * while. A rollback counts too. A page built without a commit (development) never says so.
 */
const WAIT_MS = 120_000;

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
  /** The first answer of another commit after the last of its own. */
  let since: number | null = null;
  let other = false;
  const listeners = new Set<() => void>();
  return {
    heard(commit) {
      if (!own || !commit) return;
      since = commit === own ? null : (since ?? now());
      other = since !== null && now() - since >= WAIT_MS;
      for (const changed of listeners) changed();
    },
    isOther: () => other,
    subscribe(changed) {
      listeners.add(changed);
      return () => listeners.delete(changed);
    },
  };
}

export const server = serverVersion(import.meta.env.VITE_GIT_SHA);
