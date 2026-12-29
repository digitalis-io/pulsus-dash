/** The stub's users (#60), in memory, with the server's rules: the etag, the last administrator, one's own account. */
import { ApiError, type Role } from '../types';
import {
  UserChangedError,
  type TemporaryPassword,
  type User,
  type UserBoards,
  type UserEdit,
  type UserNew,
  type UsersApi,
} from '../users';
import { StubTokens } from './tokens';

type Row = { -readonly [K in keyof User]: User[K] };

const DAY = 86_400_000;
/** The signed-in administrator's own, in the stub. */
export const OWN_PASSWORD = 'correct horse battery';
const ORDER: readonly Role[] = ['viewer', 'responder', 'editor', 'admin'];
/** What the server asks before it gives somebody access, or takes an administrator's away. */
function prove(password: string | undefined): void {
  if (password === OWN_PASSWORD) return;
  throw new ApiError('invalid', 'password', {
    fields: [
      {
        pointer: '/password',
        messageKey: password === undefined ? 'password.required' : 'password.wrong',
      },
    ],
  });
}
const refuse = (reason: string): ApiError =>
  new ApiError('conflict', reason, { detail: { hint: { reason } } });
const invalid = (field: 'email' | 'name'): ApiError =>
  new ApiError('invalid', field, {
    fields: [{ pointer: `/${field}`, messageKey: `users.${field}` }],
  });

export class StubUsers implements UsersApi {
  private rows: Row[] = [];
  private made = 0;
  readonly tokens: StubTokens;

  constructor(
    private readonly now: () => number,
    private readonly self: string,
    rows?: readonly User[],
  ) {
    this.rows = (rows ?? this.seed()).map((r) => ({ ...r }));
    this.tokens = new StubTokens({
      now,
      self,
      person: (id) => this.rows.find((r) => r.id === id),
      prove,
    });
  }

  private at(ms: number): string {
    return new Date(this.now() + ms).toISOString();
  }

  private seed(): readonly User[] {
    const one = (id: string, name: string, over: Partial<User>): User => ({
      id,
      name,
      email: `${name.toLowerCase().split(' ')[0] ?? id}@example.org`,
      role: 'viewer',
      active: true,
      password: 'own',
      createdAt: this.at(-90 * DAY),
      lastSignInAt: this.at(-2 * DAY),
      etag: '1',
      ...over,
    });
    return [
      one(this.self, 'Ada Admin', { role: 'admin', lastSignInAt: this.at(-600_000) }),
      one('u-ben', 'Ben Falk', { role: 'editor' }),
      one('u-cleo', 'Cleo Marsh', {
        role: 'responder',
        password: 'temporary',
        temporaryUntil: this.at(2 * DAY),
      }),
      one('u-dora', 'Dora Lind', { active: false, personalBoards: 2 }),
    ];
  }

  private kept(u: User): Pick<User, 'kept'> {
    const able = this.rows.filter((r) => r.active && r.role === 'admin' && r.password === 'own');
    if (able.length === 1 && able[0]?.id === u.id) return { kept: 'last_admin' };
    return u.id === this.self ? { kept: 'self' } : {};
  }

  private view(r: Row): User {
    return { ...r, ...this.kept(r) };
  }

  private of(id: string): Row {
    const r = this.rows.find((x) => x.id === id);
    if (r === undefined) throw new ApiError('notFound', 'user not found');
    return r;
  }

  private take(id: string, etag: string): Row {
    const r = this.of(id);
    if (r.etag !== etag) throw new UserChangedError(this.view(r));
    return r;
  }

  private answer(r: Row): TemporaryPassword {
    this.made += 1;
    r.password = 'temporary';
    r.temporaryUntil = this.at(3 * DAY);
    return {
      user: this.view(r),
      temporaryPassword: `stub${String(this.made).padStart(4, '0')}onlyfortests`,
    };
  }

  // eslint-disable-next-line @typescript-eslint/require-await -- as the server: every refusal is a rejection
  async list(): Promise<readonly User[]> {
    return this.rows.map((r) => this.view(r)).sort((a, b) => (a.email < b.email ? -1 : 1));
  }

  // eslint-disable-next-line @typescript-eslint/require-await -- as above
  async add(user: UserNew): Promise<TemporaryPassword> {
    const email = user.email.trim().toLowerCase();
    if (!/^[^\s@]+@[^\s@]+$/.test(email)) throw invalid('email');
    if (user.name.trim() === '') throw invalid('name');
    if (this.rows.some((r) => r.email === email)) throw refuse('users.exists');
    prove(user.password);
    const r: Row = {
      id: `u-new-${String(this.rows.length)}`,
      email,
      name: user.name.trim(),
      role: user.role,
      active: true,
      password: 'temporary',
      createdAt: this.at(0),
      etag: '1',
    };
    this.rows.push(r);
    return this.answer(r);
  }

  // eslint-disable-next-line @typescript-eslint/require-await -- as above
  async edit(id: string, etag: string, change: UserEdit): Promise<User> {
    const r = this.take(id, etag);
    if (change.name?.trim() === '') throw invalid('name');
    const { kept } = this.kept(r);
    const access = (change.role ?? r.role) !== r.role || (change.active ?? r.active) !== r.active;
    if (kept !== undefined && access) throw refuse(`users.${kept}`);
    const { password, ...rest } = change;
    const next = { role: r.role, active: r.active, ...rest };
    const more = ORDER.indexOf(next.role) > ORDER.indexOf(r.role) || (next.active && !r.active);
    const less = next.role !== 'admin' || (r.active && !next.active);
    if (more || (r.role === 'admin' && less)) prove(password);
    if (next.active) delete r.resetWhileAway;
    Object.assign(r, rest, { etag: String(Number(etag) + 1) });
    if (!r.active) this.tokens.endOf(id);
    return this.view(r);
  }

  // eslint-disable-next-line @typescript-eslint/require-await -- as above
  async reset(id: string, etag: string, password?: string): Promise<TemporaryPassword> {
    const r = this.take(id, etag);
    const { kept } = this.kept(r);
    if (kept !== undefined) throw refuse(`users.${kept}`);
    prove(password);
    r.passwordResetAt = this.at(0);
    r.resetByYou = true;
    if (!r.active) r.resetWhileAway = true;
    r.etag = String(Number(etag) + 1);
    this.tokens.endOf(id);
    const madeTokens = this.tokens.madeBy(id);
    return { ...this.answer(r), ...(madeTokens.length === 0 ? {} : { madeTokens }) };
  }

  // eslint-disable-next-line @typescript-eslint/require-await -- as above
  async shareBoards(id: string, etag: string): Promise<UserBoards> {
    const boards = this.empty(id, etag);
    const user = this.view(this.of(id));
    return { user, boards, folder: `from-${id}`, title: `From ${user.name}` };
  }

  // eslint-disable-next-line @typescript-eslint/require-await -- as above
  async deleteBoards(id: string, etag: string): Promise<UserBoards> {
    const boards = this.empty(id, etag);
    return { user: this.view(this.of(id)), boards };
  }

  private empty(id: string, etag: string): number {
    const r = this.take(id, etag);
    if (r.active) throw refuse('users.active');
    const n = r.personalBoards ?? 0;
    if (n === 0) throw refuse('users.no_boards');
    delete r.personalBoards;
    r.etag = String(Number(etag) + 1);
    return n;
  }
}
