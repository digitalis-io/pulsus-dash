// unit:log-fields-page: the requests and answers of the field routes (T07-033).
import createClient from 'openapi-fetch';
import { describe, expect, it } from 'vitest';
import type { paths } from '../gen/schema';
import { HttpApi } from '../HttpApi';
import { ApiError } from '../types';

const SAMPLE = { lines: 100, total: 5000, exact: false, reads: 4, missed: 0, partial: 0 };
const STATUS = {
  name: 'status',
  source: 'line',
  parsers: ['json'],
  type: 'int',
  lines: 90,
  distinct: 2,
  min: 200,
  max: 502,
  values: [{ value: '200', lines: 80 }],
};
const REQ = { query: '{app="x"}', fromMs: 1, toMs: 2, filters: [{ key: 'env', value: 'prod' }] };

function api(status: number, body: unknown) {
  const requests: Request[] = [];
  const client = createClient<paths>({
    baseUrl: 'http://localhost',
    fetch: (req: Request) => {
      requests.push(req);
      return Promise.resolve(
        new Response(JSON.stringify(body), {
          status,
          headers: { 'Content-Type': 'application/json' },
        }),
      );
    },
  });
  return { requests, fields: new HttpApi(client).logFields() };
}

describe('unit:log-fields-page requests', () => {
  it('asks for the fields and reads the answer', async () => {
    const level = { field: 'detected_level', source: 'metadata', parsers: [], lines: 90 };
    const a = api(200, { sample: SAMPLE, level, fields: [STATUS], more_fields: true });
    const r = await (await a.fields).fields('demo', REQ);
    expect(r).toEqual({ sample: SAMPLE, level, fields: [STATUS], moreFields: true });
    const url = new URL(a.requests[0]?.url ?? '');
    expect(url.pathname + url.search).toBe('/api/dash/v1/query/logql/fields?tenant=demo');
    expect(await a.requests[0]?.json()).toEqual({
      query: '{app="x"}',
      from: 1,
      to: 2,
      values: 5,
      filters: [{ name: 'env', value: 'prod' }],
    });
  });

  it('doesn’t take the size of the sample for the number of all lines', async () => {
    const asked = { ...REQ, field: 'status', source: 'line', limit: 50 } as const;
    const read = async (o: object) =>
      (
        await (
          await api(200, { sample: SAMPLE, values: [], more: false, ...o }).fields
        ).values('demo', asked)
      ).lines;
    expect(await read({ exact: true })).toBeNull();
    expect(await read({ exact: false })).toBe(SAMPLE.lines);
  });

  it('asks for the values of one field', async () => {
    const values = [{ value: '200', lines: 4000 }];
    const a = api(200, { sample: SAMPLE, exact: true, lines: 4500, values, more: false });
    const asked = { ...REQ, filters: [], field: 'status', source: 'line', limit: 50 } as const;
    const r = await (await a.fields).values('demo', asked);
    expect(r).toEqual({
      values,
      sample: SAMPLE,
      exact: true,
      reason: null,
      lines: 4500,
      more: false,
    });
    expect(await a.requests[0]?.json()).toEqual({
      query: '{app="x"}',
      from: 1,
      to: 2,
      field: 'status',
      source: 'line',
      limit: 50,
    });
  });

  it('counts of a sample are about its lines', async () => {
    const a = api(200, {
      sample: SAMPLE,
      exact: false,
      reason: 'too_slow',
      values: [],
      more: true,
    });
    const asked = { ...REQ, field: 'status', source: 'line', limit: 50 } as const;
    expect(await (await a.fields).values('demo', asked)).toMatchObject({
      exact: false,
      reason: 'too_slow',
      lines: 100,
    });
  });

  it('asks for the lines and errors of places', async () => {
    const places = [
      { name: 'a', state: 'counted', lines: 10, errors: 3 },
      { name: 'b', state: 'too_big' },
      { name: 'c', state: 'not_counted' },
    ];
    const a = api(200, { from: 1, to: 2, as_of: 3, places, complete: false, more: true });
    const { label, ...req } = { ...REQ, label: 'app' };
    const r = await (
      await a.fields
    ).places('demo', { label, fromMs: req.fromMs, toMs: req.toMs, filters: req.filters });
    expect(r).toEqual({
      places: new Map(places.map((p) => [p.name, p])),
      complete: false,
      asOf: 3,
    });
    const url = new URL(a.requests[0]?.url ?? '');
    expect(url.pathname + url.search).toBe('/api/dash/v1/query/logql/places?tenant=demo');
    expect(await a.requests[0]?.json()).toEqual({
      label: 'app',
      from: 1,
      to: 2,
      filters: [{ name: 'env', value: 'prod' }],
    });
    for (const p of [{ name: 'a' }, { name: 'a', state: 'counted' }, { state: 'too_big' }, 5]) {
      const bad = api(200, { places: [p], as_of: 3, complete: true });
      await expect(
        (await bad.fields).places('demo', { label: 'app', fromMs: 1, toMs: 2 }),
      ).rejects.toMatchObject({ kind: 'badResponse' });
    }
  });

  it('asks for the query for everything, and says why there is none', async () => {
    const without = [{ value: 'edge', share: 0.4 }, { value: 'big' }];
    const body = {
      text: '{app=~".+"}',
      label: 'app',
      without,
      covers: 'some',
      measured: { from: 1, to: 2 },
      pending: true,
      as_of: 3,
    };
    const a = api(200, body);
    const req = { fromMs: 1, toMs: 2, filters: REQ.filters };
    expect(await (await a.fields).begin('demo', { ...req, retry: true })).toEqual({
      text: '{app=~".+"}',
      label: 'app',
      without,
      covers: 'some',
      pending: true,
      reason: null,
    });
    const url = new URL(a.requests[0]?.url ?? '');
    expect(url.pathname + url.search).toBe('/api/dash/v1/query/logql/begin?tenant=demo');
    expect(await a.requests[0]?.json()).toEqual({
      from: 1,
      to: 2,
      filters: [{ name: 'env', value: 'prod' }],
      retry: true,
    });
    const none = { ...body, text: null, label: null, without: [], pending: false };
    const b = api(200, { ...none, reason: 'refused' });
    expect(await (await b.fields).begin('demo', req)).toMatchObject({
      text: null,
      reason: 'refused',
    });
    for (const bad of [5, {}, { ...body, text: 1 }, { ...body, without: [{}] }]) {
      await expect((await api(200, bad).fields).begin('demo', req)).rejects.toMatchObject({
        kind: 'badResponse',
      });
    }
  });

  it('refuses an answer that is none, and passes on what the server says', async () => {
    for (const body of [{}, { sample: SAMPLE, fields: [{ ...STATUS, lines: 'x' }] }, [], 5]) {
      const a = api(200, body);
      await expect((await a.fields).fields('demo', REQ)).rejects.toMatchObject({
        kind: 'badResponse',
      });
    }
    const a = api(422, {
      error: { code: 'too_broad', message: 'broad', hint: { reason: 'too_many_streams' } },
    });
    const e: unknown = await (await a.fields).fields('demo', REQ).catch((x: unknown) => x);
    expect(e).toBeInstanceOf(ApiError);
    expect(e).toMatchObject({ kind: 'tooBroad', detail: { hint: { reason: 'too_many_streams' } } });
  });
});
