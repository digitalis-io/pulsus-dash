// unit:saved-own (T09-022 rule 8): what one's own changes made of a saved query is known after the page has gone, to the same person
// in the same tenant, and is bounded: what is forgotten is refused, never written over.
import { QueryClient } from '@tanstack/react-query';
import { describe, expect, it, vi } from 'vitest';
import { ApiError } from '../../api/types';
import type { SavedQueriesApi } from '../../api/savedQueries';
import { ownOf } from './own';
import { States } from './states';
import { Changes } from './saving';

describe('unit:saved-own', () => {
  it('is the same for the same person in the same tenant of the same page load, and for nobody else', () => {
    const client = new QueryClient();
    const mine = ownOf(client, 'demo', 'u1');
    expect(ownOf(client, 'demo', 'u1')).toBe(mine);
    for (const other of [
      ownOf(client, 'sandbox', 'u1'),
      ownOf(client, 'demo', 'u2'),
      ownOf(new QueryClient(), 'demo', 'u1'),
    ])
      expect(other).not.toBe(mine);
  });

  it('keeps few of them, those used last', () => {
    const client = new QueryClient();
    const [first, second] = ['t0', 't1'].map((t) => ownOf(client, t, 'u'));
    for (let i = 2; i < 40; i++) {
      ownOf(client, `t${i}`, 'u');
      expect(ownOf(client, 't0', 'u')).toBe(first);
    }
    expect(ownOf(client, 't1', 'u')).not.toBe(second);
  });

  it('follows a query through its latest changes, and forgets the oldest', () => {
    const s = new States();
    for (let i = 1; i < 2000; i++) s.became('a', `${i}`, `${i + 1}`);
    expect(s.latest('a', '1999')).toBe('2000');
    expect(s.latest('a', '1900')).toBe('2000');
    expect(s.latest('a', '1')).toBe('1');
    expect(s.latest('b', '1999')).toBe('1999');
  });

  it('what was sent is forgotten, the oldest first', async () => {
    const api = {
      update: vi.fn().mockRejectedValue(new ApiError('network', 'lost')),
    } as unknown as SavedQueriesApi;
    const c = new Changes();
    const send = (i: number) => c.change(api, `q${i}`, '1', { title: 'x' }).catch(() => undefined);
    for (let i = 0; i < 200; i++) await send(i);
    expect(c.size).toBeLessThanOrEqual(50);
    // However often it is pressed.
    for (let i = 0; i < 200; i++) await send(0);
    expect(c.size).toBeLessThanOrEqual(50);
  });

  it('of two answers the later state holds, whichever comes first', () => {
    const s = new States();
    s.became('a', '5', '7');
    s.became('a', '5', '6');
    expect(s.latest('a', '5')).toBe('7');
  });
});
