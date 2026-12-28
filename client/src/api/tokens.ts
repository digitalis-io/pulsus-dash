/**
 * Service accounts and access tokens (#60 §7; `docs/server/authentication.md#over-the-api`). Only the Users page and the dialog of
 * one's own tokens load it. The text of a token is in the one answer that makes it: whoever calls `add` or `addMine` holds it in the state of the
 * dialog that shows it, and nowhere else.
 */
import type { components } from './gen/schema';
import { ApiError, type Role } from './types';

type S = components['schemas'];

export type ServiceAccount = Readonly<S['ServiceAccount']>;
export type Token = Readonly<S['Token']>;
/** `defaultDays` and `maxDays`: how long a new one lives, unless told otherwise and at most. */
export type TokenList = Readonly<S['TokenList']>;
/** `password`: the caller's own. */
export type TokenNew = Readonly<S['TokenNew']>;
export type TokenMade = Readonly<S['TokenMade']>;
export interface AccountEdit {
  readonly name?: string;
  readonly role?: Role;
  readonly active?: boolean;
  /** The caller's own: needed when the change lets a live token do more. */
  readonly password?: string;
}

/** Errors as `UsersApi`. While sign-in is off each call is refused with `sign_in.off`. */
export interface TokensApi {
  accounts(signal?: AbortSignal): Promise<readonly ServiceAccount[]>;
  /** `AccountConflictError` when somebody has the name, as `editAccount`. */
  addAccount(name: string, role: Role): Promise<ServiceAccount>;
  /** `AccountConflictError` when `etag` isn't the account's any more. */
  editAccount(id: string, etag: string, change: AccountEdit): Promise<ServiceAccount>;
  /** Everybody's. */
  all(signal?: AbortSignal): Promise<TokenList>;
  add(account: string, token: TokenNew): Promise<TokenMade>;
  /** For good. One that had ended already is no error. */
  revoke(id: string): Promise<void>;
  /** One's own. */
  mine(signal?: AbortSignal): Promise<TokenList>;
  addMine(token: TokenNew): Promise<TokenMade>;
  revokeMine(id: string): Promise<void>;
}

/** Nothing was written. `changed`: somebody changed the account since it was read, and `current` is how it is now. `exists`: `current` has the name. */
export class AccountConflictError extends ApiError {
  readonly why: 'changed' | 'exists';
  readonly current: ServiceAccount;

  constructor(why: 'changed' | 'exists', current: ServiceAccount) {
    super('conflict', `service_accounts.${why}`);
    this.name = 'AccountConflictError';
    this.why = why;
    this.current = current;
  }
}
