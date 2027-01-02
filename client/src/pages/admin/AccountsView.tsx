/**
 * The service accounts in Admin › Users (#60 §8): what each may do, how many tokens work, and when one was last used. A row opens to its tokens,
 * which stand in the same columns.
 */
import { useId, useRef, useState, type JSX } from 'react';
import { MenuTrigger } from 'react-aria-components';
import type { ServiceAccount, Token } from '../../api/tokens';
import { useApi } from '../../app/providers';
import { tk } from '../../i18n/messages.tokens';
import { tu } from '../../i18n/messages.users';
import { t } from '../../i18n/start';
import { Button } from '../../kit/Button';
import { cx } from '../../kit/cx';
import { EmptyState } from '../../kit/EmptyState';
import { Icon } from '../../kit/Icon';
import { IconButton } from '../../kit/IconButton';
import { Menu, MenuItem } from '../../kit/Menu';
import { Popover } from '../../kit/Popover';
import { useClock, useTimeContext } from '../../state/useTimeContext';
import pages from '../pages.module.css';
import { useToAudit } from '../shared/useToAudit';
import { AccountDialogs, type AccountDialog } from './AccountDialogs';
import { useCopy } from './dialogParts';
import { NewTokenDialog, RevokeDialog } from './TokenDialogs';
import { KeyTile, LastUsed, Soon, TokenCells, TokenName, TokenNarrow, type At } from './TokenParts';
import {
  accountMatches,
  accountsInOrder,
  isLive,
  statusOf,
  tokensInOrder,
  tokensOf,
} from './tokensModel';
import { RoleTag } from './UserParts';
import { useAccountList, useTokenChanges, useTokenList } from './useTokenLists';
import { Bar, Failed, Loading, NoList, TOKEN_COMMANDS } from './viewParts';
import own from './Tokens.module.css';
import styles from './Users.module.css';

type Open =
  | AccountDialog
  | { readonly kind: 'token'; readonly account: ServiceAccount }
  | { readonly kind: 'revoke'; readonly token: Token };

/** How many of its tokens work, and the first of them that ends soon. */
function Tokens({
  account,
  tokens,
  now,
  zone,
}: At & { readonly account: ServiceAccount; readonly tokens: readonly Token[] }): JSX.Element {
  if (!account.active) {
    return <span className={cx(styles['muted'])}>{tk('accounts.disabled')}</span>;
  }
  const live = tokens.filter((t) => isLive(t, now));
  const first = live[0] === undefined ? null : statusOf(live[0], now, zone);
  return (
    <span className={cx(styles['status'])}>
      <span className={cx(live.length === 0 && styles['muted'])}>{tokensOf(live.length)}</span>
      {first?.kind === 'soon' && <Soon text={first.text} />}
    </span>
  );
}

function RowMenu(p: {
  readonly account: ServiceAccount;
  readonly onOpen: (o: Open) => void;
}): JSX.Element {
  const { account } = p;
  const label = tu('users.actions', { name: account.name });
  const audit = useToAudit();
  const open = (kind: 'token' | 'edit' | 'disable' | 'enable') => (): void => {
    p.onOpen({ kind, account });
  };
  return (
    <MenuTrigger>
      <IconButton icon="ellipsis" aria-label={label} />
      <Popover placement="bottom end">
        <Menu aria-label={label}>
          {account.active && (
            <MenuItem id="token" icon={<Icon name="plus" />} onAction={open('token')}>
              {tk('accounts.newToken')}
            </MenuItem>
          )}
          <MenuItem id="edit" icon={<Icon name="pencil" />} onAction={open('edit')}>
            {tk('accounts.edit')}
          </MenuItem>
          {audit !== null && (
            <MenuItem
              id="audit"
              icon={<Icon name="scroll-text" />}
              onAction={() => {
                audit.go({ actor: account.id });
              }}
            >
              {t('admin.audit.show')}
            </MenuItem>
          )}
          {account.active ? (
            <MenuItem id="disable" icon={<Icon name="pause" />} onAction={open('disable')}>
              {tk('accounts.disable')}
            </MenuItem>
          ) : (
            <MenuItem id="enable" icon={<Icon name="play" />} onAction={open('enable')}>
              {tk('accounts.enable')}
            </MenuItem>
          )}
        </Menu>
      </Popover>
    </MenuTrigger>
  );
}

/** Beneath an account's tokens: a new one, and the id that its programs send. */
function Foot(p: {
  readonly account: ServiceAccount;
  readonly none: boolean;
  readonly onNew: () => void;
}): JSX.Element {
  const { account, none } = p;
  const [id, setId] = useState<HTMLElement | null>(null);
  const { copied, copy } = useCopy(account.id, { current: id });
  return (
    <div className={cx(own['foot'])}>
      {none && <p>{tk(account.active ? 'accounts.nothing' : 'accounts.nothingDisabled')}</p>}
      {account.active && (
        <Button onPress={p.onNew}>
          <Icon name="plus" />
          {tk('accounts.newToken')}
        </Button>
      )}
      <span className={cx(own['id'])}>
        <span className={cx(styles['muted'])}>{tk('accounts.id')}</span>
        <code ref={setId} translate="no">
          {account.id}
        </code>
        <IconButton
          icon={copied === 'yes' ? 'check' : 'copy'}
          aria-label={tk('accounts.copyId', { name: account.name })}
          onPress={copy}
        />
        <span role="status" className={cx(copied === 'byHand' ? styles['hint'] : styles['hidden'])}>
          {copied === 'yes'
            ? tk('accounts.idCopied', { name: account.name })
            : copied === 'byHand'
              ? tu('users.copyByHand')
              : ''}
        </span>
      </span>
    </div>
  );
}

function AccountRows(
  p: At & {
    readonly account: ServiceAccount;
    readonly tokens: readonly Token[];
    readonly isOpen: boolean;
    readonly onToggle: () => void;
    readonly onOpen: (o: Open) => void;
  },
): JSX.Element {
  const { account, tokens, isOpen, now, zone } = p;
  const id = useId();
  const last = tokens
    .filter((t) => t.lastUsedAt !== undefined)
    .sort((a, b) => ((a.lastUsedAt ?? '') < (b.lastUsedAt ?? '') ? 1 : -1))[0];
  const status = <Tokens account={account} tokens={tokens} now={now} zone={zone} />;
  return (
    <>
      <tbody>
        <tr data-account={account.name} data-disabled={account.active ? undefined : ''}>
          <td className={cx(own['openerCell'])}>
            <div className={cx(styles['cell'])}>
              {/* The button is the name; its area is the cell. */}
              <button
                type="button"
                className={cx(own['opener'])}
                aria-expanded={isOpen}
                aria-label={account.name}
                title={account.name}
                {...(isOpen ? { 'aria-controls': id } : {})}
                onClick={p.onToggle}
              >
                <span className={cx(own['chevron'])}>
                  <Icon name="chevron-right" />
                </span>
              </button>
              <KeyTile role={account.role} />
              <span className={cx(styles['person'])}>
                <span className={cx(styles['name'])}>{account.name}</span>
                <span className={cx(styles['narrow'])}>
                  <RoleTag role={account.role} />
                  {status}
                </span>
              </span>
            </div>
          </td>
          <td className={cx(styles['colRole'])}>
            <RoleTag role={account.role} />
          </td>
          <td className={cx(styles['colStatus'])}>{status}</td>
          <td className={cx(styles['colLast'], styles['muted'])}>
            <LastUsed token={last} now={now} zone={zone} />
          </td>
          <td className={cx(styles['colMenu'])}>
            <RowMenu account={account} onOpen={p.onOpen} />
          </td>
        </tr>
      </tbody>
      {isOpen && (
        <tbody id={id} className={cx(own['inner'])} data-role={account.role}>
          {tokens.map((t) => (
            <tr key={t.id} data-token={t.name} data-disabled={isLive(t, now) ? undefined : ''}>
              <td>
                <TokenName token={t}>
                  <TokenNarrow token={t} now={now} zone={zone} />
                </TokenName>
              </td>
              <TokenCells
                token={t}
                now={now}
                zone={zone}
                onRevoke={(token) => {
                  p.onOpen({ kind: 'revoke', token });
                }}
              />
            </tr>
          ))}
          <tr>
            {/* No colSpan: on a narrow page the other columns are gone, and it would bring them back. */}
            <td className={cx(own['footCell'])}>
              <Foot
                account={account}
                none={tokens.length === 0}
                onNew={() => {
                  p.onOpen({ kind: 'token', account });
                }}
              />
            </td>
            <td className={cx(styles['colRole'])} />
            <td className={cx(styles['colStatus'])} />
            <td className={cx(styles['colLast'])} />
            <td className={cx(styles['colMenu'])} />
          </tr>
        </tbody>
      )}
    </>
  );
}

export function AccountsView(): JSX.Element {
  const api = useApi();
  const clock = useClock();
  const { timeZone: zone } = useTimeContext();
  const accounts = useAccountList();
  const tokens = useTokenList();
  const changes = useTokenChanges();
  const [text, setText] = useState('');
  const [opened, setOpened] = useState<ReadonlySet<string>>(new Set());
  const [open, setOpen] = useState<Open | null>(null);
  const [notice, setNotice] = useState('');
  const table = useRef<HTMLTableElement>(null);
  const now = clock.now();
  const byOwner = new Map<string, Token[]>();
  for (const t of tokensInOrder(tokens.data?.items ?? [], now)) {
    const id = t.owner.id ?? '';
    byOwner.set(id, [...(byOwner.get(id) ?? []), t]);
  }

  const show = (o: Open): void => {
    setNotice('');
    setOpen(o);
  };
  const close = (): void => {
    setOpen(null);
  };
  const unfold = (id: string): void => {
    setOpened((was) => new Set([...was, id]));
  };
  const retry = (): void => {
    void accounts.refetch();
    void tokens.refetch();
  };
  const add = (
    <Button
      variant="primary"
      onPress={() => {
        show({ kind: 'add' });
      }}
    >
      <Icon name="plus" />
      {tk('accounts.add')}
    </Button>
  );

  if (accounts.isPending || tokens.isPending) return <Loading />;
  if (accounts.data === undefined || tokens.data === undefined) {
    return (
      <NoList
        error={accounts.error ?? tokens.error}
        failed={tk('accounts.failed')}
        off={tk('off.body')}
        commands={TOKEN_COMMANDS}
        retry={retry}
      />
    );
  }
  const all = accountsInOrder(accounts.data);
  const needle = text.trim().toLowerCase();
  const found = needle === '' ? all : all.filter((a) => accountMatches(a, needle));
  /** As the list has it now, once it has been read again. */
  const current = (a: ServiceAccount): ServiceAccount => all.find((x) => x.id === a.id) ?? a;
  return (
    <>
      <Bar
        label={tk('accounts.search')}
        placeholder={tk('accounts.placeholder')}
        text={text}
        onText={setText}
        count={
          found.length === 1 ? tk('accounts.countOne') : tk('accounts.count', { n: found.length })
        }
        notice={notice}
      >
        {add}
      </Bar>
      {(accounts.isError || tokens.isError) && (
        <Failed text={tk('accounts.failed')} retry={retry} />
      )}
      {all.length === 0 ? (
        <EmptyState title={tk('accounts.empty.title')}>
          <p className={cx(styles['offBody'])}>{tk('accounts.empty.body')}</p>
        </EmptyState>
      ) : found.length === 0 ? (
        <p className={cx(pages['muted'])}>{tk('accounts.none', { q: text.trim() })}</p>
      ) : (
        <table
          ref={table}
          tabIndex={-1}
          className={cx(styles['table'])}
          aria-label={tk('view.accounts')}
        >
          <thead>
            <tr>
              <th scope="col">{tu('users.col.name')}</th>
              <th scope="col" className={cx(styles['colRole'])}>
                {tu('users.col.role')}
              </th>
              <th scope="col" className={cx(styles['colStatus'])}>
                {tk('tokens.col.tokens')}
              </th>
              <th scope="col" className={cx(styles['colLast'])}>
                {tk('tokens.col.last')}
              </th>
              <th scope="col" className={cx(styles['colMenu'])}>
                <span className={cx(styles['hidden'])}>{tu('users.col.actions')}</span>
              </th>
            </tr>
          </thead>
          {found.map((a) => (
            <AccountRows
              key={a.id}
              account={a}
              tokens={byOwner.get(a.id) ?? []}
              isOpen={opened.has(a.id)}
              now={now}
              zone={zone}
              onToggle={() => {
                setOpened((was) =>
                  was.has(a.id)
                    ? new Set([...was].filter((x) => x !== a.id))
                    : new Set([...was, a.id]),
                );
              }}
              onOpen={show}
            />
          ))}
        </table>
      )}
      {open?.kind === 'token' ? (
        <NewTokenDialog
          account={current(open.account)}
          role={current(open.account).role}
          defaultDays={tokens.data.defaultDays}
          maxDays={tokens.data.maxDays}
          now={now}
          zone={zone}
          make={async (t) => (await api.tokens()).add(open.account.id, t)}
          onMade={(t) => {
            changes.token(t);
            unfold(open.account.id);
            setNotice(tk('said.tokenMade', { name: t.name }));
          }}
          onStale={changes.stale}
          onClose={close}
        />
      ) : open?.kind === 'revoke' ? (
        <RevokeDialog
          backTo={table}
          token={open.token}
          now={now}
          zone={zone}
          revoke={async (id) => (await api.tokens()).revoke(id)}
          onRevoked={(t) => {
            changes.token(t);
            setNotice(tk('said.tokenRevoked', { name: t.name }));
          }}
          onStale={changes.stale}
          onClose={close}
        />
      ) : (
        open !== null && (
          <AccountDialogs
            key={open.kind}
            open={open}
            tokens={() => api.tokens()}
            held={open.kind === 'add' ? [] : (byOwner.get(open.account.id) ?? [])}
            onChanged={(a, said, added) => {
              changes.account(a);
              setNotice(said);
              if (added === true) {
                unfold(a.id);
                setText('');
              }
            }}
            onOther={(a) => {
              if (!a.active) {
                setOpen({ kind: 'enable', account: a });
                return;
              }
              unfold(a.id);
              setText('');
              close();
            }}
            onStale={changes.stale}
            onClose={close}
          />
        )
      )}
    </>
  );
}
