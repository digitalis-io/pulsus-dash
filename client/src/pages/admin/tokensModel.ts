/** What the pages say of service accounts, tokens and refusals (#60 §8). The server decides; this only words it. */
import {
  AccountConflictError,
  type AccountEdit,
  type ServiceAccount,
  type Token,
} from '../../api/tokens';
import { isApiError, type Role } from '../../api/types';
import { formatDate, formatMoment } from '../../i18n/format';
import { tk, type TokensMessageId } from '../../i18n/messages.tokens';
import { relativeTime } from '../alerts/shared/relativeTime';
import { plainRefusal, roleName, ROLES, type Refusal } from './usersModel';

const DAY = 86_400_000;
/** From here on an end is told as one that comes, here and in the server's log (`token_expiring`). */
const SOON = 14 * DAY;

export const tokensOf = (n: number): string =>
  n === 0 ? tk('accounts.noLive') : n === 1 ? tk('accounts.liveOne') : tk('accounts.live', { n });

/** `28 Mar`, with the year when it isn't this one. */
export function dayOf(ms: number, now: number, zone: string): string {
  const day = formatDate(ms, zone);
  const year = day.slice(-5);
  return formatDate(now, zone).endsWith(year) ? day.slice(0, -5) : day;
}

/** How the list, the server's log and whoever has the token tell which one it is. */
export const recognise = (t: Pick<Token, 'owner' | 'last4'>): string =>
  `${t.owner.kind === 'user' ? 'pulsus_pat_' : 'pulsus_sa_'}…${t.last4}`;

/** People's names aren't unique, and an account may have one of them too. */
export const ownerKind = (t: Pick<Token, 'owner'>): string =>
  tk(t.owner.kind === 'user' ? 'tokens.person' : 'tokens.account');

/** By this page's clock too: the list may be older than the end. */
export const isLive = (t: Token, now: number): boolean =>
  t.state === 'live' && Date.parse(t.expiresAt) > now;

export interface TokenStatus {
  /** `soon`: it ends within 14 days. */
  readonly kind: 'live' | 'soon' | 'ended';
  readonly text: string;
  readonly more?: string;
}

export function statusOf(t: Token, now: number, zone: string): TokenStatus {
  const ends = Date.parse(t.expiresAt);
  const day = (at: number): { day: string } => ({ day: dayOf(at, now, zone) });
  if (t.state === 'revoked') {
    const at = t.revokedAt === undefined ? now : Date.parse(t.revokedAt);
    return { kind: 'ended', text: tk('tokens.revoked', day(at)) };
  }
  if (t.state === 'disabled') return { kind: 'ended', text: tk('tokens.ownerDisabled') };
  if (!isLive(t, now)) return { kind: 'ended', text: tk('tokens.expired', day(ends)) };
  const until = tk('tokens.until', day(ends));
  if (ends - now > SOON) return { kind: 'live', text: until };
  const n = Math.floor((ends - now) / DAY);
  const text =
    n === 0 ? tk('tokens.today') : n === 1 ? tk('tokens.dayLeft') : tk('tokens.daysLeft', { n });
  return { kind: 'soon', text, more: until };
}

/** `13 min ago` within a day, else the day and time. */
export function usedAt(at: string, now: number, zone: string): string {
  const ms = Date.parse(at);
  return now - ms < DAY ? relativeTime(ms, now, zone) : formatMoment(ms, now, zone);
}

/** Live ones by their end, then the ended, the last one first. */
export function tokensInOrder(tokens: readonly Token[], now: number): readonly Token[] {
  const end = (t: Token): number => Date.parse(t.revokedAt ?? t.expiresAt);
  return [...tokens].sort((a, b) => {
    const live = Number(isLive(b, now)) - Number(isLive(a, now));
    return live !== 0 ? live : isLive(a, now) ? end(a) - end(b) : end(b) - end(a);
  });
}

export const tokenMatches = (t: Token, needle: string): boolean =>
  [t.name, t.owner.name, t.createdBy.name, t.last4].some((x) => x.toLowerCase().includes(needle));

/** By name, who is disabled at the end. */
export function accountsInOrder(accounts: readonly ServiceAccount[]): readonly ServiceAccount[] {
  return [...accounts].sort(
    (a, b) =>
      Number(b.active) - Number(a.active) ||
      a.name.localeCompare(b.name, 'en-GB', { sensitivity: 'base' }),
  );
}

export const accountMatches = (a: ServiceAccount, needle: string): boolean =>
  a.name.toLowerCase().includes(needle) || roleName(a.role).toLowerCase().startsWith(needle);

type Rights = Pick<ServiceAccount, 'active' | 'role'>;
const rank = (r: Role): number => ROLES.indexOf(r);

/** Whether a live token may do more once its account is `now`: then the server asks for the caller's own password. */
export function doesMore(tokens: readonly Token[], was: Rights, now: Rights): boolean {
  const may = (t: Token, a: Rights): number =>
    a.active ? Math.min(rank(t.role), rank(a.role)) : -1;
  return tokens.some((t) => t.state === 'live' && may(t, now) > may(t, was));
}

/** What an edit sends: only what the person changed. */
export function accountEdit(was: ServiceAccount, name: string, role: Role): AccountEdit {
  return {
    ...(name.trim() === was.name ? {} : { name: name.trim() }),
    ...(role === was.role ? {} : { role }),
  };
}

/** The roles that a token of this owner can have. */
export const rolesUpTo = (owner: Role): readonly Role[] => ROLES.slice(0, rank(owner) + 1);

/**
 * How many days a new token may live, to choose from. The server says what is usual and what is the most; between them stand
 * a month, a quarter, half a year and a year.
 */
export function lifetimes(usual: number, most: number): readonly number[] {
  const days = new Set([30, 90, 180, 365].filter((d) => d <= most));
  days.add(Math.min(usual, most));
  // 366 days are the year that is there already.
  if (![...days].some((d) => most - d <= 1)) days.add(most);
  return [...days].sort((a, b) => a - b);
}

export const lifetimeName = (days: number): string =>
  days === 365 || days === 366 ? tk('new.year') : tk('new.days', { n: days });

/** How the account differs from what this page showed. */
function changesSince(was: ServiceAccount, now: ServiceAccount): string {
  const out: string[] = [];
  if (now.name !== was.name) out.push(tk('now.name', { to: now.name }));
  if (now.role !== was.role) out.push(tk('now.role', { to: roleName(now.role) }));
  if (now.active !== was.active) out.push(tk(now.active ? 'now.enabled' : 'now.disabled'));
  return out.join(' ');
}

const reasonOf = (e: unknown): unknown =>
  isApiError(e) ? (e.detail.hint?.['reason'] ?? e.fields[0]?.messageKey) : undefined;
const at = (where: Refusal['at'], id: TokensMessageId): Refusal => ({ at: where, text: tk(id) });

export interface AccountRefusal extends Refusal<ServiceAccount> {
  /** Another account, which has the name. */
  readonly other?: ServiceAccount;
}

export function accountRefusal(e: unknown, was: ServiceAccount | null): AccountRefusal {
  if (e instanceof AccountConflictError) {
    const { current } = e;
    if (e.why === 'exists') {
      const text = tk(current.active ? 'error.exists' : 'error.existsDisabled');
      return { at: 'name', text, stale: true, other: current };
    }
    const what = was === null ? '' : changesSince(was, current);
    const text = tk('error.accountChanged', { what }).replace('  ', ' ');
    return { at: 'form', text, current };
  }
  switch (reasonOf(e)) {
    case 'service_accounts.name':
      return at('name', 'error.accountName');
    case 'service_accounts.exists':
      return at('name', 'error.exists');
    case 'service_accounts.many':
      return at('form', 'error.accountMany');
    default:
      if (isApiError(e, 'notFound')) return at('form', 'error.accountGone');
      return plainRefusal(e, false);
  }
}

/** Of a new token, whose text the answer would have held. */
export function tokenRefusal(e: unknown): Refusal {
  switch (reasonOf(e)) {
    case 'tokens.name':
      return at('name', 'error.tokenName');
    case 'tokens.role':
      return at('form', 'error.role');
    case 'tokens.expiry':
      return at('form', 'error.expiry');
    case 'tokens.many':
      return at('form', 'error.many');
    case 'tokens.nodes':
      return at('form', 'error.nodes');
    case 'service_accounts.disabled':
      return at('form', 'error.disabled');
    case 'sign_in.busy':
    case 'sign_in.throttled':
      return plainRefusal(e, false);
    default:
      if (isApiError(e, 'notFound')) return at('form', 'error.accountGone');
      // Certain is only what the server itself says. A 500, or a 502 or 504 of a proxy, may come after the token was made.
      return isApiError(e) && ['invalid', 'forbidden', 'conflict'].includes(e.kind)
        ? plainRefusal(e, false)
        : at('form', 'error.lost');
  }
}

export function revokeRefusal(e: unknown): Refusal {
  if (isApiError(e, 'notFound')) return at('form', 'error.gone');
  return plainRefusal(e, false);
}
