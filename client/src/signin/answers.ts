/** The sign-in routes and what their answers mean (#60, `docs/server/authentication.md`). */

export type Answer =
  | { readonly kind: 'ok'; readonly user: string }
  /** The temporary password is right: an own one must come with it. */
  | { readonly kind: 'own' }
  | { readonly kind: 'weak'; readonly rule: string }
  | { readonly kind: 'wait'; readonly why: 'wait' | 'many'; readonly seconds: number }
  | { readonly kind: 'wrong' | 'current' | 'off' | 'away' | 'proxies' | 'origin' }
  /** Only for a change: the page's session is over, or somebody else's. */
  | { readonly kind: 'ended'; readonly why: 'signed_out' | 'user_changed' };

interface Envelope {
  readonly error?: {
    readonly hint?: { readonly reason?: string };
    readonly fields?: readonly { readonly message_key?: string }[];
  };
}

const WEAK = 'password.weak.';

async function read(r: Response): Promise<Answer> {
  const body = (await r.json().catch(() => null)) as (Envelope & { user_id?: string }) | null;
  if (r.ok) return { kind: 'ok', user: body?.user_id ?? '' };
  const key = body?.error?.fields?.[0]?.message_key ?? '';
  if (key.startsWith(WEAK)) return { kind: 'weak', rule: key.slice(WEAK.length) };
  if (key === 'password.wrong') return { kind: 'current' };
  const after = Number(r.headers.get('Retry-After'));
  const seconds = Number.isFinite(after) && after > 0 ? after : 1;
  const reason = body?.error?.hint?.reason;
  switch (reason) {
    case 'sign_in.failed':
      return { kind: 'wrong' };
    case 'password.change_required':
      return { kind: 'own' };
    case 'sign_in.throttled':
      return { kind: 'wait', why: 'wait', seconds };
    case 'sign_in.busy':
      return { kind: 'wait', why: 'many', seconds };
    case 'sign_in.trusted_proxies':
      return { kind: 'proxies' };
    case 'sign_in.off':
      return { kind: 'off' };
    case 'cross_origin':
      return { kind: 'origin' };
    case 'signed_out':
    case 'user_changed':
      return { kind: 'ended', why: reason };
  }
  return { kind: 'away' };
}

/** A password goes in the body only: never in an address, a storage, a log or an error. */
async function post(path: string, body: object, headers: Record<string, string>): Promise<Answer> {
  try {
    return await read(
      await fetch(path, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...headers },
        body: JSON.stringify(body),
      }),
    );
  } catch {
    return { kind: 'away' };
  }
}

export const signIn = (email: string, password: string, own?: string): Promise<Answer> =>
  post(
    '/auth/password',
    { email, password, ...(own === undefined ? {} : { new_password: own }) },
    {},
  );

/** `headers` name the page's user. */
export const changePassword = (
  current: string,
  next: string,
  headers: Record<string, string>,
): Promise<Answer> => post('/auth/password/change', { current, new: next }, headers);

export interface SignInOptions {
  readonly sign_in: boolean;
  /** False: there is no administrator who could sign in. */
  readonly ready: boolean;
}

/** Null: the server doesn't say. */
export async function options(): Promise<SignInOptions | null> {
  try {
    const r = await fetch('/auth/options');
    return r.ok ? ((await r.json()) as SignInOptions) : null;
  } catch {
    return null;
  }
}
