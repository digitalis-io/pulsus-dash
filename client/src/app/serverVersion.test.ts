/** unit:another-version (#423, T11-016): when an open page takes the server for an updated one. */
import { describe, expect, it, vi } from 'vitest';
import { serverVersion } from './serverVersion';

const OWN = 'a'.repeat(40);
const NEW = 'b'.repeat(40);
const NEWER = 'c'.repeat(40);

/** What the page says after answers at these seconds. */
function after(own: string | undefined, ...answers: (readonly [number, string | null])[]): boolean {
  let now = 0;
  const v = serverVersion(own, () => now);
  for (const [at, commit] of answers) {
    now = at * 1000;
    v.heard(commit);
  }
  return v.isOther();
}

describe('unit:another-version', () => {
  it('its own only, or none: never', () => {
    expect(after(OWN)).toBe(false);
    expect(after(OWN, [0, OWN], [500, OWN])).toBe(false);
    expect(after(OWN, [0, null], [500, null])).toBe(false);
  });

  it('others for two minutes with none of its own', () => {
    expect(after(OWN, [0, OWN], [10, NEW], [129, NEW])).toBe(false);
    expect(after(OWN, [0, OWN], [10, NEW], [130, NEW])).toBe(true);
    // The first answer at the start of the clock counts too.
    expect(after(OWN, [0, NEW], [120, NEW])).toBe(true);
    // Two updates soon after each other.
    expect(after(OWN, [0, NEW], [60, NEWER], [120, NEWER])).toBe(true);
  });

  it('its own among them starts it again: servers are updated one after another', () => {
    expect(after(OWN, [0, NEW], [100, OWN], [130, NEW], [240, NEW])).toBe(false);
    expect(after(OWN, [0, NEW], [100, OWN], [130, NEW], [250, NEW])).toBe(true);
  });

  it('once said it stays while one server lags, until only its own answer for two minutes', () => {
    const said = [
      [0, NEW],
      [120, NEW],
    ] as const;
    expect(after(OWN, ...said, [121, OWN])).toBe(true);
    expect(after(OWN, ...said, [121, OWN], [200, NEW], [242, OWN])).toBe(true);
    expect(after(OWN, ...said, [121, OWN], [240, OWN])).toBe(true);
    // Rolled back.
    expect(after(OWN, ...said, [121, OWN], [241, OWN])).toBe(false);
  });

  it('an answer without one says nothing either way', () => {
    expect(after(OWN, [0, NEW], [60, null], [120, NEW])).toBe(true);
    expect(after(OWN, [0, NEW], [120, null])).toBe(false);
  });

  it('a page without a commit of its own never says so', () => {
    expect(after(undefined, [0, NEW], [500, NEW])).toBe(false);
    expect(after('', [0, NEW], [500, NEW])).toBe(false);
  });

  it('tells those who listen when it changes', () => {
    let now = 0;
    const v = serverVersion(OWN, () => now);
    const changed = vi.fn();
    const stop = v.subscribe(changed);
    v.heard(NEW);
    now = 120_000;
    v.heard(NEW);
    expect(v.isOther()).toBe(true);
    expect(changed).toHaveBeenCalledTimes(1);
    stop();
    v.heard(OWN);
    now = 240_000;
    v.heard(OWN);
    expect(v.isOther()).toBe(false);
    expect(changed).toHaveBeenCalledTimes(1);
  });
});
