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

/** What a 200 brought, whatever it is; an abort as it is, any other failure an `ApiError`. */
export async function answered(
  request: () => Promise<{ data?: unknown; error?: unknown; response: Response }>,
  planned?: PlannedDecoder,
): Promise<unknown> {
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
  return r.data;
}

/** The object a 200 brought; anything else is `badResponse`. */
export async function answer(...of: Parameters<typeof answered>): Promise<Obj> {
  const body = await answered(...of);
  if (!isObj(body)) throw bad('the answer');
  return body;
}
