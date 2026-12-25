/**
 * What every `import()` of a build runs (#769): `config/chunkPreload.ts` puts it in place of Vite's
 * preload helper, so routes, dialogs, editors and every other on-demand chunk load through it. It
 * requests the chunk's stylesheets and modules, waits for the stylesheets, then imports the chunk.
 *
 * Vite's helper takes the `<link>` of a stylesheet whose request failed for a loaded one: any chunk
 * that needs that stylesheet later, on a retry or for the first time, opened without it. Here a
 * failed stylesheet is requested again by the next import that needs it, whichever it is, through a
 * new link in the dead one's place (one link per stylesheet, the cascade in the same order). Imports
 * at the same time share the request. One that fails again fails those imports, and only those: a
 * chunk that does not need it never waits for it. The new link comes only after the old one has
 * reported `error`, as a link removed while it loads reports nothing.
 *
 * The dev server and the unit tests do not use it.
 */

/** By URL: the request, in flight or done; or the dead link of a stylesheet whose request failed. */
const assets = new Map<string, Promise<void> | HTMLLinkElement>();

function request(dep: string): Promise<void> {
  const href = new URL(import.meta.env.BASE_URL + dep, location.href).href;
  const known = assets.get(href);
  if (known instanceof Promise) return known;
  const css = dep.endsWith('.css');
  let p = Promise.resolve();
  // The page's own stylesheet has its link in `index.html`.
  if (known || ![...document.querySelectorAll('link')].some((l) => l.href === href)) {
    const link = document.createElement('link');
    link.rel = css ? 'stylesheet' : 'modulepreload';
    link.crossOrigin = '';
    link.href = href;
    if (css) {
      p = new Promise((resolve, reject) => {
        link.onload = () => {
          resolve();
        };
        link.onerror = () => {
          assets.set(href, link);
          reject(new Error(`stylesheet ${dep} failed to load`));
        };
      });
    }
    if (known) known.replaceWith(link);
    else document.head.append(link);
  }
  assets.set(href, p);
  return p;
}

/** Imports a chunk by `load`, once its stylesheets are in; `deps` are files of the build. */
export async function preloadChunk<T>(
  load: () => Promise<T>,
  deps: readonly string[] = [],
): Promise<T> {
  // All of them settle first, so a retry finds each as it ended.
  for (const r of await Promise.allSettled(deps.map(request))) {
    if (r.status === 'rejected') throw r.reason;
  }
  return load();
}
