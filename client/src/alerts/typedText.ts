/**
 * What a rule says of the variables it is bound to (#888 D5; ALR-098, T16-034). A rule keeps the text that stood in
 * a text variable when it was made: the windows that make one say which, and every place that shows the rule's
 * variables shows it. A rule doesn't store that a regular expression was typed; it is read from its form
 * (`textValue.ts`), so a typed `.+` is never taken for every value of a label.
 */
import type { DataPanelSpec } from '../api/types';
import type { ShownState } from '../boards/boardRunContext';
import { panelQueries } from '../boards/panelQueries';
import { plainWords } from '../boards/shownTitle';
import { readPattern } from '../boards/textValue';
import { referencedVariables } from '../boards/variableRefs';
import type { DraftKeep } from './draft';
import { ta } from './t';

/** A text variable of a panel's queries, with what stands in it. */
export interface TypedText {
  readonly name: string;
  readonly label: string;
  readonly text: string;
  readonly pattern: boolean;
}

/** The text variables that the queries of `panel` use, in the order of their first use. */
export function typedTexts(
  panel: DataPanelSpec,
  states: ReadonlyMap<string, ShownState>,
  labels: ReadonlyMap<string, string>,
): TypedText[] {
  return referencedVariables(
    panelQueries(panel)
      .map((q) => q.text)
      .join('\n'),
  ).flatMap((name) => {
    const s = states.get(name);
    if (s?.text === undefined || s.selection === undefined || !('values' in s.selection)) return [];
    const text = s.selection.values[0] ?? '';
    return [{ name, label: labels.get(name) ?? name, text, pattern: s.text === 'pattern' }];
  });
}

/** "Search: watches the text “timeout”. What is typed later isn't watched." */
export function typedSentence({ label, text, pattern }: TypedText): string {
  if (text === '') return ta('alerts.text.empty', { label });
  return ta(pattern ? 'alerts.text.pattern' : 'alerts.text.plain', {
    label,
    text: plainWords(text),
  });
}

/** Each variable of a rule and what it is bound to, in words. */
export function boundRows(keep: DraftKeep): { name: string; text: string }[] {
  return Object.entries(keep.vars ?? {}).map(([name, values]) => ({
    name,
    text: boundText(keep, name, values),
  }));
}

function boundText(keep: DraftKeep, name: string, values: readonly string[]): string {
  const all = keep.varAll?.[name];
  if (all !== undefined) {
    if (all === '.*' || all === '.+') return ta('alerts.bound.every', { name });
    const typed = readPattern(all) ?? all;
    if (typed === '') return ta('alerts.bound.empty', { name });
    return ta('alerts.bound.matches', { name, text: plainWords(typed) });
  }
  if (values.length === 0)
    return ta(keep.fanOut?.variable === name ? 'alerts.bound.each' : 'alerts.bound.none', { name });
  if (values.length === 1 && values[0] === '') return ta('alerts.bound.empty', { name });
  const text = values.map((v) => `“${plainWords(v)}”`).join(', ');
  return ta('alerts.bound.values', { name, values: text });
}
