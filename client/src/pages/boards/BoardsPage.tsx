/**
 * Boards (IA-015, plan #61 Part B §4.5): the organisation's boards in a table, newest first as the
 * API returns them, with New board, Rename and Delete. Board links apply the board's saved time.
 */
import { useQueryClient } from '@tanstack/react-query';
import { useState, type DragEvent } from 'react';
import { MenuTrigger } from 'react-aria-components';
import { Link, useNavigate } from 'react-router';
import { useCan } from '../../app/can';
import { preloadRoute } from '../../app/routeModules';
import { ROOT_FOLDER, type Board } from '../../api/types';
import { formatDate, formatTime } from '../../i18n/format';
import { t, type MessageId } from '../../i18n/t';
import { Button } from '../../kit/Button';
import { cx } from '../../kit/cx';
import { EmptyState } from '../../kit/EmptyState';
import { Icon } from '../../kit/Icon';
import { IconButton } from '../../kit/IconButton';
import { Menu, MenuItem } from '../../kit/Menu';
import { Popover } from '../../kit/Popover';
import { usePageTitle } from '../../shell/PageTitle';
import { PersonalMark } from '../../shell/PersonalMark';
import { BOARD_LINK_STATE, NEW_BOARD_STATE, useBoards } from '../../shell/SidebarBoards';
import { useShellRoute } from '../../shell/useShellRoute';
import { contextSearchString } from '../../state/contextSearch';
import { useTimeContext } from '../../state/useTimeContext';
import pages from '../pages.module.css';
import { LazyDialog, dialogLoader } from '../board/lazyDialog';
import type { BoardDialog, BoardDialogsProps } from './BoardDialogs';
import styles from './BoardsPage.module.css';
import { invalidateBoardLists } from '../../boards/queries';

/** The dialogs load on demand, so they aren't in the first load (#877). */
const boardDialogsLoader = dialogLoader<BoardDialogsProps>(async () => {
  const m = await import('./BoardDialogs');
  return m.BoardDialogs;
});

const preloadDialogs = (): void => {
  boardDialogsLoader.load().catch(() => undefined);
};

const DIALOG_TITLES = {
  new: 'boards.newTitle',
  import: 'boards.import',
  report: 'boards.import',
  rename: 'boards.renameTitle',
  delete: 'boards.deleteTitle',
} as const satisfies Record<BoardDialog['kind'], MessageId>;

export function BoardsPage() {
  usePageTitle(t('boards.title'));
  const { tenant } = useShellRoute();
  const { search, timeZone } = useTimeContext();
  const boards = useBoards(tenant);
  const mayWrite = useCan('board.write');
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const [open, setOpen] = useState<BoardDialog | null>(null);
  const [notice, setNotice] = useState('');
  const close = (): void => {
    setOpen(null);
  };
  const boardPath = (uid: string) => ({
    pathname: `/t/${tenant}/board/${uid}`,
    search: contextSearchString(search),
  });

  const onCreated = (board: Board): void => {
    queryClient.setQueryData(['board', tenant, board.uid], board);
    void invalidateBoardLists(queryClient);
    close();
    void navigate(boardPath(board.uid), { state: NEW_BOARD_STATE });
  };

  const add = (kind: 'new' | 'import', files?: readonly File[]): void => {
    setNotice('');
    const folder = { uid: ROOT_FOLDER, title: '', area: ROOT_FOLDER };
    setOpen(kind === 'new' ? { kind, folder } : { kind, folder, ...(files && { files }) });
  };
  /** Dashboard files that are dropped here are offered for import (#888); an open dialog takes its own. */
  const dropped = (e: DragEvent): void => {
    if (!mayWrite || open !== null || !e.dataTransfer.types.includes('Files')) return;
    e.preventDefault();
    if (e.type === 'drop') add('import', [...e.dataTransfer.files]);
  };
  const adders = mayWrite && (
    <div className={cx(styles['header'])}>
      <Button
        onHoverStart={preloadDialogs}
        onFocus={preloadDialogs}
        onPress={() => {
          add('import');
        }}
      >
        <Icon name="import" />
        {t('boards.import')}
      </Button>
      <Button
        variant="primary"
        onHoverStart={preloadDialogs}
        onFocus={preloadDialogs}
        onPress={() => {
          add('new');
        }}
      >
        <Icon name="plus" />
        {t('boards.new')}
      </Button>
    </div>
  );

  let body;
  if (boards.isPending)
    body = (
      <p className={cx(pages['muted'])} aria-busy="true">
        {t('boards.loading')}
      </p>
    );
  else if (boards.isError) body = <p className={cx(pages['muted'])}>{t('boards.error')}</p>;
  else if (boards.data.items.length === 0) {
    body = (
      <EmptyState title={t('boards.empty')}>
        <p className={cx(pages['muted'])}>{t('boards.emptyDetail')}</p>
        {adders}
      </EmptyState>
    );
  } else {
    body = (
      <table className={cx(styles['table'])} aria-label={t('boards.list')}>
        <thead>
          <tr>
            <th scope="col" className={cx(styles['name'])}>
              {t('boards.col.name')}
            </th>
            <th scope="col">{t('boards.col.updated')}</th>
            <th scope="col">{t('boards.col.updatedBy')}</th>
            <th scope="col" className={cx(styles['actions'])}>
              <span className={cx(styles['hidden'])}>{t('boards.col.actions')}</span>
            </th>
          </tr>
        </thead>
        <tbody>
          {boards.data.items.map((b) => {
            const ms = Date.parse(b.updatedAt);
            return (
              <tr key={b.uid}>
                <td className={cx(styles['name'])}>
                  <Link
                    to={boardPath(b.uid)}
                    state={BOARD_LINK_STATE}
                    className={cx(pages['rowLink'])}
                    title={b.title}
                    onPointerEnter={() => {
                      preloadRoute('board');
                    }}
                    onFocus={() => {
                      preloadRoute('board');
                    }}
                  >
                    {b.title}
                    {b.personal && (
                      <>
                        {' '}
                        <PersonalMark />
                      </>
                    )}
                  </Link>
                </td>
                <td className={cx(styles['meta'])}>
                  {`${formatDate(ms, timeZone)}, ${formatTime(ms, timeZone)}`}
                </td>
                <td className={cx(styles['meta'])}>{b.updatedBy}</td>
                <td className={cx(styles['actions'])}>
                  {mayWrite && (
                    <MenuTrigger>
                      <IconButton
                        icon="ellipsis"
                        onHoverStart={preloadDialogs}
                        onFocus={preloadDialogs}
                        aria-label={t('boards.actions', { title: b.title })}
                      />
                      <Popover placement="bottom end">
                        <Menu aria-label={t('boards.actions', { title: b.title })}>
                          <MenuItem
                            id="rename"
                            onAction={() => {
                              setNotice('');
                              setOpen({ kind: 'rename', board: b });
                            }}
                          >
                            {t('boards.rename')}
                          </MenuItem>
                          <MenuItem
                            id="delete"
                            onAction={() => {
                              setNotice('');
                              setOpen({ kind: 'delete', board: b });
                            }}
                          >
                            {t('boards.delete')}
                          </MenuItem>
                        </Menu>
                      </Popover>
                    </MenuTrigger>
                  )}
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
    );
  }

  return (
    // eslint-disable-next-line jsx-a11y/no-static-element-interactions -- the buttons are the way for keys
    <div className={cx(pages['page'])} onDragOver={dropped} onDrop={dropped}>
      {boards.data?.items.length !== 0 && adders}
      <p role="status" aria-label={t('boards.status')} className={cx(styles['notice'])}>
        {notice}
      </p>
      {body}
      {boards.isSuccess && boards.data.truncated && (
        <p className={cx(pages['muted'])}>{t('boards.truncated')}</p>
      )}
      {open !== null && (
        <LazyDialog
          loader={boardDialogsLoader}
          title={t(DIALOG_TITLES[open.kind])}
          size={open.kind === 'import' ? 'sheet' : 'default'}
          failed={t('lazy.failed')}
          onClose={close}
          props={{
            open,
            tenant,
            onClose: close,
            onCreated,
            onGone: () => {
              void invalidateBoardLists(queryClient);
              setNotice(t('boards.gone'));
              close();
            },
          }}
        />
      )}
    </div>
  );
}
