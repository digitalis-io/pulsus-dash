/** The alert events (#792 §3.3, §3.4) for `HttpApi`. */
import type { Client } from 'openapi-fetch';
import type { paths } from '../gen/schema';
import {
  ApiError,
  type AlertEventDetail,
  type AlertEventMessages,
  type AlertEventPage,
  type AlertEventQuery,
  type AlertEventRef,
} from '../types';
import { call, sig } from './contacts';

/** `call`, which tells a data scope that is too narrow for the history from any other refusal. */
async function ask<T>(
  request: () => Promise<{ data?: T; error?: unknown; response: Response }>,
): Promise<T> {
  let scope = false as boolean;
  try {
    return await call(async () => {
      const r = await request();
      const refusal = r.error as { error?: { code?: unknown } } | undefined;
      scope = r.response.status === 403 && refusal?.error?.code === 'scope_denied';
      return r;
    });
  } catch (e) {
    throw scope ? new ApiError('scopeDenied', 'data scope denied') : e;
  }
}

/** A 304 answers `prior` itself. */
export function listEvents(
  client: Client<paths>,
  q: AlertEventQuery,
  prior?: AlertEventPage,
  signal?: AbortSignal,
): Promise<AlertEventPage> {
  const { state, severity, rule, labels, ...rest } = q;
  const etag = prior?.etag ?? null;
  return ask<AlertEventPage>(async () => {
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
    return tagged(r, prior);
  });
}

/** An answer with its ETag; a 304 is `prior` itself. */
function tagged<T extends object>(
  r: { data?: T; error?: unknown; response: Response },
  prior: (T & { readonly etag: string | null }) | undefined,
) {
  const { response } = r;
  if (response.status === 304 && prior !== undefined) {
    return { data: prior, response: new Response(null) };
  }
  return r.data === undefined
    ? { error: r.error, response }
    : { data: { ...r.data, etag: response.headers.get('ETag') }, response };
}

const EVENT = '/api/dash/v1/alerting/events/{rule}/{instance}/{at}';

export function getEvent(
  client: Client<paths>,
  ref: AlertEventRef,
  prior?: AlertEventDetail,
  signal?: AbortSignal,
): Promise<AlertEventDetail> {
  const etag = prior?.etag ?? null;
  return ask<AlertEventDetail>(async () =>
    tagged(
      await client.GET(EVENT, {
        params: {
          path: { ...ref },
          ...(etag === null ? {} : { header: { 'If-None-Match': etag } }),
        },
        ...sig(signal),
      }),
      prior,
    ),
  );
}

export async function eventMessages(
  client: Client<paths>,
  { rule: uid, instance, at }: AlertEventRef,
  page: { readonly limit: number; readonly cursor?: string },
  signal?: AbortSignal,
): Promise<AlertEventMessages> {
  const { event, items, nextCursor, toldBefore } = await ask(() =>
    client.GET('/api/dash/v1/alerting/rules/{uid}/notifications', {
      params: { path: { uid }, query: { instance, event: at, ...page } },
      ...sig(signal),
    }),
  );
  // A replica of an older release doesn't know `event`, and answers for the instance's last day.
  if (event !== at) throw new ApiError('unavailable', 'the answer is not for this event');
  return {
    items,
    ...(nextCursor === undefined ? {} : { nextCursor }),
    ...(toldBefore === undefined ? {} : { toldBefore }),
  };
}

export function eventSeries(
  client: Client<paths>,
  ref: AlertEventRef,
  query: { readonly from: number; readonly to: number },
  signal?: AbortSignal,
): Promise<unknown> {
  return ask(() =>
    client.GET(`${EVENT}/series`, { params: { path: { ...ref }, query }, ...sig(signal) }),
  );
}

export async function setAck(
  client: Client<paths>,
  { rule: uid, instance }: Pick<AlertEventRef, 'rule' | 'instance'>,
  since: number,
  acked: boolean,
): Promise<void> {
  const o = { params: { path: { uid, instance }, query: { since } } };
  const ack = '/api/dash/v1/alerting/rules/{uid}/instances/{instance}/ack';
  const unack = '/api/dash/v1/alerting/rules/{uid}/instances/{instance}/unack';
  await call(() => (acked ? client.POST(ack, o) : client.POST(unack, o)));
}
