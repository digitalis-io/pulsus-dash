/** `unit:board-history-http`: what the client asks for a page of a board's history, and a board that isn't there. */
import createClient from 'openapi-fetch';
import { describe, expect, it } from 'vitest';
import type { paths } from '../gen/schema';
import { HttpBoardHistory } from './boardHistory';

function answering(status: number, body: object) {
  const asked: string[] = [];
  const client = createClient<paths>({
    baseUrl: 'http://bff.test',
    fetch: (r) => {
      const { pathname, search } = new URL(r.url);
      asked.push(pathname + search);
      return Promise.resolve(Response.json(body, { status }));
    },
  });
  return { api: new HttpBoardHistory(client), asked };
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
});
