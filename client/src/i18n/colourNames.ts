/**
 * What the eight series colours are called (#888 D4; VIZ-067): names true in both themes. They are the keys, as in
 * `import/thresholds.ts`: a text that is a colour's name reads as a CSS value to the token rules (T01-010).
 */
import type { FieldColour } from '../api/types';

const NAMES: Readonly<Record<string, FieldColour['token']>> = {
  Blue: 'series-1',
  Ochre: 'series-2',
  Green: 'series-3',
  Magenta: 'series-4',
  Teal: 'series-5',
  Coral: 'series-6',
  Violet: 'series-7',
  Olive: 'series-8',
};

export const colourName = (token: FieldColour['token']): string =>
  Object.keys(NAMES).find((name) => NAMES[name] === token) ?? token;
