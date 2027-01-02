/** Service accounts and tokens as the Users page, its dialogs and the dialog of one's own tokens draw them (#60 §8). */
import type { JSX, ReactNode } from 'react';
import { MenuTrigger } from 'react-aria-components';
import type { Token } from '../../api/tokens';
import type { Role } from '../../api/types';
import { formatDate, formatTime } from '../../i18n/format';
import { tk } from '../../i18n/messages.tokens';
import { tu } from '../../i18n/messages.users';
import { t } from '../../i18n/start';
import { Button } from '../../kit/Button';
import { cx } from '../../kit/cx';
import { Icon } from '../../kit/Icon';
import { IconButton } from '../../kit/IconButton';
import { Menu, MenuItem } from '../../kit/Menu';
import { Popover } from '../../kit/Popover';
import { initials } from '../../shell/UserMenu';
import { StateEncoding } from '../../theme/stateEncoding';
import { useToAudit } from '../shared/useToAudit';
import { isLive, recognise, statusOf, usedAt } from './tokensModel';
import { RoleTag } from './UserParts';
import { roleName } from './usersModel';
import own from './Tokens.module.css';
import styles from './Users.module.css';

export interface At {
  readonly now: number;
  readonly zone: string;
}

/** A program's tile: a key where a person has initials, in its role's hue. */
export function KeyTile({ role }: { readonly role: Role }): JSX.Element {
  return (
    <span className={cx(styles['tile'])} data-role={role} aria-hidden="true">
      <Icon name="key" />
    </span>
  );
}

/** Whose token it is, by its owner's tile. */
export function OwnerTile({ token }: { readonly token: Token }): JSX.Element {
  const role = token.effectiveRole ?? token.role;
  return token.owner.kind === 'user' ? (
    <span className={cx(styles['tile'])} data-role={role} aria-hidden="true">
      {initials(token.owner.name)}
    </span>
  ) : (
    <KeyTile role={role} />
  );
}

/** What it is called and what it is recognised by; who made it, unless that is its owner. */
export function TokenName({
  token,
  children,
}: {
  readonly token: Token;
  readonly children?: ReactNode;
}): JSX.Element {
  const { createdBy, owner } = token;
  const by =
    createdBy.kind === 'system'
      ? tk('tokens.byCommand')
      : createdBy.id === owner.id
        ? ''
        : tk('tokens.by', { name: createdBy.name });
  return (
    <span className={cx(styles['person'])}>
      <span className={cx(styles['name'])} title={token.name}>
        {token.name}
      </span>
      <span className={cx(own['known'])}>
        <code className={cx(own['last4'])}>{recognise(token)}</code>
        {by !== '' && (
          <span className={cx(own['by'])} title={by}>
            {by}
          </span>
        )}
      </span>
      {children}
    </span>
  );
}

/** What it may do now, and what it was made for when its owner may do less. */
export function TokenRole({ token }: { readonly token: Token }): JSX.Element {
  const { role, effectiveRole } = token;
  return (
    <span className={cx(own['stack'])}>
      {effectiveRole === undefined ? (
        <span className={cx(styles['muted'])}>{tk('tokens.noRole')}</span>
      ) : (
        <RoleTag role={effectiveRole} />
      )}
      {role !== effectiveRole && (
        <span className={cx(styles['muted'])}>{tk('tokens.atMost', { role: roleName(role) })}</span>
      )}
    </span>
  );
}

export function TokenStatus({ token, now, zone }: At & { readonly token: Token }): JSX.Element {
  const { kind, text, more } = statusOf(token, now, zone);
  const ends = Date.parse(token.expiresAt);
  return (
    <span
      className={cx(styles['status'], kind === 'ended' && styles['muted'])}
      title={`${formatDate(ends, zone)}, ${formatTime(ends, zone)}`}
    >
      {kind === 'soon' ? <Soon text={text} /> : <span>{text}</span>}
      {more !== undefined && <span className={cx(styles['muted'])}>{more}</span>}
    </span>
  );
}

/** An end that comes soon, in the colour of what wants watching. */
export function Soon({ text }: { readonly text: string }): JSX.Element {
  const s = StateEncoding.watch;
  return (
    <span className={cx(styles['watch'], s.className)}>
      <span aria-hidden="true">{s.glyph}</span> {text}
    </span>
  );
}

/** When a token, or the last used one of an account, was used and from where. */
export function LastUsed({
  token,
  now,
  zone,
}: At & { readonly token: Pick<Token, 'lastUsedAt' | 'lastUsedIp'> | undefined }): JSX.Element {
  if (token?.lastUsedAt === undefined) return <>{tk('tokens.never')}</>;
  const ms = Date.parse(token.lastUsedAt);
  return (
    <span
      className={cx(styles['status'])}
      title={`${formatDate(ms, zone)}, ${formatTime(ms, zone)}`}
    >
      <span>{usedAt(token.lastUsedAt, now, zone)}</span>
      {token.lastUsedIp !== undefined && (
        <span className={cx(own['ip'])} title={token.lastUsedIp}>
          {tk('tokens.from', { ip: token.lastUsedIp })}
        </span>
      )}
    </span>
  );
}

/** The same in one line, where there is no column for it. */
function used(t: Token, now: number, zone: string): string {
  if (t.lastUsedAt === undefined) return tk('tokens.never');
  const time = usedAt(t.lastUsedAt, now, zone);
  return t.lastUsedIp === undefined
    ? tk('tokens.used', { time })
    : tk('tokens.usedFrom', { time, ip: t.lastUsedIp });
}

/** The last cells of a token's row: role, status, last use, menu. The narrow page has them beneath the name instead. */
export function TokenCells({
  token,
  now,
  zone,
  onRevoke,
}: At & { readonly token: Token; readonly onRevoke: (t: Token) => void }): JSX.Element {
  const label = tu('users.actions', { name: token.name });
  const audit = useToAudit();
  return (
    <>
      <td className={cx(styles['colRole'])}>
        <TokenRole token={token} />
      </td>
      <td className={cx(styles['colStatus'])}>
        <TokenStatus token={token} now={now} zone={zone} />
      </td>
      <td className={cx(styles['colLast'], styles['muted'])}>
        <LastUsed token={token} now={now} zone={zone} />
      </td>
      <td className={cx(styles['colMenu'])}>
        {(isLive(token, now) || audit !== null) && (
          <MenuTrigger>
            <IconButton icon="ellipsis" aria-label={label} />
            <Popover placement="bottom end">
              <Menu aria-label={label}>
                {audit !== null && (
                  <MenuItem
                    id="audit"
                    icon={<Icon name="scroll-text" />}
                    onAction={() => {
                      audit.go({ token: token.id });
                    }}
                  >
                    {t('admin.audit.show')}
                  </MenuItem>
                )}
                {isLive(token, now) && (
                  <MenuItem
                    id="revoke"
                    icon={<Icon name="x" />}
                    onAction={() => {
                      onRevoke(token);
                    }}
                  >
                    {tk('tokens.revoke')}
                  </MenuItem>
                )}
              </Menu>
            </Popover>
          </MenuTrigger>
        )}
      </td>
    </>
  );
}

/** What a narrow page shows beneath the name. */
export function TokenNarrow({ token, now, zone }: At & { readonly token: Token }): JSX.Element {
  return (
    <span className={cx(styles['narrow'])}>
      <TokenRole token={token} />
      <TokenStatus token={token} now={now} zone={zone} />
      <span className={cx(styles['muted'])}>{used(token, now, zone)}</span>
    </span>
  );
}

/** Tokens in a dialog, each with its own button. */
export function TokenList({
  label,
  tokens,
  now,
  zone,
  owners = false,
  onRevoke,
}: At & {
  readonly label: string;
  readonly tokens: readonly Token[];
  /** Says whose each is. */
  readonly owners?: boolean;
  readonly onRevoke: (t: Token) => void;
}): JSX.Element {
  return (
    <ul aria-label={label} className={cx(own['list'])}>
      {tokens.map((t) => {
        const live = isLive(t, now);
        return (
          <li key={t.id} className={cx(own['item'])} data-ended={live ? undefined : ''}>
            <span className={cx(styles['person'])}>
              <span className={cx(styles['nameLine'])}>
                <span className={cx(styles['name'])} title={t.name}>
                  {t.name}
                </span>
                <code className={cx(own['last4'])}>{recognise(t)}</code>
              </span>
              <span className={cx(own['facts'])}>
                {owners && <span>{t.owner.name}</span>}
                <TokenRole token={t} />
                <TokenStatus token={t} now={now} zone={zone} />
                {live && <span className={cx(styles['muted'])}>{used(t, now, zone)}</span>}
              </span>
            </span>
            {live && (
              <Button
                aria-label={tk('tokens.revokeName', { name: t.name })}
                onPress={() => {
                  onRevoke(t);
                }}
              >
                {tk('tokens.revoke')}
              </Button>
            )}
          </li>
        );
      })}
    </ul>
  );
}
