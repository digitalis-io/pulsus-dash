/**
 * unit:chunk-loader (#752 review r3): the one loader of every on-demand chunk (the editors, the
 * alert dialogs, the log stream). A failed import is forgotten, so the next load imports again; that
 * retry first requests again every stylesheet whose earlier request failed (Vite's preload helper
 * never requests a failed one twice), replacing its dead `<link>` so each stylesheet has one, and
 * waits for them. A stylesheet that fails again fails the load.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { chunkLoader, reloadFailedStylesheets } from './chunkLoader';

/** A stylesheet link in the page; `state` is what the browser reported for it so far. */
function link(href: string, state: 'loaded' | 'failed' | 'loading'): HTMLLinkElement {
  const l = document.createElement('link');
  l.rel = 'stylesheet';
  l.crossOrigin = '';
  l.href = href;
  // As in a browser: a failed link and one still loading both have a null `sheet`.
  Object.defineProperty(l, 'sheet', { value: state === 'loaded' ? {} : null, configurable: true });
  document.head.append(l);
  if (state !== 'loading') l.dispatchEvent(new Event(state === 'loaded' ? 'load' : 'error'));
  return l;
}

const at = (href: string): HTMLLinkElement[] => [
  ...document.head.querySelectorAll<HTMLLinkElement>(`link[href="${href}"]`),
];
const report = (href: string, e: 'load' | 'error'): void => {
  at(href)[0]?.dispatchEvent(new Event(e));
};

/** Whether `p` has settled, and how. */
async function stateOf(p: Promise<unknown>): Promise<'pending' | 'resolved' | 'rejected'> {
  let s: 'pending' | 'resolved' | 'rejected' = 'pending';
  p.then(
    () => (s = 'resolved'),
    () => (s = 'rejected'),
  );
  for (let k = 0; k < 10; k++) await Promise.resolve();
  return s;
}

describe('unit:chunk-loader reloadFailedStylesheets', () => {
  afterEach(() => {
    // Every stylesheet reported as loaded, so no failure is left for the next test.
    for (const l of document.head.querySelectorAll('link')) {
      l.dispatchEvent(new Event('load'));
      l.remove();
    }
  });

  it('requests each failed stylesheet again in place of its dead link, and waits for it', async () => {
    const good = link('/assets/index-a.css', 'loaded');
    const dead = link('/assets/PanelEditor-b.css', 'failed');
    const p = reloadFailedStylesheets();
    expect(good.isConnected).toBe(true);
    expect(dead.isConnected).toBe(false);
    expect(at('/assets/PanelEditor-b.css')).toHaveLength(1);
    expect(at('/assets/PanelEditor-b.css')[0]?.getAttribute('crossorigin')).toBe('');
    expect(await stateOf(p)).toBe('pending');
    report('/assets/PanelEditor-b.css', 'load');
    await p;
  });

  it('a stylesheet that fails again rejects, and stays to be requested by the next retry', async () => {
    const href = '/assets/PanelAlertDialogs-c.css';
    link(href, 'failed');
    const p = reloadFailedStylesheets();
    report(href, 'error');
    await expect(p).rejects.toThrow(href);
    const again = reloadFailedStylesheets();
    expect(at(href)).toHaveLength(1);
    report(href, 'load');
    await again;
  });

  it('nothing failed: resolves at once and touches no link', async () => {
    const good = link('/assets/index-a.css', 'loaded');
    await reloadFailedStylesheets();
    expect(good.isConnected).toBe(true);
  });

  it('two retries at once share one request, and both settle', async () => {
    const href = '/assets/PanelEditor-d.css';
    link(href, 'failed');
    const panel = reloadFailedStylesheets();
    const fresh = at(href)[0];
    const widget = reloadFailedStylesheets();
    // The second must not replace the link the first waits for: it would never report.
    expect(fresh?.isConnected).toBe(true);
    expect(at(href)).toHaveLength(1);
    report(href, 'load');
    await Promise.all([panel, widget]);
    // The same when it fails again: neither is left waiting, and the next retry asks anew.
    fresh?.dispatchEvent(new Event('error'));
    const a = reloadFailedStylesheets();
    const b = reloadFailedStylesheets();
    report(href, 'error');
    expect(await stateOf(a)).toBe('rejected');
    expect(await stateOf(b)).toBe('rejected');
  });

  it("leaves another chunk's stylesheet alone while it is still loading", async () => {
    link('/assets/PanelEditor-e.css', 'failed');
    const other = link('/assets/SeriesMatcher-f.css', 'loading');
    const p = reloadFailedStylesheets();
    expect(other.isConnected).toBe(true);
    report('/assets/PanelEditor-e.css', 'load');
    // Nor does it wait for that one: its own import does.
    await p;
  });
});

describe('unit:chunk-loader chunkLoader', () => {
  it('one import at a time; the loaded value is kept', async () => {
    const importer = vi.fn(() => Promise.resolve('module'));
    const styles = vi.fn(() => Promise.resolve());
    const l = chunkLoader(importer, styles);
    expect(l.loaded()).toBeNull();
    await Promise.all([l.load(), l.load()]);
    expect(importer).toHaveBeenCalledTimes(1);
    expect(l.loaded()).toBe('module');
    expect(styles).not.toHaveBeenCalled();
  });

  it('after a failure, the next load requests the failed stylesheets first, then imports', async () => {
    const order: string[] = [];
    let online = false;
    const l = chunkLoader(
      () => {
        order.push('import');
        return online ? Promise.resolve('module') : Promise.reject(new Error('offline'));
      },
      () => {
        order.push('styles');
        return Promise.resolve();
      },
    );
    await expect(l.load()).rejects.toThrow('offline');
    online = true;
    await expect(l.load()).resolves.toBe('module');
    expect(order).toEqual(['import', 'styles', 'import']);
  });

  it('a stylesheet that fails again on a retry fails the load; the next retry tries again', async () => {
    let stylesOk = false;
    const importer = vi.fn(() => Promise.resolve('module'));
    const l = chunkLoader(
      vi.fn().mockRejectedValueOnce(new Error('offline')).mockImplementation(importer),
      () => (stylesOk ? Promise.resolve() : Promise.reject(new Error('css'))),
    );
    await expect(l.load()).rejects.toThrow('offline');
    await expect(l.load()).rejects.toThrow('css');
    expect(l.loaded()).toBeNull();
    stylesOk = true;
    await expect(l.load()).resolves.toBe('module');
  });
});
