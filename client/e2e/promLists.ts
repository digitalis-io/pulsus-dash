/** The lists of the PromQL page (T09 §4.9): three sections at the left, and the functions behind a button over the page. */
import type { Locator, Page } from '@playwright/test';

export type List = 'metric' | 'label' | 'value' | 'function';

export const card = (page: Page, kind: List): Locator => page.locator(`[data-tray="${kind}"]`);

/** The list of all functions, which opens with its search and closes after a press. */
export async function openFunctions(page: Page): Promise<Locator> {
  await page.locator('[data-functions-open]').click();
  await card(page, 'function').locator('[data-tree-filter] input').waitFor();
  return card(page, 'function');
}

/** The search field of a list, which its glass opens. */
export async function field(page: Page, kind: List): Promise<Locator> {
  const input = card(page, kind).locator('[data-tree-filter] input');
  if ((await input.count()) === 0) await card(page, kind).locator('[data-head-search]').click();
  return input;
}

/** Chooses a function by its name, looked for by `words` if it stands far down. */
export async function addFunction(page: Page, name: RegExp, words = ''): Promise<void> {
  const list = await openFunctions(page);
  if (words !== '') await (await field(page, 'function')).fill(words);
  await list.getByRole('button', { name }).click();
}
