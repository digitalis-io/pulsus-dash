/** The dialog that a menu of boards and folders asked for (#877): its shell until its chunk is in. */
import { t } from '../../i18n/start';
import { LazyDialog } from '../../pages/board/lazyDialog';
import type { TreeAsk } from './asks';
import { treeDialogsLoader } from './dialogs';
import { tt } from './text';
import type { TreeDialogsProps } from './TreeDialogs';

/** The dialog's title, while its chunk loads. */
function dialogTitle(ask: TreeAsk): string {
  switch (ask.kind) {
    case 'newFolder':
      return tt('folder.new');
    case 'renameFolder':
      return tt('folder.rename');
    case 'deleteFolder':
      return tt('folder.delete');
    case 'move':
      return tt('move.title', { title: ask.node.title });
    case 'copyBoard':
      return tt('copy.title', { title: ask.node.title });
    case 'newBoard':
      return t('boards.newTitle');
    case 'import':
      return tt('import.title');
    case 'importReport':
      return tt('import.report');
    case 'renameBoard':
      return t('boards.renameTitle');
    case 'deleteBoard':
      return t('boards.deleteTitle');
  }
}

export function AskDialog(p: TreeDialogsProps) {
  const { ask, onClose } = p;
  return (
    <LazyDialog
      loader={treeDialogsLoader}
      title={dialogTitle(ask)}
      size={ask.kind === 'import' ? 'sheet' : ask.kind === 'importReport' ? 'editor' : 'default'}
      failed={t('lazy.failed')}
      onClose={onClose}
      props={p}
    />
  );
}
