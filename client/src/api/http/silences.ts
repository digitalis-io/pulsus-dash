/** The silence routes for `HttpApi`, loaded with their pages. */
import type { Client } from 'openapi-fetch';
import type { paths } from '../gen/schema';
import {
  SilenceStaleError,
  type Silence,
  type SilenceChanged,
  type SilenceInput,
  type SilenceLabels,
  type SilencePage,
  type SilencePreview,
  type SilenceSaved,
  type SilencesApi,
  type SilenceState,
} from '../silences';
import { call, sig } from './contacts';

const SILENCES = '/api/dash/v1/alerting/silences';
const stale = (current: Silence): SilenceStaleError => new SilenceStaleError(current);

export class HttpSilences implements SilencesApi {
  constructor(private readonly client: Client<paths>) {}

  list(
    q: {
      readonly state?: readonly SilenceState[];
      readonly limit?: number;
      readonly cursor?: string;
    },
    signal?: AbortSignal,
  ): Promise<SilencePage> {
    const { state, ...rest } = q;
    const query = { ...rest, ...(state === undefined ? {} : { state: state.join(',') }) };
    return call(async () => {
      const r = await this.client.GET(SILENCES, { params: { query }, ...sig(signal) });
      const at = Date.parse(r.response.headers.get('Date') ?? '');
      return r.data === undefined || Number.isNaN(at) ? r : { ...r, data: { ...r.data, at } };
    });
  }

  get(uid: string, signal?: AbortSignal): Promise<Silence> {
    return call(() =>
      this.client.GET(`${SILENCES}/{uid}`, { params: { path: { uid } }, ...sig(signal) }),
    );
  }

  preview(body: SilenceInput, signal?: AbortSignal): Promise<SilencePreview> {
    return call(() => this.client.POST(`${SILENCES}/preview`, { body, ...sig(signal) }));
  }

  create(body: SilenceInput): Promise<SilenceSaved> {
    return call(() => this.client.POST(SILENCES, { body }));
  }

  update(uid: string, etag: string, body: SilenceInput): Promise<SilenceSaved> {
    return call(
      () =>
        this.client.PUT(`${SILENCES}/{uid}`, {
          params: { path: { uid }, header: { 'If-Match': `"${etag}"` } },
          body,
        }),
      stale,
    );
  }

  end(uid: string, which: 'window' | 'all'): Promise<SilenceChanged> {
    return call(() =>
      this.client.POST(`${SILENCES}/{uid}/end`, { params: { path: { uid } }, body: { which } }),
    );
  }

  extend(uid: string, etag: string, minutes: number): Promise<SilenceChanged> {
    return call(
      () =>
        this.client.POST(`${SILENCES}/{uid}/extend`, {
          params: { path: { uid }, header: { 'If-Match': `"${etag}"` } },
          body: { minutes },
        }),
      stale,
    );
  }

  labels(name?: string, signal?: AbortSignal, q?: string): Promise<SilenceLabels> {
    const query = {
      ...(name === undefined ? {} : { name }),
      ...(q === undefined ? {} : { q }),
    };
    return call(() => this.client.GET(`${SILENCES}/labels`, { params: { query }, ...sig(signal) }));
  }
}
