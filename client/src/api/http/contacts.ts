/**
 * The contact point routes (#763 §3.2) for `HttpApi`. A failed request's error carries the
 * server's own message, fields and hint, and nothing of the request: its body holds the typed
 * secrets.
 */
import type { Client } from 'openapi-fetch';
import type { components, paths } from '../gen/schema';
import { messageOf } from '../queryError';
import {
  ApiError,
  ContactConflictError,
  ContactUsedByError,
  type ApiErrorKind,
  type ContactPoint,
  type ContactPointBody,
  type ContactPointRole,
  type ContactPointSaveResult,
  type ContactPointTestResult,
  type ContactPointUsedBy,
  type ContactUsedByReason,
} from '../types';

type S = components['schemas'];
type Refusal = Partial<S['ErrorEnvelope'] & S['ContactPointConflict']> &
  Partial<Pick<S['ContactPointUsedByRefusal'], 'usedBy'>>;

const KIND: Readonly<Record<number, ApiErrorKind>> = {
  400: 'invalid',
  403: 'forbidden',
  404: 'notFound',
  409: 'conflict',
  413: 'invalid',
  422: 'invalid',
  500: 'internal',
  503: 'unavailable',
};

/** The error of a refused save whose answer holds what is stored now; `reason` is its `hint.reason`. */
type ConflictOf = (current: never, reason?: string) => ApiError;

function contactError(status: number, body: unknown, conflict: ConflictOf): ApiError {
  const b = (body ?? {}) as Refusal;
  const message = messageOf(body, status);
  if (b.usedBy !== undefined) {
    return new ContactUsedByError(b.error?.code as unknown as ContactUsedByReason, b.usedBy);
  }
  const hint = b.error?.hint;
  if (status === 409 && b.current !== undefined) {
    return conflict(b.current as never, hint?.['reason'] as string | undefined);
  }
  return new ApiError(KIND[status] ?? 'unknown', message, {
    fields: (b.error?.fields ?? []).map((f) => ({
      pointer: f.pointer,
      messageKey: f.message_key,
      ...('line' in f ? { line: f.line as number } : {}),
    })),
    ...(hint === undefined ? {} : { detail: { hint } }),
  });
}

/** One request of the contact point and routing pages; `conflict` makes a stale save's error. */
export async function call<T>(
  request: () => Promise<{ data?: T; error?: unknown; response: Response }>,
  conflict: ConflictOf = (current: ContactPoint) => new ContactConflictError(current),
): Promise<T> {
  let r;
  try {
    r = await request();
  } catch (e) {
    if (typeof e === 'object' && e !== null && 'name' in e && e.name === 'AbortError') throw e;
    throw new ApiError('network', 'the BFF could not be reached');
  }
  if (r.response.ok && (r.data !== undefined || r.response.status === 204)) return r.data as T;
  const e = contactError(r.response.status, r.error, conflict);
  const after = r.response.status === 429 ? r.response.headers.get('Retry-After') : null;
  if (after !== null) e.detail.hint = { ...e.detail.hint, retryAfter: after };
  throw e;
}

const POINT = '/api/dash/v1/alerting/contact-points/{uid}';
export const sig = (signal: AbortSignal | undefined) => (signal === undefined ? {} : { signal });

export class HttpContacts {
  constructor(private readonly client: Client<paths>) {}

  get(uid: string, signal?: AbortSignal): Promise<ContactPoint> {
    return call(() => this.client.GET(POINT, { params: { path: { uid } }, ...sig(signal) }));
  }

  create(body: ContactPointBody): Promise<ContactPoint> {
    return call(() =>
      this.client.POST('/api/dash/v1/alerting/contact-points', {
        body: body as S['ContactPointCreate'],
      }),
    );
  }

  save(uid: string, etag: string, body: ContactPointBody): Promise<ContactPointSaveResult> {
    return call(() =>
      this.client.PUT(POINT, {
        params: { path: { uid }, header: { 'If-Match': `"${etag}"` } },
        body,
      }),
    );
  }

  async remove(uid: string, etag: string, confirm?: string): Promise<void> {
    await call(() =>
      this.client.DELETE(POINT, {
        params: {
          path: { uid },
          header: { 'If-Match': `"${etag}"` },
          ...(confirm === undefined ? {} : { query: { confirm } }),
        },
      }),
    );
  }

  moveRole(uid: string, role: ContactPointRole, from: string): Promise<ContactPointSaveResult> {
    return call(() =>
      this.client.POST(`${POINT}/roles/{role}`, {
        params: { path: { uid, role } },
        body: { from },
      }),
    );
  }

  usedBy(uid: string, signal?: AbortSignal, purpose?: 'delete'): Promise<ContactPointUsedBy> {
    return call(() =>
      this.client.GET(`${POINT}/used-by`, {
        params: { path: { uid }, ...(purpose === undefined ? {} : { query: { for: purpose } }) },
        ...sig(signal),
      }),
    );
  }

  test(uid: string, integration: string, signal?: AbortSignal): Promise<ContactPointTestResult> {
    return call(() =>
      this.client.POST(`${POINT}/integrations/{integration}/test`, {
        params: { path: { uid, integration } },
        ...sig(signal),
      }),
    );
  }

  status(signal?: AbortSignal): Promise<S['AlertingStatus']> {
    return call(() => this.client.GET('/api/dash/v1/alerting/status', sig(signal)));
  }
}
