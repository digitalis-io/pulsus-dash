import { describe, expect, it, vi } from 'vitest';
import { createSessionGate, USER_HEADER, type SessionEnd } from './sessionGate';

const refused = (reason: string): Response =>
  new Response(
    JSON.stringify({ error: { code: 'unauthenticated', message: '', hint: { reason } } }),
    {
      status: 401,
      headers: { 'Content-Type': 'application/json' },
    },
  );
const ok = (): Response => new Response('{}', { status: 200 });

interface Sent {
  readonly url: string;
  readonly user: string | null;
  readonly body: string;
}

/** A gate over `answers`, one per request that reaches the server; then 200. */
function gate(...answers: Response[]) {
  const sent: Sent[] = [];
  const shut: SessionEnd[] = [];
  const users: string[] = [];
  const g = createSessionGate(
    { onShut: (why) => shut.push(why), onUser: (u) => users.push(u) },
    async (r) => {
      sent.push({ url: r.url, user: r.headers.get(USER_HEADER), body: await r.text() });
      return answers.shift() ?? ok();
    },
  );
  return { g, sent, shut, users };
}

const get = (path = '/api/x', signal?: AbortSignal): Request =>
  new Request(`http://localhost${path}`, signal === undefined ? {} : { signal });
const put = (body: string): Request =>
  new Request('http://localhost/api/board', {
    method: 'PUT',
    body,
    headers: { 'If-Match': '"3"' },
  });

/** What a promise is after some time: its value, or 'waits'. */
async function after<T>(p: Promise<T>, ms = 400): Promise<T | 'waits'> {
  return Promise.race([p, new Promise<'waits'>((r) => setTimeout(r, ms, 'waits'))]);
}

describe('unit:session-gate', () => {
  it('passes on the version of every answer, whatever its status', async () => {
    const heard: (string | null)[] = [];
    const answers = [200, 304, 409].map(
      (status) =>
        new Response(null, { status, headers: { 'X-Pulsus-Version': `v${String(status)}` } }),
    );
    const g = createSessionGate(
      { onShut: vi.fn(), onUser: vi.fn(), onVersion: (v) => heard.push(v) },
      () => Promise.resolve(answers.shift() ?? ok()),
    );
    for (let i = 0; i < 4; i++) await g.fetch(get());
    expect(heard).toEqual(['v200', 'v304', 'v409', null]);
  });

  it('sends the body as text at each attempt, never a stream of a clone', async () => {
    const clone = vi.spyOn(Request.prototype, 'clone');
    const { g, sent } = gate(refused('signed_out'));
    await g.fetch(put('{"a":1}'));
    expect(sent.map((s) => s.body)).toEqual(['{"a":1}', '{"a":1}']);
    expect(clone).not.toHaveBeenCalled();
    clone.mockRestore();
  });

  it('a call without a body gets none, and keeps its method and headers', async () => {
    const seen: Request[] = [];
    const g = createSessionGate({ onShut: vi.fn(), onUser: vi.fn() }, (r) => {
      seen.push(r);
      return Promise.resolve(ok());
    });
    await g.fetch(
      new Request('http://localhost/api/x', { method: 'DELETE', headers: { 'If-Match': '"3"' } }),
    );
    await g.fetch(put('{}'));
    expect(
      seen.map((r) => [r.method, r.headers.get('If-Match'), r.headers.get('Content-Type')]),
    ).toEqual([
      ['DELETE', '"3"', null],
      ['PUT', '"3"', 'text/plain;charset=UTF-8'],
    ]);
  });

  it('names the user of the page, once it is known', async () => {
    const { g, sent, users } = gate();
    await g.fetch(get());
    g.become('ada');
    await g.fetch(get());
    expect(sent.map((s) => s.user)).toEqual([null, 'ada']);
    expect(users).toEqual(['ada']);
    expect(g.user()).toBe('ada');
  });

  it('tries once more: another tab may just have changed the password', async () => {
    const { g, sent, shut } = gate(refused('signed_out'));
    expect((await g.fetch(put('{"a":1}'))).status).toBe(200);
    expect(sent.map((s) => s.body)).toEqual(['{"a":1}', '{"a":1}']);
    expect(shut).toEqual([]);
  });

  it('holds what is refused, and sends it once, whole, when the gate opens', async () => {
    const { g, sent, shut } = gate(refused('user_changed'), refused('user_changed'));
    g.become('ada');
    const save = g.fetch(put('{"title":"Mine"}'));
    expect(await after(save)).toBe('waits');
    expect(shut).toEqual(['user_changed']);
    expect(g.isShut()).toBe(true);
    // What is asked meanwhile doesn't reach the server.
    const later = g.fetch(get('/api/later'));
    expect(await after(later, 50)).toBe('waits');
    expect(sent).toHaveLength(2);

    g.open();
    expect((await save).status).toBe(200);
    expect((await later).status).toBe(200);
    expect(sent.slice(2).sort((a, b) => (a.url < b.url ? -1 : 1))).toEqual([
      { url: 'http://localhost/api/board', user: 'ada', body: '{"title":"Mine"}' },
      { url: 'http://localhost/api/later', user: 'ada', body: '' },
    ]);
  });

  it('sends the held calls as whoever took the page over', async () => {
    const { g, sent } = gate(refused('signed_out'), refused('signed_out'));
    g.become('local');
    const save = g.fetch(put('{}'));
    await after(save);
    g.become('ada');
    g.open();
    await save;
    expect(sent.at(-1)?.user).toBe('ada');
  });

  it('shuts again when the session ends again', async () => {
    const no = (): Response => refused('signed_out');
    const { g, shut } = gate(no(), no(), no(), no());
    const call = g.fetch(get());
    await after(call);
    g.open();
    expect(await after(call)).toBe('waits');
    expect(shut).toHaveLength(2);
    g.open();
    expect((await call).status).toBe(200);
  });

  it('shuts once for many calls', async () => {
    const { g, shut } = gate(...Array.from({ length: 20 }, () => refused('signed_out')));
    const calls = Array.from({ length: 10 }, () => g.fetch(get()));
    await after(Promise.all(calls));
    expect(shut).toHaveLength(1);
    g.open();
    expect((await Promise.all(calls)).map((r) => r.status)).toEqual(Array(10).fill(200));
  });

  it('a held call that is aborted ends, and is never sent', async () => {
    const { g, sent } = gate(refused('signed_out'), refused('signed_out'));
    const c = new AbortController();
    const call = g.fetch(get('/api/x', c.signal));
    await after(call);
    c.abort();
    await expect(call).rejects.toMatchObject({ name: 'AbortError' });
    g.open();
    await after(Promise.resolve(), 20);
    expect(sent).toHaveLength(2);
  });

  it('leaves every other answer to its caller', async () => {
    for (const r of [
      new Response('no json', { status: 401 }),
      new Response('{"error":{"code":"unauthorized"}}', { status: 401 }),
      new Response('{"error":{"code":"forbidden"}}', { status: 403 }),
      new Response('', { status: 503 }),
    ]) {
      const { g, shut } = gate(r);
      expect(await g.fetch(get())).toBe(r);
      expect(shut).toEqual([]);
    }
  });

  it('a lost connection stays a lost connection', async () => {
    const g = createSessionGate({ onShut: vi.fn(), onUser: vi.fn() }, () =>
      Promise.reject(new TypeError('failed to fetch')),
    );
    await expect(g.fetch(get())).rejects.toThrow('failed to fetch');
  });

  it('after a sign-out nothing is sent, and nothing under way is answered', async () => {
    let answer: (r: Response) => void = () => undefined;
    const send = vi.fn(() => new Promise<Response>((resolve) => (answer = resolve)));
    const onShut = vi.fn();
    const g = createSessionGate({ onShut, onUser: vi.fn() }, send);
    const early = g.fetch(get());
    await vi.waitFor(() => {
      expect(send).toHaveBeenCalledOnce();
    });
    g.end();
    answer(ok());
    const late = g.fetch(get());
    g.shut('signed_out');
    expect(await after(early, 50)).toBe('waits');
    expect(await after(late, 50)).toBe('waits');
    expect(send).toHaveBeenCalledOnce();
    expect(onShut).not.toHaveBeenCalled();
  });

  it('the time limit of a call is that of its sending, not of the time it is held', async () => {
    const signals: AbortSignal[] = [];
    let back = false;
    const g = createSessionGate({ onShut: vi.fn(), onUser: vi.fn() }, (r) => {
      signals.push(r.signal);
      return Promise.resolve(back ? ok() : refused('signed_out'));
    });
    const held = g.fetch(put('{}'), 60);
    expect(await after(held)).toBe('waits');
    back = true;
    g.open();
    expect(await after(held)).toMatchObject({ status: 200 });
    // Those of before ran out long ago; the call went out with a new one.
    expect(signals.at(0)?.aborted).toBe(true);
    expect(signals.at(-1)).not.toBe(signals.at(0));
  });
});
