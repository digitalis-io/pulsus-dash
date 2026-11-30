/** `fitText`: a text that fits is kept whole; only one that does not is cut to a prefix and `…`. */
import { describe, expect, it } from 'vitest';
import { recordingContext } from '../../test/recordingContext';
import { fitText, truncated } from './text';

describe('unit:fit-text', () => {
  const ctx = recordingContext();

  it('keeps a text that fits, even with room for nothing more', () => {
    expect(fitText(ctx, 'Failed', 1000)).toBe('Failed');
    expect(fitText(ctx, 'Failed', 42)).toBe('Failed');
  });

  it('cuts a text that does not fit to the longest prefix with an ellipsis', () => {
    expect(fitText(ctx, 'Pending', 42)).toBe('Pendi…');
    expect(fitText(ctx, 'Pending', 10)).toBeNull();
    expect(truncated(ctx, 'Pending', 10)).toBe('P');
  });
});
