/** Pin and detach as link intents (#528 §3.4): a stub until the editor lands. */
import type { Board, DataPanelSpec } from '../../api/types';
import type { AlertRuleSpec } from '../spec';

export type PinCandidate =
  | {
      readonly ok: true;
      readonly panel: string;
      readonly title: string;
      readonly same: boolean;
      readonly source: { readonly boardVersion: number; readonly queryHash: string };
    }
  | {
      readonly ok: false;
      readonly panel: string;
      readonly title: string;
      readonly reason: 'otherLanguage' | 'missingRef' | 'alreadyPinned';
    };

export type LinkIntent =
  | { readonly kind: 'pin' | 'detach'; readonly board: string; readonly panel: string }
  | { readonly kind: 'detachAll' };

export type IntentRefusal = 'done' | 'tooMany' | Extract<PinCandidate, { ok: false }>['reason'];

export const MAX_LINKS = 8;

export function pinCandidate(
  spec: AlertRuleSpec,
  board: Board,
  panel: DataPanelSpec,
): PinCandidate {
  void spec;
  void board;
  return { ok: false, panel: panel.id, title: panel.title, reason: 'missingRef' };
}

export function applyIntent(
  spec: AlertRuleSpec,
  i: LinkIntent,
  board: Board | null,
):
  | { readonly ok: true; readonly spec: AlertRuleSpec }
  | { readonly ok: false; readonly reason: IntentRefusal } {
  void spec;
  void i;
  void board;
  return { ok: false, reason: 'done' };
}
