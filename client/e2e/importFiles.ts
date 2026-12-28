/** Dashboard files for the import specs (#888 part B), written by hand, and the way to the dialog. */
import { expect, type Locator, type Page } from '@playwright/test';

interface P {
  readonly title: string;
  readonly type?: string;
  readonly expr?: string;
  /** x, y, w, h on 24 columns. */
  readonly at: readonly [number, number, number, number];
  readonly more?: Readonly<Record<string, unknown>>;
}

const panel = (p: P, i: number): Readonly<Record<string, unknown>> => {
  const sql = p.expr?.startsWith('select') === true;
  return {
    id: i + 1,
    title: p.title,
    type: p.type ?? 'timeseries',
    gridPos: { x: p.at[0], y: p.at[1], w: p.at[2], h: p.at[3] },
    datasource: { type: sql ? 'mysql' : 'prometheus' },
    targets: [{ refId: 'A', ...(sql ? { rawSql: p.expr } : { expr: p.expr ?? 'sum(up)' }) }],
    ...p.more,
  };
};
const board = (
  uid: string,
  title: string,
  folderTitle: string,
  panels: readonly P[],
): Readonly<Record<string, unknown>> => ({
  meta: { folderTitle },
  dashboard: { uid, title, schemaVersion: 39, panels: panels.map(panel) },
});

/** Panels of each verdict; one text that is markup. */
export const CHECKOUT = board('checkout', 'Checkout', 'Shop', [
  { title: 'Orders', type: 'stat', at: [0, 0, 6, 5], expr: 'sum(orders)' },
  { title: 'Failed payments', type: 'stat', at: [6, 0, 6, 5], expr: 'sum(payment_errors)' },
  {
    title: 'Open baskets',
    type: 'gauge',
    at: [12, 0, 6, 5],
    expr: 'sum(baskets)',
    more: { transformations: [{ id: 'reduce', options: {} }] },
  },
  { title: 'Sizes', type: 'table', at: [18, 0, 6, 5], expr: 'select size, count(*) from orders' },
  { title: 'Requests per second', at: [0, 5, 12, 9], expr: 'sum by (route) (rate(requests[5m]))' },
  {
    title: 'Latency',
    at: [12, 5, 12, 9],
    expr: 'max(latency)',
    more: { timeFrom: '1h', description: 'Of all routes' },
  },
  { title: '<b>Pods</b>', type: 'flowdiagram', at: [0, 14, 24, 8], expr: 'count(pods)' },
]);
export const QUEUES = board('queues', 'Queues', 'Platform', [
  { title: 'Depth', at: [0, 0, 12, 8], expr: 'sum by (queue) (depth)' },
  { title: 'Oldest message', at: [12, 0, 12, 8], expr: 'max(age)' },
]);

export const file = (name: string, v: unknown) => ({
  name,
  mimeType: 'application/json',
  buffer: Buffer.from(typeof v === 'string' ? v : JSON.stringify(v)),
});
export const FILES = [
  file('checkout.json', CHECKOUT),
  file('queues.json', QUEUES),
  file('notes.json', '{ "notes": ['),
];

export const importDialog = (page: Page): Locator =>
  page.getByRole('dialog', { name: 'Import dashboards' });

/** The dialog's own content, not its shell while it loads. */
export async function importReady(page: Page): Promise<Locator> {
  await page.getByText('Drop dashboard files here').waitFor();
  return importDialog(page);
}

export async function addFiles(
  page: Page,
  files: readonly ReturnType<typeof file>[] = FILES,
): Promise<void> {
  await importDialog(page)
    .locator('input[type="file"]')
    .setInputFiles([...files]);
  await expect(importDialog(page).getByText(/^Reading/)).toHaveCount(0);
}
