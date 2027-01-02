import { expect, it } from 'vitest';
import { withoutCodes } from './codes';

it("unit:log-codes: a terminal's codes are not part of what a line says", () => {
  const e = '\u001b';
  expect(
    withoutCodes(`${e}[2m11:34:12${e}[0m ${e}[1;31mERROR${e}[0m latency${e}[2m=${e}[0m395 ms`),
  ).toBe('11:34:12 ERROR latency=395 ms');
  expect(withoutCodes('a[2m] = [0m')).toBe('a[2m] = [0m');
});
