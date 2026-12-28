/**
 * The users as administrators manage them (#60 §5; `docs/server/authentication.md#users`). Only the Users page
 * imports it, so none of it is in the first load. An answer with a temporary password is never cached: the page
 * holds it while it shows it.
 */
import type { components } from './gen/schema';
import { ApiError, type Role } from './types';

type S = components['schemas'];

/** `kept`: why the caller can't take this user's access away. */
export type User = Readonly<S['User']>;
export type UserNew = Readonly<S['UserNew']>;
export interface UserEdit {
  readonly name?: string;
  readonly role?: Role;
  readonly active?: boolean;
  /** The caller's own password: needed for a higher role, enabling somebody, and lowering or disabling an administrator. */
  readonly password?: string;
}
export type TemporaryPassword = Readonly<S['TemporaryPassword']>;
export type UserBoards = Readonly<S['UserBoards']>;

/** Errors: `invalid` with `fields`, `forbidden`, `notFound`, `conflict` with `detail.hint.reason`, `unavailable`. */
export interface UsersApi {
  list(signal?: AbortSignal): Promise<readonly User[]>;
  /** The password is in this one answer. */
  add(user: UserNew): Promise<TemporaryPassword>;
  /** `UserChangedError` when `etag` isn't the user's any more; so does `reset`. */
  edit(id: string, etag: string, change: UserEdit): Promise<User>;
  /** `password`: the caller's own. */
  reset(id: string, etag: string, password: string): Promise<TemporaryPassword>;
  /** The Personal boards of a disabled user, to Shared as one folder, or deleted. Both as `edit`. */
  shareBoards(id: string, etag: string): Promise<UserBoards>;
  deleteBoards(id: string, etag: string): Promise<UserBoards>;
}

/** Somebody changed the user since they were read; `current` is how they are now. Nothing was written. */
export class UserChangedError extends ApiError {
  readonly current: User;

  constructor(current: User) {
    super('conflict', 'the user was changed since they were read');
    this.name = 'UserChangedError';
    this.current = current;
  }
}
