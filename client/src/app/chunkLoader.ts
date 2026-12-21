/**
 * The loader of every on-demand chunk (#752): the panel and widget editors, the panel's alert
 * dialogs and the log stream. It holds one import at a time and keeps the loaded value, so a later
 * use renders it directly. A failed import is forgotten, so the next load imports again (Retry).
 *
 * The stylesheets (#752 review r3): Vite's preload helper requests a chunk's stylesheets beside its
 * script, but a stylesheet whose request failed stays in the helper's record, and its dead `<link>`
 * in the head, so the next `import()` never requests it again and resolves without it. A retry
 * (a load after a failure) therefore first requests again every stylesheet whose request failed,
 * each through a new `<link>` that takes the dead one's place (one link per stylesheet), and waits
 * for them; one that fails again fails the load, which stays failed until the next retry.
 *
 * A failed stylesheet is one whose link reported `error` (recorded from the page's load on, by the
 * capture listener below) or one without a stylesheet (`sheet` null). Only same-origin stylesheets
 * of the build's `/assets/` are touched.
 */

export interface ChunkLoader<T> {
  /** The value, once its import has resolved. */
  loaded(): T | null;
  /** Starts the import (one at a time); after a failure, requests the failed stylesheets first. */
  load(): Promise<T>;
  /** Tests only: forgets the import, and imports with `importer` from now on (omitted: the original). */
  reset(importer?: () => Promise<T>): void;
}

/** The hrefs of stylesheet links whose request failed (and has not loaded since). */
const failedSheets = new Set<string>();

function isAssetSheet(el: EventTarget | null): el is HTMLLinkElement {
  return (
    el instanceof HTMLLinkElement &&
    el.rel === 'stylesheet' &&
    new URL(el.href, location.href).origin === location.origin &&
    new URL(el.href, location.href).pathname.startsWith('/assets/')
  );
}

if (typeof document !== 'undefined') {
  // `error` and `load` of a link do not bubble: listen in the capture phase.
  document.addEventListener(
    'error',
    (e) => {
      if (isAssetSheet(e.target)) failedSheets.add(e.target.href);
    },
    true,
  );
  document.addEventListener(
    'load',
    (e) => {
      if (isAssetSheet(e.target)) failedSheets.delete(e.target.href);
    },
    true,
  );
}

/**
 * Requests again every failed `/assets/` stylesheet of `doc`: a new link with the old one's
 * attributes in its place. Resolves when all have loaded; rejects, naming it, if one fails again
 * (its new link stays, so the next retry finds it again).
 */
export function reloadFailedStylesheets(doc: Document = document): Promise<void> {
  const dead = [...doc.head.querySelectorAll<HTMLLinkElement>('link[rel="stylesheet"]')].filter(
    (l) => {
      const href = l.getAttribute('href') ?? '';
      // The build's own stylesheets: a root-relative or a same-origin `/assets/` URL.
      const path = href.startsWith(`${location.origin}/`)
        ? href.slice(location.origin.length)
        : href;
      return path.startsWith('/assets/') && (l.sheet === null || failedSheets.has(l.href));
    },
  );
  return Promise.all(
    dead.map(
      (old) =>
        new Promise<void>((resolve, reject) => {
          const link = doc.createElement('link');
          for (const a of [...old.attributes]) link.setAttribute(a.name, a.value);
          const href = old.getAttribute('href') ?? '';
          link.addEventListener('load', () => {
            failedSheets.delete(link.href);
            resolve();
          });
          link.addEventListener('error', () => {
            failedSheets.add(link.href);
            reject(new Error(`stylesheet ${href} failed to load`));
          });
          old.replaceWith(link);
        }),
    ),
  ).then(() => undefined);
}

export function chunkLoader<T>(
  importer: () => Promise<T>,
  reloadStyles: () => Promise<void> = reloadFailedStylesheets,
): ChunkLoader<T> {
  let current = importer;
  let pending: Promise<T> | null = null;
  let done: T | null = null;
  let failed = false;
  return {
    loaded: () => done,
    load() {
      pending ??= (failed ? reloadStyles() : Promise.resolve()).then(current).then(
        (v) => {
          done = v;
          failed = false;
          return v;
        },
        (e: unknown) => {
          pending = null;
          failed = true;
          throw e;
        },
      );
      return pending;
    },
    reset(next) {
      current = next ?? importer;
      pending = null;
      done = null;
      failed = false;
    },
  };
}
