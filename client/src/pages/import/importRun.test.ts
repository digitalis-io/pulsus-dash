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
import type { Answer, Send } from '../../import/run';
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
