/** The panels of a board. Apart from `editorState.ts`, which has a board's rules with it: each page warms up a board by them. */
import type { BoardSpec, PanelSpec } from '../api/types';
import type { GridRef } from './editorState';

/** Every panel of the board with its grid and index. */
export function allPanels(spec: BoardSpec): { panel: PanelSpec; grid: GridRef; index: number }[] {
  return [
    ...spec.panels.map((panel, index) => ({ panel, grid: 'top' as const, index })),
    ...spec.sections.flatMap((s, j) => s.panels.map((panel, index) => ({ panel, grid: j, index }))),
  ];
}
