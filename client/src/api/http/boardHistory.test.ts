/** `unit:board-history-http`: what the client asks for a page of a board's history, and a board that isn't there. */
import createClient from 'openapi-fetch';
import { describe, expect, it } from 'vitest';
import type { paths } from '../gen/schema';
import { BoardConflictError } from '../types';
import { HttpBoardHistory } from './boardHistory';

function answering(status: number, body: object) {
  const asked: string[] = [];
  const sent: { readonly etag: string | null; readonly body: unknown }[] = [];
  const client = createClient<paths>({
    baseUrl: 'http://bff.test',
    fetch: async (r) => {
      const { pathname, search } = new URL(r.url);
      asked.push(pathname + search);
      if (r.method === 'POST') sent.push({ etag: r.headers.get('If-Match'), body: await r.json() });
      return Response.json(body, { status });
    },
  });
  return { api: new HttpBoardHistory(client), asked, sent };
}

describe('the history of a board over HTTP', () => {
  it('asks for the newest versions, then for those before one', async () => {
    const page = { board: {}, items: [], events: [], more: false };
    const { api, asked } = answering(200, page);
    expect(await api.list('b 1')).toEqual(page);
    await api.list('b 1', 51);
    expect(asked).toEqual([
      '/api/dash/v1/boards/b%201/versions',
      '/api/dash/v1/boards/b%201/versions?before=51',
    ]);
  });

  it('a board that isn’t there is refused as not found', async () => {
    const { api } = answering(404, { error: { code: 'not_found', message: 'board not found' } });
    await expect(api.list('x')).rejects.toMatchObject({ kind: 'notFound' });
  });

  const board = {
    uid: 'b',
    title: 'B',
    version: 4,
    etag: '9',
    updated_at: '',
    updated_by: { kind: 'user', name: 'Ben' },
  };
  const spec = { title: 'B', panels: [], sections: [] };

  it('restores with the mark of the board last read, and a body though it is empty', async () => {
    const { api, asked, sent } = answering(200, { board: { ...board, spec }, changed: true });
    const r = await api.restore('b', 2, '8', {});
    expect(r).toMatchObject({ changed: true, board: { version: 4, etag: '9' } });
    await api.restore('b', 2, '8', { message: 'why', showPrivate: true });
    await api.previewRestore('b', 2);
    expect(new Set(asked)).toEqual(new Set(['/api/dash/v1/boards/b/versions/2/restore']));
    expect(sent).toEqual([
      { etag: '"8"', body: {} },
      { etag: '"8"', body: { message: 'why', showPrivate: true } },
    ]);
  });

  it('tells a save meanwhile from the other refusals', async () => {
    const error = { code: 'conflict', message: 'x' };
    const saved = answering(409, { error, current: { ...board, spec } });
    await expect(saved.api.restore('b', 2, '8', {})).rejects.toBeInstanceOf(BoardConflictError);
    const hint = { reason: 'private' };
    const other = answering(409, { error: { ...error, hint } });
    const e: unknown = await other.api.restore('b', 2, '8', {}).catch((x: unknown) => x);
    expect(e).not.toBeInstanceOf(BoardConflictError);
    expect(e).toMatchObject({ kind: 'conflict', detail: { hint } });
  });

  it('lists the deleted boards by a part of the title, and brings one back with a body', async () => {
    const { api, asked, sent } = answering(200, { items: [] });
    await api.deleted('');
    await api.deleted('a b', 'c1');
    await api.bringBack('b 1', {});
    await api.bringBack('b', { folder: 'f', showPrivate: true });
    expect(asked).toEqual([
      '/api/dash/v1/deleted-boards',
      '/api/dash/v1/deleted-boards?q=a%20b&cursor=c1',
      '/api/dash/v1/deleted-boards/b%201/restore',
      '/api/dash/v1/deleted-boards/b/restore',
    ]);
    expect(sent.map((x) => x.body)).toEqual([{}, { folder: 'f', showPrivate: true }]);
  });
});
