/** The routes of traces (T06-031) for `HttpApi`, loaded with their pages. */
import type { Client } from 'openapi-fetch';
import type { paths } from '../gen/schema';
import {
  attributeText,
  type Calls,
  type CallsRequest,
  type Compared,
  type CompareRequest,
  type Groups,
  type GroupsRequest,
  type Held,
  type HeldRange,
  type HeldRangeRequest,
  type HeldRequest,
  type Splits,
  type SplitsRequest,
  type TagValuesAsk,
  type TraceAttribute,
  type TracesAnswer,
  type TracesApi,
  type TraceScope,
  type TracesRequest,
  type TraceTags,
  type TraceTagValues,
} from '../traces';
import { ApiError } from '../types';
import { answer, answered, bad, isObj, type Obj } from './answer';

const V1 = '/api/dash/v1';

/** What this module needs of the client for paths that the API doesn't list yet; each goes when its route is there. */
interface AnyPath {
  request(
    method: 'get' | 'post',
    path: string,
    init: object,
  ): Promise<{ data?: unknown; error?: unknown; response: Response }>;
}

const withSignal = (signal: AbortSignal | undefined) => (signal === undefined ? {} : { signal });

/** `o` without what is undefined. */
const given = (o: Obj): Obj =>
  Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined));

/** A list route's body, with the arrays it must have. */
// eslint-disable-next-line @typescript-eslint/no-unnecessary-type-parameters -- the caller's return type says which body it is
function shaped<T>(b: Obj, ...lists: readonly string[]): T {
  for (const k of lists) if (!Array.isArray(b[k])) throw bad(`/${k}`);
  const c = b['completeness'];
  if (!isObj(c) || typeof c['truncated'] !== 'boolean') throw bad('/completeness');
  return b as T;
}

export class HttpTraces implements TracesApi {
  private readonly client: AnyPath;

  constructor(client: Client<paths>) {
    this.client = client as unknown as AnyPath;
  }

  private post(tenant: string, route: string, body: object, signal?: AbortSignal): Promise<Obj> {
    return answer(() =>
      this.client.request('post', `${V1}/${route}`, {
        params: { query: { tenant } },
        body,
        ...withSignal(signal),
      }),
    );
  }

  private get(route: string, query: Obj, signal?: AbortSignal): Promise<Obj> {
    return answer(() =>
      this.client.request('get', `${V1}/${route}`, {
        params: { query: given(query) },
        ...withSignal(signal),
      }),
    );
  }

  async range(tenant: string, req: TracesRequest, signal?: AbortSignal): Promise<TracesAnswer> {
    const b = await this.post(tenant, 'query/traceql/range', req, signal);
    if (b['kind'] === 'traces') return shaped(b, 'traces');
    if (b['kind'] === 'series') return shaped(b, 'frames');
    throw bad('/kind');
  }

  async trace(
    tenant: string,
    id: string,
    at: number | null,
    on: (bytes: ArrayBuffer) => void,
    signal?: AbortSignal,
  ): Promise<void> {
    const body = await answered(() =>
      this.client.request('get', `${V1}/traces/trace/${encodeURIComponent(id)}`, {
        params: { query: given({ tenant, at: at ?? undefined }) },
        parseAs: 'stream',
        ...withSignal(signal),
      }),
    );
    if (!(body instanceof ReadableStream)) throw bad('the answer');
    const reader = (body as ReadableStream<Uint8Array>).getReader();
    const next = () =>
      reader.read().catch((e: unknown) => {
        throw signal?.aborted === true ? e : new ApiError('network', 'the trace broke off');
      });
    try {
      for (;;) {
        const { done, value } = await next();
        if (done) return;
        // A chunk of its own, so that it can be handed to a worker. What `on` throws is the caller's.
        on(value.slice().buffer);
      }
    } finally {
      reader.cancel().catch(() => undefined);
    }
  }

  async tags(tenant: string, scope?: TraceScope, signal?: AbortSignal): Promise<TraceTags> {
    return shaped(await this.get('traces/tags', { tenant, scope }, signal), 'tags');
  }

  async values(
    tenant: string,
    of: TraceAttribute,
    ask: TagValuesAsk,
    signal?: AbortSignal,
  ): Promise<TraceTagValues> {
    const tag = encodeURIComponent(attributeText(of));
    return shaped(await this.get(`traces/tag/${tag}/values`, { tenant, ...ask }, signal), 'values');
  }

  async splits(tenant: string, req: SplitsRequest, signal?: AbortSignal): Promise<Splits> {
    return shaped(await this.post(tenant, 'traces/splits', req, signal), 'items');
  }

  async groups(tenant: string, req: GroupsRequest, signal?: AbortSignal): Promise<Groups> {
    return shaped(await this.post(tenant, 'traces/groups', req, signal), 'rows');
  }

  async compare(tenant: string, req: CompareRequest, signal?: AbortSignal): Promise<Compared> {
    const b = await this.post(tenant, 'traces/compare', req, signal);
    if (!isObj(b['sample'])) throw bad('/sample');
    return shaped(b, 'rows');
  }

  async held(tenant: string, req: HeldRequest, signal?: AbortSignal): Promise<Held> {
    return shaped(await this.post(tenant, 'traces/held', req, signal), 'traces');
  }

  async heldRange(tenant: string, req: HeldRangeRequest, signal?: AbortSignal): Promise<HeldRange> {
    return shaped(await this.post(tenant, 'traces/held/range', req, signal), 'slices');
  }

  async calls(tenant: string, req: CallsRequest, signal?: AbortSignal): Promise<Calls> {
    return shaped(await this.post(tenant, 'traces/calls', req, signal), 'nodes', 'calls');
  }
}
