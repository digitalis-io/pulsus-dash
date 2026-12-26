/** The tree's dialogs, a chunk of their own: they load as a menu opens (#877). */
import { dialogLoader } from '../../pages/board/lazyDialog';
import type { TreeDialogsProps } from './TreeDialogs';

export const treeDialogsLoader = dialogLoader<TreeDialogsProps>(async () => {
  const m = await import('./TreeDialogs');
  return m.TreeDialogs;
});

export const preloadTreeDialogs = (): void => {
  treeDialogsLoader.load().catch(() => undefined);
};
