import { vi, type Mock } from 'vitest';
import type { StubApi } from '../api/StubApi';
import { ApiError } from '../api/types';

/**
 * The first `n` calls of `method` that `which` takes (default all) are refused (429 `busy`, with
 * `retryAfter` seconds when given); the others reach the stub (#813).
 */
export function refuseFirst(
  api: StubApi,
  method: 'queryRange' | 'queryInstant',
  n: number,
  o: { readonly retryAfter?: string; readonly which?: (req: unknown) => boolean } = {},
): Mock<(...a: unknown[]) => Promise<unknown>> {
  const real = api[method].bind(api) as (...a: unknown[]) => Promise<unknown>;
  let left = n;
  const detail = o.retryAfter === undefined ? {} : { hint: { retryAfter: o.retryAfter } };
  const spy = vi.fn((...a: unknown[]) =>
    (o.which?.(a[1]) ?? true) && left-- > 0
      ? Promise.reject(new ApiError('busy', 'too many queries', { detail }))
      : real(...a),
  );
  Object.assign(api, { [method]: spy });
  return spy;
}
