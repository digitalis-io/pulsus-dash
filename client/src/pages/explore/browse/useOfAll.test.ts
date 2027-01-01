// unit:query-of-all (SRF-093): the head of a narrowed list says of how many, only where that is known.
import { renderHook } from '@testing-library/react';
import { expect, it } from 'vitest';
import { useOfAll } from './useOfAll';

it('unit:query-of-all: of how many, once all were seen, for the same time and source', () => {
  const all = ['a', 'b', 'c'];
  const first: Parameters<typeof useOfAll>[0] = { of: 'x', keys: ['a'], isAll: false };
  const { result, rerender } = renderHook(useOfAll, { initialProps: first });
  const now = (of: string, keys: readonly string[] | null, isAll = false) => {
    rerender({ of, keys, isAll });
    return result.current;
  };
  // Opened by a link, nobody knows of how many.
  expect(result.current).toBe('1');
  expect(now('x', all, true)).toBe('3');
  expect(now('x', ['b', 'c'])).toBe('2 of 3');
  // One that wasn't among them: they weren't all.
  expect(now('x', ['b', 'z'])).toBe('2');
  expect(now('x', null)).toBeNull();
  expect(now('y', ['b'])).toBe('1');
});
