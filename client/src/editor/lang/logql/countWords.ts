/** What is said of a count (T09-027). Not written yet. */
import type { CountRefusal } from './countEdit';
import type { Part } from './counting';

export const unreadWords = (part: Part): string | null => (part.call ? '' : null);
export const whyNotCounted = (reason: CountRefusal): string | null =>
  reason === 'top' ? '' : null;
