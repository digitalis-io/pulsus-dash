/**
 * The states with their glyphs and labels (T02-004), without a colour: the DOM's half (`stateEncoding.ts`), which the initial JS has,
 * and the charts' (`stateColours.ts`) are both made of these.
 */
import type { ThresholdState } from '../engine/api';
import type { MessageId } from '../i18n/t';

export type State = 'ok' | ThresholdState | 'unknown';

export interface StateSign {
  readonly glyph: '●' | '◐' | '◉' | '■' | '○';
  readonly label: MessageId;
}

const sign = (s: State, glyph: StateSign['glyph']): StateSign =>
  Object.freeze({ glyph, label: `state.${s}` as const });

export const StateSigns: Readonly<Record<State, StateSign>> = Object.freeze({
  ok: sign('ok', '●'),
  watch: sign('watch', '◐'),
  degraded: sign('degraded', '◉'),
  failing: sign('failing', '■'),
  unknown: sign('unknown', '○'),
});
