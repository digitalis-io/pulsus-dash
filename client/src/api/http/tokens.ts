/** The routes of service accounts and access tokens (#60) for `HttpApi`, loaded with their pages. */
import type { Client } from 'openapi-fetch';
import type { paths } from '../gen/schema';
import {
  AccountConflictError,
  type AccountEdit,
  type ServiceAccount,
  type TokenList,
  type TokenMade,
  type TokenNew,
  type TokensApi,
} from '../tokens';
import type { Role } from '../types';
import { call, sig } from './contacts';

const ACCOUNTS = '/api/dash/v1/service-accounts';
const TOKENS = '/api/dash/v1/tokens';
const MINE = '/api/dash/v1/me/tokens';
const at = (id: string) => ({ params: { path: { id } } });
const conflict = (current: ServiceAccount, reason?: string): AccountConflictError =>
  new AccountConflictError(reason === 'service_accounts.exists' ? 'exists' : 'changed', current);

export class HttpTokens implements TokensApi {
  constructor(private readonly client: Client<paths>) {}

  async accounts(signal?: AbortSignal): Promise<readonly ServiceAccount[]> {
    return (await call(() => this.client.GET(ACCOUNTS, sig(signal)))).items;
  }

  addAccount(name: string, role: Role): Promise<ServiceAccount> {
    return call(() => this.client.POST(ACCOUNTS, { body: { name, role } }), conflict);
  }

  editAccount(id: string, etag: string, change: AccountEdit): Promise<ServiceAccount> {
    return call(
      () =>
        this.client.PATCH(`${ACCOUNTS}/{id}`, {
          params: { path: { id }, header: { 'If-Match': `"${etag}"` } },
          body: change,
        }),
      conflict,
    );
  }

  all(signal?: AbortSignal): Promise<TokenList> {
    return call(() => this.client.GET(TOKENS, sig(signal)));
  }

  add(account: string, token: TokenNew): Promise<TokenMade> {
    return call(() =>
      this.client.POST(`${ACCOUNTS}/{id}/tokens`, { ...at(account), body: token }),
    );
  }

  async revoke(id: string): Promise<void> {
    await call(() => this.client.DELETE(`${TOKENS}/{id}`, at(id)));
  }

  mine(signal?: AbortSignal): Promise<TokenList> {
    return call(() => this.client.GET(MINE, sig(signal)));
  }

  addMine(token: TokenNew): Promise<TokenMade> {
    return call(() => this.client.POST(MINE, { body: token }));
  }

  async revokeMine(id: string): Promise<void> {
    await call(() => this.client.DELETE(`${MINE}/{id}`, at(id)));
  }
}
