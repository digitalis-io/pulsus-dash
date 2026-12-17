/**
 * The query languages a board's data panels use (#752): the board route starts their imports as the
 * board's read answers (`preloadQueryLanguage`), so a board of widgets only loads no language and no
 * editor chunk, and a board of charts has its languages under way before its panels mount.
 */
import type { BoardSpec } from '../api/types';
import type { LangId } from '../editor/lang/types';
import { isDataPanel } from '../widgets/spec';
import { allPanels } from './editorState';
import { panelQueries } from './panelQueries';

/** Each language of the board's data panels' queries, once, in panel order; none for widgets. */
export function boardLanguages(spec: BoardSpec): LangId[] {
  const out = new Set<LangId>();
  for (const { panel } of allPanels(spec)) {
    if (!isDataPanel(panel)) continue;
    for (const q of panelQueries(panel)) if (q.lang !== 'expression') out.add(q.lang);
  }
  return [...out];
}
