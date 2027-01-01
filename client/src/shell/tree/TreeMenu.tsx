/** The menu of a row of the board tree (#877): from its "…", a right click, a long press or a key. */
import { useCallback, useEffect, useRef, type ReactNode } from 'react';
import { useApi, useBoardPrefs } from '../../app/providers';
import { cx } from '../../kit/cx';
import { Icon, type IconName } from '../../kit/Icon';
import { Menu, MenuItem, MenuSection } from '../../kit/Menu';
import { Popover } from '../../kit/Popover';
import { noteZoomOrigin } from '../../kit/zoomOrigin';
import { useQuery } from '@tanstack/react-query';
import { useNavigate } from 'react-router';
import { preloadRoute } from '../../app/routeModules';
import { contextSearchString } from '../../state/contextSearch';
import { useTimeContext } from '../../state/useTimeContext';
import { BOARD_LINK_STATE, useStarred } from '../SidebarBoards';
import type { TreeAsk } from './asks';
import { FolderGlyph } from './FolderGlyph';
import { FOLDER_DEPTH_MAX, type RowNode } from './model';
import { tt } from './text';
import styles from './BoardTree.module.css';

export interface MenuFor {
  readonly node: RowNode;
  /** The row's item, and its "…". */
  readonly li: Element;
  readonly more: Element;
  /** The pressed point; null: the menu opens at the "…". */
  readonly at: { readonly x: number; readonly y: number } | null;
}

export interface TreeMenuProps {
  readonly menu: MenuFor;
  readonly tenant: string;
  readonly href: (board: string) => string;
  readonly mayWrite: boolean;
  readonly onAsk: (ask: TreeAsk) => void;
  readonly onNote: (text: string) => void;
  /** Shows a folder or an area on the Boards page, where it isn't shown there already. */
  readonly onShow?: (uid: string) => void;
  /** The folders are known, so there is somewhere to move to. */
  readonly mayMove?: boolean;
  readonly onClose: () => void;
}

const icon = (name: IconName): ReactNode => <Icon name={name} className={cx(styles['menuIcon'])} />;

export function TreeMenu({
  menu,
  tenant,
  href,
  mayWrite,
  onAsk,
  onNote,
  onShow,
  mayMove = true,
  onClose,
}: TreeMenuProps) {
  const { node, li, more, at } = menu;
  const api = useApi();
  const navigate = useNavigate();
  const { search } = useTimeContext();
  const prefs = useBoardPrefs();
  const starred = useStarred(tenant).data?.items.some((b) => b.uid === node.uid) ?? false;
  // Its item comes last, so that an answer that is late moves no other from under the pointer.
  const imported = useQuery({
    queryKey: ['boardImport', node.uid],
    queryFn: async ({ signal }) => {
      const at = `${location.origin}/api/dash/v1/boards/${node.uid}/import`;
      return (await api.raw(new Request(at, { signal }))).status === 200;
    },
    enabled: node.kind === 'board',
  }).data;
  const anchor = useRef<Element | null>(more);
  const point = useCallback(
    (el: HTMLSpanElement | null): void => {
      if (el === null || at === null) return;
      el.style.setProperty('--at-x', String(at.x));
      el.style.setProperty('--at-y', String(at.y));
      anchor.current = el;
    },
    [at],
  );
  useEffect(() => {
    li.setAttribute('data-menu', '');
    return () => {
      li.removeAttribute('data-menu');
    };
  }, [li]);
  const label = tt('actions', { title: node.title });
  /** The dialog zooms from the row, which stays, not from the menu, which goes. */
  const ask = (a: TreeAsk) => (): void => {
    noteZoomOrigin({ el: li.firstElementChild ?? li, point: null });
    onAsk(a);
  };
  const star = (): void => {
    void api
      .setStarred(tenant, node.uid, !starred)
      .catch(() => {
        onNote(tt('did.starFailed'));
      })
      .then(() => prefs.starredChanged());
  };
  const full = node.level >= FOLDER_DEPTH_MAX;
  return (
    <>
      {at !== null && <span ref={point} className={cx(styles['anchor'])} />}
      <Popover
        triggerRef={anchor}
        isOpen
        onOpenChange={(open) => {
          if (!open) onClose();
        }}
        placement="bottom start"
      >
        <Menu aria-label={label} autoFocus="first" onClose={onClose}>
          {node.kind !== 'board' ? (
            mayWrite && (
              <MenuSection aria-label={tt('add')}>
                <MenuItem
                  icon={icon('layout-dashboard')}
                  onAction={ask({ kind: 'newBoard', parent: node })}
                >
                  {tt('newBoardHere')}
                </MenuItem>
                <MenuItem
                  icon={<FolderGlyph empty={full} />}
                  isDisabled={full}
                  textValue={tt('newFolderHere')}
                  onAction={ask({ kind: 'newFolder', parent: node })}
                >
                  {tt('newFolderHere')}
                  {full && <span className={cx(styles['reason'])}>{tt('tooDeep')}</span>}
                </MenuItem>
                <MenuItem icon={icon('import')} onAction={ask({ kind: 'import', parent: node })}>
                  {tt('importHere')}
                </MenuItem>
              </MenuSection>
            )
          ) : (
            <MenuSection aria-label={node.title}>
              <MenuItem
                icon={icon('square-arrow-out-up-right')}
                href={href(node.uid)}
                target="_blank"
                rel="noopener"
              >
                {tt('openTab')}
              </MenuItem>
              <MenuItem
                icon={
                  <span className={cx(styles['menuStar'])} aria-hidden="true">
                    {starred ? '★' : '☆'}
                  </span>
                }
                onAction={star}
              >
                {tt(starred ? 'unstar' : 'star')}
              </MenuItem>
            </MenuSection>
          )}
          {node.kind === 'board' && (
            <MenuSection aria-label={tt('history')}>
              <MenuItem
                icon={icon('history')}
                onHoverStart={() => {
                  preloadRoute('boardHistory');
                }}
                onAction={() => {
                  // As the board's own link: from its history the board opens at its saved time.
                  void navigate(
                    {
                      pathname: `/t/${tenant}/board/${node.uid}/history`,
                      search: contextSearchString(search),
                    },
                    { state: BOARD_LINK_STATE },
                  );
                }}
              >
                {tt('history')}
              </MenuItem>
            </MenuSection>
          )}
          {node.kind !== 'board' && onShow !== undefined && (
            <MenuSection aria-label={node.title}>
              <MenuItem
                icon={icon('list')}
                onAction={() => {
                  onShow(node.uid);
                }}
              >
                {tt('page.show')}
              </MenuItem>
            </MenuSection>
          )}
          {mayWrite && node.kind !== 'area' && (
            <>
              <MenuSection aria-label={label}>
                <MenuItem
                  icon={icon('pencil')}
                  onAction={ask(
                    node.kind === 'folder'
                      ? { kind: 'renameFolder', node }
                      : { kind: 'renameBoard', node },
                  )}
                >
                  {tt('rename')}
                </MenuItem>
                {mayMove && (
                  <MenuItem icon={icon('move')} onAction={ask({ kind: 'move', node })}>
                    {tt('move')}
                  </MenuItem>
                )}
                {node.kind === 'board' && (
                  <MenuItem icon={icon('copy')} onAction={ask({ kind: 'copyBoard', node })}>
                    {tt('copy')}
                  </MenuItem>
                )}
              </MenuSection>
              <MenuSection aria-label={tt('delete')}>
                <MenuItem
                  icon={icon('trash-2')}
                  onAction={ask(
                    node.kind === 'folder'
                      ? { kind: 'deleteFolder', node }
                      : { kind: 'deleteBoard', node },
                  )}
                >
                  {tt('delete')}
                </MenuItem>
              </MenuSection>
            </>
          )}
          {imported && node.kind === 'board' && (
            <MenuSection aria-label={tt('import.report')}>
              <MenuItem icon={icon('import')} onAction={ask({ kind: 'importReport', node })}>
                {tt('import.report')}
              </MenuItem>
            </MenuSection>
          )}
        </Menu>
      </Popover>
    </>
  );
}
