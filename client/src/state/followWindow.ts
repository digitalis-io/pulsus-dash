/** Stub. */
import type { TimeWindow } from '../engine/api';

export function windowMotion(_prev: TimeWindow | null, _next: TimeWindow): 'follow' | 'morph' {
  return 'morph';
}

export function useFollowing(_win: TimeWindow): boolean {
  return false;
}
