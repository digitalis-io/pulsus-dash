/** What the Users page says of a user, and of a refusal (#60). The server decides; this only words it. */
import type { User, UserEdit } from '../../api/users';
import { UserChangedError } from '../../api/users';
import { isApiError, type Role } from '../../api/types';
import { t } from '../../i18n/start';
import { tu, type UsersMessageId } from '../../i18n/messages.users';
import { waitTime } from '../../signin/text';

export const ROLES: readonly Role[] = ['viewer', 'responder', 'editor', 'admin'];
export const roleName = (r: Role): string => t(`role.${r}`);

/** By name, who is disabled at the end. */
export function inOrder(users: readonly User[]): readonly User[] {
  return [...users].sort(
    (a, b) =>
      Number(b.active) - Number(a.active) ||
      a.name.localeCompare(b.name, 'en-GB', { sensitivity: 'base' }) ||
      (a.email < b.email ? -1 : 1),
  );
}

/** By name, e-mail, or the start of the role's name. */
export function matches(u: User, needle: string): boolean {
  return (
    u.name.toLowerCase().includes(needle) ||
    u.email.includes(needle) ||
    roleName(u.role).toLowerCase().startsWith(needle)
  );
}

/** How the user differs from what this page showed. */
export function changesSince(was: User, now: User): string {
  const out: string[] = [];
  if (now.name !== was.name) out.push(tu('users.now.name', { to: now.name }));
  if (now.role !== was.role) out.push(tu('users.now.role', { to: roleName(now.role) }));
  if (now.active !== was.active) {
    out.push(tu(now.active ? 'users.now.enabled' : 'users.now.disabled'));
  }
  if (now.password === 'own' && was.password !== 'own') out.push(tu('users.now.own'));
  else if (now.password !== 'own' && now.temporaryUntil !== was.temporaryUntil) {
    out.push(tu('users.now.temporary'));
  }
  if ((now.personalBoards ?? 0) !== (was.personalBoards ?? 0)) {
    const n = now.personalBoards ?? 0;
    out.push(n === 0 ? tu('users.now.noBoards') : tu('users.now.boards', { boards: boardsOf(n) }));
  }
  return out.join(' ');
}

/** What an edit sends: only what the person changed, so nobody's other change is taken back. */
export function editOf(was: User, name: string, role: Role): UserEdit {
  return {
    ...(name.trim() === was.name ? {} : { name: name.trim() }),
    ...(role === was.role ? {} : { role }),
  };
}

/**
 * Whether the server asks for the caller's own password: for whatever gives somebody access or more of it, or takes an administrator's away.
 * A new password for somebody needs it always.
 */
export function asksOwn(
  was: Pick<User, 'active' | 'role'> | null,
  now: Pick<User, 'active' | 'role'>,
): boolean {
  if (was === null) return true;
  return (
    ROLES.indexOf(now.role) > ROLES.indexOf(was.role) ||
    (now.active && !was.active) ||
    (was.role === 'admin' && (now.role !== 'admin' || (was.active && !now.active)))
  );
}

/** How many Personal boards somebody has: all that anybody else learns of them. */
export const boardsOf = (n: number): string =>
  n === 1 ? tu('users.boardsOne') : tu('users.boards', { n });

/** `T`: what the change was for. */
export interface Refusal<T = never> {
  readonly at: 'email' | 'name' | 'password' | 'form';
  readonly text: string;
  /** How it is now, when somebody changed it. */
  readonly current?: T;
  /** The list is older than this. */
  readonly stale?: true;
  /** The caller may not manage users any more. */
  readonly fatal?: true;
}

/** `password`: the answer would have held one. */
export function refusalOf(e: unknown, was: User | null, password: boolean): Refusal<User> {
  if (e instanceof UserChangedError) {
    const what = was === null ? '' : changesSince(was, e.current);
    const text = tu('users.error.changed', { what }).replace('  ', ' ');
    return { at: 'form', text, current: e.current };
  }
  return plainRefusal(e, password);
}

/** A refusal that brings nobody. */
export function plainRefusal(e: unknown, password: boolean): Refusal {
  const form = (id: UsersMessageId): Refusal => ({ at: 'form', text: tu(id) });
  if (!isApiError(e)) return form('users.error.other');
  // Before the kind: too many wrong passwords are a 429, which has none of its own.
  if (e.detail.hint?.['reason'] === 'sign_in.busy') return form('users.error.busy');
  if (e.detail.hint?.['reason'] === 'sign_in.throttled') {
    const after = Number(e.detail.hint['retryAfter']);
    return after > 0
      ? { at: 'form', text: tu('users.error.throttled', { time: waitTime(after) }) }
      : form('users.error.throttledLong');
  }
  switch (e.kind) {
    case 'invalid': {
      const key = e.fields[0]?.messageKey;
      if (key === 'users.email') return { at: 'email', text: tu('users.error.email') };
      if (key === 'password.required') return { at: 'password', text: tu('users.error.own') };
      if (key === 'password.wrong') return { at: 'password', text: tu('users.error.ownWrong') };
      return key === 'users.name'
        ? { at: 'name', text: tu('users.error.name') }
        : form('users.error.other');
    }
    case 'conflict':
      switch (e.detail.hint?.['reason']) {
        case 'users.exists':
          return { at: 'email', text: tu('users.error.exists') };
        case 'users.last_admin':
          return form('users.error.last_admin');
        case 'users.self':
          return form('users.error.self');
        case 'users.active':
          return form('users.error.active');
        case 'users.no_boards':
          return form('users.error.no_boards');
        case 'users.boards':
          return form('users.error.boards');
        default:
          return form('users.error.other');
      }
    case 'notFound':
      return form('users.error.gone');
    case 'forbidden':
      return { ...form('users.error.forbidden'), fatal: true };
    // Any other 503 may come from the end of the transaction: then nobody knows.
    case 'unavailable':
    case 'network':
      return form(password ? 'users.error.networkPassword' : 'users.error.network');
    default:
      return form('users.error.other');
  }
}

/** The server refuses to serve users while sign-in is off. */
export const signInOff = (e: unknown): boolean =>
  isApiError(e, 'conflict') && e.detail.hint?.['reason'] === 'sign_in.off';
