/** What a refusal of the server says, and where it belongs. */
import { currentOf } from '../../../api/savedQueries';
import { isApiError } from '../../../api/types';
import type { Changes } from '../../../explore/saved/saving';
import { refusedWords, tsq } from '../../../i18n/messages.savedQueries';

export interface Refusal {
  /** At the name; else over the buttons. */
  readonly atName: boolean;
  readonly text: string;
}

/** `changes`: one's own, so that what may be one's own isn't called somebody else's. */
export function refusalOf(e: unknown, changes: Changes): Refusal {
  const over = (text: string): Refusal => ({ atName: false, text });
  const current = currentOf(e);
  if (current !== null) return over(tsq(changes.isUnsure(current) ? 'newer' : 'stale'));
  if (!isApiError(e)) return over(tsq('no.failed'));
  const [f] = e.fields;
  if (f !== undefined)
    return {
      atName: f.pointer === '/title',
      text: refusedWords(f.messageKey) ?? tsq('no.failed'),
    };
  if (e.kind === 'network') return over(tsq('no.answer'));
  if (e.kind === 'forbidden') return over(tsq('no.role'));
  if (e.kind === 'notFound') return over(tsq('deleted'));
  return over(tsq('no.failed'));
}
