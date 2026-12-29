/**
 * A log row on a phone (T26-010): its level and time over its text, which takes the whole width: two rows of it, or all with
 * Wrap lines. Its height is measured, as that of any wrapped row; this is what it is taken for before.
 */
import { font, size, space } from '../styles/tokens';

/** Rows of the text that show without Wrap lines. */
export const COMPACT_LINES = 2;

const HEAD_PX = size['log-tree-row'];
const TEXT_PX = font.size.sm * font.lineHeight.normal;

/** A pattern: its numbers over two rows of its text. */
export const COMPACT_PATTERN_PX = 2 * space['1'] + size['log-row'] + COMPACT_LINES * TEXT_PX;

/** The height of a row whose text takes `lines` rows. */
export const compactRowPx = (lines: number, wrap: boolean): number =>
  2 * space['1'] + HEAD_PX + TEXT_PX * (wrap ? lines : Math.min(COMPACT_LINES, lines));

const DAY_MS = 86_400_000;

/** `2026-01-01 00:58:20.000` as a phone has room for it: without the day where the range is no longer than one. */
export const shortLogTime = (time: string, rangeMs: number): string =>
  time.slice(rangeMs > DAY_MS ? 5 : 11, 19);
