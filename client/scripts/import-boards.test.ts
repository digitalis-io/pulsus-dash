/**
 * `npm run import-boards` (#888 §4.7; SRF-025): what it writes, what it leaves alone and what it takes back, against a
 * server in memory that keeps the rules of the boards API. The last test runs the command itself.
 */
import { spawnSync } from 'node:child_process';
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { nodeWorld, type NodeWorld } from './import-boards.ts';

// A client module, which this project's rules don't let a script import by name.
const { main } = (await import(new URL('../src/import/command.ts', import.meta.url).href)) as {
  main: (argv: readonly string[], w: NodeWorld) => Promise<number>;
};

interface Board {
  uid: string;
  title: string;
  folder: string;
  version: number;
  spec: { title: string };
  record: { version: number; key: string; hash: string; converter: number } | null;
}

/** The boards, folders and imports of a server, by the rules of docs/server/boards-api.md. */
class FakeServer {
  boards: Board[] = [];
  folders: { uid: string; title: string; parent: string }[] = [];
  linked = new Set<string>();
  filed = new Set<string>();
  calls: string[] = [];
  cookies = new Set<string | null>();
  /** Authorization and X-Pulsus-User of each call. */
  identities: string[] = [];
  /** What /bootstrap says of the caller. */
  who: Record<string, unknown> = {};
  /** Answers for a call by its text: a status, `lost` (written, no answer) or `down`. */
  faults = new Map<string, number | 'lost' | 'down'>();
  values: Record<string, readonly string[] | null> = {};
  private n = 0;

  uid(): string {
    return `u${String(++this.n)}`;
  }

  readonly fetch: typeof fetch = async (input, init) => {
    await Promise.resolve();
    const url = new URL(input instanceof Request ? input.url : input);
    const path = url.pathname.replace('/api/dash/v1', '') + url.search;
    const method = init?.method ?? 'GET';
    const headers = new Headers(init?.headers);
    this.cookies.add(headers.get('Cookie'));
    this.identities.push(
      `${headers.get('Authorization') ?? '-'} ${headers.get('X-Pulsus-User') ?? '-'}`,
    );
    const body =
      typeof init?.body === 'string' ? (JSON.parse(init.body) as Record<string, unknown>) : {};
    const call = `${method} ${path}${path === '/boards' ? ` ${(body['spec'] as { title: string }).title}` : ''}`;
    this.calls.push(call);
    const fault = this.faults.get(call);
    if (fault === 'down') throw new TypeError('fetch failed');
    if (typeof fault === 'number')
      return Response.json({ error: { code: 'x', message: 'refused' } }, { status: fault });
    const [status, answer] = this.answer(method, path, url, body, headers.get('If-Match'));
    if (fault === 'lost') throw new TypeError('socket hang up');
    return answer === null ? new Response(null, { status }) : Response.json(answer, { status });
  };

  private view(b: Board) {
    return {
      uid: b.uid,
      title: b.title,
      version: b.version,
      etag: String(b.version),
      spec: b.spec,
    };
  }

  private answer(
    method: string,
    path: string,
    url: URL,
    body: Record<string, unknown>,
    match: string | null,
  ): [number, unknown] {
    const refuse = (status: number, reason: string, uid?: string): [number, unknown] => [
      status,
      { error: { code: 'conflict', message: reason, hint: { reason, uid } } },
    ];
    const record = body['import'] as
      { key: string; hash: string; converter: number; again?: boolean } | undefined;
    if (path === '/bootstrap') return [200, { default_tenant: 'default', ...this.who }];
    if (path === '/board-tree') {
      return [
        200,
        {
          folders: this.folders,
          boards: this.boards.map((b) => ({ uid: b.uid, title: b.title, folder: b.folder })),
          truncated: false,
        },
      ];
    }
    if (path.startsWith('/variables/values')) {
      const label = /(\w+)\)$/.exec(body['query'] as string)?.[1] ?? '';
      const values = this.values[label];
      return values == null
        ? [502, { error: { code: 'x', message: 'no' } }]
        : [200, { values, completeness: { truncated: values.length > 2 } }];
    }
    if (path.startsWith('/alerting/rules')) {
      const [by, uid] = [
        url.searchParams.has('board') ? this.linked : this.filed,
        url.searchParams.get('board') ?? url.searchParams.get('folder') ?? '',
      ];
      return [200, { items: by.has(uid) ? [{ uid: 'r' }] : [] }];
    }
    if (path === '/folders') {
      const f = {
        uid: this.uid(),
        title: body['title'] as string,
        parent: body['parent'] as string,
      };
      this.folders.push(f);
      return [201, f];
    }
    if (method === 'DELETE' && path.startsWith('/folders/')) {
      this.folders = this.folders.filter((f) => `/folders/${f.uid}` !== path);
      return [200, { parent: 'root', boards: 0, folders: 0 }];
    }
    if (path === '/board-imports/lookup') {
      const keys = body['keys'] as string[];
      return [
        200,
        {
          items: this.boards.flatMap((b) =>
            b.record !== null && keys.includes(b.record.key)
              ? [
                  {
                    ...b.record,
                    uid: b.uid,
                    title: b.title,
                    folder: b.folder,
                    etag: String(b.version),
                    edited: b.version !== b.record.version,
                  },
                ]
              : [],
          ),
        },
      ];
    }
    if (path === '/boards') {
      const spec = body['spec'] as { title: string };
      const area = (folder: unknown): boolean => folder === 'personal';
      const have = this.boards.find(
        (b) => b.record?.key === record?.key && area(b.folder) === area(body['folder']),
      );
      if (have !== undefined && record?.again !== true) return refuse(409, 'imported', have.uid);
      const b: Board = {
        uid: this.uid(),
        title: spec.title,
        folder: body['folder'] as string,
        version: 1,
        spec,
        record: record === undefined ? null : { ...record, version: 1 },
      };
      this.boards.push(b);
      return [201, this.view(b)];
    }
    const b = this.boards.find((x) => path.startsWith(`/boards/${x.uid}`));
    if (b === undefined) return [404, { error: { code: 'not_found', message: 'board not found' } }];
    if (path.endsWith('/import'))
      return b.record === null
        ? [404, { error: { code: 'not_found' } }]
        : [200, { version: b.record.version }];
    if (method === 'GET') return [200, this.view(b)];
    if (match !== `"${String(b.version)}"`) return refuse(409, 'stale');
    if (method === 'DELETE') {
      this.boards = this.boards.filter((x) => x !== b);
      return [204, null];
    }
    if (b.record === null || b.record.version !== b.version) return refuse(409, 'edited');
    const same = JSON.stringify(b.spec) === JSON.stringify(body['spec']);
    if (!same && record !== undefined) {
      b.version += 1;
      b.spec = body['spec'] as { title: string };
      b.title = b.spec.title;
      b.record = { ...record, version: b.version };
    }
    return [200, { board: this.view(b), changed: !same }];
  }

  edit(title: string): void {
    const b = this.boards.find((x) => x.title === title);
    if (b === undefined) throw new Error(title);
    b.version += 1;
  }
}

let dir = '';
let server = new FakeServer();
let said: string[] = [];
const URL_ = 'http://127.0.0.1:1';

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'import-boards-'));
  server = new FakeServer();
  said = [];
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

function world(over: Partial<NodeWorld> = {}): NodeWorld {
  return {
    ...nodeWorld(dir, 'sid=secret', (s) => said.push(s)),
    fetch: server.fetch,
    now: () => 1_800_000_000_000,
    ...over,
  };
}
const run = (...argv: string[]): Promise<number> => main(argv, world());
const board = (n: number, expr = 'sum(up)', folderTitle = 'Shop') => ({
  meta: { folderTitle },
  dashboard: {
    uid: `b${String(n)}`,
    title: `Board ${String(n)}`,
    schemaVersion: 39,
    panels: [
      {
        id: 1,
        title: 'P',
        type: 'timeseries',
        gridPos: { x: 0, y: 0, w: 12, h: 8 },
        datasource: { type: 'prometheus' },
        targets: [{ refId: 'A', expr }],
      },
    ],
  },
});
function put(...ns: number[]): string {
  const at = join(dir, 'files');
  mkdirSync(at, { recursive: true });
  for (const n of ns) writeFileSync(join(at, `b${String(n)}.json`), JSON.stringify(board(n)));
  return at;
}
const writes = (): string[] =>
  server.calls.filter((c) => !c.startsWith('GET ') && !/lookup|variables/.test(c));
const runFile = (): string => {
  const f = readdirSync(join(dir, 'out'))
    .filter((n) => n.startsWith('import-'))
    .sort();
  return join(dir, 'out', f[f.length - 1] ?? '');
};
const importAll = (...more: string[]): Promise<number> =>
  run(join(dir, 'files'), '--server', URL_, '--import', '--out', join(dir, 'out'), ...more);
/** `run` with the file of the last import. */
const undo = (...more: string[]): Promise<number> => run('--undo', runFile(), ...more);

describe('a dry run', () => {
  it('writes nothing to the server, and says what each board loses', async () => {
    put(1, 2);
    expect(await run(join(dir, 'files'), '--server', URL_, '--out', join(dir, 'out'))).toBe(0);
    expect(writes()).toEqual([]);
    expect(said[0]).toBe('Board 1 [Shop]: 1 exact, 0 approximated, 0 missing');
    expect(said).toContain('2 boards: 2 exact, 0 approximated, 0 missing');
    expect(readdirSync(join(dir, 'out'))).toEqual([
      'b1.board.json',
      'b1.report.json',
      'b2.board.json',
      'b2.report.json',
    ]);
    expect(JSON.parse(readFileSync(join(dir, 'out/b1.board.json'), 'utf8'))).toMatchObject({
      title: 'Board 1',
    });
    // Without a server too.
    server.calls = [];
    expect(await run(join(dir, 'files'))).toBe(0);
    expect(server.calls).toEqual([]);
  });

  it('asks for the values of variables, and names what was not answered', async () => {
    put(1);
    const b = board(1, 'sum(up{a="$a", b="$b"})');
    const list = ['a', 'b'].map((name) => ({
      name,
      type: 'query',
      query: `label_values(${name})`,
    }));
    writeFileSync(
      join(dir, 'files/b1.json'),
      JSON.stringify({ ...b, dashboard: { ...b.dashboard, templating: { list } } }),
    );
    server.values = { a: ['x'], b: null };
    await run(join(dir, 'files'), '--server', URL_);
    expect(said[0]).toContain('not answered: b');
    expect(server.calls.filter((c) => c.includes('variables'))).toHaveLength(2);
    // With --import a failed question is asked once more.
    server.calls = [];
    await importAll();
    expect(server.calls.filter((c) => c.includes('variables'))).toHaveLength(3);
    // A list that was cut is no answer: a saved value may be past the cut.
    server.values = { a: ['x', 'y', 'z'], b: ['x'] };
    said = [];
    await run(join(dir, 'files'), '--server', URL_);
    expect(said[0]).toContain('not answered: a');
  });

  it('refuses bad arguments, and goes on after a bad file', async () => {
    put(1);
    for (const argv of [
      [],
      ['--nope'],
      ['x', '--import'],
      ['x', '--replace'],
      ['x', '--server'],
      ['x', '--folder', 'A B'],
      ['--undo', 'x', 'y'],
      ['x', '--yes'],
      ['x', '--server', URL_, '--import', '--replace', '--again'],
      [join(dir, 'gone')],
      [join(dir, 'files'), '--server', 'ftp://x'],
    ]) {
      expect(await run(...argv), argv.join(' ')).toBe(2);
    }
    writeFileSync(join(dir, 'files/a.json'), '{');
    said = [];
    expect(await run(join(dir, 'files'))).toBe(1);
    expect(said[0]).toBe('not read: a.json: The file is not JSON');
    expect(said).toContain('1 board: 1 exact, 0 approximated, 0 missing');
    server.faults.set('GET /bootstrap', 'down');
    expect(await run(join(dir, 'files'), '--server', URL_)).toBe(1);
  });
});

describe('an import', () => {
  it('makes the folders and the boards, one at a time, and keeps a record of each write', async () => {
    put(1, 2);
    server.folders.push({ uid: 'mine', title: 'Imported', parent: 'root' });
    server.boards.push({
      uid: 'x',
      title: 'board 2',
      folder: 'other',
      version: 1,
      spec: { title: 'board 2' },
      record: null,
    });
    expect(await importAll('--folder', 'mine')).toBe(0);
    expect(server.folders[1]).toMatchObject({ title: 'Shop', parent: 'mine' });
    expect(writes()).toEqual(['POST /folders', 'POST /boards Board 1', 'POST /boards Board 2']);
    expect(server.boards.slice(1).map((b) => [b.title, b.folder])).toEqual([
      ['Board 1', server.folders[1]?.uid],
      ['Board 2', server.folders[1]?.uid],
    ]);
    const r = JSON.parse(readFileSync(runFile(), 'utf8')) as {
      created: unknown[];
      folders: unknown[];
    };
    expect([r.created.length, r.folders.length]).toEqual([2, 1]);
    // It has private titles.
    expect(statSync(runFile()).mode & 0o077).toBe(0);
    expect(said[said.length - 1]).toBe(
      `To take it back: npm run import-boards -- --undo ${JSON.stringify(runFile())}`,
    );
    expect(said.join('\n')).not.toContain('secret');
    expect([...server.cookies]).toEqual(['sid=secret']);
    // An existing folder is found whatever its case, and none is made with --no-folders.
    server.boards = [];
    server.calls = [];
    if (server.folders[1] !== undefined) server.folders[1].title = 'SHOP';
    await importAll('--folder', 'mine');
    expect(writes()).not.toContain('POST /folders');
    server.boards = [];
    await importAll('--folder', 'mine', '--no-folders');
    expect(server.boards.map((b) => b.folder)).toEqual(['mine', 'mine']);
  });

  it('numbers a title that its folder has', async () => {
    put(1);
    server.boards.push({
      uid: 'x',
      title: 'BOARD 1',
      folder: 'root',
      version: 1,
      spec: { title: '' },
      record: null,
    });
    await importAll('--no-folders');
    expect(server.boards.map((b) => b.title)).toEqual(['BOARD 1', 'Board 1 (2)']);
  });

  it('that stops goes on where it was: no board twice', async () => {
    put(1, 2, 3, 4);
    server.faults.set('POST /boards Board 3', 503).set('POST /boards Board 4', 'down');
    expect(await importAll()).toBe(1);
    expect(said).toContain('failed: Board 3: 503 refused');
    server.faults.clear();
    expect(await importAll()).toBe(0);
    expect(server.boards.map((b) => b.title)).toEqual(['Board 1', 'Board 2', 'Board 3', 'Board 4']);
    expect(said).toContain('2 created, 2 skipped');
  });

  it('knows a board whose answer was lost', async () => {
    put(1);
    server.faults.set('POST /boards Board 1', 'lost');
    expect(await importAll()).toBe(0);
    expect(said).toContain('1 created');
    expect(server.boards).toHaveLength(1);
    expect(await undo('--yes')).toBe(0);
    expect(server.boards).toEqual([]);
  });

  it('takes back every board whose answer was lost, not only the last', async () => {
    put(1, 2);
    server.faults.set('POST /boards Board 1', 'lost').set('POST /boards Board 2', 'lost');
    let lookups = 0;
    const w = world({
      fetch: (input, init) =>
        typeof input === 'string' && input.endsWith('/lookup') && ++lookups > 1
          ? Promise.reject(new TypeError('socket hang up'))
          : server.fetch(input, init),
    });
    const argv = [join(dir, 'files'), '--server', URL_, '--import', '--out', join(dir, 'out')];
    expect(await main(argv, w)).toBe(1);
    expect(server.boards).toHaveLength(2);
    expect(await undo('--yes')).toBe(0);
    expect(server.boards).toEqual([]);
    expect(said.filter((x) => x.includes('its answer never came'))).toHaveLength(2);
  });

  it('skips a board that is there, and says what has changed', async () => {
    put(1);
    await importAll();
    await importAll();
    expect(said).toContain('skipped: Board 1: imported already as u2; nothing has changed');
    writeFileSync(join(dir, 'files/b1.json'), JSON.stringify(board(1, 'sum(down)')));
    await importAll();
    expect(said).toContain('skipped: Board 1: imported already as u2; the file has changed since');
    // In the other area it is another board; --again makes one beside it.
    await importAll('--folder', 'personal', '--no-folders');
    await importAll('--again');
    expect(server.boards.map((b) => [b.title, b.folder])).toEqual([
      ['Board 1', 'u1'],
      ['Board 1', 'personal'],
      ['Board 1 (2)', 'u1'],
    ]);
  });

  it('refuses to leave a run file where git would take it', async () => {
    put(1);
    const w = world({ tracked: () => true });
    expect(await main([join(dir, 'files'), '--server', URL_, '--import'], w)).toBe(2);
    expect(server.calls).toEqual([]);
    expect(
      await main([join(dir, 'files'), '--server', URL_, '--import', '--out', join(dir, 'out')], w),
    ).toBe(0);
  });
});

describe('what is printed (review of A2, 10 and 18)', () => {
  const COOKIE = 'sid=s3cr3t-value';
  const files = (): string[] => [join(dir, 'files'), '--server', URL_];

  it('a cookie that no header takes is refused before anything is sent, without its value', async () => {
    put(1);
    // The real fetch, which quotes the header it refuses.
    for (const cookie of [
      `${COOKIE}\nmore`,
      `${COOKIE}\r\nX: y`,
      `${COOKIE}\u0000`,
      `${COOKIE}é`,
      `${COOKIE}😀`,
    ]) {
      expect(await main(files(), world({ cookie, fetch }))).toBe(2);
      expect(await main(['--undo', 'x.json'], world({ cookie, fetch }))).toBe(2);
    }
    expect(said.join('\n')).toContain('PULSUS_DASH_COOKIE');
    expect(said.join('\n')).not.toContain('s3cr3t');
  });

  it('an error or an answer that repeats the cookie is printed without it', async () => {
    put(1);
    const echo =
      (where: string): typeof globalThis.fetch =>
      async (input, init) => {
        const url = input instanceof Request ? input.url : String(input);
        if (url.endsWith(where)) {
          if (where === '/bootstrap') throw new TypeError(`bad header "${COOKIE}" (s3cr3t-value)`);
          return Response.json({ error: { message: `no: ${COOKIE}` } }, { status: 400 });
        }
        return server.fetch(input, init);
      };
    for (const where of ['/bootstrap', '/boards']) {
      for (const json of [[], ['--json']])
        await main(
          [...files(), '--import', '--out', join(dir, 'out'), ...json],
          world({ cookie: COOKIE, fetch: echo(where) }),
        );
    }
    expect(said.some((x) => x.includes('no: [cookie]'))).toBe(true);
    expect(said.join('\n')).not.toContain('s3cr3t');
  });

  it('control characters of a file, its name or the server do not reach the terminal', async () => {
    const esc = '\u001b]0;x\u0007\u009b2J\r\u202e';
    const b = board(1);
    const panel = {
      ...b.dashboard.panels[0],
      description: `D${esc}`,
      fieldConfig: { defaults: { unit: `u${esc}` } },
    };
    put();
    writeFileSync(
      join(dir, `files/b${esc}.json`),
      JSON.stringify({ ...b, dashboard: { ...b.dashboard, title: `T${esc}`, panels: [panel] } }),
    );
    writeFileSync(join(dir, `files/c${esc}.json`), '{');
    const down: typeof globalThis.fetch = async (input, init) => {
      const url = input instanceof Request ? input.url : String(input);
      return url.endsWith('/boards')
        ? Response.json({ error: { message: `m${esc}` } }, { status: 400 })
        : server.fetch(input, init);
    };
    for (const json of [[], ['--json']])
      await main(
        [...files(), '--import', '--out', join(dir, 'out'), ...json],
        world({ fetch: down }),
      );
    expect(said.length).toBeGreaterThan(5);
    // eslint-disable-next-line no-control-regex -- control characters are what must not be there
    for (const x of said) expect(x).not.toMatch(/[\u0000-\u001f\u007f-\u009f\u202a-\u202e]/);
  });
});

describe('the run file (review of A2, 11)', () => {
  const failing = (from: number): NodeWorld => {
    const w = world();
    let n = 0;
    return {
      ...w,
      write: (d, name, text) => {
        if (name.startsWith('import-') && ++n >= from) throw new Error('disk full');
        return w.write(d, name, text);
      },
    };
  };
  const argv = (): string[] => [
    join(dir, 'files'),
    '--server',
    URL_,
    '--import',
    '--out',
    join(dir, 'out'),
  ];

  it('is there before the first write, or nothing is written', async () => {
    put(1, 2);
    expect(await main(argv(), failing(1))).toBe(1);
    expect(writes()).toEqual([]);
    expect(said.some((s) => s.includes('disk full'))).toBe(true);
  });

  it('that can’t be written any more stops the run, and what was made is named', async () => {
    put(1, 2, 3);
    for (let from = 2; from <= 8; from++) {
      server = new FakeServer();
      said = [];
      rmSync(join(dir, 'out'), { recursive: true, force: true });
      expect(await main(argv(), { ...failing(from), fetch: server.fetch })).toBe(1);
      const last = said.slice(said.findIndex((s) => s.startsWith('stopped')));
      for (const b of server.boards)
        expect(last.join('\n'), String(from)).toContain(`${b.title} (${b.uid})`);
      for (const f of server.folders)
        expect(last.join('\n'), String(from)).toContain(`${f.title} (${f.uid})`);
      expect(server.boards.length).toBeLessThan(3);
      // And the file, as it was last written, still takes all of it back.
      expect(await undo('--yes'), String(from)).toBe(0);
      expect([server.boards, server.folders], String(from)).toEqual([[], []]);
    }
  });

  it('knows a board that was made just before the command was killed, and no other', async () => {
    put(1, 2);
    server.boards.push({
      uid: 'old',
      title: 'Board 9',
      folder: 'root',
      version: 1,
      spec: { title: 'Board 9' },
      record: null,
    });
    const w = world();
    let kill = false;
    const dies: typeof globalThis.fetch = async (input, init) => {
      const r = await server.fetch(input, init);
      if (server.boards.some((b) => b.title === 'Board 2')) kill = true;
      return r;
    };
    await main(argv(), {
      ...w,
      fetch: dies,
      write: (d, name, text) => {
        if (kill) throw new Error('killed');
        return w.write(d, name, text);
      },
    });
    expect(server.boards).toHaveLength(3);
    said = [];
    expect(await undo()).toBe(0);
    const line = said.find((s) => s.startsWith('would delete: board Board 2'));
    expect(line).toContain('may be of this run');
    expect(await undo('--yes')).toBe(0);
    expect(server.boards.map((b) => b.uid)).toEqual(['old']);
  });
});

it('a refused board is not of this run, whoever makes it later (second review, 2)', async () => {
  for (const status of [400, 409, 503]) {
    server = new FakeServer();
    rmSync(join(dir, 'out'), { recursive: true, force: true });
    put(1);
    server.faults.set('POST /boards Board 1', status);
    expect(await importAll('--no-folders')).toBe(1);
    const first = runFile();
    expect(readFileSync(first, 'utf8')).not.toContain('pending');
    server.faults.clear();
    await importAll('--no-folders');
    await run('--undo', first, '--yes');
    expect(server.boards, String(status)).toHaveLength(1);
  }
  // A folder too; and a proxy's own answer says nothing of the server's.
  server = new FakeServer();
  rmSync(join(dir, 'out'), { recursive: true, force: true });
  server.faults.set('POST /folders', 403);
  await importAll();
  expect(readFileSync(runFile(), 'utf8')).not.toContain('pending');
  rmSync(join(dir, 'out'), { recursive: true, force: true });
  server.faults.clear();
  for (const status of [500, 502, 504]) {
    rmSync(join(dir, 'out'), { recursive: true, force: true });
    server.faults.set('POST /boards Board 1', status);
    await importAll('--no-folders');
    expect(readFileSync(runFile(), 'utf8'), String(status)).toContain('pending');
  }
});

it('does not import its own output (review of A2, 28)', async () => {
  put(1);
  const out = join(dir, 'files/out');
  await run(join(dir, 'files'), '--server', URL_, '--import', '--out', out);
  said = [];
  await run(join(dir, 'files'));
  expect(said).toContain('1 board: 1 exact, 0 approximated, 0 missing');
});

describe('--replace', () => {
  it('writes a new version of a board that nobody edited, under its own title', async () => {
    put(1, 2);
    await importAll();
    server.edit('Board 2');
    const mine = server.boards[0];
    if (mine !== undefined) mine.title = 'Board 1 (2)';
    for (const n of [1, 2])
      writeFileSync(join(dir, `files/b${String(n)}.json`), JSON.stringify(board(n, 'sum(down)')));
    said = [];
    expect(await importAll('--replace')).toBe(0);
    expect(server.boards.map((b) => [b.title, b.version])).toEqual([
      ['Board 1 (2)', 2],
      ['Board 2', 2],
    ]);
    expect(said).toContain('replaced: Board 1 (2) (u2)');
    expect(said).toContain('left: Board 2: changed or moved since its import: u3');
    // The same file again changes nothing.
    said = [];
    await importAll('--replace');
    expect(said).toContain('unchanged: Board 1 (2): the same board');
    expect(server.boards[0]?.version).toBe(2);
  });

  it('leaves a board that has a twin, and one that is edited meanwhile', async () => {
    put(1);
    await importAll();
    await importAll('--again');
    await importAll('--replace');
    expect(
      said.some((s) => s.startsWith('left: Board 1: several boards were imported from it')),
    ).toBe(true);
    expect(server.boards.map((b) => b.version)).toEqual([1, 1]);
    server.boards.pop();
    writeFileSync(join(dir, 'files/b1.json'), JSON.stringify(board(1, 'sum(down)')));
    server.faults.set('PUT /boards/u2', 409);
    await importAll('--replace');
    expect(said).toContain('left: Board 1: changed or moved since its import');
  });
});

describe('--undo', () => {
  it('deletes only with --yes, and only boards that nobody edited and folders that are empty', async () => {
    put(1, 2, 3, 4);
    await importAll();
    server.edit('Board 2');
    said = [];
    server.calls = [];
    expect(await undo()).toBe(0);
    expect(writes()).toEqual([]);
    expect(said.filter((s) => s.startsWith('would delete'))).toHaveLength(3);
    expect(said).toContain('kept: folder Shop (u1): it is not empty');
    expect(await undo('--yes')).toBe(0);
    expect(server.boards.map((b) => b.title)).toEqual(['Board 2']);
    expect(server.folders).toHaveLength(1);
    // Once more: what is gone is gone.
    server.boards = [];
    said = [];
    expect(await undo('--yes')).toBe(0);
    expect(said).toContain('gone already: board Board 1 (u2)');
    expect(said).toContain('deleted: folder Shop (u1)');
    expect(server.folders).toEqual([]);
  });

  it('goes on after a board that it can’t ask about, and says so (review r2, 3)', async () => {
    put(1, 2);
    await importAll();
    let n = 0;
    const w = world({
      fetch: (input, init) =>
        typeof input === 'string' && input.endsWith('/lookup') && ++n === 1
          ? Promise.resolve(Response.json({}, { status: 503 }))
          : server.fetch(input, init),
    });
    said = [];
    expect(await main(['--undo', runFile(), '--yes'], w)).toBe(0);
    expect(server.boards.map((b) => b.title)).toEqual(['Board 1']);
    expect(said).toContain('kept: board Board 1 (u2): the server did not answer for it');
    expect(said).toContain('deleted: board Board 2 (u3)');
    await undo('--yes');
    expect([server.boards, server.folders]).toEqual([[], []]);
  });

  it('keeps a board that was moved, or replaced by another import, since', async () => {
    put(1, 2, 3);
    await importAll();
    const [one, two] = server.boards;
    if (one === undefined || two?.record == null) throw new Error('not made');
    one.folder = 'other';
    two.version = 2;
    two.record.version = 2;
    said = [];
    await undo('--yes');
    expect(server.boards.map((b) => b.title)).toEqual(['Board 1', 'Board 2']);
    expect(said).toContain('kept: board Board 1 (u2): changed or moved since its import');
    expect(said).toContain('kept: board Board 2 (u3): changed or moved since its import');
  });

  it('of an older run file: only boards that are in a folder of the run', async () => {
    /** As the command wrote it before it kept the place. */
    const older = (): void => {
      const f = runFile();
      const r = JSON.parse(readFileSync(f, 'utf8')) as {
        created: Record<string, unknown>[];
        folders: Record<string, unknown>[];
      };
      for (const b of r.created) {
        delete b['folder'];
        delete b['version'];
      }
      for (const x of r.folders) delete x['parent'];
      writeFileSync(f, JSON.stringify(r));
    };
    put(1, 2);
    await importAll();
    older();
    if (server.boards[0] !== undefined) server.boards[0].folder = 'other';
    said = [];
    await undo('--yes');
    expect(server.boards.map((b) => b.title)).toEqual(['Board 1']);
    expect(
      said.some((x) => x.startsWith('kept: board Board 1 (u2): its run file is an older')),
    ).toBe(true);
    // Replaced by another import: what a run makes is version 1.
    server = new FakeServer();
    rmSync(join(dir, 'out'), { recursive: true });
    await importAll();
    older();
    const b = server.boards[0];
    if (b?.record == null) throw new Error('not made');
    b.version = 2;
    b.record.version = 2;
    await undo('--yes');
    expect(server.boards).toHaveLength(1);
  });

  it('knows a folder whose answer was lost: the next board goes into it, and Undo names it', async () => {
    put(1, 2);
    server.faults.set('POST /folders', 'lost');
    expect(await importAll()).toBe(1);
    expect(server.folders).toHaveLength(1);
    expect(server.boards.map((b) => [b.title, b.folder])).toEqual([['Board 2', 'u1']]);
    said = [];
    await undo();
    expect(said).toContain(
      'would delete: folder Shop (u1): may be of this run: its answer never came',
    );
    await undo('--yes');
    expect([server.boards, server.folders]).toEqual([[], []]);
  });

  it('keeps a board with an alert rule, or whose rules can’t be read', async () => {
    put(1, 2);
    await importAll();
    server.linked.add('u2');
    server.faults.set('GET /alerting/rules?board=u3&limit=1', 403);
    said = [];
    await undo('--yes');
    expect(server.boards).toHaveLength(2);
    expect(said).toContain('kept: board Board 1 (u2): an alert rule is linked to it');
    expect(said).toContain('kept: board Board 2 (u3): its alert rules could not be read');
  });

  it('keeps a folder with alert rules, and boards that the run only replaced', async () => {
    put(1);
    await importAll();
    server.filed.add('u1');
    await undo('--yes');
    expect(server.folders).toHaveLength(1);
    await importAll();
    writeFileSync(join(dir, 'files/b1.json'), JSON.stringify(board(1, 'sum(down)')));
    rmSync(join(dir, 'out'), { recursive: true });
    await importAll('--replace');
    await undo('--yes');
    expect(server.boards).toHaveLength(1);
    expect(said.some((s) => s.includes('the run only replaced it'))).toBe(true);
  });

  it('refuses a file that is not of a run', async () => {
    put(1);
    expect(await run('--undo', join(dir, 'files/b1.json'), '--yes')).toBe(2);
    expect(await run('--undo', join(dir, 'gone.json'))).toBe(2);
  });
});

describe('an access token', () => {
  const TOKEN = `pulsus_sa_${'a1B2c3D'.repeat(7)}`;
  const ID = '0197c1f0-5d1e-7a53-8f0b-2f6d3f1f9a01';
  const me = { principal: { id: ID }, token: { id: 'x', name: 'ci' } };
  const all = (over: Partial<NodeWorld>, ...more: string[]): Promise<number> =>
    main(
      [put(1), '--server', URL_, '--import', '--out', join(dir, 'out'), ...more],
      world({ cookie: '', ...over }),
    );
  const file = (text: string): string => {
    writeFileSync(join(dir, 'token'), text);
    return join(dir, 'token');
  };

  it('goes with every request, and from the second on whose it is', async () => {
    server.who = me;
    expect(await all({ token: TOKEN })).toBe(0);
    expect(server.identities[0]).toBe(`Bearer ${TOKEN} -`);
    expect(new Set(server.identities.slice(1))).toEqual(new Set([`Bearer ${TOKEN} ${ID}`]));
    expect([...server.cookies]).toEqual([null]);
    server.identities = [];
    expect(await main(['--undo', runFile(), '--yes'], world({ cookie: '', token: TOKEN }))).toBe(0);
    expect(server.boards).toEqual([]);
    expect(new Set(server.identities.slice(1))).toEqual(new Set([`Bearer ${TOKEN} ${ID}`]));
  });

  it.each([
    ['alone', `${TOKEN}\n`, '-'],
    ['as the headers of the guide', `Authorization: Bearer ${TOKEN}\nX-Pulsus-User: ${ID}\n`, ID],
    ['with Windows line ends', `Authorization: Bearer ${TOKEN}\r\nX-Pulsus-User: ${ID}\r\n`, ID],
  ])('comes from a file, %s', async (_, text, first) => {
    server.who = me;
    expect(await all({}, '--token-file', file(text))).toBe(0);
    expect(server.identities[0]).toBe(`Bearer ${TOKEN} ${first}`);
    expect(server.identities[1]).toBe(`Bearer ${TOKEN} ${ID}`);
  });

  it('that a proxy strips writes nothing as somebody else', async () => {
    server.who = { principal: { id: 'local' } };
    expect(await all({ token: TOKEN })).toBe(1);
    expect(server.calls).toEqual(['GET /bootstrap']);
    expect(said.join('\n')).toContain('did not arrive');
    server.who = me;
    expect(await all({ token: TOKEN })).toBe(0);
    server.who = {};
    server.calls = [];
    expect(await main(['--undo', runFile(), '--yes'], world({ cookie: '', token: TOKEN }))).toBe(1);
    expect(server.calls).toEqual(['GET /bootstrap']);
  });

  it('with somebody else’s id beside it, or stripped with the id left, says which it can be', async () => {
    const other: typeof fetch = () =>
      Promise.resolve(
        Response.json(
          {
            error: {
              code: 'unauthenticated',
              message: 'this browser is signed in as somebody else',
              hint: { reason: 'user_changed' },
            },
          },
          { status: 401 },
        ),
      );
    const text = `Authorization: Bearer ${TOKEN}\nX-Pulsus-User: ${ID}\n`;
    expect(await all({ fetch: other }, '--token-file', file(text))).toBe(1);
    expect(said.join('\n')).toContain('not that of the token’s owner');
    expect(said.join('\n')).not.toContain('browser');
  });

  it.each([
    ['two of them', `${TOKEN}\n${TOKEN.replace('a1', 'b1')}`],
    ['none', 'secret-but-no-token'],
    ['a longer text', `${TOKEN}x`],
    ['nothing', ''],
  ])('a file with %s is refused, without what it holds', async (_, text) => {
    expect(await all({}, '--token-file', file(text))).toBe(2);
    expect(server.calls).toEqual([]);
    expect(said.join('\n')).toContain('holds no access token, or more than one');
    expect(said.join('\n')).not.toMatch(/pulsus_sa_|secret-but/);
  });

  it('is asked for once: not beside another, nor beside a session', async () => {
    expect(await all({ token: TOKEN }, '--token-file', file(TOKEN))).toBe(2);
    expect(await all({ token: TOKEN, cookie: 'sid=secret' })).toBe(2);
    expect(await all({ token: `${TOKEN}\nX: y` })).toBe(2);
    expect(await all({}, '--token-file', join(dir, 'gone'))).toBe(2);
    expect(server.calls).toEqual([]);
    expect(said.join('\n')).not.toContain(TOKEN);
  });

  it('is never printed: not from an argument, an error or an answer', async () => {
    expect(await all({}, `--token=${TOKEN}`)).toBe(2);
    expect(await all({}, TOKEN)).toBe(2);
    server.who = me;
    const echo: typeof fetch = () =>
      Promise.resolve(Response.json({ error: { message: `no: ${TOKEN}` } }, { status: 401 }));
    expect(await all({ token: TOKEN, fetch: echo })).toBe(1);
    expect(said.join('\n')).toContain('no: [token]');
    expect(said.join('\n')).not.toContain(TOKEN);
  });

  it('comes from the environment of the command', () => {
    put(1);
    const r = spawnSync(
      process.execPath,
      [join(import.meta.dirname, 'import-boards.ts'), 'files', '--server', URL_],
      {
        cwd: dir,
        encoding: 'utf8',
        env: { ...process.env, INIT_CWD: dir, PULSUS_DASH_TOKEN: 'mistyped' },
      },
    );
    expect(r.stdout).toContain('PULSUS_DASH_TOKEN holds no access token');
    expect(r.stdout).not.toContain('mistyped');
    expect(r.status).toBe(2);
  });
});

it('runs as a command of its own', () => {
  put(1);
  const script = join(import.meta.dirname, 'import-boards.ts');
  const r = spawnSync(process.execPath, [script, 'files', '--json'], {
    cwd: dir,
    encoding: 'utf8',
    env: { ...process.env, INIT_CWD: dir },
  });
  expect(r.stderr).toBe('');
  expect(JSON.parse(r.stdout)).toMatchObject({
    boards: [{ title: 'Board 1', key: 'uid:b1', verdicts: { exact: 1 } }],
    failures: 0,
  });
  expect(r.status).toBe(0);
});
