/** Why a silence was refused, in words. */
import { isApiError } from '../../api/types';
import { silenceMessages } from '../../i18n/messages.silences';
import { ts, type SilenceMessageId } from './t';

export const reasonOf = (e: unknown): string =>
  isApiError(e) && typeof e.detail.hint?.['reason'] === 'string' ? e.detail.hint['reason'] : '';

/** The part of a form that a refusal is about. */
export type Part = 'what' | 'when' | 'why';
export function partOf(e: unknown): Part | null {
  if (!isApiError(e, 'invalid')) return null;
  const at = e.fields[0]?.pointer ?? '';
  if (at.startsWith('/scope')) return 'what';
  if (at.startsWith('/schedule')) return 'when';
  return at.startsWith('/reason') ? 'why' : null;
}

export function wrongText(e: unknown): string {
  if (!isApiError(e)) return ts('wrong.other');
  const field = e.fields[0];
  if (field !== undefined) {
    if (field.messageKey === 'silence.unknown' && field.pointer.startsWith('/scope/alerts')) {
      return ts('silence.unknown.alert');
    }
    if (Object.hasOwn(silenceMessages, field.messageKey)) {
      return ts(field.messageKey as SilenceMessageId);
    }
  }
  switch (reasonOf(e)) {
    case 'silence.ended':
      return ts('wrong.over');
    case 'silence.unreadable':
      return ts('wrong.unreadable');
    case 'stale':
      return ts('wrong.stale');
  }
  switch (e.kind) {
    case 'network':
    case 'timeout':
      return ts('wrong.network');
    case 'unavailable':
      return ts('wrong.unavailable');
    case 'forbidden':
      return ts('wrong.forbidden');
    case 'notFound':
      return ts('wrong.gone');
    case 'conflict':
      return ts(e.name === 'SilenceStaleError' ? 'wrong.stale' : 'wrong.other');
    default:
      return ts('wrong.other');
  }
}
