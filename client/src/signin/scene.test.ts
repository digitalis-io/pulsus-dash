import { expect, it } from 'vitest';
import { parse } from './scene';

it('reads a colour as the style sheet has it, also as a build shortens it', () => {
  expect(parse('#FFFFFF')).toEqual([255, 255, 255, 1]);
  expect(parse('#fff')).toEqual([255, 255, 255, 1]);
  expect(parse('#0a1426')).toEqual([10, 20, 38, 1]);
  expect(parse('#02050c33')).toEqual([2, 5, 12, 0.2]);
  expect(parse('#f003')).toEqual([255, 0, 0, 0.2]);
});
