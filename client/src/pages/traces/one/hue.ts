/** The class that gives an element the hue of a lane (`--hue`): the series colours in order, and again. */
import { seriesPalette } from '../../../styles/tokens';
import styles from './OnePage.module.css';

export const hue = (lane: number): string =>
  styles[`hue${String((lane % seriesPalette.dark.length) + 1)}`] ?? '';
