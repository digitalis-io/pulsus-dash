/** The buttons on the Boards row (#877): the tree's filter, and "+", once there is a tree. */
import { MenuTrigger } from 'react-aria-components';
import { Link } from 'react-router';
import { useCan } from '../../app/can';
import { Button } from '../../kit/Button';
import { cx } from '../../kit/cx';
import { Icon } from '../../kit/Icon';
import { Menu, MenuItem } from '../../kit/Menu';
import { Popover } from '../../kit/Popover';
import { contextSearchString } from '../../state/contextSearch';
import { useTimeContext } from '../../state/useTimeContext';
import { useBoardTree } from '../SidebarBoards';
import type { TreeAsk } from './asks';
import { preloadTreeDialogs } from './dialogs';
import { treeFilter } from './filter';
import { FolderGlyph } from './FolderGlyph';
import { EMPTY_MODEL } from './model';
import { tt } from './text';
import styles from './BoardTree.module.css';

export function TreeTools({
  tenant,
  className,
  onAsk,
}: {
  tenant: string;
  className: string;
  onAsk: (ask: TreeAsk) => void;
}) {
  const mayWrite = useCan('board.write');
  if (useBoardTree(tenant, false).data === undefined) return null;
  return (
    <>
      <Button
        variant="ghost"
        aria-label={tt('filter')}
        className={className}
        onPress={() => {
          treeFilter.set('');
        }}
        data-tree-find=""
      >
        <span className={cx(styles['glass'])} />
      </Button>
      {mayWrite && <AddButton className={className} onAsk={onAsk} />}
    </>
  );
}

/** Over the tree beside the collapsed menu: the way to the Boards page, and "+". */
export function FlyoutHead({
  tenant,
  mayWrite,
  onAsk,
}: {
  tenant: string;
  mayWrite: boolean;
  onAsk: (ask: TreeAsk) => void;
}) {
  const { search } = useTimeContext();
  return (
    <div className={cx(styles['head'])}>
      <Link
        to={{ pathname: `/t/${tenant}/boards`, search: contextSearchString(search) }}
        className={cx(styles['headLink'])}
      >
        {tt('tree')}
        <Icon name="arrow-up-right" />
      </Link>
      {mayWrite && <AddButton className={cx(styles['headTool'])} onAsk={onAsk} />}
    </div>
  );
}

function AddButton({ className, onAsk }: { className: string; onAsk: (ask: TreeAsk) => void }) {
  const parent = EMPTY_MODEL.areas[0];
  return (
    <MenuTrigger
      onOpenChange={(open) => {
        if (open) preloadTreeDialogs();
      }}
    >
      <Button variant="ghost" aria-label={tt('add')} className={className}>
        <Icon name="plus" />
      </Button>
      <Popover placement="bottom start">
        <Menu aria-label={tt('add')}>
          <MenuItem
            icon={<Icon name="layout-dashboard" className={cx(styles['menuIcon'])} />}
            onAction={() => {
              onAsk({ kind: 'newBoard', parent });
            }}
          >
            {tt('newBoard')}
          </MenuItem>
          <MenuItem
            icon={<FolderGlyph />}
            onAction={() => {
              onAsk({ kind: 'newFolder', parent });
            }}
          >
            {tt('newFolder')}
          </MenuItem>
          <MenuItem
            icon={<Icon name="import" className={cx(styles['menuIcon'])} />}
            onAction={() => {
              onAsk({ kind: 'import', parent });
            }}
          >
            {tt('import')}
          </MenuItem>
        </Menu>
      </Popover>
    </MenuTrigger>
  );
}
