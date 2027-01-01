/**
 * unit:saved-traces (SRF-083, T09-022): what saved queries have of their own on the page that finds traces: what its rows are by, a
 * selection that isn't saved, and a text that means all requests. The rest is as on every page (`dialogs`, `SavedLine`, `late`).
 */
import { screen, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { installResizeObserver } from '../../../test/fakeResizeObserver';
import {
  all,
  etagOf,
  nameIn,
  noDialog,
  openOne,
  openPage,
  openSave,
  save,
  savedApi,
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
const SEL = '&sel=1795012200000,1795012800000,1000000000,2000000000';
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
    ['', FAILED, NOT_SAVED + HINT],
    [' of two steps, which has no such button', '{ name = "a" } && { name = "b" }', NOT_SAVED],
  ])('says before it saves that a selection isn’t%s', async (_, text, words) => {
    const s = await savedApi();
    const p = await openPage('traceql', s, text, SEL);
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
