/** `wireSecret` (#763 §3.3, ALR-062): the four things a secret field can say to the server. */
import { describe, expect, it } from 'vitest';
import { saved } from '../../test/contactsKit';
import { needed, NO_SECRET, savedStatus, secretOf, typed, wireSecret } from './secret';

describe('wireSecret (#763)', () => {
  it('writes none, keep, set and clear', () => {
    const status = saved('3f9a');
    expect(wireSecret(NO_SECRET)).toBeUndefined();
    expect(wireSecret({ op: 'keep', status })).toEqual({ keep: true });
    expect(wireSecret({ op: 'set', value: 'sk-canary', status })).toEqual({ value: 'sk-canary' });
    expect(wireSecret({ op: 'clear', status })).toBeNull();
  });

  it('reads a saved slot as keep and an empty one as nothing', () => {
    expect(secretOf(saved('3f9a'))).toEqual({ op: 'keep', status: saved('3f9a') });
    expect(secretOf({ set: false })).toEqual(NO_SECRET);
    expect(secretOf(undefined)).toEqual(NO_SECRET);
  });

  it('forgets an emptied new field but not an emptied replacement', () => {
    expect(typed(typed(NO_SECRET, 'a'), '')).toEqual(NO_SECRET);
    const s = typed(needed(saved()), '');
    expect(s).toEqual({ op: 'set', value: '', status: saved() });
    expect(savedStatus(s)).toEqual(saved());
    expect(savedStatus(needed(null))).toBeNull();
  });
});
