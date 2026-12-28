/** The title of a panel or section of the board around it, as people read it (#888 A3c, SRF-080). */
import { use } from 'react';
import type { PanelSpec } from '../api/types';
import { t } from '../i18n/t';
import { BoardRunContext } from './boardRunContext';
import { shownTitle } from './shownTitle';

/** `title` with what the board's variables have picked. One without a `$` doesn't render again for them. */
export function useShownTitle(title: string): string {
  return title.includes('$') ? shownTitle(title, use(BoardRunContext).states) : title;
}

/** The name of a panel: its title as shown, or that it has none. */
export function usePanelTitle(p: PanelSpec): string {
  const title = useShownTitle(p.title);
  return title === '' ? t('panel.untitled') : title;
}
