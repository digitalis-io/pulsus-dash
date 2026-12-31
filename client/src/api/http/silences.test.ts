/** `unit:silence-http`: a list brings the server's clock, and a search over values is the server's. */
import createClient from 'openapi-fetch';
import { describe, expect, it } from 'vitest';
import type { paths } from '../gen/schema';
import { HttpSilences } from './silences';

function answering(body: object, headers: Record<string, string> = {}) {
  const asked: string[] = [];
  const client = createClient<paths>({
    baseUrl: 'http://bff.test',
    fetch: (r) => {
      asked.push(new URL(r.url).search);
      return Promise.resolve(Response.json(body, { headers }));
    },
  });
  return { api: new HttpSilences(client), asked };
}

describe('silences over HTTP', () => {
  it('a list says what time the server had, when it says so', async () => {
    const dated = answering({ items: [] }, { Date: 'Thu, 19 Nov 2026 13:03:00 GMT' });
    expect(await dated.api.list({})).toEqual({ items: [], at: Date.UTC(2026, 10, 19, 13, 3) });
    expect(await answering({ items: [] }).api.list({})).toEqual({ items: [] });
  });

  it('asks for the values with a text in them', async () => {
    const { api, asked } = answering({ items: [], truncated: false });
    await api.labels('host', undefined, 'web');
    await api.labels();
    expect(asked).toEqual(['?name=host&q=web', '']);
  });
});
