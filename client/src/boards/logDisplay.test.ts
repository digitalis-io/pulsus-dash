/** unit:log-display (#298): a log panel's saved display options with their defaults. */
import { describe, expect, it } from 'vitest';
import { logDisplay } from './logDisplay';

describe('unit:log-display', () => {
  it('defaults: no wrap, newest first, no row labels, the level tag', () => {
    expect(logDisplay(undefined)).toEqual({
      wrap: false,
      direction: 'backward',
      rowLabels: [],
      level: 'tag',
    });
  });

  it('the saved options', () => {
    expect(
      logDisplay({ wrap: true, order: 'oldest', rowLabels: ['app', 'pod'], level: 'none' }),
    ).toEqual({ wrap: true, direction: 'forward', rowLabels: ['app', 'pod'], level: 'none' });
    expect(logDisplay({ order: 'newest' }).direction).toBe('backward');
  });
});
