export interface ServerVersion {
  heard(commit: string | null): void;
  isOther(): boolean;
  subscribe(changed: () => void): () => void;
}

export function serverVersion(
  _own: string | undefined,
  _now: () => number = Date.now,
): ServerVersion {
  return { heard: () => undefined, isOther: () => false, subscribe: () => () => undefined };
}

export const server = serverVersion(import.meta.env.VITE_GIT_SHA);
