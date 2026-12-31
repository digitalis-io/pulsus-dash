/** unit:traces-api: what the routes of traces are asked and answer (T06-031), and the stub beside them. */
import createClient from 'openapi-fetch';
import { describe, expect, it } from 'vitest';
import typical from '../../../../wire/fixtures/trace-lines/typical.ndjson?raw';
import type { paths } from '../gen/schema';
import { HttpApi } from '../HttpApi';
import { stubTraces } from '../stub/traces';
import { attributeText, type TraceLine, type TracesApi } from '../traces';
import { isApiError } from '../types';

const WHOLE = { truncated: false, warnings: [], infos: [] };
const ASK = { query: '{ }', from: 1, to: 2 };
const SPLIT = { scope: 'resource', key: 'hall' } as const;

/** The routes over a server that answers `respond`; `sent` is what the first request was. */
async function over(respond: (r: Request) => Response | Promise<Response>) {
  const requests: Request[] = [];
  const client = createClient<paths>({
    baseUrl: 'http://localhost',
    fetch: (r: Request) => {
      requests.push(r);
      return Promise.resolve(respond(r));
    },
  });
  const sent = async (): Promise<string> => {
    const r = requests[0];
    if (r === undefined) return 'nothing';
    const url = new URL(r.url);
    const body = r.method === 'POST' ? ` ${await r.clone().text()}` : '';
    return `${r.method} ${url.pathname.replace('/api/dash/v1/', '')}${url.search}${body}`;
  };
  return { traces: await new HttpApi(client).traces(), sent };
}

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json', 'Retry-After': '4' },
  });

const why = (p: Promise<unknown>): Promise<unknown> =>
  p.then(
    () => null,
    (e: unknown) => e,
  );

/** A trace's bytes, joined. */
async function read(t: TracesApi, id: string, signal?: AbortSignal): Promise<string> {
  const chunks: ArrayBuffer[] = [];
  await t.trace('demo', id, null, (b) => chunks.push(b), signal);
  return new Blob(chunks).text();
}

const linesOf = (text: string) =>
  text
    .trim()
    .split('\n')
    .map((l) => JSON.parse(l) as TraceLine);

describe('unit:traces-api', () => {
  it.each<[string, string, object, (t: TracesApi) => Promise<unknown>]>([
    [
      'range',
      'POST query/traceql/range?tenant=demo {"query":"{ }","from":1,"to":2,"width_px":3}',
      { kind: 'traces', traces: [] },
      (t) => t.range('demo', { ...ASK, width_px: 3 }),
    ],
    [
      'range over time',
      'POST query/traceql/range?tenant=demo {"query":"{ }","from":1,"to":2,"width_px":3}',
      { kind: 'series', frames: [] },
      (t) => t.range('demo', { ...ASK, width_px: 3 }),
    ],
    ['tags', 'GET traces/tags?tenant=demo&scope=span', { tags: [] }, (t) => t.tags('demo', 'span')],
    ['all tags', 'GET traces/tags?tenant=demo', { tags: [] }, (t) => t.tags('demo')],
    [
      'values',
      'GET traces/tag/span.%22a%20b%2Fc%22/values?tenant=demo&from=1&to=2',
      { values: [] },
      (t) => t.values('demo', { scope: 'span', key: 'a b/c' }, { from: 1, to: 2 }),
    ],
    [
      'splits',
      'POST traces/splits?tenant=demo {"query":"{ }","from":1,"to":2}',
      { items: [], traces: 0 },
      (t) => t.splits('demo', ASK),
    ],
    [
      'groups',
      'POST traces/groups?tenant=demo {"query":"{ }","from":1,"to":2,"by":[{"intrinsic":"name"}]}',
      { rows: [] },
      (t) => t.groups('demo', { ...ASK, by: [{ intrinsic: 'name' }] }),
    ],
    [
      'compare',
      'POST traces/compare?tenant=demo {"query":"{ }","from":1,"to":2,"selection":{"from":1,"to":2,"min_ns":3,"max_ns":4},"of":"requests"}',
      { rows: [], sample: {} },
      (t) =>
        t.compare('demo', {
          ...ASK,
          selection: { from: 1, to: 2, min_ns: 3, max_ns: 4 },
          of: 'requests',
        }),
    ],
    [
      'held',
      'POST traces/held?tenant=demo {"trace_ids":["a"],"from":1,"to":2,"split":{"scope":"resource","key":"hall"}}',
      { traces: [] },
      (t) => t.held('demo', { trace_ids: ['a'], from: 1, to: 2, split: SPLIT }),
    ],
    [
      'held over time',
      'POST traces/held/range?tenant=demo {"query":"{ }","from":1,"to":2,"split":{"scope":"resource","key":"hall"},"slices":4}',
      { slices: [] },
      (t) => t.heldRange('demo', { ...ASK, split: SPLIT, slices: 4 }),
    ],
    [
      'calls',
      'POST traces/calls?tenant=demo {"query":"{ }","from":1,"to":2,"split":{"scope":"resource","key":"hall"},"traces":9}',
      { nodes: [], calls: [], traces: 0 },
      (t) => t.calls('demo', { ...ASK, split: SPLIT, traces: 9 }),
    ],
  ])('%s: the request, the answer, and what is not one', async (_, request, body, ask) => {
    const good = await over(() => json({ ...body, completeness: WHOLE }));
    expect(await ask(good.traces)).toEqual({ ...body, completeness: WHOLE });
    expect(await good.sent()).toBe(request);
    for (const bad of [{ completeness: WHOLE }, body, []]) {
      const o = await over(() => json(bad));
      expect(isApiError(await why(ask(o.traces)), 'badResponse'), JSON.stringify(bad)).toBe(true);
    }
    const busy = await over(() => json({ error: { code: 'budget_exhausted', message: 'm' } }, 429));
    const e = await why(ask(busy.traces));
    expect(isApiError(e, 'busy') && e.detail.hint).toEqual({ retryAfter: '4' });
  });

  it('hands a trace on as it comes, in chunks that can be given away', async () => {
    const bytes = new TextEncoder().encode(typical);
    let more!: () => void;
    const rest = new Promise<void>((r) => {
      more = r;
    });
    const { traces, sent } = await over(
      () =>
        new Response(
          new ReadableStream({
            async start(c) {
              c.enqueue(bytes.slice(0, 1000));
              await rest;
              c.enqueue(bytes.slice(1000));
              c.close();
            },
          }),
        ),
    );
    const chunks: ArrayBuffer[] = [];
    let first!: () => void;
    const came = new Promise<void>((r) => {
      first = r;
    });
    const done = traces.trace('demo', 'ab', 7, (b) => {
      chunks.push(b);
      first();
    });
    await came;
    expect(chunks.map((c) => c.byteLength)).toEqual([1000]);
    more();
    await done;
    expect(await new Blob(chunks).text()).toBe(typical);
    expect(await sent()).toBe('GET traces/trace/ab?tenant=demo&at=7');
  });

  it('a trace that is not there, breaks off or is given up', async () => {
    const none = await over(() => json({ error: { code: 'not_found', message: 'm' } }, 404));
    expect(isApiError(await why(read(none.traces, 'ab')), 'notFound')).toBe(true);
    const broken = await over(
      () =>
        new Response(
          new ReadableStream({
            pull(c) {
              c.error(new TypeError('reset'));
            },
          }),
        ),
    );
    expect(isApiError(await why(read(broken.traces, 'ab')), 'network')).toBe(true);
    const ctrl = new AbortController();
    const hangs = await over((r) => {
      const body = new ReadableStream({
        start(c) {
          r.signal.addEventListener('abort', () => {
            c.error(r.signal.reason);
          });
        },
      });
      return new Response(body);
    });
    const reading = why(read(hangs.traces, 'ab', ctrl.signal));
    setTimeout(() => {
      ctrl.abort();
    });
    expect(await reading).toMatchObject({ name: 'AbortError' });
  });

  it('writes an attribute as TraceQL does', () => {
    expect(attributeText({ intrinsic: 'kind' })).toBe('kind');
    expect(attributeText({ scope: 'resource', key: 'a.b-c' })).toBe('resource.a.b-c');
    expect(attributeText({ scope: 'span', key: 'a "b"' })).toBe('span."a \\"b\\""');
  });
});

describe('unit:traces-stub', () => {
  const HOUR = { query: '{ }', from: 1_800_000_000_000, to: 1_800_003_600_000 };

  it('finds requests and opens each of them', async () => {
    const found = await stubTraces.range('demo', { ...HOUR, width_px: 100, limit: 5 });
    if (found.kind !== 'traces') throw new Error('a search answered numbers');
    expect(found.traces).toHaveLength(5);
    for (const t of found.traces) {
      const lines = linesOf(await read(stubTraces, t.trace_id));
      expect(lines[0]).toMatchObject({ t: 'head', trace_id: t.trace_id, start_ns: t.start_ns });
      expect(lines.at(-1)).toMatchObject({ t: 'end' });
    }
    expect(isApiError(await why(read(stubTraces, 'ff')), 'notFound')).toBe(true);
    const time = await stubTraces.range('demo', {
      ...HOUR,
      query: '{ } | count_over_time()',
      width_px: 100,
    });
    expect(time.kind).toBe('series');
  });

  it('its numbers agree with each other, and the same time has the same', async () => {
    const by = [{ scope: 'resource', key: 'cloud.region' }] as const;
    const g = await stubTraces.groups('demo', { ...HOUR, by: [...by], usual: true, points: 4 });
    expect(g.rows.reduce((n, r) => n + r.count, 0)).toBe(361);
    expect(g.rows.every((r) => r.line?.length === 4 && r.usual !== undefined)).toBe(true);
    expect(
      await stubTraces.groups('demo', { ...HOUR, by: [...by], usual: true, points: 4 }),
    ).toEqual(g);
    const c = await stubTraces.compare('demo', {
      ...HOUR,
      selection: { from: HOUR.from, to: HOUR.to, min_ns: 2e9, max_ns: 3e9 },
      of: 'requests',
    });
    const { selected, others, at_ms } = c.sample;
    expect(at_ms).toHaveLength(selected + others);
    const top = c.rows[0];
    expect(top).toMatchObject({ value: 'features', selected: 1, others: 0 });
    // As many bits as there are requests with the value, all among the selected.
    const raw = atob(top?.has ?? '');
    const bits = Array.from(
      { length: raw.length * 8 },
      (_, i) => (raw.charCodeAt(i >> 3) >> (i & 7)) & 1,
    );
    expect(bits.slice(0, selected).every((b) => b === 1)).toBe(true);
    expect(bits.slice(selected).some((b) => b === 1)).toBe(false);
    const calls = await stubTraces.calls('demo', { ...HOUR, split: SPLIT, traces: 100 });
    const ids = new Set(calls.nodes.map((n) => n.id));
    expect(calls.calls.every((k) => ids.has(k.from) && ids.has(k.to))).toBe(true);
    const held = await stubTraces.heldRange('demo', { ...HOUR, split: SPLIT, slices: 12 });
    expect(held.slices).toHaveLength(12);
  });
});
