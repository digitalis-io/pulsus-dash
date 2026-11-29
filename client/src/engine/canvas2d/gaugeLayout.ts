/**
 * The one bar gauge layout (ADR-0047; T22-029). Stub (tests first): the constants only.
 */

/** The least row pitch (T22-029): 24 px, 20 px in compact density. */
export const GAUGE_ROW = Object.freeze({ comfortable: 24, compact: 20 } as const);
/** The largest row pitch: a few rows stay dense instead of filling the cell. */
export const GAUGE_ROW_MAX = 32;
/** The least and largest column pitch (vertical). */
export const GAUGE_COL_MIN = 24;
export const GAUGE_COL_MAX = 64;
/** The LCD segment and its gap along the track (T22-030). */
export const LCD_SEGMENT = 4;
export const LCD_GAP = 2;
