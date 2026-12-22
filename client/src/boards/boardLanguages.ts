/**
 * The query languages a board's data panels use (#752): the route's warm-up
 * asks it of a cached board, and starts PromQL only when a panel uses it (`chartWarmup.ts`).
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
