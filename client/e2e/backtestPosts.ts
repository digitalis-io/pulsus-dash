import type { Request } from '@playwright/test';

/**
 * A backtest's POST, reads and context alike, but for the read of under an hour that its data is
 * compared with (#814): that one goes out after the figures show, so a count taken then can miss it.
 */
export function isBacktestPost(r: Request): boolean {
  if (r.method() !== 'POST' || !r.url().includes('/alerting/backtest')) return false;
  const b = r.postDataJSON() as { from: number; to: number };
  return b.to - b.from >= 3_600_000;
}
