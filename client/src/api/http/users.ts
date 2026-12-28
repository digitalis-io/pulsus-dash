/** The user routes (#60) for `HttpApi`, loaded with the Users page. */
import type { Client } from 'openapi-fetch';
import type { paths } from '../gen/schema';
import {
  UserChangedError,
  type TemporaryPassword,
  type User,
  type UserBoards,
  type UserEdit,
  type UserNew,
  type UsersApi,
} from '../users';
import { call, sig } from './contacts';

const USERS = '/api/dash/v1/users';
const at = (id: string, etag: string) => ({
  params: { path: { id }, header: { 'If-Match': `"${etag}"` } },
});
const changed = (current: User): UserChangedError => new UserChangedError(current);

export class HttpUsers implements UsersApi {
  constructor(private readonly client: Client<paths>) {}

  async list(signal?: AbortSignal): Promise<readonly User[]> {
    return (await call(() => this.client.GET(USERS, sig(signal)))).items;
  }

  add(user: UserNew): Promise<TemporaryPassword> {
    return call(() => this.client.POST(USERS, { body: user }));
  }

  edit(id: string, etag: string, change: UserEdit): Promise<User> {
    return call(
      () => this.client.PATCH(`${USERS}/{id}`, { ...at(id, etag), body: change }),
      changed,
    );
  }

  reset(id: string, etag: string, password?: string): Promise<TemporaryPassword> {
    const own = password === undefined ? {} : { body: { password } };
    return call(
      () => this.client.POST(`${USERS}/{id}/password`, { ...at(id, etag), ...own }),
      changed,
    );
  }

  shareBoards(id: string, etag: string): Promise<UserBoards> {
    return call(() => this.client.POST(`${USERS}/{id}/boards/share`, at(id, etag)), changed);
  }

  deleteBoards(id: string, etag: string): Promise<UserBoards> {
    return call(() => this.client.DELETE(`${USERS}/{id}/boards`, at(id, etag)), changed);
  }
}
