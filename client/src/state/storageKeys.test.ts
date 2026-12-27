import { globSync, readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { PREFS_CHANNEL } from '../boards/prefs';
import { SESSION_CHANNEL } from '../signin/channel';
import { clearUserKeys, DEVICE_KEYS, ownStorage, USER_KEYS } from './storageKeys';

/** Names that aren't keys, and the keys of tests and benches. */
const OTHERS: readonly string[] = [PREFS_CHANNEL, SESSION_CHANNEL, 'pulsus-dash.bench.boardList'];

const fill = (): void => {
  for (const s of [localStorage, sessionStorage]) {
    for (const k of [...DEVICE_KEYS, ...USER_KEYS]) s.setItem(k, 'x');
  }
};
const left = (s: Storage): string[] => Object.keys(s).sort();
const device = [...DEVICE_KEYS].sort();

describe('unit:storage-keys', () => {
  it('every key the app names is of the device or of its user', () => {
    const known = new Set<string>([...DEVICE_KEYS, ...USER_KEYS, ...OTHERS]);
    const files = globSync('src/**/*.{ts,tsx}').filter(
      (f) => !/\.test\.tsx?$/.test(f) && !f.startsWith('src/test/'),
    );
    expect(files.length).toBeGreaterThan(300);
    const found = files.flatMap((f) =>
      [...readFileSync(f, 'utf8').matchAll(/['"`](pulsus-dash\.[\w.-]*)/g)].map((m) => m[1] ?? ''),
    );
    expect(found).toEqual(expect.arrayContaining(['pulsus-dash.theme', 'pulsus-dash.boardTree']));
    const strange = found.filter((k) => !known.has(k) && !k.startsWith('pulsus-dash.stub.'));
    expect([...new Set(strange)]).toEqual([]);
  });

  it('signing out leaves the device’s', () => {
    fill();
    clearUserKeys();
    expect(left(localStorage)).toEqual(device);
    expect(left(sessionStorage)).toEqual(device);
  });

  it('what another person left goes, in each storage by itself', () => {
    ownStorage('ada');
    localStorage.setItem('pulsus-dash.boardTree', 'ada’s');
    sessionStorage.setItem('pulsus-dash.editor.splits', 'ada’s');
    ownStorage('ada');
    expect(localStorage.getItem('pulsus-dash.boardTree')).toBe('ada’s');
    // Ben has signed in in another tab, which has cleared what the tabs share.
    localStorage.clear();
    localStorage.setItem('pulsus-dash.user', 'ben');
    localStorage.setItem('pulsus-dash.boardTree', 'ben’s');
    ownStorage('ben');
    expect(localStorage.getItem('pulsus-dash.boardTree')).toBe('ben’s');
    expect(sessionStorage.getItem('pulsus-dash.editor.splits')).toBeNull();
  });

  it('with sign-in off nothing is written or cleared, until it is turned on and off again', () => {
    localStorage.setItem('pulsus-dash.boardTree', 'everybody’s');
    ownStorage(null);
    expect(Object.keys(localStorage)).toEqual(['pulsus-dash.boardTree']);
    ownStorage('ada');
    expect(localStorage.getItem('pulsus-dash.boardTree')).toBeNull();
    localStorage.setItem('pulsus-dash.boardTree', 'ada’s');
    ownStorage(null);
    expect(Object.keys(localStorage)).toEqual([]);
  });
});
