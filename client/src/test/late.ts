/**
 * The limit of a wait for something a user would notice coming late (#774): far above the time it
 * is due, for a busy host, and far below the shared 15 s (`setup.ts`), so that a delay of
 * several seconds still fails.
 */
export const LATE = { timeout: 5_000 } as const;
