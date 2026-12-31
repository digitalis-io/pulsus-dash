// unit:saved-once (SRF-083): a query that is sent again is there once, and nobody's change is written over.
import { describe, expect, it, vi } from 'vitest';
import type { SavedQuerySpec } from '../../api/savedQueries';
import { StubSavedQueries, type StubPerson } from '../../api/stub/savedQueries';
import { ApiError } from '../../api/types';
import { currentOf } from '../../api/savedQueries';
import { NewQuery } from './newQuery';
import { Changes } from './saving';

const ME: StubPerson = { id: 'me', author: { kind: 'user', name: 'Me' } };
const LEE: StubPerson = { id: 'lee', author: { kind: 'user', name: 'Lee' } };
const spec = (text: string): SavedQuerySpec => ({ lang: 'promql', queries: [{ ref: 'A', text }] });
const asked = (text: string, area: 'personal' | 'shared' = 'shared') => ({
  title: 'T',
  area,
  spec: spec(text),
});
const isStale = (e: unknown): boolean => currentOf(e) !== null;
const lost = new ApiError('network', 'lost');

function store() {
  let now = 1000;
  const s = new StubSavedQueries(() => ++now, ME, true);
  /** Does the next one that isn't refused, and loses its answer. */
  const lose = (what: 'create' | 'update'): void => {
    const real = s[what].bind(s) as (...a: unknown[]) => Promise<never>;
    const spy = vi.spyOn(s, what).mockImplementation(async (...a: unknown[]) => {
      await real(...a);
      spy.mockRestore();
      throw lost;
    });
  };
  const all = async () =>
    (await s.list('promql')).items.map((q) => `${q.area} ${q.text} ${q.etag}`);
  return { s, lose, all };
}

describe('unit:saved-once', () => {
  it('sent again as it was, it is the one that is there', async () => {
    const { s, lose, all } = store();
    const q = new NewQuery();
    lose('create');
    await expect(q.save(s, asked('a'))).rejects.toBe(lost);
    const update = vi.spyOn(s, 'update');
    expect((await q.save(s, asked('a'))).spec).toEqual(spec('a'));
    expect(await all()).toHaveLength(1);
    expect(update).not.toHaveBeenCalled();
  });

  it('changed before it is sent again, it becomes that, however many answers are lost', async () => {
    const { s, lose, all } = store();
    const q = new NewQuery();
    lose('create');
    await expect(q.save(s, asked('a'))).rejects.toBe(lost);
    lose('update');
    await expect(q.save(s, asked('b', 'personal'))).rejects.toBe(lost);
    expect(await q.save(s, asked('c', 'personal'))).toMatchObject({ area: 'personal' });
    expect(await all()).toEqual([expect.stringMatching(/^personal c /)]);
  });

  it.each(['changes', 'takes', 'deletes'])(
    'somebody %s it meanwhile: theirs stays',
    async (what) => {
      const { s, lose, all } = store();
      const q = new NewQuery();
      lose('create');
      await expect(q.save(s, asked('a'))).rejects.toBe(lost);
      const [{ uid, etag } = { uid: '', etag: '' }] = (await s.list('promql')).items;
      s.person = LEE;
      if (what === 'changes') await s.update(uid, etag, { spec: spec('theirs') });
      else if (what === 'takes') await s.update(uid, etag, { area: 'personal' });
      else await s.remove(uid, etag);
      s.person = ME;
      await q.save(s, asked('a'));
      expect((await all()).sort()).toEqual([
        expect.stringMatching(/^shared a /),
        ...(what === 'changes' ? [expect.stringMatching(/^shared theirs /) as string] : []),
      ]);
      s.person = LEE;
      if (what === 'takes') expect((await s.get(uid)).area).toBe('personal');
    },
  );

  it('a change that was done already is no refusal; one of somebody else is', async () => {
    const { s } = store();
    const { uid, etag } = await s.create({ uid: 'x', ...asked('a') });
    const done = await s.update(uid, etag, { spec: spec('b') });
    const c = new Changes();
    expect((await c.change(s, uid, etag, { spec: spec('b') })).q).toEqual(done);
    await expect(new Changes().change(s, uid, etag, { spec: spec('c') })).rejects.toSatisfy(
      isStale,
    );
    // The title that was asked for isn't there: it isn't done.
    await expect(
      new Changes().change(s, uid, etag, { title: 'Other', spec: spec('b') }),
    ).rejects.toSatisfy(isStale);
    expect(await s.get(uid)).toEqual(done);
  });

  it('a change that was lost, then another one: it goes on from what was sent', async () => {
    const { s, lose } = store();
    const { uid, etag } = await s.create({ uid: 'x', ...asked('a') });
    const c = new Changes();
    for (const text of ['b', 'c']) {
      lose('update');
      await expect(c.change(s, uid, etag, { spec: spec(text) })).rejects.toBe(lost);
    }
    expect((await c.change(s, uid, etag, { spec: spec('d') })).q.spec).toEqual(spec('d'));
  });

  it.each([
    ['the query', { spec: spec('theirs') }],
    ['the name', { title: 'Theirs' }],
  ])('after a lost one somebody changed %s: refused, theirs stays', async (_what, theirs) => {
    const { s, lose } = store();
    const { uid, etag } = await s.create({ uid: 'x', ...asked('a') });
    const c = new Changes();
    lose('update');
    await expect(c.change(s, uid, etag, asked('b'))).rejects.toBe(lost);
    s.person = LEE;
    const now = await s.update(uid, (await s.get(uid)).etag, theirs);
    s.person = ME;
    await expect(c.change(s, uid, etag, { ...asked('c'), title: 'Mine' })).rejects.toSatisfy(
      isStale,
    );
    expect(await s.get(uid)).toEqual(now);
  });

  it('what wasn’t sent is nobody’s to write over', async () => {
    const { s, lose } = store();
    const { uid, etag } = await s.create({ uid: 'x', ...asked('a') });
    const c = new Changes();
    lose('update');
    // Only the query was sent: a name may be somebody else's since.
    await expect(c.change(s, uid, etag, { spec: spec('b') })).rejects.toBe(lost);
    await expect(c.change(s, uid, etag, { ...asked('c'), title: 'Mine' })).rejects.toSatisfy(
      isStale,
    );
    // Unless it is known how it was.
    lose('update');
    const { etag: at } = await s.get(uid);
    await expect(
      c.change(s, uid, at, { spec: spec('d') }, { title: 'T', area: 'shared' }),
    ).rejects.toBe(lost);
    expect((await c.change(s, uid, at, { ...asked('e'), title: 'Mine' })).q).toMatchObject({
      title: 'Mine',
      spec: spec('e'),
    });
  });
});
