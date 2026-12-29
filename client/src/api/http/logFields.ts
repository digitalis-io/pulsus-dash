/** The field routes of log lines (T07-033) for `HttpApi`, loaded with the log page. */
import type { Client } from 'openapi-fetch';
import { decodeLogqlPlanned } from '../../data/decode';
import type { components, paths } from '../gen/schema';
import type {
  LogField,
  LogFieldsApi,
  LogFieldsRequest,
  LogFieldsResult,
  LogFieldValue,
  LogFieldValuesRequest,
  LogFieldValuesResult,
  LogPlace,
  LogPlacesRequest,
  LogPlacesResult,
  LogSample,
} from '../logFields';
import { queryError } from '../queryError';
import { ApiError } from '../types';

type S = components['schemas'];
type Obj = Readonly<Record<string, unknown>>;

/** Values listed of each field. */
const VALUES = 5;

const bad = (what: string): ApiError => new ApiError('badResponse', `${what} is not as expected`);
const isObj = (v: unknown): v is Obj => typeof v === 'object' && v !== null && !Array.isArray(v);
const isCount = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v) && v >= 0;

function sampleOf(v: unknown): LogSample {
  if (!isObj(v) || !isCount(v['lines']) || typeof v['exact'] !== 'boolean') throw bad('/sample');
  if (v['total'] !== undefined && !isCount(v['total'])) throw bad('/sample/total');
  return v as unknown as LogSample;
}

function valuesOf(v: unknown): readonly LogFieldValue[] {
  const good = (x: unknown) => isObj(x) && typeof x['value'] === 'string' && isCount(x['lines']);
  if (!Array.isArray(v) || !v.every(good)) throw bad('/values');
  return v as LogFieldValue[];
}

function isPlace(v: Obj): boolean {
  return typeof v['source'] === 'string' && Array.isArray(v['parsers']);
}

function fieldOf(v: unknown): LogField {
  if (!isObj(v) || typeof v['name'] !== 'string' || typeof v['type'] !== 'string' || !isPlace(v)) {
    throw bad('/fields');
  }
  if (!isCount(v['lines']) || !isCount(v['distinct'])) throw bad('/fields');
  valuesOf(v['values']);
  return v as unknown as LogField;
}

function levelOf(v: unknown): LogFieldsResult['level'] {
  if (v === undefined || v === null) return null;
  if (!isObj(v) || typeof v['field'] !== 'string' || !isPlace(v)) throw bad('/level');
  return v as unknown as S['LogLevelField'];
}

function placeOf(v: unknown): LogPlace {
  const good =
    isObj(v) &&
    typeof v['name'] === 'string' &&
    (v['state'] === 'counted'
      ? isCount(v['lines']) && isCount(v['errors'])
      : typeof v['state'] === 'string');
  if (!good) throw bad('/places');
  return v as unknown as LogPlace;
}

export class HttpLogFields implements LogFieldsApi {
  constructor(private readonly client: Client<paths>) {}

  async fields(tenant: string, req: LogFieldsRequest, signal?: AbortSignal) {
    const b = await answer(() =>
      this.client.POST('/api/dash/v1/query/logql/fields', {
        params: { query: { tenant } },
        body: { ...bodyOf(req), values: VALUES },
        ...(signal === undefined ? {} : { signal }),
      }),
    );
    if (!Array.isArray(b['fields'])) throw bad('/fields');
    return {
      sample: sampleOf(b['sample']),
      level: levelOf(b['level']),
      fields: b['fields'].map(fieldOf),
      moreFields: b['more_fields'] === true,
    };
  }

  async values(
    tenant: string,
    req: LogFieldValuesRequest,
    signal?: AbortSignal,
  ): Promise<LogFieldValuesResult> {
    const { field, source, limit } = req;
    const b = await answer(() =>
      this.client.POST('/api/dash/v1/query/logql/field-values', {
        params: { query: { tenant } },
        body: { ...bodyOf(req), field, source, limit },
        ...(signal === undefined ? {} : { signal }),
      }),
    );
    const sample = sampleOf(b['sample']);
    return {
      values: valuesOf(b['values']),
      sample,
      exact: b['exact'] === true,
      reason: (b['reason'] ?? null) as LogFieldValuesResult['reason'],
      lines: isCount(b['lines']) ? b['lines'] : b['exact'] === true ? null : sample.lines,
      more: b['more'] === true,
    };
  }

  async places(
    tenant: string,
    req: LogPlacesRequest,
    signal?: AbortSignal,
  ): Promise<LogPlacesResult> {
    const b = await answer(() =>
      this.client.POST('/api/dash/v1/query/logql/places', {
        params: { query: { tenant } },
        body: { label: req.label, ...whenOf(req) },
        ...(signal === undefined ? {} : { signal }),
      }),
    );
    if (!Array.isArray(b['places'])) throw bad('/places');
    if (!isCount(b['as_of'])) throw bad('/as_of');
    return {
      places: new Map(b['places'].map(placeOf).map((p) => [p.name, p])),
      complete: b['complete'] === true,
      asOf: b['as_of'],
    };
  }
}

const whenOf = (req: Omit<LogFieldsRequest, 'query'>) => ({
  from: req.fromMs,
  to: req.toMs,
  ...(req.filters === undefined || req.filters.length === 0
    ? {}
    : { filters: req.filters.map(({ key, value }) => ({ name: key, value })) }),
});

const bodyOf = (req: LogFieldsRequest) => ({ query: req.query, ...whenOf(req) });

/** The body of a 200; an abort as it is, any other failure an `ApiError`. */
async function answer(
  request: () => Promise<{ data?: unknown; error?: unknown; response: Response }>,
): Promise<Obj> {
  let r: Awaited<ReturnType<typeof request>>;
  try {
    r = await request();
  } catch (e) {
    if (e instanceof DOMException && e.name === 'AbortError') throw e;
    throw new ApiError('network', 'the BFF could not be reached');
  }
  if (r.data === undefined) {
    const e = queryError(r.response.status, r.error, decodeLogqlPlanned);
    const after = r.response.status === 429 ? r.response.headers.get('Retry-After') : null;
    if (after !== null) e.detail.hint = { ...e.detail.hint, retryAfter: after };
    throw e;
  }
  if (!isObj(r.data)) throw bad('the answer');
  return r.data;
}
