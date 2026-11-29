/** unit:zone-param (#294): the `tz` key of the URL, the session's time zone. */
import { describe, expect, it } from 'vitest';
import { isZoneName, withZoneParam, zoneParam } from './zoneParam';

describe('unit:zone-param', () => {
  it('reads a real zone, else none', () => {
    expect(zoneParam(new URLSearchParams('tz=UTC'))).toBe('UTC');
    expect(zoneParam(new URLSearchParams('tz=Europe%2FParis'))).toBe('Europe/Paris');
    expect(zoneParam(new URLSearchParams('tz=Mars%2FBase'))).toBeNull();
    expect(zoneParam(new URLSearchParams('tz=browser'))).toBeNull();
    expect(zoneParam(new URLSearchParams(''))).toBeNull();
    expect(isZoneName('Asia/Tokyo')).toBe(true);
    expect(isZoneName('nowhere')).toBe(false);
  });

  it('sets or removes the key, keeping the others in order', () => {
    const rest = [
      ['a', '1'],
      ['tz', 'UTC'],
      ['var-x', '2'],
    ] as const;
    expect(withZoneParam(rest, 'Asia/Tokyo')).toEqual([
      ['a', '1'],
      ['tz', 'Asia/Tokyo'],
      ['var-x', '2'],
    ]);
    expect(withZoneParam(rest, null)).toEqual([
      ['a', '1'],
      ['var-x', '2'],
    ]);
    expect(withZoneParam([['a', '1']], 'UTC')).toEqual([
      ['a', '1'],
      ['tz', 'UTC'],
    ]);
  });
});
