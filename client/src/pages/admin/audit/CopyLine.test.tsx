/** `unit:audit-copy-line-page` (ENT-019): what the page says of the copy of the log: one quiet line, and a notice only while nothing can be sent. */
import { screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AuditCopy } from '../../../api/audit';
import { StubApi } from '../../../api/StubApi';
import { ApiError } from '../../../api/types';
import { NO_AUDIT_FILTER } from '../../../state/useAuditParams';
import { installResizeObserver } from '../../../test/fakeResizeObserver';
import { renderApp, T } from '../../../test/renderApp';
import { seedWith } from '../../../test/seeds';

let close = (): void => undefined;
beforeEach(installResizeObserver);
afterEach(() => {
  close();
  vi.restoreAllMocks();
});

async function open(first: AuditCopy | Error) {
  const api = new StubApi(seedWith(), () => T);
  const copy = vi.spyOn(await api.audit(), 'copy');
  const answers = (c: AuditCopy | Error): void => {
    copy.mockImplementation(() => (c instanceof Error ? Promise.reject(c) : Promise.resolve(c)));
  };
  answers(first);
  const query = '?from=now-30d&to=now&refresh=off';
  const app = renderApp(`/t/demo/admin/audit${query}`, { api, now: () => T });
  close = app.view.unmount;
  await screen.findByRole('group', { name: 'What was found' });
  return { copy, answers, ...app };
}
const at = '2026-11-18T09:00:00Z';
const waiting = { count: 1, since: '2026-11-18T09:12:00Z' };

describe('unit:audit-copy-line-page', () => {
  it.each<[string, AuditCopy, string | RegExp]>([
    ['begun', { on: true }, 'Each new entry is copied to PulsusDB. There was none yet.'],
    [
      'all sent',
      { on: true, copiedTo: at },
      /^Everything is copied to PulsusDB, up to the entry of 18 Nov 2026, \d\d:00\.$/,
    ],
    [
      'on its way',
      { on: true, copiedTo: at, waiting },
      /^1 entry waits, of 18 Nov 2026, \d\d:12\. Copied to PulsusDB up to the entry of 18 Nov 2026, \d\d:00\.$/,
    ],
    [
      'on its way, some skipped',
      { on: true, copiedTo: at, waiting, skipped: 1 },
      /^1 entry waits, of 18 Nov 2026, \d\d:12\. None waits up to the entry of 18 Nov 2026, \d\d:00\. 1 entry was never copied/,
    ],
    [
      'some skipped',
      { on: true, copiedTo: at, skipped: 1200 },
      /^No entry waits to be copied to PulsusDB\. The newest is of 18 Nov 2026, \d\d:00\. 1,200 entries were never copied: they were too old, or PulsusDB refused them\. Nothing is missing here\. The server’s log says which, and why\.$/,
    ],
  ])('%s: one quiet line', async (_, c, line) => {
    await open(c);
    expect(await screen.findByText(line)).toBeVisible();
    expect(screen.queryByText(/Not copied/)).toBeNull();
  });

  it('says nothing at all while the copy is off', async () => {
    const { copy, answers, user } = await open({ on: true, copiedTo: at });
    await screen.findByText(/^Everything is copied/);
    const before = copy.mock.calls.length;
    answers({ on: false });
    await user.click(screen.getByRole('button', { name: 'Refresh now' }));
    await waitFor(() => {
      expect(copy.mock.calls.length).toBeGreaterThan(before);
      expect(screen.queryByText(/cop(y|ied)/i)).toBeNull();
    });
  });

  it('says that the certificate isn’t trusted', async () => {
    await open({ on: true, failingSince: at, reason: 'certificate' });
    expect(await screen.findByText(/: its certificate isn’t trusted\.$/)).toBeVisible();
  });

  it('says since when it fails, why, what to do and how many wait; and no more of it once it goes on', async () => {
    const more = { ...waiting, count: 1000, orMore: true };
    const { answers, user } = await open({
      on: true,
      copiedTo: at,
      waiting: more,
      failingSince: waiting.since,
      reason: 'denied',
    });
    expect(
      await screen.findByText(
        /^Not copied to PulsusDB since 18 Nov 2026, \d\d:12: it refuses the user or the password\.$/,
      ),
    ).toBeVisible();
    expect(
      screen.getByText(/^Check them in the server’s settings\. The server goes on/),
    ).toBeVisible();
    expect(screen.getByText(/^1,000 entries or more wait, the oldest of .* Copied/)).toBeVisible();
    expect(screen.getByRole('region', { name: 'The copy at PulsusDB' })).toBeVisible();
    answers({ on: true, copiedTo: at });
    await user.click(screen.getByRole('button', { name: 'Refresh now' }));
    await screen.findByText(/^Everything is copied/);
    expect(screen.queryByText(/Not copied/)).toBeNull();
  });

  it('leads to the entry that holds up the rest', async () => {
    const api = new StubApi(seedWith(), () => T);
    const last = (await (await api.audit()).list(NO_AUDIT_FILTER, { fromMs: 0, toMs: null }))
      .items[3];
    const entry = last?.id ?? '';
    const { user, router } = await open({ on: true, failingSince: at, reason: 'mask', entry });
    await user.click(await screen.findByRole('button', { name: 'Show this entry' }));
    await waitFor(() => {
      expect(router.state.location.search).toContain(`entry=${entry}`);
    });
  });

  it('a reason that only a newer server knows is a fault of the server', async () => {
    const c = { on: true, failingSince: at, reason: 'toString' } as unknown as AuditCopy;
    await open(c);
    expect(await screen.findByText(/: the server has a fault\.$/)).toBeVisible();
  });

  it('says that it can’t be read, and not how it was before', async () => {
    const { answers, user } = await open({ on: true, copiedTo: at });
    await screen.findByText(/^Everything is copied/);
    answers(new ApiError('unavailable', 'x'));
    await user.click(screen.getByRole('button', { name: 'Refresh now' }));
    await waitFor(() => {
      expect(screen.getByText(/can’t be read now\.$/)).toBeVisible();
    });
    expect(screen.queryByText(/^Everything is copied/)).toBeNull();
  });
});
