/** The alert event list (#792 §3.3) for `HttpApi`. */
import type { Client } from 'openapi-fetch';
import type { paths } from '../gen/schema';
import type { AlertEventPage, AlertEventQuery } from '../types';
import { call, sig } from './contacts';

/** A 304 answers `prior` itself. */
export function listEvents(
  client: Client<paths>,
  q: AlertEventQuery,
  prior?: AlertEventPage,
  signal?: AbortSignal,
): Promise<AlertEventPage> {
  const { state, severity, rule, labels, ...rest } = q;
  const etag = prior?.etag ?? null;
  return call<AlertEventPage>(async () => {
    const r = await client.GET('/api/dash/v1/alerting/events', {
      params: {
        query: {
          ...rest,
          ...(state === undefined ? {} : { state: state.join(',') }),
          ...(severity === undefined ? {} : { severity: severity.join(',') }),
          ...(rule === undefined ? {} : { rule: [...rule] }),
          ...(labels === undefined ? {} : { labels: [...labels] }),
        },
        ...(etag === null ? {} : { header: { 'If-None-Match': etag } }),
      },
      ...sig(signal),
    });
    const { response } = r;
    if (response.status === 304 && prior !== undefined) {
      return { data: prior, response: new Response(null) };
    }
    return r.data === undefined
      ? { error: r.error, response }
      : { data: { ...r.data, etag: response.headers.get('ETag') }, response };
  });
}
