/**
 * Admin › Users (#60 §7; ENT-001): who can sign in, with their role, the state of their account and their last
 * sign-in. Everything it offers the server checks again; what it can't allow (the last administrator, one's own
 * account) is disabled here and says why. While sign-in is off the page only says so.
 */
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useMemo, useState, type JSX } from 'react';
import { Input, MenuTrigger, SearchField } from 'react-aria-components';
import type { User } from '../../api/users';
import { isApiError } from '../../api/types';
import { useApi, useSession } from '../../app/providers';
import { invalidateMoved } from '../../boards/queries';
import { formatDate, formatMoment, formatTime } from '../../i18n/format';
import { tu } from '../../i18n/messages.users';
import { t } from '../../i18n/t';
import { Button } from '../../kit/Button';
import { cx } from '../../kit/cx';
import { EmptyState } from '../../kit/EmptyState';
import { Icon } from '../../kit/Icon';
import { IconButton } from '../../kit/IconButton';
import { Menu, MenuItem, MenuSection } from '../../kit/Menu';
import { Popover } from '../../kit/Popover';
import { usePageTitle } from '../../shell/PageTitle';
import { useClock, useTimeContext } from '../../state/useTimeContext';
import { StateEncoding } from '../../theme/stateEncoding';
import { relativeTime } from '../alerts/shared/relativeTime';
import pages from '../pages.module.css';
import { UserDialogs, type UserDialog } from './UserDialogs';
import { RoleTag, Tile } from './UserParts';
import { boardsOf, inOrder, matches, signInOff } from './usersModel';
import styles from './Users.module.css';

const KEY = ['users'];

/** Whether the user can sign in, what is still to be done, and when somebody else last gave them a password. */
function Status({ user, now, zone }: { user: User; now: number; zone: string }): JSX.Element {
  const moment = (at: string | undefined): string => formatMoment(Date.parse(at ?? ''), now, zone);
  const reset = user.passwordResetAt !== undefined && (
    <span className={cx(styles['muted'])}>
      {tu(user.resetByYou === true ? 'users.wasResetByYou' : 'users.wasResetAt', {
        time: moment(user.passwordResetAt),
      })}
    </span>
  );
  if (!user.active) {
    return (
      <span className={cx(styles['status'], styles['muted'])}>
        <span>{tu('users.disabled')}</span>
        {user.personalBoards !== undefined && <span>{boardsOf(user.personalBoards)}</span>}
        {reset}
      </span>
    );
  }
  if (user.password === 'own') {
    return (
      <span className={cx(styles['status'])}>
        <span>{tu('users.active')}</span>
        {reset}
      </span>
    );
  }
  const expired = user.password === 'expired';
  const s = StateEncoding.watch;
  return (
    <span className={cx(styles['status'])}>
      {expired ? (
        <span className={cx(styles['watch'], s.className)}>
          <span aria-hidden="true">{s.glyph}</span> {tu('users.expired')}
        </span>
      ) : (
        <span>{tu('users.temporary')}</span>
      )}
      <span className={cx(styles['muted'])}>
        {expired
          ? tu('users.expiredHint')
          : tu('users.until', { time: moment(user.temporaryUntil) })}
      </span>
      {reset}
    </span>
  );
}

function LastSignIn({ user, now, zone }: { user: User; now: number; zone: string }): JSX.Element {
  if (user.lastSignInAt === undefined) return <>{tu('users.never')}</>;
  const ms = Date.parse(user.lastSignInAt);
  return (
    <span title={`${formatDate(ms, zone)}, ${formatTime(ms, zone)}`}>
      {now - ms < 86_400_000 ? relativeTime(ms, now, zone) : formatMoment(ms, now, zone)}
    </span>
  );
}

function RowMenu(p: { user: User; onOpen: (d: UserDialog) => void }): JSX.Element {
  const { user } = p;
  const { kept } = user;
  const label = tu('users.actions', { name: user.name });
  const open = (kind: Exclude<UserDialog['kind'], 'add'>) => (): void => {
    p.onOpen({ kind, user });
  };
  const why = kept === undefined ? {} : { description: tu(`users.kept.${kept}`) };
  const password = kept === 'self' ? { description: tu('users.kept.password') } : why;
  return (
    <MenuTrigger>
      <IconButton icon="ellipsis" aria-label={label} />
      <Popover placement="bottom end">
        <Menu
          aria-label={label}
          disabledKeys={kept === undefined ? [] : ['reset', 'disable']}
          className={cx(styles['menu'])}
        >
          <MenuItem id="edit" icon={<Icon name="pencil" />} onAction={open('edit')}>
            {tu('users.edit')}
          </MenuItem>
          <MenuSection
            {...(kept === undefined
              ? { 'aria-label': label }
              : {
                  title: tu(kept === 'self' ? 'users.you' : 'users.lastAdmin'),
                  note: tu(`users.kept.${kept}`),
                })}
          >
            {user.active && (
              <MenuItem
                id="reset"
                icon={<Icon name="lock" />}
                onAction={open('reset')}
                {...password}
              >
                {tu('users.reset')}
              </MenuItem>
            )}
            {user.active ? (
              <MenuItem
                id="disable"
                icon={<Icon name="pause" />}
                onAction={open('disable')}
                {...why}
              >
                {tu('users.disable')}
              </MenuItem>
            ) : (
              <MenuItem id="enable" icon={<Icon name="play" />} onAction={open('enable')}>
                {tu('users.enable')}
              </MenuItem>
            )}
          </MenuSection>
          {/* Only somebody who can't use them any more: until then the boards are theirs. */}
          {!user.active && user.personalBoards !== undefined && (
            <MenuSection aria-label={boardsOf(user.personalBoards)}>
              <MenuItem id="share" icon={<Icon name="share-2" />} onAction={open('share')}>
                {tu('users.share')}
              </MenuItem>
              <MenuItem id="delete" icon={<Icon name="trash-2" />} onAction={open('delete')}>
                {tu('users.delete')}
              </MenuItem>
            </MenuSection>
          )}
        </Menu>
      </Popover>
    </MenuTrigger>
  );
}

export function UsersPage(): JSX.Element {
  usePageTitle(tu('users.title'));
  const api = useApi();
  const client = useQueryClient();
  const clock = useClock();
  const { timeZone } = useTimeContext();
  const self = useSession().user.id;
  const [text, setText] = useState('');
  const [open, setOpen] = useState<UserDialog | null>(null);
  const [notice, setNotice] = useState('');
  const list = useQuery({
    queryKey: KEY,
    queryFn: async ({ signal }) => (await api.users()).list(signal),
    staleTime: 0,
    refetchOnWindowFocus: 'always',
    retry: false,
  });
  const users = useMemo(() => inOrder(list.data ?? []), [list.data]);
  const needle = text.trim().toLowerCase();
  const found = needle === '' ? users : users.filter((u) => matches(u, needle));
  const now = list.dataUpdatedAt;

  const reread = (): void => {
    void client.invalidateQueries({ queryKey: KEY });
  };
  const show = (d: UserDialog): void => {
    setNotice('');
    setOpen(d);
  };
  const onChanged = (user: User, said: string, shared = false): void => {
    client.setQueryData<readonly User[]>(KEY, (was) =>
      was === undefined ? was : [...was.filter((u) => u.id !== user.id), user],
    );
    setNotice(said);
    if (shared) void invalidateMoved(client, true);
    reread(); // who else is the last administrator may have changed with it
    if (user.id === self) void client.invalidateQueries({ queryKey: ['session'] });
  };
  const onStale = (fatal: boolean): void => {
    reread();
    if (fatal) void client.invalidateQueries({ queryKey: ['session'] });
  };

  if (list.isPending) {
    return (
      <p className={cx(pages['muted'])} aria-busy="true">
        {t('app.loading')}
      </p>
    );
  }
  if (list.isError && signInOff(list.error)) {
    return (
      <EmptyState title={tu('users.off.title')}>
        <p className={cx(styles['offBody'])}>{tu('users.off.body')}</p>
        <code className={cx(styles['command'])}>
          pulsus-dash users add --email … --name … --role admin
        </code>
      </EmptyState>
    );
  }
  if (list.data === undefined) {
    const forbidden = isApiError(list.error, 'forbidden');
    return (
      <div className={cx(styles['failed'])} role="alert">
        <p>{tu(forbidden ? 'users.error.forbidden' : 'users.failed')}</p>
        <Button onPress={() => void list.refetch()}>{tu('users.retry')}</Button>
      </div>
    );
  }
  return (
    <div className={cx(pages['page'], styles['page'])}>
      <div className={cx(styles['toolbar'])}>
        <SearchField
          aria-label={tu('users.search')}
          value={text}
          onChange={setText}
          className={cx(styles['search'])}
        >
          <Input className={cx(styles['searchInput'])} placeholder={tu('users.placeholder')} />
        </SearchField>
        <span className={cx(styles['hint'])}>
          {found.length === 1 ? tu('users.countOne') : tu('users.count', { n: found.length })}
        </span>
        <span role="status" className={cx(styles['notice'])}>
          {notice}
        </span>
        <Button
          variant="primary"
          onPress={() => {
            show({ kind: 'add' });
          }}
        >
          <Icon name="plus" />
          {tu('users.add')}
        </Button>
      </div>
      {list.isError && (
        <div className={cx(styles['failed'])} role="alert">
          <p>{tu('users.failed')}</p>
          <Button onPress={() => void list.refetch()}>{tu('users.retry')}</Button>
        </div>
      )}
      {found.length === 0 ? (
        <p className={cx(pages['muted'])}>{tu('users.none', { q: text.trim() })}</p>
      ) : (
        <table className={cx(styles['table'])} aria-label={tu('users.title')}>
          <thead>
            <tr>
              <th scope="col">{tu('users.col.name')}</th>
              <th scope="col" className={cx(styles['colRole'])}>
                {tu('users.col.role')}
              </th>
              <th scope="col" className={cx(styles['colStatus'])}>
                {tu('users.col.status')}
              </th>
              <th scope="col" className={cx(styles['colLast'])}>
                {tu('users.col.last')}
              </th>
              <th scope="col" className={cx(styles['colMenu'])}>
                <span className={cx(styles['hidden'])}>{tu('users.col.actions')}</span>
              </th>
            </tr>
          </thead>
          <tbody>
            {found.map((u) => (
              <tr key={u.id} data-user={u.email} data-disabled={u.active ? undefined : ''}>
                <td>
                  <div className={cx(styles['cell'])}>
                    <Tile user={u} />
                    <span className={cx(styles['person'])}>
                      <span className={cx(styles['nameLine'])}>
                        <span className={cx(styles['name'])} title={u.name}>
                          {u.name}
                        </span>
                        {u.id === self && (
                          <span className={cx(styles['chip'])}>{tu('users.you')}</span>
                        )}
                        {u.kept === 'last_admin' && (
                          <span className={cx(styles['chip'])}>{tu('users.lastAdmin')}</span>
                        )}
                      </span>
                      <span className={cx(styles['email'])} title={u.email}>
                        {u.email}
                      </span>
                      {/* Instead of their columns, on a narrow page. */}
                      <span className={cx(styles['narrow'])}>
                        <RoleTag role={u.role} />
                        <Status user={u} now={now} zone={timeZone} />
                      </span>
                    </span>
                  </div>
                </td>
                <td className={cx(styles['colRole'])}>
                  <RoleTag role={u.role} />
                </td>
                <td className={cx(styles['colStatus'])}>
                  <Status user={u} now={now} zone={timeZone} />
                </td>
                <td className={cx(styles['colLast'], styles['muted'])}>
                  <LastSignIn user={u} now={now} zone={timeZone} />
                </td>
                <td className={cx(styles['colMenu'])}>
                  <RowMenu user={u} onOpen={show} />
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
      {open !== null && (
        <UserDialogs
          open={open}
          users={() => api.users()}
          now={() => clock.now()}
          timeZone={timeZone}
          onChanged={onChanged}
          onStale={onStale}
          onClose={() => {
            setOpen(null);
          }}
        />
      )}
    </div>
  );
}
