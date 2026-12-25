/**
 * unit:chunk-loader (#752): the one loader of every on-demand chunk (the editors, the alert dialogs,
 * the log stream). A failed import is forgotten, so the next load imports again. The chunk's
 * stylesheets are `chunkPreload.test.ts`'s.
 */
import { describe, expect, it, vi } from 'vitest';
import { chunkLoader } from './chunkLoader';

describe('unit:chunk-loader', () => {
  it('one import at a time; the loaded value is kept', async () => {
    const importer = vi.fn(() => Promise.resolve('module'));
    const l = chunkLoader(importer);
    expect(l.loaded()).toBeNull();
    await Promise.all([l.load(), l.load()]);
    await l.load();
    expect(importer).toHaveBeenCalledTimes(1);
    expect(l.loaded()).toBe('module');
  });

  it('after a failure, the next load imports again', async () => {
    const importer = vi
      .fn(() => Promise.resolve('module'))
      .mockRejectedValueOnce(new Error('offline'));
    const l = chunkLoader(importer);
    await expect(l.load()).rejects.toThrow('offline');
    expect(l.loaded()).toBeNull();
    await expect(l.load()).resolves.toBe('module');
    expect(importer).toHaveBeenCalledTimes(2);
  });
});
