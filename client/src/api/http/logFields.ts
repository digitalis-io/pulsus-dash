/** The field routes of log lines (T07-033) for `HttpApi`, loaded with the log page. */
import type { Client } from 'openapi-fetch';
import { decodeLogqlPlanned } from '../../data/decode';
import type { components, paths } from '../gen/schema';
import type {
  LogBegin,
  LogBeginRequest,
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
import { answer, answered, bad, isCount, isObj, type Obj } from './answer';

type S = components['schemas'];

/** Values listed of each field. */
const VALUES = 5;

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

function beginOf(b: unknown): LogBegin {
  if (!isObj(b)) throw bad('');
  const { text, label, without } = b;
  if (text !== null && typeof text !== 'string') throw bad('/text');
  if (label !== null && typeof label !== 'string') throw bad('/label');
  const good = (x: unknown) => isObj(x) && typeof x['value'] === 'string';
  if (!Array.isArray(without) || !without.every(good)) throw bad('/without');
  return {
    text,
    label,
    without: without as LogBegin['without'],
    covers: b['covers'] === 'some' ? 'some' : 'unknown',
    pending: b['pending'] === true,
    reason: (b['reason'] ?? null) as LogBegin['reason'],
  };
}

export class HttpLogFields implements LogFieldsApi {
  constructor(private readonly client: Client<paths>) {}

  async begin(tenant: string, req: LogBeginRequest, signal?: AbortSignal): Promise<LogBegin> {
    const b = await answered(() =>
      this.client.POST('/api/dash/v1/query/logql/begin', {
        params: { query: { tenant } },
        body: { ...whenOf(req), ...(req.retry === true ? { retry: true } : {}) },
        ...(signal === undefined ? {} : { signal }),
      }),
    );
    return beginOf(b);
  }

  async fields(tenant: string, req: LogFieldsRequest, signal?: AbortSignal) {
    const b = await answer(
      () =>
        this.client.POST('/api/dash/v1/query/logql/fields', {
          params: { query: { tenant } },
          body: { ...bodyOf(req), values: VALUES },
          ...(signal === undefined ? {} : { signal }),
        }),
      decodeLogqlPlanned,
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
    const b = await answer(
      () =>
        this.client.POST('/api/dash/v1/query/logql/field-values', {
          params: { query: { tenant } },
          body: { ...bodyOf(req), field, source, limit },
          ...(signal === undefined ? {} : { signal }),
        }),
      decodeLogqlPlanned,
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
    const b = await answer(
      () =>
        this.client.POST('/api/dash/v1/query/logql/places', {
          params: { query: { tenant } },
          body: { label: req.label, ...whenOf(req) },
          ...(signal === undefined ? {} : { signal }),
        }),
      decodeLogqlPlanned,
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
