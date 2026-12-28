import { createServer, request as ask, type IncomingHttpHeaders, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { expect, test, type Page } from '@playwright/test';
import { E2E_VERSION, HTTP_BFF, NEEDS_BFF, PREVIEW } from './bff.ts';
import { fakeRequests } from './fake.ts';

/** Collects console errors and page errors. */
function errorsOf(page: Page): string[] {
  const errors: string[] = [];
  page.on('console', (m) => {
    if (m.type() === 'error') errors.push(m.text());
  });
  page.on('pageerror', (e) => errors.push(e.message));
  return errors;
}

test.describe('e2e:bff-http-shell', () => {
  test.skip(PREVIEW, NEEDS_BFF);
  test.use({ baseURL: HTTP_BFF });

  test('the http build bootstraps from the BFF', async ({ page, request }) => {
    const errors = errorsOf(page);
    await page.goto('/');
    await page.locator('html[data-shell-ready="true"]').waitFor();
    expect(new URL(page.url()).pathname).toBe('/t/demo/boards');

    const sidebar = page.locator('aside');
    await expect(sidebar.getByText('Data source: demo · Connected')).toBeVisible();
    // The data-source check reached the e2e fake (T06-025).
    const checks = await fakeRequests(request, {
      path: '/api/v1/status/runtimeinfo',
      state: 'completed',
    });
    expect(checks.length).toBeGreaterThanOrEqual(1);
    expect(checks.every((r) => r.transcript === 'runtimeinfo')).toBe(true);

    await page.getByRole('button', { name: 'LU, user menu: Local user', exact: true }).click();
    const menu = page.getByRole('menu', { name: 'LU, user menu: Local user', exact: true });
    await menu.waitFor();
    await expect(menu.getByRole('menuitem', { name: 'Sign out' })).toHaveCount(0);
    await menu.getByRole('menuitem', { name: 'About Pulsus Dash' }).click();
    const about = page.getByRole('dialog', { name: 'About Pulsus Dash' });
    await expect(about.getByText(`Server version ${E2E_VERSION}`)).toBeVisible();
    expect(errors).toEqual([]);
  });
});

/**
 * `e2e:foreign-authorization` (#60): sign-in proxies add an Authorization of their own to all that a browser sends. The
 * pages and the live alert feed go on as without it, in a real browser: with a scheme or a bearer that isn't ours.
 */
test.describe('e2e:foreign-authorization', () => {
  test.skip(PREVIEW, NEEDS_BFF);

  /** A proxy before the BFF that adds the header, and passes on Host. */
  const proxy = async (authorization: string, upgrades: IncomingHttpHeaders[]): Promise<Server> => {
    const to = new URL(HTTP_BFF);
    const options = (method: string | undefined, path: string | undefined, headers: object) => ({
      hostname: to.hostname,
      port: to.port,
      method,
      path,
      headers: { ...headers, authorization },
    });
    const server = createServer((req, res) => {
      req.pipe(
        ask(options(req.method, req.url, req.headers), (up) => {
          res.writeHead(up.statusCode ?? 502, up.headers);
          up.pipe(res);
        }),
      );
    });
    server.on('upgrade', (req, socket) => {
      upgrades.push(req.headers);
      const up = ask(options(req.method, req.url, req.headers));
      const head = (status: number, headers: IncomingHttpHeaders) =>
        `HTTP/1.1 ${String(status)} x\r\n${Object.entries(headers)
          .map(([k, v]) => `${k}: ${String(v)}\r\n`)
          .join('')}\r\n`;
      up.on('upgrade', (r, upstream) => {
        socket.write(head(101, r.headers));
        upstream.pipe(socket).pipe(upstream);
        upstream.on('error', () => socket.destroy());
        socket.on('error', () => upstream.destroy());
      });
      up.on('response', (r) => socket.end(head(r.statusCode ?? 502, { connection: 'close' })));
      up.end();
    });
    await new Promise<void>((done) => server.listen(0, 'localhost', done));
    return server;
  };

  for (const [name, authorization] of [
    ['an opaque bearer', 'Bearer opaque.of-a-proxy'],
    ['Basic', 'Basic c29tZW9uZTpzb21ldGhpbmc='],
  ] as const) {
    test(`pages and the live feed behind a proxy that adds ${name}`, async ({ page }) => {
      const upgrades: IncomingHttpHeaders[] = [];
      const server = await proxy(authorization, upgrades);
      try {
        const base = `http://localhost:${String((server.address() as AddressInfo).port)}`;
        await page.goto(base);
        await page.locator('html[data-shell-ready="true"]').waitFor();
        await expect(
          page.locator('aside').getByText('Data source: demo · Connected'),
        ).toBeVisible();
        const said = await page.evaluate(
          () =>
            new Promise<string>((done) => {
              const ws = new WebSocket(
                `ws://${location.host}/api/dash/v1/alerting/feed?user=local`,
              );
              ws.onopen = () => {
                ws.send('{"type":"ping"}');
              };
              ws.onmessage = (m) => {
                done(String(m.data));
              };
              ws.onclose = (c) => {
                done(`closed ${String(c.code)}`);
              };
            }),
        );
        expect(said).toBe('{"type":"pong"}');
        expect(upgrades).toHaveLength(1);
        expect(upgrades[0]?.origin).toBe(base);
        test.info().annotations.push({
          type: 'Sec-Fetch-Site with an upgrade',
          description: String(upgrades[0]?.['sec-fetch-site']),
        });
        // Without the browser the opaque one is a program's mistake.
        const plain = await fetch(`${base}/api/dash/v1/version`);
        expect(plain.status).toBe(authorization.startsWith('Bearer') ? 401 : 200);
      } finally {
        server.closeAllConnections();
        server.close();
      }
    });
  }
});
