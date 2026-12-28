/** The stub's service accounts and access tokens (#60), in memory, with the server's rules. */
import {
  AccountConflictError,
  type AccountEdit,
  type ServiceAccount,
  type Token,
  type TokenList,
  type TokenMade,
  type TokenNew,
  type TokensApi,
} from '../tokens';
import { ApiError, type Role } from '../types';
import type { User } from '../users';

type Mutable<T> = { -readonly [K in keyof T]: T[K] };

const DAY = 86_400_000;
const DEFAULT_DAYS = 90;
const MAX_DAYS = 366;
const MOST_LIVE = 10;
const ORDER: readonly Role[] = ['viewer', 'responder', 'editor', 'admin'];
const lower = (a: Role, b: Role): Role => (ORDER.indexOf(a) < ORDER.indexOf(b) ? a : b);
const refuse = (reason: string): ApiError =>
  new ApiError('conflict', reason, { detail: { hint: { reason } } });
const invalid = (field: string, messageKey: string): ApiError =>
  new ApiError('invalid', messageKey, { fields: [{ pointer: `/${field}`, messageKey }] });
const nameKey = (n: string): string => n.trim().replace(/\s+/g, ' ').toLowerCase();

/** What the tokens need of the stub's users. */
export interface StubPeople {
  readonly now: () => number;
  readonly self: string;
  readonly person: (id: string) => User | undefined;
  /** Refuses a missing or wrong own password. */
  readonly prove: (password: string | undefined) => void;
}

export class StubTokens implements TokensApi {
  private readonly programs: Mutable<ServiceAccount>[];
  private readonly rows: Mutable<Token>[];
  private made = 0;

  constructor(private readonly people: StubPeople) {
    this.programs = [
      this.account('s-deploy', 'deploy', 'editor'),
      this.account('s-old', 'old importer', 'viewer', false),
      this.account('s-oncall', 'on-call bot', 'responder'),
      this.account('s-terraform', 'terraform', 'admin'),
    ];
    const used = { lastUsedAt: this.at(-13 * 60_000), lastUsedIp: '192.0.2.17' };
    this.rows = [
      this.token('t-plan', 'plan', 's-terraform', 'viewer', 'x7Qf', 9.2, used),
      this.token('t-laptop', 'laptop', 'u-ben', 'viewer', 'Hk2m', 41, {
        lastUsedAt: this.at(-3 * DAY),
        lastUsedIp: '2001:db8::4e',
      }),
      this.token('t-prod', 'production', 's-terraform', 'admin', 'c0Vd', 62, used),
      this.token('t-ci', 'pipeline', 's-deploy', 'editor', 'R9aT', 85, {
        createdBy: { kind: 'user', id: 'u-ben', name: 'Ben Falk' },
      }),
      this.token('t-first', 'first try', 's-deploy', 'editor', 'pp31', 20, {
        state: 'revoked',
        revokedAt: this.at(-4 * DAY),
      }),
    ];
  }

  private at(ms: number): string {
    return new Date(this.people.now() + ms).toISOString();
  }

  private account(id: string, name: string, role: Role, active = true): Mutable<ServiceAccount> {
    return { id, name, role, active, createdAt: this.at(-90 * DAY), etag: '1' };
  }

  private token(
    id: string,
    name: string,
    owner: string,
    role: Role,
    last4: string,
    days: number,
    over: Partial<Token> = {},
  ): Mutable<Token> {
    const self = this.people.self;
    return {
      id,
      name,
      owner: { kind: owner.startsWith('s-') ? 'service_account' : 'user', id: owner, name: '' },
      role,
      last4,
      createdAt: this.at(Math.min(0, days - DEFAULT_DAYS) * DAY),
      createdBy: { kind: 'user', id: self, name: this.people.person(self)?.name ?? '' },
      expiresAt: this.at(days * DAY),
      state: 'live',
      ...over,
    };
  }

  private view(t: Token): Token {
    const id = t.owner.id ?? '';
    const owner = this.programs.find((a) => a.id === id) ?? this.people.person(id);
    if (owner === undefined) return t;
    const ran = t.state === 'live' && Date.parse(t.expiresAt) <= this.people.now();
    return {
      ...t,
      owner: { ...t.owner, name: owner.name },
      effectiveRole: lower(t.role, owner.role),
      state: ran ? 'expired' : t.state,
    };
  }

  private list(which: (t: Token) => boolean): TokenList {
    const items = this.rows.filter(which).map((t) => this.view(t));
    items.sort((a, b) => (a.expiresAt < b.expiresAt ? -1 : 1));
    return { items, defaultDays: DEFAULT_DAYS, maxDays: MAX_DAYS };
  }

  private end(which: (t: Token) => boolean): void {
    for (const t of this.rows.filter((x) => x.state === 'live' && which(x))) {
      t.state = 'revoked';
      t.revokedAt = this.at(0);
    }
  }

  private make(owner: string, ownerRole: Role, n: TokenNew): TokenMade {
    if (n.name.trim() === '' || n.name.trim().length > 80) throw invalid('name', 'tokens.name');
    if (ORDER.indexOf(n.role) > ORDER.indexOf(ownerRole)) throw invalid('role', 'tokens.role');
    const days = n.expiresInDays ?? DEFAULT_DAYS;
    if (days < 1 || days > MAX_DAYS) throw invalid('expiresInDays', 'tokens.expiry');
    this.people.prove(n.password === '' ? undefined : n.password);
    const live = this.list((t) => t.owner.id === owner).items.filter((t) => t.state === 'live');
    if (live.length >= MOST_LIVE) throw refuse('tokens.many');
    this.made += 1;
    const last4 = String(this.made).padStart(4, '0');
    const t = this.token(`t-new-${last4}`, n.name.trim(), owner, n.role, last4, days);
    this.rows.push(t);
    // Of the length of a real one, without its checksum.
    const prefix = t.owner.kind === 'user' ? 'pulsus_pat_' : 'pulsus_sa_';
    return { token: this.view(t), secret: `${prefix}${'OnlyForTests'.padEnd(45, 'x')}${last4}` };
  }

  private drop(id: string, which: (t: Token) => boolean): void {
    if (!this.rows.some((t) => t.id === id && which(t)))
      throw new ApiError('notFound', 'no such token');
    this.end((t) => t.id === id);
  }

  private others(name: string, id: string | null): void {
    const has = this.programs.find((a) => a.id !== id && nameKey(a.name) === nameKey(name));
    if (has !== undefined) throw new AccountConflictError('exists', { ...has });
  }

  /** What a new password for somebody does (`StubUsers.reset`), and disabling them. */
  endOf(person: string): void {
    this.end((t) => t.owner.id === person);
  }

  madeBy(person: string): Token[] {
    const of = (t: Token): boolean =>
      t.owner.kind === 'service_account' && t.createdBy.id === person;
    return this.list(of).items.filter((t) => t.state === 'live');
  }

  /** As the server: every refusal is a rejection. */
  private answer<T>(f: () => T): Promise<T> {
    return Promise.resolve().then(f);
  }

  accounts(): Promise<readonly ServiceAccount[]> {
    return this.answer(() =>
      this.programs.map((a) => ({ ...a })).sort((a, b) => (a.name < b.name ? -1 : 1)),
    );
  }

  addAccount(name: string, role: Role): Promise<ServiceAccount> {
    return this.answer(() => {
      if (name.trim() === '' || name.trim().length > 100) {
        throw invalid('name', 'service_accounts.name');
      }
      this.others(name, null);
      const a = this.account(`s-new-${String(this.programs.length)}`, name.trim(), role);
      this.programs.push(a);
      return { ...a };
    });
  }

  editAccount(id: string, etag: string, change: AccountEdit): Promise<ServiceAccount> {
    return this.answer(() => {
      const a = this.programs.find((x) => x.id === id);
      if (a === undefined) throw new ApiError('notFound', 'no such service account');
      if (a.etag !== etag) throw new AccountConflictError('changed', { ...a });
      const { password, ...rest } = change;
      if (rest.name !== undefined) {
        if (rest.name.trim() === '') throw invalid('name', 'service_accounts.name');
        this.others(rest.name, id);
      }
      const next = { ...a, ...rest };
      const more = this.rows.some(
        (t) =>
          t.owner.id === id &&
          t.state === 'live' &&
          ORDER.indexOf(lower(t.role, next.role)) > ORDER.indexOf(lower(t.role, a.role)),
      );
      if (more) this.people.prove(password);
      Object.assign(a, rest, { etag: String(Number(etag) + 1) });
      if (!a.active) this.end((t) => t.owner.id === id);
      return { ...a };
    });
  }

  all(): Promise<TokenList> {
    return this.answer(() => this.list(() => true));
  }

  add(account: string, token: TokenNew): Promise<TokenMade> {
    return this.answer(() => {
      const a = this.programs.find((x) => x.id === account);
      if (a === undefined) throw new ApiError('notFound', 'no such service account');
      if (!a.active) throw refuse('service_accounts.disabled');
      return this.make(a.id, a.role, token);
    });
  }

  revoke(id: string): Promise<void> {
    return this.answer(() => {
      this.drop(id, () => true);
    });
  }

  mine(): Promise<TokenList> {
    return this.answer(() => this.list((t) => t.owner.id === this.people.self));
  }

  addMine(token: TokenNew): Promise<TokenMade> {
    const { self, person } = this.people;
    return this.answer(() => this.make(self, person(self)?.role ?? 'viewer', token));
  }

  revokeMine(id: string): Promise<void> {
    return this.answer(() => {
      this.drop(id, (t) => t.owner.id === this.people.self);
    });
  }
}
