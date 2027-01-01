/**
 * unit:saved-traces (SRF-083, T09-022): saved queries of traces, by the parts of the other two pages: saving, the line, what is a
 * change, and opening. On a page that has the address and the text of the one that finds traces, and nothing else.
 */
import { screen, waitFor, within } from '@testing-library/react';
import { useCallback, useRef, type JSX } from 'react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { QueryEditorHandle } from '../../../editor/QueryEditorHost';
import { useDraft } from '../../../explore/query/draft';
import { useTextQuery, type SetQuery } from '../../../explore/query/useTextQuery';
import { tf } from '../../../i18n/messages.tracesFind';
import { traceName } from '../../../explore/saved/traceName';
import { writeFind } from '../../../state/tracesParams';
import { useFindParams } from '../../../state/useFindParams';
import { useTimeContext } from '../../../state/useTimeContext';
import { renderApp } from '../../../test/renderApp';
import {
  choose,
  inLine,
  LEE,
  nameIn,
  noDialog,
  openList,
  openOne,
  rowsIn,
  save,
  savedApi,
  says,
  specOf,
  type Seed,
} from '../../../test/savedKit';
import { asked, START } from '../../traces/find/asks';
import { SavedButton, SaveQueryButton } from './SavedButton';
import { nearList, nearSave, useSavedQueries } from './useSavedQueries';

vi.mock('../../traces/find/FindPage', () => ({ FindPage: Page }));

const readAsked = (search: URLSearchParams): string => asked(search.get('q') ?? '');

function Page(): JSX.Element {
  const { rest } = useTimeContext();
  const { asks, saved, set } = useFindParams();
  const q = asked(asks.q);
  const editor = useRef<QueryEditorHandle>(null);
  const setQuery = useCallback<SetQuery>(
    ({ q: text, saved: of }, o) => {
      set({ q: text === START ? '' : text, sel: null, saved: of }, o);
    },
    [set],
  );
  const query = useTextQuery(q, saved, setQuery, editor, 'demo', undefined, readAsked);
  const typed = useDraft(query.draft, (d) => d);
  const s = useSavedQueries({
    lang: 'traceql',
    tenant: 'demo',
    saved,
    names: query.names,
    settle: query.settle,
    dirty: asked(typed) !== q,
    pairsOf: (text) => writeFind(rest, { ...asks, q: text }),
    nameOf: (spec) => traceName(spec.queries[0]?.text ?? ''),
    onOpen: () => undefined,
    leftOut: asks.sel === null ? null : tf('sel.notSaved'),
  });
  return (
    <main>
      <SavedButton buttonRef={s.listRef} onPress={s.onList} onNear={nearList} />
      <SaveQueryButton
        buttonRef={s.saveRef}
        onPress={() => s.onSave?.()}
        onNear={nearSave}
        isDisabled={false}
      />
      {s.line}
      <button
        type="button"
        onClick={() => {
          set({ by: { intrinsic: 'name' } }, { replace: false });
        }}
      >
        by name
      </button>
      <button
        type="button"
        onClick={() => {
          set({ sel: { from: 1, to: 2, min: 3, max: 4 } }, { replace: false });
        }}
      >
        select
      </button>
      {s.dialog}
    </main>
  );
}

beforeEach(() => {
  localStorage.clear();
});
afterEach(() => {
  localStorage.clear();
});

const FAILED = '{ resource.service.name = "cart" && status = error }';
const SEEDS: readonly Seed[] = [
  {
    uid: 'slow',
    title: 'Slow ones',
    area: 'shared',
    by: LEE,
    spec: specOf('traceql', '{ duration > 1s }', { traces: { by: 'span."a b"' } }),
  },
  { uid: 'm', title: 'A metric', spec: specOf('promql', 'up') },
];

async function open(more: Readonly<Record<string, string>> = {}) {
  const s = await savedApi({ seeds: SEEDS });
  const search = new URLSearchParams({ from: 'now-3h', to: 'now', ...more }).toString();
  const r = renderApp(`/t/demo/query/traceql?${search}`, { api: s.api });
  await screen.findByRole('button', { name: 'Save query…' });
  return { ...r, s, params: () => new URLSearchParams(r.router.state.location.search) };
}

it('saves the text and what the rows are by, under a name in words; a selection is no change, another attribute is', async () => {
  const { user, s, params } = await open({ q: FAILED, by: 'resource.service.name' });
  await user.click(screen.getByRole('button', { name: 'Save query…' }));
  const name = await screen.findByRole('textbox', { name: 'Name' });
  const dialog = name.closest<HTMLElement>('[role="dialog"]') ?? document.body;
  expect(nameIn(dialog)).toHaveValue('service.name is cart, failed');
  expect(within(dialog).getByText('Rows by resource.service.name')).toBeInTheDocument();
  expect(within(dialog).queryByText(/aren’t saved/)).toBeNull();
  await choose(user, dialog, 'Everybody');
  await save(user, dialog);
  await noDialog();
  await says('service.name is cart, failed · Shared');
  const [uid = ''] = (params().get('saved') ?? '').split('.');
  expect((await s.store.get(uid)).spec).toEqual(
    specOf('traceql', FAILED, { traces: { by: 'resource.service.name' } }),
  );

  await user.click(screen.getByRole('button', { name: 'select' }));
  await waitFor(() => {
    expect(params().get('sel')).toBe('1,2,3,4');
  });
  await says('service.name is cart, failed · Shared');
  await user.click(screen.getByRole('button', { name: 'by name' }));
  await says('service.name is cart, failed · Shared · changed since');
  await user.click(await inLine('Save changes'));
  await says('service.name is cart, failed · Shared');
  expect((await s.store.get(uid)).spec.traces).toEqual({ by: 'name' });
});

it('lists those of traces alone, and opens one with its rows, over the time range of the page', async () => {
  const { user, params } = await open({ q: FAILED, by: 'name', sel: '1,2,3,4' });
  const list = await openList(user);
  await waitFor(() => {
    expect(rowsIn(list)).toEqual(['Slow ones']);
  });
  await user.keyboard('{Escape}');
  await noDialog();
  await openOne(user, 'Slow ones');
  await says('Slow ones · Shared');
  const { saved, ...rest } = Object.fromEntries(params());
  expect(saved).toMatch(/^slow\.\d+$/);
  expect(rest).toMatchObject({ from: 'now-3h', q: '{ duration > 1s }', by: 'span."a b"' });
  expect(rest).not.toHaveProperty('sel');
});

it('says before it saves that a selection isn’t, and how to keep its durations', async () => {
  const { user, s } = await open({ q: FAILED, sel: '1,2,3,4' });
  await user.click(screen.getByRole('button', { name: 'Save query…' }));
  const name = await screen.findByRole('textbox', { name: 'Name' });
  const dialog = name.closest<HTMLElement>('[role="dialog"]') ?? document.body;
  expect(
    within(dialog).getByText(
      `The selected time and durations aren’t saved. To keep the durations, press “${tf('pic.sel.add')}” first.`,
    ),
  ).toBeInTheDocument();
  await save(user, dialog);
  await noDialog();
  const { items } = await s.store.list('traceql');
  expect(items.map((x) => x.text)).toContain(FAILED);
});

it('a page that nothing was asked of has all requests to save', async () => {
  const { user, s, params } = await open();
  await user.click(screen.getByRole('button', { name: 'Save query…' }));
  const name = await screen.findByRole('textbox', { name: 'Name' });
  const dialog = name.closest<HTMLElement>('[role="dialog"]') ?? document.body;
  expect(nameIn(dialog)).toHaveValue('first step of a request');
  await save(user, dialog);
  await noDialog();
  await says('first step of a request · Personal');
  expect(params().has('q')).toBe(false);
  const { items } = await s.store.list('traceql');
  expect(items.map((x) => x.text)).toContain(START);
});
