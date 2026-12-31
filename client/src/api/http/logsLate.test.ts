/**
 * unit:logs-decoder-late: the decoder of log answers (`http/logs.ts`) is a chunk of its own. Its
 * import starts together with the request and never holds the request back; a failed import is tried
 * again by the same request, and by the next one; one that stays away has an error of its own; an
 * abort is heard while the decoder is awaited.
 */
import createClient from 'openapi-fetch';
import { afterEach, describe, expect, it, vi } from 'vitest';
import metricRaw from '../../../../wire/fixtures/json/logql-metric.json?raw';
import streamsRaw from '../../../../wire/fixtures/json/logql-streams-backward-1.json?raw';
import volumeRaw from '../../../../wire/fixtures/json/logql-volume.json?raw';
import { routeModules } from '../../app/routeModules';
import { fetchLogFrame } from '../../boards/logPanel';
import { LogPager } from '../../logs/logPager';
import type { Api } from '../Api';
import type { paths } from '../gen/schema';
import { HttpApi } from '../HttpApi';
import { decoderWait, logDecoder } from './logDecoder';

type Decoder = Awaited<ReturnType<typeof logDecoder.load>>;

vi.mock('../../pages/explore/LogsPage', () => ({ LogsPage: () => null }));

const L = { query: '{job="x"}', fromMs: 1, toMs: 2, widthPx: 3 };

/** An HttpApi that answers at once from `bodies`, by the last part of the path. */
function http(bodies: Readonly<Record<string, string>>): { api: Api; sent: string[] } {
  const sent: string[] = [];
  const client = createClient<paths>({
    baseUrl: 'http://localhost',
    fetch: (req: Request) => {
      const route = new URL(req.url).pathname.split('/').at(-1) ?? '';
      sent.push(route);
      return Promise.resolve(
        new Response(bodies[route] ?? '', { headers: { 'Content-Type': 'application/json' } }),
      );
    },
  });
  return { api: new HttpApi(client), sent };
}

/** Holds the import: `calls` counts its starts, `come` lets it through. */
function held() {
  let come!: () => void;
  const gate = new Promise<void>((r) => {
    come = r;
  });
  const importer = vi.fn(async (): Promise<Decoder> => {
    await gate;
    return import('./logs');
  });
  logDecoder.reset(importer);
  return { importer, come };
}

/** Whether `p` is still open after everything that could settle it now has run. */
async function open(p: Promise<unknown>): Promise<boolean> {
  let done = false;
  const mark = () => {
    done = true;
  };
  p.then(mark, mark);
  await new Promise((r) => setTimeout(r, 10));
  return !done;
}

/** What `p` rejects with; null when it does not. */
const why = (p: Promise<unknown>): Promise<unknown> =>
  p.then(
    () => null,
    (e: unknown) => e,
  );

const WAIT = decoderWait.ms;

afterEach(() => {
  decoderWait.ms = WAIT;
  logDecoder.reset();
});

describe('unit:logs-decoder-late', () => {
  it('sends the request before the decoder has come, and starts both together', async () => {
    const h = held();
    const { api, sent } = http({ range: streamsRaw, volume: volumeRaw });
    const lines = api.queryLogs('demo', L);
    const volume = api.queryVolume('demo', L);
    expect(await open(lines)).toBe(true);
    expect(sent).toEqual(['range', 'volume']);
    expect(h.importer).toHaveBeenCalledTimes(1);
    h.come();
    expect((await lines).kind).toBe('streams');
    expect((await volume).series.length).toBeGreaterThan(0);
  });

  it('starts the import before the answer is in', async () => {
    const h = held();
    let answer!: (r: Response) => void;
    const client = createClient<paths>({
      baseUrl: 'http://localhost',
      fetch: () =>
        new Promise<Response>((r) => {
          answer = r;
        }),
    });
    const lines = new HttpApi(client).queryLogs('demo', L);
    await open(lines);
    expect(h.importer).toHaveBeenCalledTimes(1);
    h.come();
    answer(new Response(metricRaw, { headers: { 'Content-Type': 'application/json' } }));
    expect((await lines).kind).toBe('series');
  });

  it('imports again when the import that ran beside the request failed', async () => {
    const importer = vi
      .fn<() => Promise<Decoder>>()
      .mockRejectedValueOnce(new TypeError('Failed to fetch dynamically imported module'))
      .mockImplementation(() => import('./logs'));
    logDecoder.reset(importer);
    const { api } = http({ range: streamsRaw });
    expect((await api.queryLogs('demo', L)).kind).toBe('streams');
    expect(importer).toHaveBeenCalledTimes(2);
  });

  it('imports again when the import in flight fails after the answer came', async () => {
    let fail!: (e: unknown) => void;
    const importer = vi
      .fn<() => Promise<Decoder>>()
      .mockImplementationOnce(
        () =>
          new Promise((_resolve, reject) => {
            fail = reject;
          }),
      )
      .mockImplementation(() => import('./logs'));
    logDecoder.reset(importer);
    const { api, sent } = http({ range: streamsRaw });
    const lines = api.queryLogs('demo', L);
    expect(await open(lines)).toBe(true);
    expect(sent).toEqual(['range']);
    fail(new TypeError('Failed to fetch dynamically imported module'));
    expect((await lines).kind).toBe('streams');
    expect(importer).toHaveBeenCalledTimes(2);
    expect(sent).toEqual(['range']);
  });

  it('a decoder that stays away is not the network, and the next request tries once more', async () => {
    const importer = vi.fn(() =>
      Promise.reject<Decoder>(new TypeError('Failed to fetch dynamically imported module')),
    );
    logDecoder.reset(importer);
    const { api } = http({ range: streamsRaw, volume: volumeRaw });
    expect(await why(api.queryLogs('demo', L))).toMatchObject({ kind: 'partNotLoaded' });
    expect(importer).toHaveBeenCalledTimes(2);
    expect(await why(api.queryVolume('demo', L))).toMatchObject({ kind: 'partNotLoaded' });
    logDecoder.reset();
    expect((await api.queryLogs('demo', L)).kind).toBe('streams');
  });

  it('gives an aborted request its abort while the import is still held', async () => {
    const h = held();
    const { api } = http({ range: streamsRaw, volume: volumeRaw });
    const ctrl = new AbortController();
    const lines = why(api.queryLogs('demo', L, ctrl.signal));
    const volume = why(api.queryVolume('demo', L, ctrl.signal));
    expect(await open(lines)).toBe(true);
    ctrl.abort();
    expect(await open(Promise.all([lines, volume]))).toBe(false);
    expect(await lines).toMatchObject({ name: 'AbortError' });
    expect(await volume).toMatchObject({ name: 'AbortError' });
    h.come();
  });

  it('a stalled import ends the request after its bound', async () => {
    held();
    decoderWait.ms = 20;
    const { api } = http({ volume: volumeRaw });
    const volume = why(api.queryVolume('demo', L));
    await new Promise((r) => setTimeout(r, 60));
    expect(await open(volume)).toBe(false);
    expect(await volume).toMatchObject({ kind: 'partNotLoaded' });
  });

  it('the pager of the page and of a board: Retry brings the lines', async () => {
    logDecoder.reset(() => Promise.reject(new TypeError('gone')));
    const { api } = http({ range: streamsRaw });
    const pager = new LogPager(api, { tenant: 'demo', ...L, direction: 'backward' });
    await pager.start();
    expect(pager.getState().phase).toBe('failed');
    logDecoder.reset();
    await pager.retry('tail');
    expect(pager.getState().phase).toBe('streams');
  });

  it("a board's panel: lines and volume leave at once and are drawn when the decoder comes", async () => {
    const h = held();
    const { api, sent } = http({ range: streamsRaw, volume: volumeRaw });
    const signal = new AbortController().signal;
    const panel = fetchLogFrame(api, 'demo', { ...L, vars: {} }, 300, signal);
    expect(await open(panel)).toBe(true);
    expect([...sent].sort()).toEqual(['range', 'volume']);
    h.come();
    expect((await panel).logKind).toBe('streams');
  });

  it('the logs route starts the import with its page, and a failed one does not fail the route', async () => {
    const importer = vi.fn(() => Promise.reject<Decoder>(new TypeError('gone')));
    logDecoder.reset(importer);
    const page = routeModules.logs();
    await expect(page).resolves.toBeDefined();
    expect(importer).toHaveBeenCalledTimes(1);
  });
});
