/**
 * unit:saved-traces (SRF-083, T09-022): what saved queries have of their own on the page that finds traces: what its rows are by, a
 * selection that isn't saved, and a text that means all requests. The rest is as on every page (`dialogs`, `SavedLine`, `late`).
 */
import { screen, waitFor, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { installResizeObserver } from '../../../test/fakeResizeObserver';
import {
  all,
  etagOf,
  inLine,
  nameIn,
  noDialog,
  openOne,
  openPage,
  openSave,
  save,
  savedApi,
  shows,
  says,
  specOf,
  textOf,
  typeIn,
  undo,
} from '../../../test/savedKit';
import { START } from '../../traces/find/asks';

vi.mock('../../../editor/traceqlEditor', () => import('../../../test/fakeTraceqlEditor'));

beforeEach(() => {
  localStorage.clear();
  installResizeObserver();
});

const FAILED = '{ resource.service.name = "cart" && status = error }';
const at = (h: number, m: number) => Date.UTC(2026, 10, 18, h, m);
const SEL = `&sel=${[at(14, 0), at(14, 10), 1e9, 2e9].join(',')}`;
const NOT_SAVED = 'The selected time and durations aren’t saved.';
const HINT = ' To keep the durations, press “Add duration to the query” first.';

describe('unit:saved-traces', () => {
  it('saves what the rows are by, and offers the conditions in words', async () => {
    const s = await savedApi();
    const p = await openPage('traceql', s, FAILED, '&by=resource.service.name');
    const d = await openSave(p.user);
    expect(nameIn(d)).toHaveValue('service.name is cart, failed');
    expect(within(d).getByText('Rows by resource.service.name')).toBeInTheDocument();
    expect(within(d).queryByText(new RegExp(NOT_SAVED))).toBeNull();
    await save(p.user, d);
    await noDialog();
    await says('service.name is cart, failed · Personal');
    const [q] = (await s.store.list('traceql')).items;
    expect((await s.store.get(q?.uid ?? '')).spec).toEqual(
      specOf('traceql', FAILED, { traces: { by: 'resource.service.name' } }),
    );
  });

  it.each([
    ['', FAILED, SEL, NOT_SAVED + HINT],
    [' of two steps', '{ name = "a" } && { name = "b" }', SEL, NOT_SAVED],
    [' out of the time range', FAILED, '&sel=1,2,3,4', NOT_SAVED],
  ])('says before it saves that a selection isn’t%s', async (_, text, sel, words) => {
    const s = await savedApi();
    const p = await openPage('traceql', s, text, sel);
    // The hint names a button only where there is one.
    await screen.findByRole('button', { name: 'Drop the selection' });
    const button = screen.queryByRole('button', { name: 'Add duration to the query' });
    expect(button !== null).toBe(words.endsWith(HINT));
    const d = await openSave(p.user);
    expect(within(d).getByText(words)).toBeInTheDocument();
    await save(p.user, d);
    await noDialog();
    expect(p.params().has('sel')).toBe(true);
  });

  it('a selection is no change, other rows are; opening one drops the selection, and Undo goes back', async () => {
    const s = await savedApi({
      seeds: [
        { uid: 'a', title: 'Alpha', spec: specOf('traceql', FAILED) },
        {
          uid: 'b',
          title: 'Beta',
          spec: specOf('traceql', '{ duration > 1s }', { traces: { by: 'span."a b"' } }),
        },
      ],
    });
    const p = await openPage('traceql', s, FAILED, `${SEL}&saved=a.${await etagOf(s, 'a')}`);
    await says('Alpha · Personal');
    const range = [p.params().get('from'), p.params().get('to')];
    await openOne(p.user, 'Beta');
    await says('Beta · Personal');
    expect([p.text(), p.params().get('by'), p.params().get('sel')]).toEqual([
      '{ duration > 1s }',
      'span."a b"',
      null,
    ]);
    expect([p.params().get('from'), p.params().get('to')]).toEqual(range);
    undo();
    // The rows stay, which one sees.
    await says('Alpha · Personal · changed since');
    expect(p.text()).toBe(FAILED);
  });

  it('a page that nothing was asked of has all requests to save, and so has a blank text', async () => {
    const s = await savedApi();
    const p = await openPage('traceql', s);
    let d = await openSave(p.user);
    expect(nameIn(d)).toHaveValue('first step of a request');
    await save(p.user, d);
    await noDialog();
    await says('first step of a request · Personal');
    expect(p.params().has('q')).toBe(false);
    p.view.unmount();
    const q = await openPage('traceql', s, FAILED);
    typeIn('traceql', ' ');
    d = await openSave(q.user);
    await save(q.user, d);
    await noDialog();
    expect(q.params().has('q')).toBe(false);
    expect(q.saved()).not.toBeNull();
    for (const x of (await s.store.list('traceql')).items)
      expect(textOf(await s.store.get(x.uid))).toBe(START);
    expect(await all(s, 'traceql')).toHaveLength(2);
  });

  it.each(['Save changes', 'Save query…', 'another from the list', 'Clear'])(
    'a field that was emptied, then %s: Undo leads back to the query before',
    async (way) => {
      const s = await savedApi({
        seeds: [
          { uid: 'a', title: 'Alpha', spec: specOf('traceql', FAILED) },
          { uid: 'b', title: 'Beta', spec: specOf('traceql', '{ name = "b" }') },
        ],
      });
      const p = await openPage('traceql', s, FAILED, `&saved=a.${await etagOf(s, 'a')}`);
      await says('Alpha · Personal');
      typeIn('traceql', '');
      if (way === 'Save changes') {
        await p.user.click(await inLine(way));
        await says('Alpha · Personal');
        expect(textOf(await s.store.get('a'))).toBe(START);
      } else if (way === 'Clear') {
        await p.user.click(screen.getByRole('button', { name: way }));
        await says(null);
      } else if (way === 'Save query…') {
        await save(p.user, await openSave(p.user));
        await noDialog();
      } else {
        await openOne(p.user, 'Beta');
        await says('Beta · Personal');
      }
      const back = [p.text()];
      // The query of all requests is a step between them where something else came after it.
      for (let i = 0; i < 2 && p.text() !== FAILED; i++) {
        undo();
        await new Promise((r) => setTimeout(r, 30));
        back.push(p.text());
      }
      expect(back.at(-1), JSON.stringify(back)).toBe(FAILED);
      await shows(p, FAILED);
    },
  );

  it('Clear drops the name of all requests too', async () => {
    const s = await savedApi({
      seeds: [{ uid: 'a', title: 'Alpha', spec: specOf('traceql', START) }],
    });
    const p = await openPage('traceql', s, undefined, `&saved=a.${await etagOf(s, 'a')}`);
    await says('Alpha · Personal');
    await p.user.click(screen.getByRole('button', { name: 'Clear' }));
    await says(null);
    expect(p.saved()).toBeNull();
    expect(screen.getByRole('button', { name: 'Clear' })).toBeDisabled();
    undo();
    await says('Alpha · Personal');
  });

  it('a text that is too long isn’t read, however it came into the address, and that is said', async () => {
    const s = await savedApi();
    const traces = await s.api.traces();
    const [range, groups, splits] = [
      vi.spyOn(traces, 'range'),
      vi.spyOn(traces, 'groups'),
      vi.spyOn(traces, 'splits'),
    ];
    s.api.traces = () => Promise.resolve(traces);
    const p = await openPage('traceql', s, `{ name = "${'x'.repeat(140_000)}" }`);
    expect(await screen.findByText(/^This query is over/)).toBeInTheDocument();
    await new Promise((r) => setTimeout(r, 50));
    expect([range, groups, splits].map((f) => f.mock.calls.length)).toEqual([0, 0, 0]);
    await p.user.click(screen.getByRole('button', { name: 'Clear' }));
    await waitFor(() => {
      expect(range).toHaveBeenCalled();
    });
    expect(screen.queryByText(/^This query is over/)).toBeNull();
    // Nor is it sent after it, for what the list may be by.
    await waitFor(() => {
      expect(splits).toHaveBeenCalled();
    });
    expect(splits.mock.calls.map(([, { query }]) => query)).toEqual([START]);
  });

  it('a wrong press says so no longer once another one is open', async () => {
    const s = await savedApi({
      seeds: [{ uid: 'a', title: 'Alpha', spec: specOf('traceql', FAILED) }],
    });
    const p = await openPage('traceql', s);
    typeIn('traceql', `{ name = "${'x'.repeat(140_000)}" }`);
    await p.user.click(screen.getByRole('button', { name: 'Run' }));
    const said = await screen.findByText(/^This query is over/);
    await openOne(p.user, 'Alpha');
    await says('Alpha · Personal');
    expect(said).not.toBeInTheDocument();
  });
});
