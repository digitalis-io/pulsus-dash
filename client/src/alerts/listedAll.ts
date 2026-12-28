/**
 * What a rule made on a panel watches for a variable whose All is its listed values (#888 A3f; ALR-098,
 * T16-034): every value of the label, new ones too, where each use in the panel's queries is the entire value
 * of a `=~` matcher, else the values listed now. All of the panel's queries count, whatever the condition
 * names, so the choice doesn't change with it. A chunk of the alert windows: it holds the planner's scanners.
 */
import type { DataPanelSpec, VarValue } from '../api/types';
import type { ShownState } from '../boards/boardRunContext';
import { savedRunTexts } from '../boards/panelQueries';
import { refRuns } from '../boards/refRuns';
import { referencedVariables } from '../boards/variableRefs';
import { wideUse } from '../boards/wideUses';
import type { ListedAll } from './fromPanel';

export function listedAll(
  panel: DataPanelSpec,
  vars: ReadonlyMap<string, VarValue>,
  states: ReadonlyMap<string, ShownState>,
  labels: ReadonlyMap<string, string>,
): ListedAll[] {
  const refs = refRuns(panel, savedRunTexts(panel));
  const out: ListedAll[] = [];
  for (const name of referencedVariables(refs.map((r) => r.text).join('\n'))) {
    const s = states.get(name);
    const v = vars.get(name);
    if (s?.selection === undefined || !('all' in s.selection)) continue;
    if (v === undefined || typeof v === 'string') continue;
    if ('all' in v && s.wide === undefined) continue;
    out.push({
      name,
      label: labels.get(name) ?? name,
      values: 'values' in v ? v.values : null,
      every: refs.every((r) => wideUse(r.lang, r.text, name)),
    });
  }
  return out;
}
