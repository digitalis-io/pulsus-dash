/** What Save says: until when, from when, or how often. */
import { ts } from './t';
import { endOf, startOf, type When } from './when';
import { everyText, momentText } from './words';
import { MIN } from './zoned';

export function saveLabel(w: When, now: number): string {
  if (w.repeat !== null) {
    // "Silence every Saturday": the days keep their capitals.
    const every = everyText(w.repeat);
    return ts('save.every', { every: every.charAt(0).toLowerCase() + every.slice(1) });
  }
  const start = startOf(w, now);
  return start > now + MIN
    ? ts('save.from', { time: momentText(start, now, w.zone) })
    : ts('save.until', { time: momentText(endOf(w, now), now, w.zone) });
}

/** It begins later than now. */
export const isLater = (w: When, now: number): boolean => startOf(w, now) > now + MIN;
