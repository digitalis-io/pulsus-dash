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

  it('an error of the one that takes the chunks stays that error', async () => {
    const { traces } = await over(() => new Response(typical));
    const gone = new DOMException('the worker takes no more', 'DataCloneError');
    const e = await why(
      traces.trace('demo', 'ab', null, () => {
        throw gone;
      }),
    );
    expect(e).toBe(gone);
  });

  it('writes an attribute as TraceQL does', () => {
    expect(attributeText({ intrinsic: 'kind' })).toBe('kind');
    expect(attributeText({ scope: 'resource', key: 'a.b_c' })).toBe('resource.a.b_c');
    expect(attributeText({ scope: 'resource', key: 'a.b-c' })).toBe('resource."a.b-c"');
    // The source has another name for this scope, and the server puts variables into quotes, too.
    expect(attributeText({ scope: 'scope', key: 'a' })).toBe('instrumentation.a');
    expect(attributeText({ scope: 'span', key: '$a' })).toBe('span."\\x24a"');
    expect(attributeText({ scope: 'span', key: 'a "b"' })).toBe('span."a \\"b\\""');
  });
});

describe('unit:traces-stub', () => {
  const HOUR = { query: '{ nestedSetParent < 0 }', from: 1_800_000_000_000, to: 1_800_003_600_000 };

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
      query: '{ nestedSetParent < 0 } | count_over_time()',
      width_px: 100,
    });
    expect(time.kind).toBe('series');
  });

  it('its numbers agree with each other, and the same time has the same', async () => {
    const by = [{ scope: 'resource', key: 'cloud.region' }] as const;
    const g = await stubTraces.groups('demo', { ...HOUR, by: [...by], usual: true, points: 4 });
    expect(g.rows.reduce((n, r) => n + r.count, 0)).toBe(900);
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
    // A number, and what is always there together with it.
    expect(top).toMatchObject({
      attribute: { scope: 'span', key: 'attempt' },
      value: { type: 'int', value: '3' },
      selected: 1,
      others: 0,
      with: [1],
    });
    expect(c.rows[1]?.has).toBe(top?.has);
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

  it('a request opens as it is listed: its time, its failures, its region and who held it', async () => {
    const found = await stubTraces.range('demo', { ...HOUR, width_px: 100, limit: 1000 });
    if (found.kind !== 'traces') throw new Error('a search answered numbers');
    const ids = found.traces.map((t) => t.trace_id);
    const slowOnes = found.traces.filter((t) => t.duration_ns > 2e9).map((t) => t.trace_id);
    const { traces } = await stubTraces.held('demo', {
      // The most recent, and some of those that are slow.
      trace_ids: [...ids.slice(0, 25), ...slowOnes.slice(0, 25)],
      from: HOUR.from,
      to: HOUR.to,
      split: SPLIT,
    });
    expect(traces).toHaveLength(50);
    const [slow, fast] = [2e9, 0].map((ns) => found.traces.filter((t) => t.duration_ns > ns));
    expect(slow?.length).toBeGreaterThan(0);
    expect(fast?.length).toBeGreaterThan(slow?.length ?? 0);
    expect(found.traces.some((t) => t.failed === true)).toBe(true);
    for (const t of found.traces) {
      const lines = linesOf(await read(stubTraces, t.trace_id));
      const tree = lines.find((l) => l.t === 'tree');
      if (tree?.t !== 'tree') throw new Error('no tree');
      expect(tree.dur[0], t.trace_id).toBe(t.duration_ns);
      expect(tree.status[0] === 2, t.trace_id).toBe(t.failed);
      // Each step stays in the one above it.
      tree.parent.forEach((p, i) => {
        if (p < 0) return;
        const [at, dur, from, all] = [tree.start[i], tree.dur[i], tree.start[p], tree.dur[p]];
        expect((at ?? 0) >= (from ?? 0) && (at ?? 0) + (dur ?? 0) <= (from ?? 0) + (all ?? 0)).toBe(
          true,
        );
      });
      const h = traces.find((x) => x.trace_id === t.trace_id);
      if (h === undefined) continue;
      expect(h.duration_ns).toBe(t.duration_ns);
      expect(h.errors).toBe(tree.status.filter((x) => x === 2).length);
      expect(h.strip[0]?.[1]).toBe(0);
      expect(h.strip.at(-1)?.[2]).toBe(t.duration_ns);
      h.strip.slice(1).forEach((x, i) => {
        expect(x[1]).toBe(h.strip[i]?.[2]);
      });
      expect(h.most?.value?.value).toBe(
        t.duration_ns > 2e9 ? 'made-up-fraud' : 'made-up-inventory',
      );
    }
  });

  it('finds what the query asks for: the steps of a place, those that failed, two steps of one request', async () => {
    const count = async (query: string) => {
      const by = [{ intrinsic: 'name' }] as const;
      const { rows } = await stubTraces.groups('demo', { ...HOUR, query, by: [...by], points: 1 });
      return rows.map((r) => r.values[0]?.value).sort();
    };
    expect(await count('{ resource.service.name = "made-up-orders" && kind = server }')).toEqual([
      'POST /orders',
    ]);
    expect(await count('{ span.attempt = 3 && status = error }')).toEqual(['call fraud /score']);
    expect(await count('{ span.attempt = "3" }')).toEqual([]);
    const search = async (query: string) => {
      const a = await stubTraces.range('demo', { ...HOUR, query, width_px: 1, limit: 1000 });
      return a.kind === 'traces' ? a.traces : [];
    };
    const both = await search('{ nestedSetParent < 0 } && { span.attempt = 3 }');
    expect(both.length).toBeGreaterThan(20);
    expect(both.every((t) => t.duration_ns > 2e9 && t.matched === 2)).toBe(true);
    expect(await search('{ nestedSetParent < 0 && duration > 2s }')).toHaveLength(both.length);
    const rows = await stubTraces.range('demo', {
      ...HOUR,
      query: '{ nestedSetParent < 0 && duration > 2s } | histogram_over_time(duration)',
      width_px: 60,
    });
    if (rows.kind !== 'series') throw new Error('durations over time answered a search');
    // Doublings, the upper end of each.
    const ends = rows.frames.map((f) => Math.log2(Number(f.labels['__bucket']) * 1e9));
    expect(ends.sort()).toEqual([31, 32, 33]);
    const all = rows.frames.flatMap((f) => f.values as number[]);
    expect(all.reduce((a, b) => a + b, 0)).toBe(both.length);
  });

  it('counts a day whole, and says so when it does not', async () => {
    const day = { ...HOUR, to: HOUR.from + 86_400_000 };
    const by = [{ scope: 'span', key: 'attempt' }] as const;
    const query = '{ span.attempt != nil }';
    const g = await stubTraces.groups('demo', {
      ...day,
      query,
      by: [...by],
      usual: true,
      points: 6,
    });
    expect(g.rows.length).toBeGreaterThan(1);
    expect(g.completeness.truncated).toBe(false);
    // Every row has what was asked for, whatever the attribute; the first has a number for its value.
    expect(g.rows.every((r) => r.line?.length === 6 && r.usual !== undefined)).toBe(true);
    expect(g.rows[0]?.values).toEqual([{ type: 'int', value: '1' }]);
    const time = await stubTraces.range('demo', {
      ...day,
      query: '{ nestedSetParent < 0 } | count_over_time()',
      width_px: 100,
    });
    if (time.kind !== 'series') throw new Error('numbers over time answered a search');
    const counts = time.frames[0]?.values as number[];
    // One of the slice before, whose number is the first.
    expect(counts.slice(1).reduce((a, b) => a + b, 0)).toBe(21_600);
    expect(counts.every((n) => n > 0)).toBe(true);
    const year = await stubTraces.groups('demo', {
      ...day,
      from: day.to - 365 * 86_400_000,
      by: [...by],
    });
    expect(year.completeness.truncated).toBe(true);
  });

  it('a box of the map has what is usual for it', async () => {
    const { nodes } = await stubTraces.calls('demo', {
      ...HOUR,
      split: { scope: 'resource', key: 'service.name' },
      traces: 100,
    });
    // What records nothing has the numbers of its callers, and no day before.
    for (const n of nodes) {
      if (n.recorded) expect(n.usual).toMatchObject({ count: expect.any(Number) as number });
      else expect(n).toMatchObject({ sampled: true });
      if (n.value !== null) expect(n.value.type).toBe('string');
    }
    const bad = nodes.filter(
      (n) => n.recorded && n.failed > 0.05 && n.failed > 2 * (n.usual?.failed ?? 0),
    );
    expect(bad.map((n) => n.value?.value)).toEqual(['made-up-fraud']);
  });
});
