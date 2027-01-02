/**
 * Boards (IA-015, #877): the page's name, and the browser of folders and boards once its code is in
 * (`BoardsBrowser.tsx`, on demand, so that the first load stays small). What it lists is asked for at once.
 */
import { chunkLoader } from '../../app/chunkLoader';
import { useChunk } from '../../app/useChunk';
import { t } from '../../i18n/start';
import { cx } from '../../kit/cx';
import { LoadFailed } from '../../kit/LoadFailed';
import { usePageTitle } from '../../shell/PageTitle';
import { useBoards, useBoardTree } from '../../shell/SidebarBoards';
import { useShellRoute } from '../../shell/useShellRoute';
import pages from '../pages.module.css';

export const boardsBrowserLoader = chunkLoader(async () => {
  const m = await import('./BoardsBrowser');
  return m.BoardsBrowser;
});

export function BoardsPage() {
  usePageTitle(t('boards.title'));
  const { tenant } = useShellRoute();
  useBoards(tenant);
  useBoardTree(tenant);
  const chunk = useChunk(boardsBrowserLoader);
  if (chunk.kind === 'ready') return <chunk.value tenant={tenant} />;
  if (chunk.kind === 'failed') return <LoadFailed load={chunk}>{t('boards.error')}</LoadFailed>;
  return (
    <p className={cx(pages['muted'])} aria-busy="true">
      {t('boards.loading')}
    </p>
  );
}
