import { describe, expect, it } from 'vitest';
import { formatSpan } from './span';

const S = 1_000;
const M = 60 * S;
const H = 60 * M;
const D = 24 * H;

describe('unit:range-length', () => {
  it.each([
    [D + 2 * H + 5 * M + 10 * S, '1d 2h 5m 10s'],
    [H, '1h'],
    [7 * D, '7d'],
    [D + 30 * S, '1d 30s'],
    [17 * M + 35 * S, '17m 35s'],
    [59 * M + 59_600, '1h'],
    [1_499, '1s'],
    [250, '250ms'],
    [0, '0ms'],
    [-5, '0ms'],
  ])('%d ms reads "%s"', (ms, text) => {
    expect(formatSpan(1_700_000_000_000, 1_700_000_000_000 + ms)).toBe(text);
  });
});
