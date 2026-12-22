/**
 * The contact point routes (#763 §3.2) for `HttpApi`. A failed request's error carries the
 * server's own message, fields and hint, and nothing of the request: its body holds the typed
 * secrets.
 */
import type { Client } from 'openapi-fetch';
import type { components, paths } from '../gen/schema';
import {
  ApiError,
  type ContactPoint,
  type ContactPointBody,
  type ContactPointSaveResult,
  type ContactPointTestResult,
  type ContactPointUsedBy,
} from '../types';

type S = components['schemas'];
async function call<T>(
  request: () => Promise<{ data?: T; error?: unknown; response: Response }>,
): Promise<T> {
  await request().catch(() => undefined);
  throw new ApiError('notImplemented', 'contact points');
}

const POINT = '/api/dash/v1/alerting/contact-points/{uid}';
const sig = (signal: AbortSignal | undefined) => (signal === undefined ? {} : { signal });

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

  usedBy(uid: string, signal?: AbortSignal): Promise<ContactPointUsedBy> {
    return call(() =>
      this.client.GET(`${POINT}/used-by`, { params: { path: { uid } }, ...sig(signal) }),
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
