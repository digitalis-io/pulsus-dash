/** What the import dialog holds, without the dialog (#888 part B, review r1): `unit:import-run`. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  ASK_ALL_MS,
  CONVERT_MS,
  ImporterClient,
  type Conversion,
} from '../../import/importerClient';
import { noteText } from '../../i18n/messages.import';
import type { NoteCode } from '../../import/report';
import { StubApi } from '../../api/StubApi';
import { sender, type Answer, type Send } from '../../import/run';
import { dashboard, importerHere, jsonFile } from '../../test/importKit';
import { ImportRun } from './importRun';
import { readReport } from './readReport';

const known = (folder: string) => ({
  key: 'uid:c',
  hash: 'x',
  converter: 1,
  uid: 'b',
  title: 'C',
  folder,
  etag: '1',
  edited: false,
});
const answers =
  (items: unknown[]): Send =>
  (_m, path): Promise<Answer> =>
    Promise.resolve({
      status: 200,
      body: path === '/board-tree' ? { folders: [], boards: [], truncated: false } : { items },
    });
const here = (send: Send, folder: string): ImportRun =>
  new ImportRun(
    {
      send,
      client: new ImporterClient(() => () => Promise.resolve(null), importerHere),
      changed: () => undefined,
    },
    folder,
  );
const C = jsonFile('c.json', dashboard('c', 'C'));
const settled = async (run: ImportRun): Promise<void> => {
  await vi.waitFor(() => {
    expect(run.snapshot().rows.every((r) => r.job !== null)).toBe(true);
  });
};

describe('unit:import-run', () => {
  it('a board that was imported before is ticked only with a choice, in another area too (11)', async () => {
    const run = here(answers([known('personal')]), 'root');
    run.add([C]);
    await settled(run);
    run.tickAll(true);
    expect(run.snapshot().todo).toBe(1);
    await run.check();
    run.into('personal');
    expect(run.snapshot().rows[0]).toMatchObject({ ticked: false, mode: 'new' });
    expect(run.snapshot().todo).toBe(0);
    run.choose(run.snapshot().rows[0]?.id ?? 0, 'again');
    expect(run.snapshot().todo).toBe(1);
  });

  it('a file of several boards counts once (12)', async () => {
    const panels = Array.from({ length: 450 }, (_, i) => ({ title: String(i) }));
    const run = here(answers([]), 'root');
    // 24 MB of files whose boards would be over 64 MB, counted each.
    const big = (n: number): File => {
      const f = jsonFile(`${String(n)}.json`, dashboard(`b${String(n)}`, 'B', panels));
      Object.defineProperty(f, 'size', { value: 8 * 1024 * 1024 });
      return f;
    };
    run.add([big(1), big(2), big(3)]);
    await settled(run);
    expect(run.snapshot().rows.length).toBeGreaterThan(8);
    run.add([C]);
    expect(run.snapshot().problem).toBeNull();
  });
});

type Fault = 'lost' | 'down' | Response | null;
/** A run over the stub. `net.fault`: an answer can be lost (it was done), a request can fail, or be refused. */
function over() {
  const api = new StubApi();
  const net = { fault: (() => null) as (what: string) => Fault, calls: [] as string[] };
  const send = sender(
    async (url, init) => {
      const what = `${init.method ?? ''} ${new URL(url).pathname.replace('/api/dash/v1', '')}`;
      net.calls.push(what);
      const f = net.fault(what);
      if (f === 'down') throw new TypeError('failed to fetch');
      if (f instanceof Response) return f;
      const a = await api.raw(new Request(url, init));
      if (f === 'lost') throw new TypeError('failed to fetch');
      return a;
    },
    'http://localhost',
    {},
  );
  const boards = async (): Promise<string[]> =>
    (await api.listBoards('demo')).items
      .map((b) => b.title)
      .filter((t) => /^[CDE]( |$)/.test(t))
      .sort();
  return { api, net, boards, run: here(send, 'root') };
}
const file = (uid: string): File => jsonFile(`${uid}.json`, dashboard(uid, uid.toUpperCase()));
const LOOKUP = 'POST /board-imports/lookup';
/** The answer to a new board is lost, and that to the question after it. */
const lostBoard = () => {
  let sent = false;
  return (what: string): Fault => {
    if (what === 'POST /boards') sent = true;
    return what === 'POST /boards' || (sent && what === LOOKUP) ? 'lost' : null;
  };
};
const first = (run: ImportRun) => run.snapshot().rows[0];

describe('unit:import-run-lost (review r2)', () => {
  it('a try after the question of Undo was answered with Keep makes no copy (1)', async () => {
    const { run, net, boards } = over();
    run.add([file('c')]);
    await settled(run);
    await run.start();
    run.remove(first(run)?.id ?? 0);
    run.add([file('c')]);
    await settled(run);
    await run.check();
    run.choose(first(run)?.id ?? 0, 'again');
    net.fault = lostBoard();
    await run.start();
    expect(first(run)?.outcome?.result).toBe('failed');
    net.fault = () => null;
    await run.askUndo();
    run.keep();
    net.calls = [];
    await run.start();
    expect(first(run)?.outcome).toMatchObject({ result: 'created', title: 'C (2)' });
    expect(net.calls).not.toContain('POST /boards');
    expect(await boards()).toEqual(['C', 'C (2)']);
    // That was the answer to this try: another one, asked for on purpose, is another board.
    run.remove(first(run)?.id ?? 0);
    run.add([file('c')]);
    await settled(run);
    await run.check();
    run.choose(first(run)?.id ?? 0, 'again');
    await run.start();
    expect(await boards()).toEqual(['C', 'C (2)', 'C (3)']);
  });

  it('a board that the server makes after an Undo is still taken back by the next (2)', async () => {
    const { run, net, api, boards } = over();
    run.add([file('c'), file('d')]);
    await settled(run);
    let late: (() => Promise<unknown>) | null = null;
    const raw = api.raw.bind(api);
    // The second board: the request is on its way, and nobody hears of it.
    api.raw = (r) => {
      if (
        r.method === 'POST' &&
        r.url.endsWith('/boards') &&
        net.calls.filter((c) => c === 'POST /boards').length === 2
      ) {
        late = () => raw(r);
        return Promise.reject(new TypeError('failed to fetch'));
      }
      return raw(r);
    };
    await run.start();
    expect(run.snapshot().rows.map((r) => r.outcome?.result)).toEqual(['created', 'failed']);
    await run.askUndo();
    await run.undo();
    expect(await boards()).toEqual([]);
    expect(run.snapshot().canUndo).toBe(true);
    await (late as (() => Promise<unknown>) | null)?.();
    expect(await boards()).toEqual(['D']);
    await run.askUndo();
    expect(run.snapshot().plan).toMatchObject([{ title: 'D', action: 'delete', code: 'unsure' }]);
    await run.undo();
    expect(await boards()).toEqual([]);
  });

  it('an Undo that a refusal or a lost connection stops says what is gone and what stays, and goes on (3)', async () => {
    const { run, net, boards } = over();
    run.add([file('c'), file('d'), file('e')]);
    await settled(run);
    await run.start();
    await run.askUndo();
    // One question fails: that board stays, the others go.
    let n = 0;
    net.fault = (w) => (w === LOOKUP && ++n === 2 ? Response.json({}, { status: 503 }) : null);
    await run.undo();
    expect(run.snapshot().undone?.map((s) => [s.title, s.action, s.code])).toEqual([
      ['C', 'delete', undefined],
      ['D', 'keep', 'silent'],
      ['E', 'delete', undefined],
    ]);
    expect(run.snapshot()).toMatchObject({ problem: null, canUndo: true });
    expect(run.snapshot().rows.map((r) => r.outcome?.result)).toEqual([
      undefined,
      'created',
      undefined,
    ]);
    // The connection is gone after the first: the rest isn't asked for one by one.
    run.tick(run.snapshot().rows[0]?.id ?? 0, true);
    net.fault = () => null;
    await run.start();
    expect(await boards()).toEqual(['C', 'D']);
    await run.askUndo();
    net.fault = (w) => (w.startsWith('DELETE') ? 'down' : null);
    net.calls = [];
    await run.undo();
    expect(run.snapshot().undone?.map((s) => s.code)).toEqual(['silent', 'silent']);
    expect(net.calls.filter((c) => c.startsWith('DELETE'))).toHaveLength(1);
    net.fault = () => null;
    await run.askUndo();
    await run.undo();
    expect(await boards()).toEqual([]);
    expect(run.snapshot().canUndo).toBe(false);
  });

  it('an Undo deletes nothing that its question said would stay (3)', async () => {
    const { run, net, boards } = over();
    run.add([file('c'), file('d')]);
    await settled(run);
    await run.start();
    let n = 0;
    net.fault = (w) => (w === LOOKUP && ++n === 1 ? Response.json({}, { status: 503 }) : null);
    await run.askUndo();
    expect(run.snapshot().plan?.map((s) => s.action)).toEqual(['keep', 'delete']);
    net.fault = () => null;
    await run.undo();
    expect(await boards()).toEqual(['C']);
  });
});

describe('unit:importer-client (7)', () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
  });
  afterEach(() => {
    vi.useRealTimers();
  });
  const many = jsonFile('v.json', {
    ...dashboard('v', 'V', [{ expr: 'up{a="$v0"}' }]),
    templating: {
      list: Array.from({ length: 30 }, (_, i) => ({
        name: `v${String(i)}`,
        type: 'query',
        datasource: { type: 'prometheus' },
        query: `label_values(l${String(i)})`,
      })),
    },
  });

  it('the questions of a file have a limit in all, and the rest is left unasked', async () => {
    let asked = 0;
    const client = new ImporterClient(
      () => () =>
        new Promise((resolve) => {
          asked += 1;
          setTimeout(() => {
            resolve(null);
          }, 20_000);
        }),
      importerHere,
    );
    let got: Conversion | null = null;
    void client.convert(many, 'v').then((c) => {
      got = c;
    });
    // The file is read in real time: only the questions are on the clock here.
    await vi.waitUntil(() => asked > 0);
    await vi.advanceTimersByTimeAsync(ASK_ALL_MS + 1_000);
    expect(got).toMatchObject({ ok: true });
    expect(asked).toBeLessThanOrEqual(ASK_ALL_MS / 20_000);
  });

  it('one that still waits behind another ends at once (review r2, 6)', async () => {
    const client = new ImporterClient(() => () => new Promise(() => undefined), importerHere);
    void client.convert(many, 'v');
    const off = new AbortController();
    const waits = client.convert(C, 'c', off.signal);
    off.abort();
    expect(await waits).toEqual({ ok: false, code: 'stopped' });
    client.end();
  });

  it('a conversion that nobody wants any more ends, and the next goes on', async () => {
    let spawned = 0;
    const client = new ImporterClient(
      () => () => new Promise(() => undefined),
      () => {
        spawned += 1;
        return importerHere();
      },
    );
    const off = new AbortController();
    const first = client.convert(many, 'v', off.signal);
    const next = client.convert(C, 'c');
    await vi.advanceTimersByTimeAsync(10);
    off.abort();
    expect(await first).toEqual({ ok: false, code: 'stopped' });
    expect(await next).toMatchObject({ ok: true });
    expect(spawned).toBe(2);
    expect(CONVERT_MS).toBeLessThanOrEqual(ASK_ALL_MS);
  });
});

describe('unit:import-report-read (6)', () => {
  it('a report is foreign text: nothing of it is trusted', () => {
    for (const v of [null, 5, [], {}, { panels: 5 }]) expect(readReport(v)).toBeNull();
    const got = readReport({
      verdicts: { exact: '1' },
      panels: [null, { title: 5, verdict: 'better', notes: [{ code: 'constructor', args: 3 }] }],
      board: 'x',
      variables: [{ name: 'a' }],
    });
    expect(got?.panels).toHaveLength(2);
    expect(got?.panels[1]).toMatchObject({ title: '', verdict: 'approximated', target: [] });
    for (const code of ['constructor', 'ofLater'])
      expect(noteText({ code: code as NoteCode })).toMatch(/^Something differs/);
  });
});
