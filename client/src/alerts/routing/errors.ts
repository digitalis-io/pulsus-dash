/** The server's refusals of a policy, on the pending route's fields (#764 §4.5). */
import type { FieldError } from '../../api/types';
import type { ContactError } from '../contacts/errors';
import { routingMessages } from '../../i18n/messages.routing';
import { tr, type RoutingMessageId } from './t';

/** A message key's text; one without a text is shown as it is. */
export function errorText(key: string): string {
  const id = key.replace('policy.', 'error.');
  return id in routingMessages ? tr(id as RoutingMessageId) : tr('error.other', { key });
}

/** Errors on the route at `at`, each on its field; any other (`field` null) is for the summary. */
export function mapErrors(fields: readonly FieldError[], at: readonly number[]): ContactError[] {
  const own = at.map((i) => `/routes/${String(i)}`).join('');
  return fields.map(({ pointer, messageKey: key }) => {
    const path = pointer.replace('/policy', '');
    const inside = path.startsWith(`${own}/`) ? path.slice(own.length + 1) : '';
    // A matcher as a whole is refused for its value.
    const [, field = null] =
      /^(matchers\/\d+\/\w+|name|receiver|group\w+|repeatInterval)/.exec(
        inside.replace(/^matchers\/\d+$/, '$&/value'),
      ) ?? [];
    return {
      uid: null,
      field: key.endsWith('needs_incident') ? 'groupBy' : field,
      rest: '',
      key,
      text: errorText(key),
      where: '',
    };
  });
}
