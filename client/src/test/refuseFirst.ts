import { vi, type Mock } from 'vitest';
import type { StubApi } from '../api/StubApi';
import { ApiError } from '../api/types';

/** The first `n` calls of `method` are refused (429 `busy`); the others reach the stub (#813). */
export function refuseFirst(
  api: StubApi,
  method: 'queryRange' | 'queryInstant',
  n: number,
): Mock<(...a: unknown[]) => Promise<unknown>> {
  const real = api[method].bind(api) as (...a: unknown[]) => Promise<unknown>;
  let left = n;
  const spy = vi.fn((...a: unknown[]) =>
    left-- > 0 ? Promise.reject(new ApiError('busy', 'too many queries')) : real(...a),
  );
  Object.assign(api, { [method]: spy });
  return spy;
}
