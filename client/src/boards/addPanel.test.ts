// unit:add-to-board: a panel is put on a board as it stands on the server, and nothing else of the board changes.
import { describe, expect, it, vi } from 'vitest';
import { StubApi } from '../api/StubApi';
import { ApiError, BoardConflictError, type Board, type BoardSpec } from '../api/types';
import { panel as panelAt } from '../test/boardTestKit';
import { seedWith } from '../test/seeds';
import { BoardAdder, withPanel, type NewPanel } from './addPanel';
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
const adder = (api: StubApi) => new BoardAdder(api, 'demo');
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

  it('adds one panel when the answer to a save got lost and it is sent again', async () => {
    const api = boards();
    const save = api.saveBoard.bind(api);
    vi.spyOn(api, 'saveBoard').mockImplementationOnce(async (...a) => {
      await save(...a);
      throw lost();
    });
    const a = adder(api);
    expect(await a.add('b', P)).toMatchObject({ ok: false, reason: 'failed' });
    const again = await a.add('b', P);
    expect(again.ok).toBe(true);
    expect((await specOf(api)).panels.filter((p) => p.title === 'Up')).toHaveLength(1);
    // Somebody who wants it twice adds it anew.
    expect((await adder(api).add('b', P)).ok).toBe(true);
    expect((await specOf(api)).panels.filter((p) => p.title === 'Up')).toHaveLength(2);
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
