/** `unit:audit-check-page` (#992, ENT-017): the check goes on part after part, can be stopped and goes on again; its outcomes, and the hash that somebody noted. */
import { act, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AuditCheck } from '../../../api/audit';
import { StubApi } from '../../../api/StubApi';
import { ApiError } from '../../../api/types';
import { installResizeObserver } from '../../../test/fakeResizeObserver';
import { locationOf, renderApp, T } from '../../../test/renderApp';
import { seedWith } from '../../../test/seeds';

let close = (): void => undefined;
beforeEach(installResizeObserver);
afterEach(() => {
  close();
  localStorage.removeItem('pulsus-dash.stub.audit');
  vi.useRealTimers();
  vi.restoreAllMocks();
});

async function open(how = '', permissions?: string[]) {
  localStorage.setItem('pulsus-dash.stub.audit', how);
  const seed = seedWith();
  if (permissions !== undefined) seed.session.permissions = permissions;
  const api = new StubApi(seed, () => T);
  const store = await api.audit();
  const check = vi.spyOn(store, 'check');
  const app = renderApp('/t/demo/admin/audit?from=now-30d&to=now&refresh=off', {
    api,
    now: () => T,
  });
  close = app.view.unmount;
  await screen.findByRole('region', { name: /Changes, newest first/ });
  return { check, ...app };
}
const button = () => screen.getByRole('button', { name: 'Check' });
const region = () => screen.getByRole('region', { name: 'Is the log as it was written?' });
const press = (user: Awaited<ReturnType<typeof open>>['user'], name: string) =>
  user.click(within(region()).getByRole('button', { name }));
const PART: AuditCheck = { checked: 5, from: '2026-11-01T00:00:00Z', to: '2026-11-02T00:00:00Z' };
const refusal = (kind: 'unavailable' | 'network' | 'invalid', reason?: string) =>
  new ApiError(kind, 'x', reason === undefined ? {} : { detail: { hint: { reason } } });
const signalOf = (c: { mock: { calls: unknown[][] } }, n: number) =>
  c.mock.calls[n]?.[1] as AbortSignal;

describe('unit:audit-check-page', () => {
  it('goes through all parts once, and says what it found with the last hash', async () => {
    const { user, check } = await open();
    expect(screen.queryByRole('region', { name: 'Is the log as it was written?' })).toBeNull();
    expect(check).not.toHaveBeenCalled();
    await user.click(button());
    expect(
      await screen.findByText(/^Unbroken from .*, \d+ entries\. It begins/),
    ).toBeInTheDocument();
    const after = check.mock.calls.map(([q]) => q.after);
    expect(after.length).toBeGreaterThan(2);
    expect(after[0]).toBeUndefined();
    expect(new Set(after).size).toBe(after.length);
    expect(screen.getByText(/^Last hash: [0-9a-f]{64}, of the entry of 19 Nov 2026/)).toBeVisible();
    await press(user, 'Close');
    expect(screen.queryByText(/^Unbroken/)).toBeNull();
    expect(button()).toHaveFocus();
  });

  it('names the entries to look at, and each opens in the list', async () => {
    const { user, router } = await open('look');
    await user.click(button());
    await screen.findByText(/but for what follows/);
    const unclear = within(region()).getByRole('group', { name: /nobody can tell/ });
    const [one] = within(unclear).getAllByRole('button');
    expect(one).toHaveTextContent('19 Nov 2026, 12:42:00');
    expect(within(region()).getByRole('group', { name: /as an earlier release/ })).toBeVisible();
    if (one !== undefined) await user.click(one);
    expect(locationOf(router)).toMatch(/entry=\d+/);
    expect(await screen.findByText('Severity: from SEV3 to SEV2')).toBeInTheDocument();
  });

  it('a fault: where, with the way to the entry, and no last hash', async () => {
    const { user, router } = await open('gap');
    await user.click(button());
    await screen.findByText(/^Broken: between the entries of/);
    expect(screen.queryByText(/^Last hash/)).toBeNull();
    await press(user, 'Show the one before it');
    const before = locationOf(router);
    await press(user, 'Show this entry');
    expect(locationOf(router)).toContain('entry=');
    expect(locationOf(router)).not.toBe(before);
    expect(await screen.findByRole('button', { name: /^Hide.*Renamed the folder/ })).toBeVisible();
  });

  it('can be stopped, says how far it came, and goes on from there', async () => {
    const { user, check } = await open('slow');
    await user.click(button());
    await screen.findByText(/^30 entries checked, up to/);
    await press(user, 'Stop');
    expect(signalOf(check, 1).aborted).toBe(true);
    expect(button()).toHaveFocus();
    expect(screen.getByText('Stopped.')).toBeInTheDocument();
    expect(screen.getByText(/^So far it is unbroken.*30 entries/)).toBeInTheDocument();
    expect(screen.queryByText(/^(Unbroken|Last hash)/)).toBeNull();
    localStorage.setItem('pulsus-dash.stub.audit', '');
    const { after } = check.mock.calls[1]?.[0] ?? {};
    await press(user, 'Go on');
    await screen.findByText(/^Unbroken from .*It begins/);
    expect(check.mock.calls[2]?.[0].after).toBe(after);
  });

  it('a lost answer keeps what was checked, and goes on', async () => {
    const { user, check } = await open();
    check.mockResolvedValueOnce({ ...PART, start: 'first', next: '7' });
    check.mockRejectedValueOnce(refusal('network'));
    check.mockResolvedValueOnce({ ...PART, hash: 'a' });
    await user.click(button());
    await screen.findByText('No answer came.');
    expect(screen.getByText(/^So far it is unbroken.*5 entries/)).toBeInTheDocument();
    await press(user, 'Go on');
    expect(await screen.findByText(/^Unbroken from .*, 10 entries/)).toBeInTheDocument();
    expect(check.mock.calls.map(([q]) => q.after)).toEqual([undefined, '7', '7']);
  });

  it.each([
    [
      refusal('unavailable', 'audit.check.busy'),
      'Another check is running now. Try again in a moment.',
    ],
    [refusal('network'), 'No answer came.'],
    [refusal('unavailable'), 'The log can’t be checked now.'],
  ])('says why it couldn’t begin', async (e, says) => {
    const { user, check } = await open();
    check.mockRejectedValueOnce(e);
    await user.click(button());
    expect(await screen.findByText(says)).toBeInTheDocument();
    expect(within(region()).queryByRole('button', { name: 'Go on' })).toBeNull();
    expect(screen.queryByText(/unbroken/i)).toBeNull();
  });

  it('begins anew when the entry it was at isn’t there any more', async () => {
    const { user, check } = await open();
    check.mockResolvedValueOnce({ ...PART, start: 'first', next: '7' });
    check.mockRejectedValueOnce(refusal('invalid'));
    await user.click(button());
    expect(await screen.findByText(/^An entry went while/)).toBeInTheDocument();
    expect(within(region()).queryByRole('button', { name: 'Go on' })).toBeNull();
    expect(screen.queryByText(/unbroken/i)).toBeNull();
  });

  it('waits when somebody else’s check has its turn between two parts', async () => {
    const { user, check } = await open();
    check.mockResolvedValueOnce({ ...PART, start: 'first', next: '7' });
    check.mockRejectedValueOnce(refusal('unavailable', 'audit.check.busy'));
    check.mockResolvedValueOnce({ ...PART, hash: 'a' });
    await user.click(button());
    expect(
      await screen.findByText(/^Unbroken from .*, 10 entries/, {}, { timeout: 8000 }),
    ).toBeInTheDocument();
    expect(check).toHaveBeenCalledTimes(3);
  });

  it('ends with the page, and a late answer of a stopped one says nothing', async () => {
    const { user, check, router } = await open();
    let answer: (c: AuditCheck) => void = () => undefined;
    check.mockImplementationOnce(() => new Promise((r) => (answer = r)));
    await user.click(button());
    await press(user, 'Stop');
    await act(async () => {
      answer({ ...PART, start: 'first', hash: 'a' });
      await Promise.resolve();
    });
    expect(screen.getByText('Nothing was checked.')).toBeInTheDocument();
    check.mockImplementationOnce(() => new Promise(() => undefined));
    await user.click(button());
    await act(() => router.navigate('/t/demo/boards'));
    expect(signalOf(check, 1).aborted).toBe(true);
  });

  it('compares with a noted hash, once it is asked for and is one', async () => {
    const { user, check } = await open();
    await user.click(button());
    const line = await screen.findByText(/^Last hash/);
    const hash = /[0-9a-f]{64}/.exec(line.textContent)?.[0] ?? '';
    expect(screen.queryByRole('textbox', { name: 'The hash that was noted' })).toBeNull();
    await press(user, 'Compare with a noted hash');
    const field = screen.getByRole('textbox', { name: 'The hash that was noted' });
    expect(field).toHaveFocus();
    const n = check.mock.calls.length;
    await user.type(field, 'abc{Enter}');
    expect(screen.getByText(/^A hash has 64 signs/)).toBeInTheDocument();
    expect(check).toHaveBeenCalledTimes(n);
    await user.clear(field);
    await user.type(field, ` ${hash.toUpperCase()} {Enter}`);
    expect(await screen.findByText(/^The hash that you gave is that of the entry/)).toBeVisible();
    expect(check.mock.calls.slice(n).every(([q]) => q.expect === hash)).toBe(true);
    await user.clear(field);
    await user.type(field, `${'0'.repeat(64)}{Enter}`);
    expect(await screen.findByText(/^No entry has the hash that you gave/)).toBeInTheDocument();
    // The next one by the button compares with nothing.
    await user.click(button());
    await waitFor(() => {
      expect(screen.queryByText(/that you gave/)).toBeNull();
    });
    expect(check.mock.calls.at(-1)?.[0].expect).toBeUndefined();
  });

  it('is there for who may read the log, also without retention.write', async () => {
    await open('', ['audit.read']);
    expect(button()).toBeInTheDocument();
  });
});
