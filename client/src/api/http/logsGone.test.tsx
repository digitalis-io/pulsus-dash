/**
 * unit:logs-decoder-late, on the screen: after a release has removed the decoder's file, a log chart
 * of a board and the volume of the logs page say that a part of the page could not be loaded and
 * that a reload helps, not that the server is away.
 */
import { screen, waitFor, within } from '@testing-library/react';
import createClient from 'openapi-fetch';
import { afterEach, beforeEach, expect, it, describe, vi } from 'vitest';
import streamsRaw from '../../../../wire/fixtures/json/logql-streams-backward-1.json?raw';
import volumeRaw from '../../../../wire/fixtures/json/logql-volume.json?raw';
import { installLogLayout, logPanel, openLogBoard } from '../../test/boardLogKit';
import { ready as boardReady, show } from '../../test/boardPanelKit';
import { panelOf } from '../../test/boardTestKit';
import {
  installIntersectionObserver,
  uninstallIntersectionObserver,
} from '../../test/fakeIntersectionObserver';
import { installResizeObserver } from '../../test/fakeResizeObserver';
import {
  logsUrl,
  openLogs,
  page,
  ready,
  rowsOf,
  scriptedLogsPageApi,
} from '../../test/logsPageKit';
import type { paths } from '../gen/schema';
import { HttpApi } from '../HttpApi';
import { logDecoder } from './logDecoder';

vi.mock('../../editor/editor', () => import('../../test/fakeEditor'));
vi.mock('../../editor/logqlEditor', () => import('../../test/fakeLogqlEditor'));

const GONE =
  'A part of the page could not be loaded. A new version may have been released: save your changes, then reload the page.';

/** Answers each query with 200; its decoder is gone. */
const http = new HttpApi(
  createClient<paths>({
    baseUrl: 'http://localhost',
    fetch: (req: Request) =>
      Promise.resolve(
        new Response(new URL(req.url).pathname.endsWith('/volume') ? volumeRaw : streamsRaw, {
          headers: { 'Content-Type': 'application/json' },
        }),
      ),
  }),
);

let restore: () => void = () => undefined;
beforeEach(() => {
  installResizeObserver();
  installIntersectionObserver();
  restore = installLogLayout();
  logDecoder.reset(() =>
    Promise.reject(new TypeError('Failed to fetch dynamically imported module')),
  );
});
afterEach(() => {
  logDecoder.reset();
  restore();
  uninstallIntersectionObserver();
});

describe('unit:logs-decoder-late', () => {
  it("a board's log chart asks for a reload", async () => {
    const t = openLogBoard([logPanel('p-1', 'V', '{app="a"}', 'bars')]);
    t.api.queryLogs = http.queryLogs.bind(http);
    t.api.queryVolume = http.queryVolume.bind(http);
    await boardReady('V');
    show('V');
    await waitFor(() => {
      expect(within(panelOf('V')).getByRole('alert')).toHaveTextContent(GONE);
    });
  });

  it("the logs page's volume asks for a reload", async () => {
    const s = scriptedLogsPageApi();
    s.api.queryVolume = http.queryVolume.bind(http);
    openLogs(logsUrl('{app="a"}'), { api: s.api });
    await ready();
    await waitFor(() => {
      expect(s.logs).toHaveLength(1);
    });
    await s.logs[0]?.resolve(page(rowsOf(3), null));
    await waitFor(() => {
      expect(
        within(screen.getByRole('region', { name: 'Volume' })).getByRole('alert'),
      ).toHaveTextContent(`The volume could not be loaded: ${GONE}`);
    });
  });

  it("the logs page's lines ask for a reload", async () => {
    const s = scriptedLogsPageApi();
    s.api.queryLogs = http.queryLogs.bind(http);
    openLogs(logsUrl('{app="a"}'), { api: s.api });
    await ready();
    expect(await screen.findByText(GONE)).toBeInTheDocument();
  });
});
