/**
 * unit:chunk-loader (#752 review r3): the one loader of every on-demand chunk (the editors, the
 * alert dialogs, the log stream). A failed import is forgotten, so the next load imports again; that
 * retry first requests again every stylesheet whose earlier request failed (Vite's preload helper
 * never requests a failed one twice), replacing its dead `<link>` so each stylesheet has one, and
 * waits for them. A stylesheet that fails again fails the load.
 */
import { describe, expect, it, vi } from 'vitest';
import { chunkLoader, reloadFailedStylesheets } from './chunkLoader';

/** A stylesheet link whose `sheet` is set when loaded, null when its request failed. */
function link(doc: Document, href: string, loaded: boolean): HTMLLinkElement {
  const l = doc.createElement('link');
  l.rel = 'stylesheet';
  l.crossOrigin = '';
  l.href = href;
  Object.defineProperty(l, 'sheet', { value: loaded ? {} : null, configurable: true });
  doc.head.append(l);
  return l;
}

const styles = (doc: Document) =>
  [...doc.head.querySelectorAll<HTMLLinkElement>('link[rel="stylesheet"]')].map((l) =>
    l.getAttribute('href'),
  );

describe('unit:chunk-loader reloadFailedStylesheets', () => {
  it('requests each failed stylesheet again in place of its dead link, and waits for it', async () => {
    const doc = document.implementation.createHTMLDocument('t');
    const good = link(doc, '/assets/index-a.css', true);
    const dead = link(doc, '/assets/PanelEditor-b.css', false);
    let settled = false;
    const p = reloadFailedStylesheets(doc).then(() => {
      settled = true;
    });
    expect(styles(doc)).toEqual(['/assets/index-a.css', '/assets/PanelEditor-b.css']);
    expect(doc.head.contains(good)).toBe(true);
    expect(doc.head.contains(dead)).toBe(false);
    const fresh = doc.head.querySelector<HTMLLinkElement>('link[href="/assets/PanelEditor-b.css"]');
    expect(fresh).not.toBeNull();
    expect(fresh?.getAttribute('crossorigin')).toBe('');
    await Promise.resolve();
    expect(settled).toBe(false);
    fresh?.dispatchEvent(new Event('load'));
    await p;
    expect(settled).toBe(true);
  });

  it('a stylesheet that fails again rejects, and stays to be requested by the next retry', async () => {
    const doc = document.implementation.createHTMLDocument('t');
    link(doc, '/assets/PanelAlertDialogs-c.css', false);
    const p = reloadFailedStylesheets(doc);
    const fresh = doc.head.querySelector<HTMLLinkElement>(
      'link[href="/assets/PanelAlertDialogs-c.css"]',
    );
    Object.defineProperty(fresh, 'sheet', { value: null, configurable: true });
    fresh?.dispatchEvent(new Event('error'));
    await expect(p).rejects.toThrow('/assets/PanelAlertDialogs-c.css');
    expect(styles(doc)).toEqual(['/assets/PanelAlertDialogs-c.css']);
  });

  it('nothing failed: resolves at once and touches no link', async () => {
    const doc = document.implementation.createHTMLDocument('t');
    const good = link(doc, '/assets/index-a.css', true);
    await reloadFailedStylesheets(doc);
    expect(doc.head.contains(good)).toBe(true);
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
