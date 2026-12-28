/** `unit:tokens-model` (#60): what the pages say of a token, and what they expect the server to ask. */
import { describe, expect, it } from 'vitest';
import type { Token } from '../../api/tokens';
import { ApiError } from '../../api/types';
import {
  doesMore,
  lifetimes,
  recognise,
  statusOf,
  tokenMatches,
  tokenRefusal,
  tokensInOrder,
} from './tokensModel';

const NOW = Date.UTC(2026, 11, 28, 12);
const DAY = 86_400_000;
const token = (over: Partial<Token> = {}): Token => ({
  id: 't',
  name: 'production',
  owner: { kind: 'service_account', id: 's', name: 'terraform' },
  role: 'editor',
  effectiveRole: 'editor',
  last4: 'x7Qf',
  createdAt: new Date(NOW - DAY).toISOString(),
  createdBy: { kind: 'user', id: 'u', name: 'Ada Okafor' },
  expiresAt: new Date(NOW + 90 * DAY).toISOString(),
  state: 'live',
  ...over,
});
const at = (days: number) => new Date(NOW + days * DAY).toISOString();

describe('unit:tokens-model', () => {
  it('the last 14 days are told, and an end is an end', () => {
    const says = (over: Partial<Token>) => statusOf(token(over), NOW, 'Europe/London');
    expect(says({})).toEqual({ kind: 'live', text: 'until 28 Mar 2027' });
    expect(says({ expiresAt: at(14.5) })).toMatchObject({ kind: 'live' });
    expect(says({ expiresAt: at(14) })).toEqual({
      kind: 'soon',
      text: '14 days left',
      more: 'until 11 Jan 2027',
    });
    expect(says({ expiresAt: at(1.9) })).toMatchObject({ kind: 'soon', text: '1 day left' });
    expect(says({ expiresAt: at(0.5) })).toMatchObject({ text: 'Less than a day left' });
    // The list may be older than the end.
    expect(says({ expiresAt: at(-0.1) })).toEqual({ kind: 'ended', text: 'Expired 28 Dec' });
    expect(says({ state: 'revoked', revokedAt: at(-3) })).toEqual({
      kind: 'ended',
      text: 'Revoked 25 Dec',
    });
    expect(says({ state: 'disabled' }).kind).toBe('ended');
  });

  it('the lifetimes offered come from what the server says', () => {
    expect(lifetimes(90, 366)).toEqual([30, 90, 180, 365]);
    expect(lifetimes(60, 120)).toEqual([30, 60, 90, 120]);
    expect(lifetimes(7, 7)).toEqual([7]);
    expect(lifetimes(90, 730)).toEqual([30, 90, 180, 365, 730]);
  });

  it('the own password is expected where a live token may do more by the change', () => {
    const viewer = { role: 'viewer', active: true } as const;
    const admin = { role: 'admin', active: true } as const;
    expect(doesMore([token()], viewer, admin)).toBe(true);
    expect(doesMore([token({ role: 'viewer' })], viewer, admin)).toBe(false);
    expect(doesMore([token({ state: 'revoked' })], viewer, admin)).toBe(false);
    expect(doesMore([], viewer, admin)).toBe(false);
    expect(doesMore([token()], admin, viewer)).toBe(false);
    expect(doesMore([token()], { ...admin, active: false }, admin)).toBe(true);
  });

  it('ended ones are last, and the search finds owner, maker and last characters', () => {
    const list = [
      token({ id: 'gone', state: 'revoked', revokedAt: at(-9), expiresAt: at(1) }),
      token({ id: 'late', expiresAt: at(60) }),
      token({ id: 'soon', expiresAt: at(2) }),
      token({ id: 'just', state: 'revoked', revokedAt: at(-1), expiresAt: at(70) }),
    ];
    expect(tokensInOrder(list, NOW).map((t) => t.id)).toEqual(['soon', 'late', 'just', 'gone']);
    for (const q of ['prod', 'terra', 'okafor', 'x7qf'])
      expect(tokenMatches(token(), q)).toBe(true);
    expect(tokenMatches(token(), 'ben')).toBe(false);
    expect(recognise(token())).toBe('pulsus_sa_…x7Qf');
    expect(recognise(token({ owner: { kind: 'user', name: 'Ben' } }))).toBe('pulsus_pat_…x7Qf');
  });

  it('only a refusal that is certain says that nothing was done', () => {
    const e = (
      kind: 'conflict' | 'unavailable' | 'network' | 'unknown' | 'internal',
      reason?: string,
    ) =>
      tokenRefusal(
        new ApiError(kind, 'x', reason === undefined ? {} : { detail: { hint: { reason } } }),
      ).text;
    expect(e('conflict', 'tokens.many')).toMatch(/^Not done: there are as many/);
    expect(e('conflict', 'tokens.nodes')).toMatch(/^Not done: a server of an older release/);
    expect(e('unknown', 'sign_in.throttled')).toMatch(/^Not done: too many wrong passwords/);
    expect(e('unavailable', 'sign_in.busy')).toMatch(/^Not done: the server is busy/);
    expect(e('unavailable')).toMatch(/a token may have been made/);
    expect(e('network')).toMatch(/a token may have been made/);
    expect(e('internal')).toMatch(/a token may have been made/); // 500
    expect(e('unknown')).toMatch(/a token may have been made/); // 502 and 504, by a proxy
    expect(tokenRefusal(new SyntaxError('cut off')).text).toMatch(/a token may have been made/);
    expect(tokenRefusal(new ApiError('invalid', 'x')).text).not.toMatch(/may have been/);
  });
});
