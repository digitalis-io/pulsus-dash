/**
 * unit:chunk-preload (#769): what runs before every on-demand and route chunk of a build. It
 * requests the chunk's own stylesheets and modules, waits for the stylesheets, then imports the
 * chunk. A stylesheet whose request failed is requested again by the next chunk that needs it,
 * whichever chunk or route that is, and by no other.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

let preloadChunk: typeof import('./chunkPreload').preloadChunk;

const at = (dep: string): HTMLLinkElement[] => [
  ...document.head.querySelectorAll<HTMLLinkElement>(`link[href$="/${dep}"]`),
];
const report = (dep: string, e: 'load' | 'error'): void => {
  at(dep)[0]?.dispatchEvent(new Event(e));
};
const load = () => vi.fn(() => Promise.resolve('module'));

/** Whether `p` has settled, and how. */
async function stateOf(p: Promise<unknown>): Promise<'pending' | 'resolved' | 'rejected'> {
  let s: 'pending' | 'resolved' | 'rejected' = 'pending';
  p.then(
    () => (s = 'resolved'),
    () => (s = 'rejected'),
  );
  for (let k = 0; k < 20; k++) await Promise.resolve();
  return s;
}

const DIALOGS = 'assets/PanelAlertDialogs-a.css';
const EDITOR = 'assets/PanelEditor-b.css';
const SHARED = 'assets/SeriesMatcher-c.css';

/** A chunk that needs `deps` fails, as its stylesheet `sheet` does. */
async function fail(deps: string[], sheet: string): Promise<void> {
  const importer = load();
  const p = preloadChunk(importer, deps);
  for (const d of deps) if (d.endsWith('.css')) report(d, d === sheet ? 'error' : 'load');
  await expect(p).rejects.toThrow(sheet);
  expect(importer).not.toHaveBeenCalled();
}

describe('unit:chunk-preload', () => {
  beforeEach(async () => {
    vi.resetModules();
    ({ preloadChunk } = await import('./chunkPreload'));
  });
  afterEach(() => {
    document.head.replaceChildren();
  });

  it('requests the stylesheets and modules, and imports once the stylesheets are in', async () => {
    const importer = load();
    const p = preloadChunk(importer, [EDITOR, 'assets/PanelEditor-b.js']);
    expect(at(EDITOR)[0]).toMatchObject({ rel: 'stylesheet', crossOrigin: '' });
    expect(at('assets/PanelEditor-b.js')[0]?.rel).toBe('modulepreload');
    expect(await stateOf(p)).toBe('pending');
    expect(importer).not.toHaveBeenCalled();
    report(EDITOR, 'load');
    await expect(p).resolves.toBe('module');
  });

  it('a chunk without dependencies is imported at once', async () => {
    await expect(preloadChunk(load())).resolves.toBe('module');
    await expect(preloadChunk(load(), [])).resolves.toBe('module');
  });

  it("the page's own stylesheet and a loaded one are not requested again", async () => {
    const own = document.createElement('link');
    own.rel = 'stylesheet';
    own.href = '/assets/index-z.css';
    document.head.append(own);
    const first = preloadChunk(load(), ['assets/index-z.css', EDITOR]);
    report(EDITOR, 'load');
    await first;
    await preloadChunk(load(), ['assets/index-z.css', EDITOR]);
    expect(at('assets/index-z.css')).toEqual([own]);
    expect(at(EDITOR)).toHaveLength(1);
  });

  it('a retry waits only for its own stylesheets: one that stays broken blocks no other chunk', async () => {
    await fail([DIALOGS], DIALOGS);
    await fail([EDITOR], EDITOR);
    const dead = at(DIALOGS)[0];
    const retry = preloadChunk(load(), [EDITOR]);
    report(EDITOR, 'load');
    await expect(retry).resolves.toBe('module');
    expect(at(DIALOGS)).toEqual([dead]);
  });

  it('a stylesheet that failed for one chunk is requested again by the first load of another', async () => {
    await fail([DIALOGS, SHARED], SHARED);
    const dead = at(SHARED)[0];
    const importer = load();
    const route = preloadChunk(importer, [SHARED, 'assets/RuleEditorPage-d.js']);
    expect(at(SHARED)).toHaveLength(1);
    expect(at(SHARED)[0]).not.toBe(dead);
    expect(await stateOf(route)).toBe('pending');
    expect(importer).not.toHaveBeenCalled();
    report(SHARED, 'load');
    await expect(route).resolves.toBe('module');
  });

  it('the new link takes the place of the dead one, so the cascade keeps its order', async () => {
    await fail([SHARED, DIALOGS], SHARED);
    const p = preloadChunk(load(), [SHARED, DIALOGS]);
    report(SHARED, 'load');
    await p;
    const order = [...document.head.querySelectorAll<HTMLLinkElement>('link')].map(
      (l) => new URL(l.href).pathname,
    );
    expect(order).toEqual([`/${SHARED}`, `/${DIALOGS}`]);
  });

  it('one that fails again fails the load, and the next asks again', async () => {
    await fail([SHARED], SHARED);
    await fail([SHARED], SHARED);
    const p = preloadChunk(load(), [SHARED]);
    expect(at(SHARED)).toHaveLength(1);
    report(SHARED, 'load');
    await expect(p).resolves.toBe('module');
  });

  it('two chunks at once share one request, and both settle', async () => {
    await fail([SHARED], SHARED);
    const a = preloadChunk(load(), [SHARED]);
    const fresh = at(SHARED)[0];
    const b = preloadChunk(load(), [SHARED]);
    // The second must not replace the link the first waits for: it would never report.
    expect(at(SHARED)).toEqual([fresh]);
    report(SHARED, 'error');
    expect(await stateOf(a)).toBe('rejected');
    expect(await stateOf(b)).toBe('rejected');
  });

  it('a second chunk waits for a stylesheet that is still loading for the first', async () => {
    const a = preloadChunk(load(), [SHARED]);
    const b = preloadChunk(load(), [SHARED]);
    expect(await stateOf(b)).toBe('pending');
    report(SHARED, 'load');
    await Promise.all([a, b]);
  });

  it("the import's own failure is the load's", async () => {
    await expect(preloadChunk(() => Promise.reject(new Error('offline')))).rejects.toThrow(
      'offline',
    );
  });
});
