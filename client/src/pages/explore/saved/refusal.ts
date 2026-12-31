/** What a refusal of the server says, and where it belongs. */
import { SavedQueryStaleError } from '../../../api/savedQueries';
import { isApiError } from '../../../api/types';
import { refusedWords, tsq } from '../../../i18n/messages.savedQueries';

export interface Refusal {
  /** At the name; else over the buttons. */
  readonly atName: boolean;
  readonly text: string;
}

export function refusalOf(e: unknown): Refusal {
  const over = (text: string): Refusal => ({ atName: false, text });
  if (e instanceof SavedQueryStaleError) return over(tsq('stale'));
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
