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
 * A failed stylesheet is one whose link reported `error`, recorded by the capture listener below,
 * which is in place before any on-demand chunk is asked for. A null `sheet` says nothing: a link
 * still loading has one too, and a browser reports neither `load` nor `error` for a link removed
 * while it loads, so whoever waits for it would wait for ever (#752 review r4). Retries that overlap
 * therefore share one request per stylesheet. Only same-origin stylesheets of the build's `/assets/`
 * are touched.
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

/** The stylesheets being requested again, by href: every retry meanwhile waits for the same one. */
const reloading = new Map<string, Promise<void>>();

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

/** Requests the failed stylesheet of `old` again, through a new link in its place. */
function reloadSheet(old: HTMLLinkElement): Promise<void> {
  const { href } = old;
  const path = old.getAttribute('href') ?? '';
  failedSheets.delete(href);
  const p = new Promise<void>((resolve, reject) => {
    const link = document.createElement('link');
    for (const a of [...old.attributes]) link.setAttribute(a.name, a.value);
    link.addEventListener('load', () => {
      resolve();
    });
    link.addEventListener('error', () => {
      failedSheets.add(href);
      reject(new Error(`stylesheet ${path} failed to load`));
    });
    old.replaceWith(link);
  }).finally(() => {
    reloading.delete(href);
  });
  reloading.set(href, p);
  return p;
}

/**
 * Requests again every failed `/assets/` stylesheet, and waits for those that another retry has
 * already asked for. Resolves when all have loaded; rejects, naming it, if one fails again (its new
 * link stays, so the next retry finds it again). A link that is still loading is never touched.
 */
export function reloadFailedStylesheets(): Promise<void> {
  const waits = [...reloading.values()];
  for (const l of document.head.querySelectorAll<HTMLLinkElement>('link[rel="stylesheet"]')) {
    if (isAssetSheet(l) && failedSheets.has(l.href)) waits.push(reloadSheet(l));
  }
  return Promise.all(waits).then(() => undefined);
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
