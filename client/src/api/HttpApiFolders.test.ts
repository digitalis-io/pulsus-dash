/** The folder routes of the BFF (#877, `docs/server/boards-api.md`), and what one tab tells another. */
import { QueryClient } from '@tanstack/react-query';
import createClient from 'openapi-fetch';
import { describe, expect, it } from 'vitest';
import { createBoardPrefs, type PrefsMessage } from '../boards/prefs';
import { invalidateBoardFolders } from '../boards/queries';
import { seedWith } from '../test/seeds';
import type { paths } from './gen/schema';
import { HttpApi } from './HttpApi';
import { StubApi } from './StubApi';
import { refusal } from '../shell/tree/text';
import { isUidTaken } from './savedQueries';
import type { ApiError } from './types';

const json = (status: number, body: unknown): Response =>
  new Response(status === 204 ? null : JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });

function client(answer: Response) {
  const sent: { method: string; path: string; body: unknown }[] = [];
  const api = new HttpApi(
    createClient<paths>({
      baseUrl: 'http://localhost',
      fetch: async (r: Request) => {
        const text = await r.text();
        const body: unknown = text === '' ? null : JSON.parse(text);
        sent.push({ method: r.method, path: new URL(r.url).pathname, body });
        return answer;
      },
    }),
  );
  return { api, sent };
}
const BASE = '/api/dash/v1';

describe('HttpApi folders', () => {
  it('sends each change to its route', async () => {
    const folder = { uid: 'f', title: 'F', parent: 'root' };
    const made = client(json(201, folder));
    expect(await made.api.createFolder('demo', 'F', 'root')).toEqual(folder);
    const own = client(json(201, folder));
    await own.api.createFolder('demo', 'F', 'root', 'f');
    expect(own.sent[0]?.body).toEqual({ uid: 'f', title: 'F', parent: 'root' });
    const changed = client(json(200, folder));
    await changed.api.updateFolder('demo', 'f', { parent: 'g' });
    const gone = client(json(200, { boards: 2, folders: 1 }));
    expect(await gone.api.deleteFolder('demo', 'f')).toEqual({ boards: 2, folders: 1 });
    const moved = client(json(204, null));
    await moved.api.moveBoard('demo', 'b', 'f');
    expect([made, changed, gone, moved].map((c) => c.sent[0])).toEqual([
      { method: 'POST', path: `${BASE}/folders`, body: { title: 'F', parent: 'root' } },
      { method: 'PATCH', path: `${BASE}/folders/f`, body: { parent: 'g' } },
      { method: 'DELETE', path: `${BASE}/folders/f`, body: null },
      { method: 'PUT', path: `${BASE}/boards/b/folder`, body: { folder: 'f' } },
    ]);
  });

  it('a move that shows private boards: their number goes, and comes with the question', async () => {
    const folder = { uid: 'f', title: 'F', parent: 'root' };
    const [one, two] = [client(json(204, null)), client(json(200, folder))];
    await one.api.moveBoard('demo', 'b', 'f', false, 1);
    await two.api.updateFolder('demo', 'f', { parent: 'root', shares: 12 });
    expect([one, two].map((c) => c.sent[0]?.body)).toEqual([
      { folder: 'f', shares: 1 },
      { parent: 'root', shares: 12 },
    ]);
    const { api } = client(
      json(409, {
        error: { code: 'conflict', message: 'x', hint: { reason: 'share' } },
        boards: 13,
      }),
    );
    const e = await api.moveBoard('demo', 'b', 'f').catch((x: unknown) => x as ApiError);
    expect(e).toMatchObject({
      kind: 'conflict',
      detail: { hint: { reason: 'share', boards: 13 } },
    });
  });

  it('a refusal has its field and the clashing title', async () => {
    const { api } = client(
      json(400, {
        error: {
          code: 'invalid',
          message: 'request is not valid',
          fields: [{ pointer: '', message_key: 'folders.delete.nameTaken', message: 'taken' }],
          hint: { title: 'Kafka' },
        },
      }),
    );
    const e = await api.deleteFolder('demo', 'f').then(
      () => null,
      (x: unknown) => x as ApiError,
    );
    expect(e?.fields[0]?.messageKey).toBe('folders.delete.nameTaken');
    expect(e?.detail.hint).toEqual({ title: 'Kafka' });
  });

  it('a taken title is a refused field', async () => {
    const { api } = client(
      json(409, {
        error: {
          code: 'conflict',
          message: 'a folder with this title is here already',
          fields: [{ pointer: '/title', message_key: 'folders.title.taken' }],
          hint: { reason: 'title_taken', uid: 'f9' },
        },
      }),
    );
    const e = await api.createFolder('demo', 'Kafka', 'root').catch((x: unknown) => x);
    expect(refusal(e)).toEqual({ at: '/title', text: 'A folder with this name is already here' });
  });
});

it.each([
  [409, { code: 'conflict', message: 'x', hint: { reason: 'uid_taken' } }, 'conflict'],
  [403, { code: 'forbidden', message: 'x' }, 'forbidden'],
])('a create that is refused is no create without an answer: %i', async (status, error, kind) => {
  const { api } = client(json(status, { error }));
  const e: unknown = await api.createFolder('demo', 'F', 'root', 'f').catch((x: unknown) => x);
  expect((e as ApiError).kind).toBe(kind);
  expect(isUidTaken(e)).toBe(status === 409);
});

it('a change of the folders reaches the other tabs, which read the tree again', async () => {
  const ports: ((m: PrefsMessage) => void)[] = [];
  const open = (i: number) => () => ({
    post: (m: PrefsMessage) => {
      ports.forEach((to, j) => {
        if (j !== i) to(m);
      });
    },
    onMessage: (f: (m: PrefsMessage) => void) => {
      ports[i] = f;
    },
    close: () => undefined,
  });
  const [here, there] = [new QueryClient(), new QueryClient()];
  const api = new StubApi(seedWith({}));
  const stop = [here, there].map((qc, i) => createBoardPrefs(api, qc, open(i)).connect());
  there.setQueryData(['boardTree', 'x'], {});
  // Where a deleted board goes, and whether its folder is there.
  there.setQueryData(['deletedBoards', 'x', ''], {});
  await invalidateBoardFolders(here);
  expect(there.getQueryState(['boardTree', 'x'])?.isInvalidated).toBe(true);
  expect(there.getQueryState(['deletedBoards', 'x', ''])?.isInvalidated).toBe(true);
  stop.forEach((f) => {
    f();
  });
});
