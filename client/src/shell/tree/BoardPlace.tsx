/**
 * Where a board is, in the header of its own page (#877, IA-016): the folders around it as steps of the
 * breadcrumb, and a button beside the star that moves the board or makes a copy. Loaded as the menu's tree
 * is (`useQuiet`); until then, and for a board the tree doesn't list, the breadcrumb is "Boards /".
 */
import { useQuery } from '@tanstack/react-query';
import { useCallback, useMemo, useState, useSyncExternalStore } from 'react';
import { MenuTrigger } from 'react-aria-components';
import { Link, useLocation, useNavigate } from 'react-router';
import { useCan } from '../../app/can';
import { useApi } from '../../app/providers';
import { t } from '../../i18n/t';
import { Button } from '../../kit/Button';
import { cx } from '../../kit/cx';
import { Icon, type IconName } from '../../kit/Icon';
import { Menu, MenuItem, MenuSection } from '../../kit/Menu';
import { Popover } from '../../kit/Popover';
import { Tooltip } from '../../kit/Tooltip';
import { contextSearchString } from '../../state/contextSearch';
import { folderSearch } from '../../state/useBoardsParams';
import { usePhone } from '../../state/usePhone';
import { useTimeContext } from '../../state/useTimeContext';
import header from '../Header.module.css';
import { useBoardTree } from '../SidebarBoards';
import type { TreeAsk } from './asks';
import { preloadTreeDialogs } from './dialogs';
import { AreaGlyph, FolderGlyph } from './FolderGlyph';
import {
  areaOf,
  around,
  boardNode,
  buildModel,
  EMPTY_MODEL,
  isPlaced,
  placeText,
  type ParentNode,
} from './model';
import { tt } from './text';
import { TreeActions } from './TreeActions';
import styles from './BoardPlace.module.css';

interface OfBoard {
  readonly tenant: string;
  readonly uid: string;
}

function useModel(tenant: string) {
  const mayWrite = useCan('board.write');
  const tree = useBoardTree(tenant).data;
  const model = useMemo(
    () => (tree === undefined ? EMPTY_MODEL : buildModel(tree, mayWrite)),
    [tree, mayWrite],
  );
  return { model, tree, mayWrite };
}

const icon = (name: IconName) => <Icon name={name} className={cx(styles['icon'])} />;

/** More folders than this fold into "…" between the first and the last. */
const STEPS_MAX = 2;
/** A name of so many letters is never cut. */
const SHORT = 6;
/** Below these widths (px) of the bar's left part "…" has all but the last folder, and that one too. */
const ROOM_TWO = 420;
const ROOM_ONE = 300;

/** The steps that show beside "…": 2, the first and the last; 1, the last; 0. A phone's own line has the last. */
function useRoom(bar: HTMLElement | null): 0 | 1 | 2 {
  const phone = usePhone();
  const follow = useCallback(
    (changed: () => void) => {
      if (bar === null || typeof ResizeObserver === 'undefined') return () => undefined;
      const sizes = new ResizeObserver(changed);
      sizes.observe(bar);
      return () => {
        sizes.disconnect();
      };
    },
    [bar],
  );
  return useSyncExternalStore(follow, () => {
    const width = bar?.clientWidth ?? 0;
    // 0: nothing is laid out.
    if (width === 0 || width >= ROOM_TWO) return 2;
    return phone || width >= ROOM_ONE ? 1 : 0;
  });
}

interface Step {
  readonly key: string;
  readonly title: string;
  /** Null: the Boards page as it opens. */
  readonly at: ParentNode | null;
}

/**
 * The folders around a board, as steps. `bar`: what they stand in, with the board's name. `below`: on a page of the
 * board's own, its history, the board is the last step, and leads back to it as it was.
 */
export function FolderCrumbs({
  tenant,
  uid,
  bar,
  below,
}: OfBoard & { readonly bar: HTMLElement | null; readonly below: boolean }) {
  const { search, rest } = useTimeContext();
  const navigate = useNavigate();
  const cameBy: unknown = useLocation().state;
  const { model } = useModel(tenant);
  const room = useRoom(bar);
  const board = model.boards.get(uid);
  if (board === undefined) return null;
  // Shared goes without saying, as in the menu's hints.
  const steps = around(board)
    .filter((n) => n.kind === 'folder' || n.personal)
    .map((n): Step => ({ key: n.key, title: n.title, at: n }));
  if (steps.length === 0 && !below) return null;
  const to = ({ at }: Step) => ({
    pathname: `/t/${tenant}/boards`,
    search: at === null ? contextSearchString(search) : folderSearch(search, at.uid),
  });
  const folds = room < 2 || steps.length > STEPS_MAX;
  const from = room < 2 ? 0 : 1;
  const until = steps.length - Math.min(room, 1);
  const inMenu: readonly Step[] = !folds
    ? []
    : [
        ...(room < 2 ? [{ key: 'boards', title: t('nav.boards'), at: null }] : []),
        ...steps.slice(from, until),
      ];
  const last = below ? null : steps.at(-1);
  const slash = (
    <span className={cx(header['separator'])} aria-hidden="true">
      /
    </span>
  );
  const link = (n: Step) => (
    <li
      key={n.key}
      className={cx(header['crumb'], n.title.length > SHORT && styles['long'])}
      data-place={n === last ? '' : undefined}
    >
      <Link to={to(n)} title={n.title} className={cx(header['crumbLink'], styles['step'])}>
        {n.title}
      </Link>
      {slash}
    </li>
  );
  return (
    <>
      {folds ? steps.slice(0, from).map(link) : steps.map(link)}
      {folds && (
        <li key="more" className={cx(header['crumb'])} data-more={room < 2 ? 'boards' : undefined}>
          <MenuTrigger>
            <Button variant="ghost" aria-label={tt('place.more')} className={cx(styles['more'])}>
              <Icon name="ellipsis" />
            </Button>
            <Popover placement="bottom start">
              <Menu aria-label={tt('place.more')}>
                {inMenu.map((n) => (
                  <MenuItem
                    key={n.key}
                    id={n.key}
                    textValue={n.title}
                    icon={
                      n.at === null ? (
                        icon('layout-dashboard')
                      ) : n.at.kind === 'area' ? (
                        <AreaGlyph personal={n.at.personal} />
                      ) : (
                        <FolderGlyph personal={areaOf(n.at).personal} />
                      )
                    }
                    onAction={() => {
                      void navigate(to(n));
                    }}
                  >
                    {n.title}
                  </MenuItem>
                ))}
              </Menu>
            </Popover>
          </MenuTrigger>
          {slash}
        </li>
      )}
      {folds && steps.slice(until).map(link)}
      {below && (
        <li
          className={cx(header['crumb'], board.title.length > SHORT && styles['long'])}
          data-place=""
        >
          <Link
            to={{
              pathname: `/t/${tenant}/board/${uid}`,
              search: contextSearchString(search, rest),
            }}
            state={cameBy}
            title={board.title}
            className={cx(header['crumbLink'], styles['step'])}
          >
            {board.title}
          </Link>
          {slash}
        </li>
      )}
    </>
  );
}

export function FolderButton({ tenant, uid }: OfBoard) {
  const api = useApi();
  const { search } = useTimeContext();
  const navigate = useNavigate();
  const { model, tree, mayWrite } = useModel(tenant);
  const [ask, setAsk] = useState<TreeAsk | null>(null);
  // Only looks: the page reads it.
  const board = useQuery({
    queryKey: ['board', tenant, uid],
    queryFn: ({ signal }) => api.getBoard(tenant, uid, signal),
    enabled: false,
  }).data;
  if (board === undefined || tree === undefined || !mayWrite) return null;
  const node = boardNode(model, board);
  const at = node.parent;
  const placed = isPlaced(node);
  return (
    <>
      <MenuTrigger
        onOpenChange={(open) => {
          if (open) preloadTreeDialogs();
        }}
      >
        <Tooltip
          label={placed ? tt('place.in', { path: placeText(at) }) : tt('page.lost')}
          placement="bottom end"
        >
          <Button variant="ghost" aria-label={tt('place')} className={cx(styles['button'])}>
            {at.kind === 'folder' ? (
              <FolderGlyph personal={areaOf(at).personal} />
            ) : (
              <AreaGlyph personal={at.personal} />
            )}
          </Button>
        </Tooltip>
        <Popover placement="bottom start">
          <Menu aria-label={tt('place')}>
            <MenuSection aria-label={tt('place')}>
              <MenuItem
                icon={icon('move')}
                onAction={() => {
                  setAsk({ kind: 'move', node });
                }}
              >
                {tt('move')}
              </MenuItem>
              <MenuItem
                icon={icon('copy')}
                onAction={() => {
                  setAsk({ kind: 'copyBoard', node });
                }}
              >
                {tt('copy')}
              </MenuItem>
            </MenuSection>
            {placed && (
              <MenuSection aria-label={tt('page.show')}>
                <MenuItem
                  icon={icon('list')}
                  onAction={() => {
                    void navigate({
                      pathname: `/t/${tenant}/boards`,
                      search: folderSearch(search, at.uid),
                    });
                  }}
                >
                  {tt('page.show')}
                </MenuItem>
              </MenuSection>
            )}
          </Menu>
        </Popover>
      </MenuTrigger>
      <TreeActions tenant={tenant} model={model} whole={!tree.truncated} ask={ask} onAsk={setAsk} />
    </>
  );
}
