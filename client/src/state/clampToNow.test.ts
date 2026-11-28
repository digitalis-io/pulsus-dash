import { describe, expect, it } from 'vitest';
import { clampToNow } from './clampToNow';

describe('clampToNow', () => {
  it('ends at now, the width kept', () => {
    expect(clampToNow(100, 300, 250)).toEqual([50, 250]);
    expect(clampToNow(100, 200, 250)).toEqual([100, 200]);
    expect(clampToNow(100, 250, 250)).toEqual([100, 250]);
  });
});
