/**
 * The only TypeScript path to the state colours (T02-004). Each state has a glyph and a label as well
 * as a colour (T02 §4), so state is never shown by colour alone. The DOM takes the class (its
 * `--state-colour` for marks and fills, `--state-text` for text); chart marks take `colour` (threshold
 * lines, #64 Part B, ADR-0022) and chart text `textColour` (threshold labels and glyphs, #284).
 *
 * The glyphs and labels live in `stateSigns.ts`; this module adds the DOM class. The colours are in
 * `stateColours.ts`, which has no CSS, so chart code and workers import that, and the initial JS none.
 */
import styles from './stateEncoding.module.css';
import { StateSigns, type State, type StateSign } from './stateSigns';

export type { State };

export interface StateStyle extends StateSign {
  readonly className: string;
}

function cls(name: State): string {
  const c = styles[name];
  if (c === undefined) throw new Error(`missing state class ${name}`);
  return c;
}

const style = (s: State): StateStyle => Object.freeze({ ...StateSigns[s], className: cls(s) });

export const StateEncoding: Readonly<Record<State, StateStyle>> = Object.freeze({
  ok: style('ok'),
  watch: style('watch'),
  degraded: style('degraded'),
  failing: style('failing'),
  unknown: style('unknown'),
});

/**
 * The class that sets `--state-ramp` (`stateEncoding.module.css`): the state colours from ok up to
 * `s` in severity order, left to right (T22-025 `colorBackground` gradient).
 */
export function stateRampClass(s: State): string {
  const c = styles[`ramp${s}`];
  if (c === undefined) throw new Error(`missing state ramp class ${s}`);
  return c;
}
