/**
 * The state colours, glyphs and labels without the DOM class (T02-004): the pure half of
 * `stateEncoding.ts`. Chart code and anything a worker imports read state colours here, so the
 * import graph holds no CSS module (a CSS module's hot update needs `document`, which a worker
 * lacks). DOM code takes `StateEncoding`, which adds the class.
 */
import type { ThemeName, ThresholdState } from '../engine/api';
import type { MessageId } from '../i18n/t';
import { colour } from '../styles/tokens';

export type State = 'ok' | ThresholdState | 'unknown';

export interface StateColour {
  readonly glyph: '●' | '◐' | '◉' | '■' | '○';
  readonly label: MessageId;
  /** The state's token colour per theme, for marks (T02-004: marks read state colours only here). */
  readonly colour: Readonly<Record<ThemeName, string>>;
  /** The state's text colour per theme (#284): glyphs, names and values drawn as text. */
  readonly textColour: Readonly<Record<ThemeName, string>>;
}

const tokenColour = (s: State): Readonly<Record<ThemeName, string>> =>
  Object.freeze({ dark: colour.dark[s], light: colour.light[s] });

const textColour = (s: State): Readonly<Record<ThemeName, string>> =>
  Object.freeze({ dark: colour.dark[`${s}-text`], light: colour.light[`${s}-text`] });

const entry = (s: State, glyph: StateColour['glyph']): StateColour =>
  Object.freeze({
    glyph,
    label: `state.${s}` as const,
    colour: tokenColour(s),
    textColour: textColour(s),
  });

/**
 * The state that a mark says by its glyph, not by its colour alone (VIZ-067, T22-023): any that isn't OK, and Unknown
 * where a value mapping calls a value so. A mark without a value has no glyph: its text says it.
 */
export function glyphState(x: {
  readonly state: State | null;
  readonly mapped?: true;
}): Exclude<State, 'ok'> | null {
  const { state } = x;
  return state === null || state === 'ok' || (state === 'unknown' && x.mapped !== true)
    ? null
    : state;
}

export const StateColours: Readonly<Record<State, StateColour>> = Object.freeze({
  ok: entry('ok', '●'),
  watch: entry('watch', '◐'),
  degraded: entry('degraded', '◉'),
  failing: entry('failing', '■'),
  unknown: entry('unknown', '○'),
});
