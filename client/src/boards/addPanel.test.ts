// unit:add-to-board: a panel is put on a board as it stands on the server, and nothing else of the board changes.
import { describe, expect, it, vi } from 'vitest';
import { StubApi } from '../api/StubApi';
import { ApiError, BoardConflictError, type Board, type BoardSpec } from '../api/types';
import { panel as panelAt } from '../test/boardTestKit';
import { seedWith } from '../test/seeds';
import { BoardAdder, sentMemory, withPanel, type NewPanel } from './addPanel';
import { allPanels } from './editorState';
import { MAX_PANELS } from './spec';

const grid = (x: number, y: number) => ({ x, y, w: 6, h: 8 });
const panel = (id: string, title: string, g: ReturnType<typeof grid>) =>
  panelAt(id, title, 'up', 'line', [g.x, g.y, g.w, g.h]);
const P: NewPanel = {
  title: 'Up',
  query: { lang: 'promql', text: 'up' },
  vis: { kind: 'line', unit: { id: 'bytes' } },
};
const SPEC: BoardSpec = {
  title: 'Shop',
  tags: ['a'],
  time: { from: 'now-6h', to: 'now' },
  panels: [panel('p-1', 'One', grid(0, 0)), panel('p-3', 'Three', grid(6, 0))],
  sections: [
    { id: 's-1', title: 'More', collapsed: true, panels: [panel('p-7', 'Seven', grid(0, 0))] },
  ],
};
const boards = (spec: BoardSpec = SPEC) =>
  new StubApi(
    seedWith({
      boards: [{ uid: 'b', title: spec.title, updatedAt: '2026-11-18T09:30:00.000Z', spec }],
    }),
  );
const specOf = async (api: StubApi) => (await api.getBoard('demo', 'b')).spec;
const adder = (api: StubApi, sent = sentMemory()) => new BoardAdder(api, 'demo', sent);
const lost = () => new ApiError('network', 'lost');

describe('unit:add-to-board a panel on a board', () => {
  it('stands in the first free place, with an id of its own, and all else as it was', () => {
    const r = withPanel(SPEC, P);
    if (!r.ok) throw new Error(r.reason);
    const { panels, ...rest } = r.spec;
    expect({ ...rest, panels: panels.slice(0, 2) }).toEqual(SPEC);
    expect(panels[2]).toEqual({ ...P, id: r.panel, grid: grid(0, 8) });
    expect(allPanels(SPEC).map((x) => x.panel.id)).not.toContain(r.panel);
  });

  it('has several queries in place of one', () => {
    const queries = [
      { ref: 'A' as const, lang: 'promql' as const, text: 'up' },
      { ref: 'B' as const, lang: 'promql' as const, text: 'down' },
    ];
    const r = withPanel(SPEC, { title: 'Both', queries, vis: { kind: 'line' } });
    if (!r.ok) throw new Error(r.reason);
    const made = r.spec.panels[2];
    expect(made).toEqual({
      id: r.panel,
      title: 'Both',
      queries,
      vis: { kind: 'line' },
      grid: grid(0, 8),
    });
  });

  it('a full board takes none', () => {
    const all = Array.from({ length: MAX_PANELS }, (_, i) =>
      panel(`p-${String(i + 1)}`, '', grid((i % 2) * 6, Math.floor(i / 2) * 8)),
    );
    expect(withPanel({ ...SPEC, sections: [], panels: all }, P)).toMatchObject({
      ok: false,
      reason: 'full',
    });
  });

  it('nothing is written on a board of a newer version', () => {
    const newer = { ...SPEC, panels: [{ ...SPEC.panels[0], later: 1 }] } as unknown as BoardSpec;
    expect(withPanel(newer, P)).toMatchObject({ ok: false, reason: 'newer' });
  });

  it('says what of the panel a board doesn’t take', () => {
    const r = withPanel(SPEC, {
      ...P,
      query: { lang: 'promql', text: `up # ${'x'.repeat(17_000)}` },
    });
    expect(r).toMatchObject({
      reason: 'invalid',
      fields: [{ pointer: '/query/text', messageKey: 'board.query.text.tooLong' }],
    });
  });
});

describe('unit:add-to-board saving', () => {
  it('reads the board now, and saves with what it read', async () => {
    const api = boards();
    const save = vi.spyOn(api, 'saveBoard');
    const r = await adder(api).add('b', P);
    if (!r.ok) throw new Error(r.reason);
    expect(save).toHaveBeenCalledTimes(1);
    expect((await specOf(api)).panels.map((p) => p.title)).toEqual(['One', 'Three', 'Up']);
    expect(r.board.spec.panels.at(-1)?.id).toBe(r.panel);
  });

  /** Somebody else changes the board between the read and each of the first `n` saves. */
  const raced = (n: number) => {
    const api = boards();
    const save = api.saveBoard.bind(api);
    let left = n;
    const spy = vi.spyOn(api, 'saveBoard').mockImplementation(async (t, uid, etag, spec) => {
      if (left-- > 0) {
        const head = await api.getBoard(t, uid);
        const more = panel(`p-${String(20 + left)}`, 'Theirs', grid(0, 40 + left * 8));
        const theirs = { ...head.spec, tags: ['b'], panels: [...head.spec.panels, more] };
        await save(t, uid, head.etag, theirs);
      }
      return save(t, uid, etag, spec);
    });
    return { api, spy };
  };

  it('reads it again when somebody else has changed it, and keeps what they did', async () => {
    const { api, spy } = raced(1);
    expect((await adder(api).add('b', P)).ok).toBe(true);
    expect(spy).toHaveBeenCalledTimes(2);
    const spec = await specOf(api);
    expect(spec.tags).toEqual(['b']);
    expect(spec.panels.map((p) => p.title).sort()).toEqual(['One', 'Theirs', 'Three', 'Up']);
  });

  it('only once', async () => {
    const { api, spy } = raced(2);
    expect(await adder(api).add('b', P)).toMatchObject({ ok: false, reason: 'changing' });
    expect(spy).toHaveBeenCalledTimes(2);
    expect((await specOf(api)).panels.map((p) => p.title)).not.toContain('Up');
  });

  /** The next save, or making, arrives and its answer doesn't. */
  const loseAnswer = (api: StubApi, what: 'saveBoard' | 'createBoard' = 'saveBoard') => {
    const real = api[what].bind(api) as (...a: unknown[]) => Promise<never>;
    return vi.spyOn(api, what).mockImplementationOnce(async (...a: unknown[]) => {
      await real(...a);
      throw lost();
    });
  };
  const titles = async (api: StubApi) => (await specOf(api)).panels.map((p) => p.title);

  it('looks when the answer to a save got lost: it is there', async () => {
    const api = boards();
    loseAnswer(api);
    const r = await adder(api).add('b', P);
    if (!r.ok) throw new Error(r.reason);
    expect(await titles(api)).toEqual(['One', 'Three', 'Up']);
    expect(r.board.spec.panels.at(-1)?.id).toBe(r.panel);
    // Somebody who wants it twice adds it anew.
    expect((await adder(api).add('b', P)).ok).toBe(true);
    expect((await titles(api)).filter((t) => t === 'Up')).toHaveLength(2);
  });

  it('looks, and it isn’t there', async () => {
    const api = boards();
    vi.spyOn(api, 'saveBoard').mockRejectedValueOnce(lost());
    expect(await adder(api).add('b', P)).toMatchObject({ ok: false, reason: 'failed' });
  });

  /** The save arrives, its answer and the look after it don't. */
  const inTheDark = async (api: StubApi, sent = sentMemory()) => {
    loseAnswer(api);
    const read = api.getBoard.bind(api);
    let n = 0;
    const spy = vi
      .spyOn(api, 'getBoard')
      .mockImplementation((...a) => (n++ === 0 ? read(...a) : Promise.reject(lost())));
    const r = await adder(api, sent).add('b', P);
    spy.mockRestore();
    return r;
  };

  it('says so when it can’t look either, and another dialog knows what was sent', async () => {
    const api = boards();
    const sent = sentMemory();
    expect(await inTheDark(api, sent)).toMatchObject({ ok: false, reason: 'unknown' });
    expect((await adder(api, sent).add('b', P)).ok).toBe(true);
    expect((await titles(api)).filter((t) => t === 'Up')).toHaveLength(1);
    // What came of it is known: once more is once more.
    expect((await adder(api, sent).add('b', P)).ok).toBe(true);
    expect((await titles(api)).filter((t) => t === 'Up')).toHaveLength(2);
  });

  it('gives the panel that had arrived the title asked for since', async () => {
    const api = boards();
    const sent = sentMemory();
    await inTheDark(api, sent);
    const r = await adder(api, sent).add('b', { ...P, title: 'Right' });
    expect(r.ok).toBe(true);
    expect(await titles(api)).toEqual(['One', 'Three', 'Right']);
  });

  it('another query is another panel', async () => {
    const api = boards();
    const sent = sentMemory();
    await inTheDark(api, sent);
    const other: NewPanel = { ...P, title: 'Down', query: { lang: 'promql', text: 'down' } };
    expect((await adder(api, sent).add('b', other)).ok).toBe(true);
    expect(await titles(api)).toEqual(['One', 'Three', 'Up', 'Down']);
  });

  it('a save that lands after the next one has read the board adds nothing twice', async () => {
    const api = boards();
    const save = api.saveBoard.bind(api);
    let late = (): Promise<unknown> => Promise.resolve();
    const spy = vi.spyOn(api, 'saveBoard');
    spy.mockImplementationOnce((...a) => {
      late = () => save(...a);
      return Promise.reject(lost());
    });
    const a = adder(api);
    expect(await a.add('b', P)).toMatchObject({ reason: 'failed' });
    spy.mockImplementationOnce(async (...x) => {
      await late();
      return save(...x);
    });
    expect((await a.add('b', P)).ok).toBe(true);
    expect((await titles(api)).filter((t) => t === 'Up')).toHaveLength(1);
  });

  /** Somebody changes the board on its own page. */
  const byHand = async (api: StubApi, f: (s: BoardSpec) => BoardSpec) => {
    const head = await api.getBoard('demo', 'b');
    await api.saveBoard('demo', 'b', head.etag, f(head.spec));
  };
  const fail = (api: StubApi, what: 'saveBoard' | 'createBoard' = 'saveBoard') =>
    vi.spyOn(api, what).mockRejectedValueOnce(lost());

  it('each panel has an id that nobody else can get, on a new board too', async () => {
    const api = boards();
    const a = adder(api);
    const ids: string[] = [];
    for (const r of [await a.add('b', P), await a.add('b', P), await a.create('New', 'root', P)])
      if (r.ok) ids.push(r.panel);
    expect(new Set(ids).size).toBe(3);
    for (const id of ids) expect(id).toMatch(/^q-[0-9a-f]{32}$/);
  });

  it('a second try keeps the id, and is forgotten once it succeeds', async () => {
    const api = boards();
    const sent = sentMemory();
    const save = fail(api);
    expect(await adder(api, sent).add('b', P)).toMatchObject({ reason: 'failed' });
    const second = await adder(api, sent).add('b', P);
    if (!second.ok) throw new Error(second.reason);
    expect(save.mock.calls.map((c) => c[3]?.panels.at(-1)?.id)).toEqual([
      second.panel,
      second.panel,
    ]);
    const third = await adder(api, sent).add('b', P);
    expect(third).toMatchObject({ ok: true });
    expect(third).not.toMatchObject({ panel: second.panel });
    expect(await titles(api)).toEqual(['One', 'Three', 'Up', 'Up']);
    expect((await adder(api, sent).add('b', { ...P, title: 'Second' })).ok).toBe(true);
    expect(await titles(api)).toEqual(['One', 'Three', 'Up', 'Up', 'Second']);
  });

  it('a new board after one that failed and one that was made is another one', async () => {
    const api = boards();
    const a = adder(api);
    fail(api, 'createBoard');
    expect(await a.create('New', 'root', P)).toMatchObject({ reason: 'maybe' });
    expect((await a.create('New', 'root', P)).ok).toBe(true);
    expect((await a.create('New', 'root', { ...P, title: 'Second' })).ok).toBe(true);
    expect(await count(api, 'New')).toBe(2);
  });

  it('the same panel of somebody else is theirs', async () => {
    const api = boards();
    const a = adder(api);
    fail(api);
    await a.add('b', P);
    await byHand(api, (s) => {
      const r = withPanel(s, { ...P, title: 'Theirs' });
      if (!r.ok) throw new Error(r.reason);
      // As the board's own page numbers them.
      const panels = r.spec.panels.map((x) => (x.id === r.panel ? { ...x, id: 'p-8' } : x));
      return { ...r.spec, panels };
    });
    expect((await a.add('b', { ...P, title: 'Mine' })).ok).toBe(true);
    expect(await titles(api)).toEqual(['One', 'Three', 'Theirs', 'Mine']);
  });

  it('a title given by hand since stays, and so does what else was changed', async () => {
    const api = boards();
    const sent = sentMemory();
    await inTheDark(api, sent);
    await byHand(api, (s) => ({
      ...s,
      panels: s.panels.map((x) => (x.title === 'Up' ? { ...x, title: 'By hand' } : x)),
    }));
    expect((await adder(api, sent).add('b', P)).ok).toBe(true);
    expect(await titles(api)).toEqual(['One', 'Three', 'By hand']);
  });

  it('a new title for a panel that had arrived changes nothing else of it', async () => {
    const api = boards();
    const sent = sentMemory();
    await inTheDark(api, sent);
    await byHand(api, (s) => ({
      ...s,
      panels: s.panels.map((x) => (x.title === 'Up' ? { ...x, vis: { kind: 'bars' } } : x)),
    }));
    expect((await adder(api, sent).add('b', { ...P, title: 'Right' })).ok).toBe(true);
    const mine = (await specOf(api)).panels.slice(2);
    expect(mine).toMatchObject([{ title: 'Right', vis: { kind: 'bars' } }]);
  });

  it('a board of that name and query that somebody else made is theirs', async () => {
    const api = boards();
    const a = adder(api);
    fail(api, 'createBoard');
    await a.create('New', 'root', P);
    const theirs = await adder(api).create('New', 'personal', P);
    if (!theirs.ok) throw new Error(theirs.reason);
    const mine = await a.create('New', 'root', P);
    if (!mine.ok) throw new Error(mine.reason);
    expect(mine.board.uid).not.toBe(theirs.board.uid);
    expect(await count(api, 'New')).toBe(2);
  });

  it.each([
    ['notFound', 'gone'],
    ['forbidden', 'denied'],
    ['network', 'failed'],
  ] as const)('%s: %s', async (code, reason) => {
    const api = boards();
    vi.spyOn(api, 'saveBoard').mockRejectedValue(new ApiError(code, 'x'));
    expect(await adder(api).add('b', P)).toMatchObject({ ok: false, reason });
  });

  it('a board that is gone when it is read', async () => {
    expect(await adder(boards()).add('nope', P)).toMatchObject({ ok: false, reason: 'gone' });
  });

  const count = async (api: StubApi, title: string) =>
    (await api.getBoardTree('demo')).boards.filter((b) => b.title === title).length;

  it('looks for a new one when the answer got lost', async () => {
    const api = boards();
    loseAnswer(api, 'createBoard');
    const r = await adder(api).create('New', 'personal', P);
    if (!r.ok) throw new Error(r.reason);
    expect(r.board.title).toBe('New');
    expect(await count(api, 'New')).toBe(1);
  });

  it('a new one that isn’t there may still come, and is looked for before it is made again', async () => {
    const api = boards();
    const make = api.createBoard.bind(api);
    let late = (): Promise<unknown> => Promise.resolve();
    vi.spyOn(api, 'createBoard').mockImplementationOnce((...a) => {
      late = () => make(...a);
      return Promise.reject(lost());
    });
    const sent = sentMemory();
    expect(await adder(api, sent).create('New', 'root', P)).toMatchObject({ reason: 'maybe' });
    await late();
    expect((await adder(api, sent).create('New', 'root', { ...P, title: 'Right' })).ok).toBe(true);
    expect(await count(api, 'New')).toBe(1);
    const { boards: all } = await api.getBoardTree('demo');
    const made = await api.getBoard('demo', all.find((b) => b.title === 'New')?.uid ?? '');
    expect(made.spec.panels.map((p) => p.title)).toEqual(['Right']);
    // Another one of that name is made when it is asked for.
    expect((await adder(api, sent).create('New', 'root', P)).ok).toBe(true);
    expect(await count(api, 'New')).toBe(2);
  });

  it('says that it was made after all when another name or place is asked for since', async () => {
    const api = boards();
    const make = api.createBoard.bind(api);
    let late = (): Promise<unknown> => Promise.resolve();
    vi.spyOn(api, 'createBoard').mockImplementationOnce((...a) => {
      late = () => make(...a);
      return Promise.reject(lost());
    });
    const a = adder(api);
    await a.create('New', 'root', P);
    await late();
    expect(await a.create('Newer', 'root', P)).toMatchObject({ reason: 'made', text: 'New' });
    expect(await count(api, 'Newer')).toBe(0);
    expect((await a.create('Newer', 'root', P)).ok).toBe(true);
  });

  it('a board of that name from before isn’t taken for the new one', async () => {
    const api = boards();
    expect((await adder(api).create('New', 'root', P)).ok).toBe(true);
    vi.spyOn(api, 'createBoard').mockRejectedValueOnce(lost());
    expect(await adder(api).create('New', 'root', P)).toMatchObject({ reason: 'maybe' });
  });

  it('the folder of a new one was deleted meanwhile', async () => {
    const r = await adder(boards()).create('New', 'gone', P);
    expect(r).toMatchObject({ reason: 'invalid', own: [{ pointer: '/folder' }] });
  });

  it('a board that may no longer be read', async () => {
    const api = boards();
    vi.spyOn(api, 'getBoard').mockRejectedValue(new ApiError('forbidden', 'x'));
    expect(await adder(api).add('b', P)).toMatchObject({ reason: 'denied' });
  });

  it('a new one has the panel from the start, in the folder that was chosen', async () => {
    const api = boards();
    const create = vi.spyOn(api, 'createBoard');
    const r = await adder(api).create('Fresh', 'personal', P);
    if (!r.ok) throw new Error(r.reason);
    expect(create.mock.calls.map((c) => [c[0], c[2]])).toEqual([['demo', 'personal']]);
    expect(r.board.spec).toEqual({
      title: 'Fresh',
      panels: [{ ...P, id: r.panel, grid: grid(0, 0) }],
      sections: [],
    });
  });

  it('a new one without a name', async () => {
    expect(await adder(boards()).create('', 'root', P)).toMatchObject({
      reason: 'invalid',
      fields: [],
      own: [{ pointer: '/title' }],
    });
  });

  it('a conflict brings the board as it is now', async () => {
    const api = boards();
    const head: Board = await api.getBoard('demo', 'b');
    const spy = vi
      .spyOn(api, 'saveBoard')
      .mockRejectedValueOnce(new BoardConflictError({ ...head, etag: '9' }));
    await adder(api).add('b', P);
    expect(spy.mock.calls.map((c) => c[2])).toEqual([head.etag, '9']);
  });
});
