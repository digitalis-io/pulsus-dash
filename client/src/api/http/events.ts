/** The alert event list (#792 §3.3) for `HttpApi`. */
import type { Client } from 'openapi-fetch';
import type { paths } from '../gen/schema';
import type { AlertEventPage, AlertEventQuery } from '../types';

export function listEvents(
  _client: Client<paths>,
  _q: AlertEventQuery,
  _prior?: AlertEventPage,
  _signal?: AbortSignal,
): Promise<AlertEventPage> {
  return Promise.resolve({ items: [], etag: null });
}
