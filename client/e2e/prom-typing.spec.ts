/**
 * `e2e:prom-typing`: PromQL typed key by key into the PromQL page stays as it was typed, and runs so (T09-020, rule 1). The
 * queries are the everyday ones, with every kind of bracket, string and window.
 */
import { expect, test, type Page } from '@playwright/test';
import { open, searchOf } from './helpers.ts';

const QUERIES = [
  'up{job="shop"}',
  '{job="shop"}',
  '{}',
  'up{job="shop",instance!="a"}',
  'up{job=\'shop\', instance=~"10.0.1.*|10.0.2.*"}',
  'http_requests_total{code!~"5..",service=~"cart|search"}',
  '{__name__=~"up|go_goroutines"}',
  '{"http_requests_total", code="200"}',
  'http_requests_total{route="/x/{}"}',
  'up{job=""}',
  'rate(http_requests_total[5m])',
  'rate(http_requests_total{job="shop"}[$__rate_interval])',
  'sum by (service, code) (rate(http_requests_total{job="shop"}[5m]))',
  'sum(rate(http_requests_total[5m])) by (service)',
  'sum without (instance) (up)',
  'histogram_quantile(0.95, sum by (le, route) (rate(http_request_duration_seconds_bucket{job=~"shop|cart",service!~"a.."}[$__rate_interval])))',
  'sum by (node) (rate(container_cpu_usage_seconds_total{pod!=""}[$__rate_interval]) * on (namespace, pod) group_left (node) kube_pod_info)',
  '(1 - node_memory_free_bytes{} / node_memory_free_bytes) * 100 > 90',
  'topk by (job) (3, go_goroutines)',
  'max_over_time((up / up)[1h:1m])',
  '(go_goroutines / go_goroutines offset 1d - 1) * 100',
  'go_goroutines > bool 5',
  'count_values("v", up)',
  'time() - go_goroutines @ end()',
  'predict_linear(go_goroutines[1h], 4*3600)',
  'label_replace(up, "host", "$1", "instance", "(.*):.*")',
  'absent(up{job="gone"}) or vector(0) # none',
] as const;

const PARTS = 3;

async function typed(page: Page, text: string, delay = 12): Promise<void> {
  const field = page.getByRole('textbox', { name: 'PromQL query' });
  await field.click();
  await page.keyboard.press('Control+a');
  await page.keyboard.press('Delete');
  await page.keyboard.type(text, { delay });
  await page.keyboard.press('Control+Enter');
}

for (let part = 0; part < PARTS; part++) {
  test(`e2e:prom-typing ${String(part + 1)} of ${String(PARTS)}`, async ({ page }) => {
    await open(page, '/t/demo/query/promql?from=now-1h&to=now&refresh=off');
    for (const [i, text] of QUERIES.entries()) {
      if (i % PARTS !== part) continue;
      await typed(page, text);
      if (text === '{}') {
        // Never sent; it stays in the field.
        await expect(page.getByRole('alert')).toContainText('would read everything');
        await expect(page.locator('.cm-content')).toHaveText(/^(\{\}|…)$/);
        continue;
      }
      await expect.poll(() => searchOf(page)['q'], { message: text }).toBe(text);
    }
  });
}

test('e2e:prom-typing at the speed of a person, while completion offers its own', async ({
  page,
}) => {
  await open(page, '/t/demo/query/promql?from=now-1h&to=now&refresh=off');
  for (const text of [
    'sum by (service) (rate(http_requests_total{service="cart"}[5m]))',
    '{service="checkout"}',
  ]) {
    await typed(page, text, 130);
    await expect.poll(() => searchOf(page)['q'], { message: text }).toBe(text);
  }
});

test('e2e:prom-typing after a press: "…" gives way to what is typed in it', async ({ page }) => {
  await open(page, '/t/demo/query/promql?from=now-1h&to=now&refresh=off');
  await page
    .locator('[data-tray="function"]')
    .getByRole('button', { name: /^max, / })
    .click();
  await expect.poll(() => searchOf(page)['q']).toBe('max({})');
  const field = page.getByRole('textbox', { name: 'PromQL query' });
  await expect(field).toHaveText('max(…)');
  await field.click();
  await page.keyboard.press('Home');
  for (let i = 0; i < 5; i++) await page.keyboard.press('ArrowRight');
  await page.keyboard.type('job="shop"');
  await page.keyboard.press('Control+Enter');
  await expect.poll(() => searchOf(page)['q']).toBe('max({job="shop"})');
});
