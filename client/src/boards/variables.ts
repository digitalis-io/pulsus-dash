/**
 * A board's variables (plan #61 Part C §3.5): spec v1 has no variable definitions, so they are the
 * `$name` / `${name}` references in its panel queries (T09-010 syntax). Macros (`$__…`) and names
 * longer than 64 characters are not variables; `$1` and a trailing `$` never match. A Markdown-mode
 * Text's content references variables too (plan #198 Part 3a §4.1, T24-008); code mode and the
 * other widgets reference none.
 */
import type { BoardSpec } from '../api/types';
import { isDataPanel, isWidgetPanel, textOptions } from '../widgets/spec';
import { settingTexts } from './minStep';
import { panelQueries } from './panelQueries';
import { referencedVariables } from './variableRefs';

export { VARIABLE_NAME, VARIABLE_REF } from './variableRefs';

/**
 * Distinct variable names in first-reference order: the data panels' (top panels, then each
 * section's), then each Markdown-mode Text's, in the same panel order.
 */
export function boardVariables(spec: BoardSpec): string[] {
  const seen = new Set<string>();
  const panels = [...spec.panels, ...spec.sections.flatMap((s) => s.panels)];
  for (const p of panels.filter(isDataPanel)) {
    // Every ref's text, in the panel's order (#204), then its minimum step and data intervals (ADR-0092).
    for (const text of [...panelQueries(p).map((q) => q.text), ...settingTexts(p)])
      for (const name of referencedVariables(text)) seen.add(name);
  }
  for (const p of panels.filter(isWidgetPanel)) {
    if (p.vis.kind !== 'text') continue;
    const o = textOptions(p.vis.options);
    if (o.mode !== 'markdown') continue;
    for (const name of referencedVariables(o.content)) seen.add(name);
  }
  return [...seen];
}
