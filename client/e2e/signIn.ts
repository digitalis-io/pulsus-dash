/** The server with sign-in on, and its people (`tools/e2e/serve.sh signin`): of a throwaway database. */
import {
  expect,
  request,
  type APIRequestContext,
  type BrowserContext,
  type Page,
} from '@playwright/test';
import { BOARDS_API } from './boardApi.ts';

/** It needs a database of its own (docs/development/build-and-ci.md#end-to-end-tests). */
export const NO_SIGN_IN = process.env['E2E_PG_SIGNIN_OWNER_URL'] === undefined;
export const NEEDS_SIGN_IN = 'needs the second database (E2E_PG_SIGNIN_OWNER_URL)';

export const SIGN_IN_BFF = 'http://localhost:4178';
export const SIGN_IN_DEV = 'http://localhost:5175';
export const SESSION = '__Host-dash_session';

export const ADA = {
  email: 'ada@example.org',
  password: 'quiet-river-stone-42',
  name: 'Ada Okafor',
};
export const BEN = { email: 'ben@example.org', password: 'amber-field-lamp-73', name: 'Ben Falk' };
export const VIC = {
  email: 'vic@example.org',
  password: 'cedar-moon-kettle-58',
  name: 'Vic Marsh',
};
export type Person = typeof ADA;

/** Types into the form and sends it. A fixed e-mail stays. */
export async function fillIn(page: Page, who: Person, password = who.password): Promise<void> {
  const email = page.getByLabel('E-mail');
  if (await email.isEditable()) await email.fill(who.email);
  await page.getByLabel('Password', { exact: true }).fill(password);
  await page.getByRole('button', { name: 'Sign in', exact: true }).click();
}

/** Signed in, on the page that the form stood at. */
export async function signIn(page: Page, who: Person, url: string): Promise<void> {
  await page.goto(url);
  await fillIn(page, who);
  await page.locator('html[data-shell-ready="true"]').waitFor();
}

/** Ends the browser's session on the server; the browser keeps its cookie and doesn't know. */
export async function endSession(context: BrowserContext, base = SIGN_IN_BFF): Promise<void> {
  const other = await request.newContext({ storageState: await context.storageState() });
  const r = await other.post(`${base}/auth/logout`);
  expect(r.status()).toBe(204);
  await other.dispose();
}

export const veil = (page: Page) => page.locator('[data-page-cover]');

interface Head {
  readonly version: number;
  readonly title: string;
  readonly updated_by: { readonly name: string };
}
export const head = async (request: APIRequestContext, uid: string): Promise<Head> =>
  (await (await request.get(`${BOARDS_API}/${uid}`)).json()) as Head;

/** Gives a panel another title in Edit mode. */
export async function rename(page: Page, from: string, to: string): Promise<void> {
  await page.getByRole('button', { name: `Panel menu: ${from}` }).click();
  await page.getByRole('menuitem', { name: 'Edit panel' }).click();
  const editor = page.getByRole('dialog', { name: 'Edit panel' });
  await editor.getByRole('textbox', { name: 'Title' }).fill(to);
  await editor.getByRole('button', { name: 'Done' }).click();
  await expect(editor).toBeHidden();
}
