import { describe, expect, it } from 'vitest';
import { newCreateKey } from './createKey';

describe('newCreateKey (#629)', () => {
  it('is 32 hex digits and new each time', () => {
    const a = newCreateKey();
    expect(a).toMatch(/^[0-9a-f]{32}$/);
    expect(newCreateKey()).not.toBe(a);
  });
});
