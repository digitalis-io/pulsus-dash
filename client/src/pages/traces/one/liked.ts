/** What the user last split a trace by, kept in the browser: it splits the next one, too, if it can (SRF-085). */
import { attributeText } from '../../../api/traces';
import { safeStorage } from '../../../theme/theme';
import { isAttribute, readField } from '../../../traces/query/field';
import type { TraceSplit } from '../../../traces/read/protocol';

const KEY = 'pulsus-dash.traceShown';

export function likedSplit(): TraceSplit | null {
  try {
    const text = safeStorage()?.getItem(KEY) ?? '';
    if (text === 'rows') return text;
    const f = readField(text);
    return f !== null && isAttribute(f) ? f : null;
  } catch {
    return null;
  }
}

/** The split as one text. */
export const splitText = (by: TraceSplit): string => (by === 'rows' ? by : attributeText(by));

export function likeSplit(by: TraceSplit): void {
  try {
    safeStorage()?.setItem(KEY, splitText(by));
  } catch {
    // Blocked: it is liked on this page only.
  }
}
