/** What the routes that load with a page have in common: the body of a 200, or an `ApiError`. */
import { queryError, type PlannedDecoder } from '../queryError';
import { ApiError } from '../types';

export type Obj = Readonly<Record<string, unknown>>;

export const bad = (what: string): ApiError =>
  new ApiError('badResponse', `${what} is not as expected`);
export const isObj = (v: unknown): v is Obj =>
  typeof v === 'object' && v !== null && !Array.isArray(v);
export const isCount = (v: unknown): v is number =>
  typeof v === 'number' && Number.isFinite(v) && v >= 0;

/** The body of a 200; an abort as it is, any other failure an `ApiError`. */
export async function answer(
  request: () => Promise<{ data?: unknown; error?: unknown; response: Response }>,
  planned?: PlannedDecoder,
): Promise<Obj> {
  let r: Awaited<ReturnType<typeof request>>;
  try {
    r = await request();
  } catch (e) {
    if (e instanceof DOMException && e.name === 'AbortError') throw e;
    throw new ApiError('network', 'the BFF could not be reached');
  }
  if (r.data === undefined) {
    const e = queryError(r.response.status, r.error, planned);
    const after = r.response.status === 429 ? r.response.headers.get('Retry-After') : null;
    if (after !== null) e.detail.hint = { ...e.detail.hint, retryAfter: after };
    throw e;
  }
  if (!isObj(r.data)) throw bad('the answer');
  return r.data;
}
