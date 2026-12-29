/** Stub: the texts that a rule was made with (#888 D5). */
import type { DataPanelSpec } from '../api/types';
import type { ShownState } from '../boards/boardRunContext';
import type { DraftKeep } from './draft';

export interface TypedText {
  readonly name: string;
  readonly label: string;
  readonly text: string;
  readonly pattern: boolean;
}
export const typedTexts = (
  _panel: DataPanelSpec,
  _states: ReadonlyMap<string, ShownState>,
  _labels: ReadonlyMap<string, string>,
): TypedText[] => [];
export const typedSentence = (_t: TypedText): string => '';
export const boundRows = (_keep: DraftKeep): { name: string; text: string }[] => [];
