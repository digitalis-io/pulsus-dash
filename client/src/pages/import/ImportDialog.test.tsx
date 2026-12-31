/**
 * The import dialog (#888 part B; SRF-025, IA-029), over the stub's boards API and the worker's own code:
 * `unit:import-dialog`.
 */
import { act, createEvent, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { StubApi } from '../../api/StubApi';
import { importerHere, dashboard, jsonFile } from '../../test/importKit';
import { renderApp } from '../../test/renderApp';
import { go, installSession, sessionGate } from '../../app/sessionEnd';
import { SESSION_CHANNEL } from '../../signin/channel';

const worker = vi.hoisted(() => ({ spawn: null as (() => unknown) | null, spawned: 0 }));
vi.mock('../../workers/policy', () => ({
  spawnAppWorker: () => {
    worker.spawned += 1;
    if (worker.spawn === null) throw new Error('no worker');
    return worker.spawn();
  },
}));

/** The stub, with a network that can break. */
class Net extends StubApi {
  /** `POST /boards` → lost: done, but not answered; down: not even done; else a status. */
  readonly faults = new Map<string, 'lost' | 'down' | Response>();
  readonly calls: string[] = [];
  override async raw(r: Request): Promise<Response> {
    const what = `${r.method} ${new URL(r.url).pathname.replace('/api/dash/v1', '')}`;
    this.calls.push(what);
    const fault = this.faults.get(what);
    if (fault === 'down') throw new TypeError('failed to fetch');
    if (fault instanceof Response) return fault.clone();
    const a = await super.raw(r);
    if (fault === 'lost') throw new TypeError('failed to fetch');
    return a;
  }
  async titles(): Promise<string[]> {
    const { items } = await this.listBoards('demo');
    return items.map((b) => b.title).filter((t) => !STUB_TITLES.has(t));
  }
}
const STUB_TITLES = new Set([
  'Service overview',
  'Checkout latency',
  'Edge gateway, eu-west-1: p99 latency by pod and region after the last deploy',
]);

beforeEach(() => {
  worker.spawn = importerHere;
  worker.spawned = 0;
});

const dialog = () => screen.findByRole('dialog', { name: 'Import dashboards' });

async function openWith(files: readonly File[], api = new Net()) {
  const app = renderApp('/t/demo/boards', { api });
  await app.user.click(await screen.findByRole('button', { name: 'Import dashboards…' }));
  await screen.findByText('Drop dashboard files here');
  const d = within(await dialog());
  if (files.length > 0) await add(files);
  return { ...app, api, d };
}

async function add(files: readonly File[]): Promise<void> {
  const input = document.querySelector<HTMLInputElement>('input[type="file"]');
  if (input === null) throw new Error('no file input');
  fireEvent.change(input, { target: { files } });
  await waitFor(() => {
    expect(screen.queryByText(/^Reading/)).toBeNull();
  });
}

const dropped = () => ({
  dataTransfer: { types: ['Files'], files: [CHECKOUT], dropEffect: 'none' },
});
const row = (name: RegExp | string) => screen.findByRole('option', { name });
const press = async (d: Awaited<ReturnType<typeof openWith>>, name: RegExp | string) => {
  await d.user.click(await d.d.findByRole('button', { name }));
};

const CHECKOUT = jsonFile(
  'checkout.json',
  dashboard('c', 'Checkout', [
    { title: 'Requests' },
    { title: 'Orders', type: 'sql', expr: 'select 1' },
  ]),
);
const QUEUES = jsonFile('queues.json', dashboard('q', 'Queues', undefined, 'Shop'));
const BAD = jsonFile('notes.json', '{ "a": ');

describe('unit:import-dialog', () => {
  it('shows what becomes of each panel before anything is written', async () => {
    const o = await openWith([CHECKOUT, BAD]);
    expect(await row(/^Checkout/)).toHaveAttribute('aria-checked', 'true');
    expect(await row(/notes\.json.*not JSON/)).not.toHaveAttribute('aria-checked');
    const report = within(await o.d.findByRole('region', { name: 'What becomes of Checkout' }));
    expect(report.getByText('Orders', { selector: 'strong' })).toBeVisible();
    expect(
      report.getByText('SQL queries can’t run here. The query is kept as text.'),
    ).toBeVisible();
    expect(o.api.calls.filter((c) => /^(PUT|DELETE)|boards$|folders$/.test(c))).toEqual([]);
    await press(o, 'Import 1 board');
    await row(/Checkout.*Imported/);
    expect(await o.api.titles()).toEqual(['Checkout']);
  });

  it('says once what goes for several panels', async () => {
    const o = await openWith([
      jsonFile(
        's.json',
        dashboard('s', 'Stats', [
          { title: 'Orders', type: 'stat' },
          { title: 'Baskets', type: 'stat' },
          { title: 'Map', type: 'flowdiagram' },
        ]),
      ),
    ]);
    expect(await o.d.findByText('Orders, Baskets', { selector: 'strong' })).toBeVisible();
    expect(o.d.getAllByText(/^The file sets no thresholds\./)).toHaveLength(1);
    expect(o.d.getByText(/^There are no “flowdiagram” panels here/)).toBeVisible();
  });

  it('makes the files’ folders, or none; a title can be changed first', async () => {
    const o = await openWith([QUEUES]);
    const name = await o.d.findByRole('textbox', { name: 'Title' });
    await o.user.clear(name);
    await o.user.type(name, 'Our queues');
    await press(o, 'Import 1 board');
    await row(/Our queues.*Imported/);
    const tree = await o.api.getBoardTree('demo');
    const folder = tree.folders.find((f) => f.title === 'Shop');
    expect(tree.boards.find((b) => b.title === 'Our queues')?.folder).toBe(folder?.uid);
  });

  it('a board that was imported before waits for a choice, and an edited one is never replaced', async () => {
    const first = await openWith([CHECKOUT, QUEUES]);
    await press(first, 'Import 2 boards');
    await row(/Queues.*Imported/);
    const { api } = first;
    const uid = (await api.listBoards('demo')).items.find((b) => b.title === 'Queues')?.uid ?? '';
    const head = await api.getBoard('demo', uid);
    await api.saveBoard('demo', uid, head.etag, { ...head.spec, tags: ['mine'] });
    first.view.unmount();

    const o = await openWith([CHECKOUT, QUEUES], api);
    expect(await row(/Checkout.*Imported before/)).toHaveAttribute('aria-checked', 'false');
    expect(o.d.getByRole('button', { name: 'Import' })).toBeDisabled();
    await o.user.click(await row(/Queues.*changed since/));
    expect(o.d.getByRole('radio', { name: 'Replace' })).toBeDisabled();
    expect(o.d.getByText(/never replaced\.$/, { selector: '[data-known] *' })).toBeVisible();
    await o.user.click(o.d.getByRole('radio', { name: 'Import again' }));
    await o.user.click(await row(/Checkout/));
    await o.user.click(o.d.getByRole('radio', { name: 'Replace' }));
    await press(o, 'Import 2 boards');
    await row(/Queues.*Imported$/);
    expect((await api.titles()).sort()).toEqual(['Checkout', 'Queues', 'Queues (2)']);
    expect((await api.getBoard('demo', uid)).spec.tags).toEqual(['mine']);
  });

  it('after a lost answer another try makes no copy, and Undo knows the board', async () => {
    const o = await openWith([CHECKOUT, QUEUES]);
    o.api.faults.set('POST /boards', 'lost');
    let asked = 0;
    const raw = o.api.raw.bind(o.api);
    // The question after it isn't answered either.
    o.api.raw = (r) => {
      if (r.url.endsWith('/board-imports/lookup') && o.api.faults.size > 0 && ++asked > 1)
        return Promise.reject(new TypeError('failed to fetch'));
      return raw(r);
    };
    await press(o, 'Import 2 boards');
    await row(/Checkout.*Not imported/);
    o.api.faults.clear();
    await press(o, 'Try 2 again');
    await row(/Queues.*Imported/);
    await row(/Checkout.*Imported/);
    expect((await o.api.titles()).sort()).toEqual(['Checkout', 'Queues']);
    await press(o, 'Undo import');
    await press(o, 'Take back');
    await o.d.findByText(/^Taken back: 2 boards and 1 folder/);
    expect(await o.api.titles()).toEqual([]);
  });

  it('Undo says first what goes, and keeps what somebody has edited', async () => {
    const o = await openWith([CHECKOUT, QUEUES]);
    await press(o, 'Import 2 boards');
    await row(/Queues.*Imported/);
    const { items } = await o.api.listBoards('demo');
    const uid = items.find((b) => b.title === 'Checkout')?.uid ?? '';
    const head = await o.api.getBoard('demo', uid);
    await o.api.saveBoard('demo', uid, head.etag, { ...head.spec, tags: ['mine'] });
    await press(o, 'Undo import');
    expect(await o.d.findByText('This deletes 1 board and 1 folder.')).toBeVisible();
    expect(o.d.getByText(/Checkout: changed since/)).toBeVisible();
    expect((await o.api.titles()).length).toBe(2);
    await press(o, 'Take back');
    await waitFor(async () => {
      expect(await o.api.titles()).toEqual(['Checkout']);
    });
    expect((await o.api.getBoardTree('demo')).folders).toEqual([]);
  });

  it('a refusal names the panel, and the other boards go on', async () => {
    const o = await openWith([CHECKOUT]);
    o.api.faults.set(
      'POST /boards',
      Response.json(
        {
          error: {
            message: 'no',
            fields: [{ pointer: '/panels/1/vis', message_key: 'board.vis.kind.invalid' }],
          },
        },
        { status: 400 },
      ),
    );
    await press(o, 'Import 1 board');
    await row(/Checkout.*Not imported/);
    expect(o.d.getByText(/refused the panel “Orders”/)).toBeVisible();
  });

  it('texts of a file are texts, and a file never holds up the page', async () => {
    const markup = '<img src=x onerror=alert(1)>';
    const o = await openWith([
      jsonFile('x.json', dashboard('x', markup, [{ title: markup, type: 'sql', expr: markup }])),
    ]);
    expect(await o.d.findByRole('region', { name: `What becomes of ${markup}` })).toBeVisible();
    expect(document.querySelector('img')).toBeNull();

    // A worker that never answers is ended after its time, and the next file gets a new one.
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      const ended = vi.fn();
      // The one from before is still there: end it by an error.
      worker.spawn = () => ({ postMessage: () => undefined, terminate: ended });
      const { ImporterClient, CONVERT_MS } = await import('../../import/importerClient');
      const c = new ImporterClient(() => () => Promise.resolve(null));
      const slow = c.convert(CHECKOUT, 'a');
      const next = c.convert(CHECKOUT, 'b');
      await act(() => vi.advanceTimersByTimeAsync(CONVERT_MS - 1));
      expect(ended).not.toHaveBeenCalled();
      worker.spawn = importerHere;
      await act(() => vi.advanceTimersByTimeAsync(1));
      expect(await slow).toEqual({ ok: false, code: 'tooSlow' });
      expect(ended).toHaveBeenCalledOnce();
      expect(await next).toMatchObject({ ok: true });
    } finally {
      vi.useRealTimers();
    }
  });

  it('keyboard: arrows, Space, Enter and Delete in the list; a paste adds; Escape asks once', async () => {
    const o = await openWith([CHECKOUT, QUEUES]);
    const list = o.d.getByRole('listbox', { name: 'Dashboards to import' });
    act(() => {
      list.focus();
    });
    await o.user.keyboard('{ArrowDown}');
    expect(await row(/^Queues/)).toHaveAttribute('aria-selected', 'true');
    await o.user.keyboard(' ');
    expect(await row(/^Queues/)).toHaveAttribute('aria-checked', 'false');
    await o.user.keyboard('{Enter}');
    await waitFor(() => {
      expect(o.d.getByRole('region', { name: 'What becomes of Queues' })).toHaveFocus();
    });
    act(() => {
      list.focus();
    });
    await o.user.keyboard('{Delete}');
    await waitFor(() => {
      expect(screen.queryByRole('option', { name: /^Queues/ })).toBeNull();
    });
    const paste = createEvent.paste(list, {
      clipboardData: { files: [], getData: () => JSON.stringify(dashboard('n', 'Nodes')) },
    });
    fireEvent(list, paste);
    await row(/^Nodes/);
    await o.user.keyboard('{Escape}');
    expect(await o.d.findByText(/^Close without importing\? 2/)).toBeVisible();
    await press(o, 'Go on');
    await o.user.keyboard('{Escape}');
    await press(o, 'Close');
    await waitFor(() => {
      expect(screen.queryByRole('dialog')).toBeNull();
    });
  });

  it('an older server is named as the reason', async () => {
    const api = new Net();
    api.faults.set('POST /board-imports/lookup', Response.json({}, { status: 404 }));
    const o = await openWith([CHECKOUT], api);
    expect(await o.d.findByText(/does not know imports yet/)).toBeVisible();
  });
});

/** Whether the browser would ask before it leaves the page. */
const asks = (): boolean => {
  const e = new Event('beforeunload', { cancelable: true });
  window.dispatchEvent(e);
  return e.defaultPrevented;
};

describe('unit:import-unsaved (review r1, 1)', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    for (const el of document.body.querySelectorAll('[data-page-cover]')) el.remove();
  });

  it('the browser asks while boards are ready, in a run, and while there is an Undo', async () => {
    const o = await openWith([]);
    expect(asks()).toBe(false);
    await add([CHECKOUT]);
    expect(asks()).toBe(true);
    let answer = (): void => undefined;
    const raw = o.api.raw.bind(o.api);
    o.api.raw = async (r) => {
      if (r.method === 'POST' && r.url.endsWith('/boards'))
        await new Promise<void>((resolve) => {
          answer = resolve;
        });
      return raw(r);
    };
    await press(o, 'Import 1 board');
    await row(/Importing/);
    expect(asks()).toBe(true);
    act(() => {
      answer();
    });
    await row(/Imported/);
    expect(asks()).toBe(true);
    await press(o, 'Undo import');
    await press(o, 'Take back');
    await o.d.findByText(/^Taken back/);
    expect(asks()).toBe(false);
  });

  it('a session that ends in a run: the board that was held is made once, and the dialog goes on', async () => {
    const reload = vi.spyOn(go, 'reload').mockImplementation(() => undefined);
    const api = new Net();
    const inner = StubApi.prototype.raw.bind(api);
    let who: string | null = 'ada';
    let posts = 0;
    vi.stubGlobal('fetch', async (input: Request | string) => {
      if (typeof input === 'string') return Response.json({ sign_in: true, ready: true });
      const creates = input.method === 'POST' && input.url.endsWith('/boards');
      if (creates && ++posts === 2) who = null;
      return who === null
        ? Response.json(
            { error: { code: 'unauthenticated', message: '', hint: { reason: 'signed_out' } } },
            { status: 401 },
          )
        : inner(input);
    });
    api.raw = (r) => sessionGate.fetch(r);
    const o = await openWith([CHECKOUT, QUEUES], api);
    installSession(o.queryClient);
    sessionGate.become('ada');
    await press(o, 'Import 2 boards');
    await waitFor(() => {
      expect(document.querySelector('[data-page-cover]')).not.toBeNull();
    });
    expect(reload).not.toHaveBeenCalled();
    expect(await api.titles()).toEqual(['Checkout']);
    who = 'ada';
    const tab = new BroadcastChannel(SESSION_CHANNEL);
    tab.postMessage({ user: 'ada' });
    await row(/Queues.*Imported/);
    tab.close();
    expect((await api.titles()).sort()).toEqual(['Checkout', 'Queues']);
    await press(o, 'Undo import');
    expect(await o.d.findByText('This deletes 2 boards and 1 folder.')).toBeVisible();
  });
});

describe('unit:import-again (review r1, 5)', () => {
  it('what was found after a lost answer is a guess: Undo names it, and another place is another board', async () => {
    const o = await openWith([CHECKOUT]);
    let down = true;
    const raw = o.api.raw.bind(o.api);
    let lookups = 0;
    o.api.raw = async (r) => {
      const a = await raw(r);
      const lookup = r.url.endsWith('/lookup');
      if (down && ((lookup && ++lookups > 1) || (r.method === 'POST' && r.url.endsWith('/boards'))))
        throw new TypeError('failed to fetch');
      return a;
    };
    await press(o, 'Import 1 board');
    await row(/Checkout.*Not imported/);
    down = false;
    await o.api.createFolder('demo', 'Other', 'root');
    await o.queryClient.invalidateQueries({ queryKey: ['boardTree'] });
    await o.user.click(o.d.getByRole('button', { name: /Shared Into/ }));
    await o.user.click(await screen.findByRole('option', { name: 'Other' }));
    await press(o, 'Try 1 again');
    // It is in Shared, not in Other: not what was asked for now.
    await row(/Checkout.*Imported before/);
    expect(await o.api.titles()).toEqual(['Checkout']);
    await press(o, 'Undo import');
    expect(await o.d.findByText(/^May be of this import.*Checkout/)).toBeVisible();
  });
});

describe('unit:import-focus (review r1, 9)', () => {
  it('stays in the list when a file is taken off, and on the way back to it', async () => {
    const o = await openWith([CHECKOUT, QUEUES]);
    const list = o.d.getByRole('listbox');
    await press(o, 'Take this file off the list');
    await waitFor(() => {
      expect(list).toHaveFocus();
    });
    await press(o, 'All dashboards');
    await waitFor(() => {
      expect(list).toHaveFocus();
    });
  });
});

describe('unit:import-ways-in', () => {
  it('from New board, with its folder', async () => {
    const { user } = renderApp('/t/demo/boards');
    await user.click(await screen.findByRole('button', { name: 'New board' }));
    await user.click(await screen.findByRole('button', { name: 'Import it' }));
    await dialog();
    expect(await screen.findByRole('button', { name: /Shared Into/ })).toBeVisible();
  });

  it('files dropped on the Boards page open it with them', async () => {
    renderApp('/t/demo/boards');
    await screen.findByRole('table', { name: 'Boards in Shared' });
    // Beside the list too: the page is as high as its list, the window is higher.
    const { main, dataTransfer } = { main: screen.getByRole('main'), ...dropped() };
    expect(fireEvent.dragOver(main, { dataTransfer })).toBe(false);
    expect(fireEvent.drop(main, { dataTransfer })).toBe(false);
    await row(/^Checkout/);
    expect(screen.getAllByRole('option')).toHaveLength(1);
  });

  it('files dropped on New board are imported into its folder; on another dialog nothing happens', async () => {
    const { user } = renderApp('/t/demo/boards');
    // The table's: the row in the menu, which loads in its own time, has a button of the same name.
    const table = await screen.findByRole('table', { name: 'Boards in Shared' });
    await user.click(
      await within(table).findByRole('button', { name: 'Actions for Service overview' }),
    );
    await user.click(await screen.findByRole('menuitem', { name: 'Rename' }));
    const field = await screen.findByRole('textbox', { name: 'Name' });
    expect(fireEvent.drop(field, dropped())).toBe(false);
    expect(screen.queryByRole('option')).toBeNull();
    await user.keyboard('{Escape}');
    await waitFor(() => {
      expect(screen.queryByRole('dialog')).toBeNull();
    });
    await user.click(await screen.findByRole('button', { name: 'New board' }));
    expect(fireEvent.drop(await screen.findByRole('textbox', { name: 'Name' }), dropped())).toBe(
      false,
    );
    await row(/^Checkout/);
    expect(screen.getAllByRole('option')).toHaveLength(1);
  });

  it('not without the right to write', async () => {
    const api = new StubApi();
    const session = await api.getSession();
    api.getSession = () =>
      Promise.resolve({
        ...session,
        permissions: ['board.read'],
        user: { ...session.user, role: 'viewer' },
      });
    renderApp('/t/demo/boards', { api });
    await screen.findByRole('table', { name: 'Boards in Shared' });
    expect(screen.queryByRole('button', { name: 'Import dashboards…' })).toBeNull();
    // The browser doesn't open the file in place of the app either.
    expect(fireEvent.drop(screen.getByRole('main'), dropped())).toBe(false);
    expect(screen.queryByRole('dialog')).toBeNull();
  });
});
