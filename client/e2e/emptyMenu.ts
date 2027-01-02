/** The menu of a picture: without boards, whatever other specs have saved on the server that all of them use. */
import type { Page } from '@playwright/test';

/** Call it before the page is opened. `isPrivate`: as the server with sign-in says of Personal. */
export async function emptyMenu(page: Page, isPrivate: boolean): Promise<void> {
  const tree = { folders: [], boards: [], truncated: false, ...(isPrivate && { private: true }) };
  await page.route('**/api/dash/v1/board-tree', (r) => r.fulfill({ json: tree }));
  for (const list of ['starred-boards', 'recent-boards'])
    await page.route(
      (url) => url.pathname === `/api/dash/v1/me/${list}`,
      (r) => r.fulfill({ json: { items: [], applied: {}, truncated: false } }),
    );
}
