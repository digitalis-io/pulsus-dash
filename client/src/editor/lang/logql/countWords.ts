/** What is said of a count: of lines that can't be read, and of a press that can't be done (T09-027). */
import { tq } from '../../../i18n/messages.logQuery';
import type { CountRefusal } from './countEdit';
import { unreadOf, type Part } from './counting';

/** What the count does with lines that it can't read; null when there can't be any. */
export function unreadWords(part: Part): string | null {
  switch (unreadOf(part)) {
    case 'counted':
      return tq('unreadCounted');
    case 'left-out':
      return part.number === null ? tq('unreadOut') : tq('numberOut', { field: part.number.field });
    case 'refused':
      return tq('unreadRefused');
    default:
      return null;
  }
}

/** Why a press on a count can't be done; null for the reasons that hold for lines as well. */
export function whyNotCounted(reason: CountRefusal): string | null {
  switch (reason) {
    case 'by-hand':
      return tq('noByHand');
    case 'several':
      return tq('noSeveral');
    case 'no-count':
      return tq('noCount');
    case 'ungrouped':
      return tq('noGroup');
    case 'own-number':
      return tq('noOwnNumber');
    case 'top':
      return tq('noTop');
    default:
      return null;
  }
}
